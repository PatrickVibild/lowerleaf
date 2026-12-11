#!/usr/bin/env python3
"""Underleaf: a local, Overleaf-style LaTeX editor for a folder on disk.

    underleaf [PROJECT_DIR] [--main main.tex] [--port 8090]

Serves a web editor on 127.0.0.1 that reads and writes the project's files in place, compiles
with latexmk + pdfLaTeX into a cache directory outside the project, and maps between the PDF
and the source with SyncTeX. Standard library only.
"""
import argparse
import glob
import hashlib
import json
import mimetypes
import os
import re
import shutil
import signal
import subprocess
import threading
import time
import urllib.parse
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

WIN = os.name == "nt"
HERE = Path(__file__).resolve().parent
STATIC = HERE / "static"
IGNORE = {".git", ".claude", "node_modules", "__pycache__", ".venv", ".mypy_cache",
          ".pytest_cache", ".ruff_cache", ".DS_Store", ".idea", ".vscode"}
# Fixed types for what we serve: on Windows, mimetypes reads the registry, which can map .js/.css
# to text/plain, and browsers then refuse the stylesheet and the PDF.js worker.
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
         ".css": "text/css", ".json": "application/json", ".pdf": "application/pdf", ".svg": "image/svg+xml",
         ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
         ".webp": "image/webp", ".map": "application/json"}
LATEX_JUNK = re.compile(r"\.(aux|log|fls|fdb_latexmk|synctex\.gz|out|toc|lof|lot|blg|bbl|bcf|run\.xml|xdv)$")

ROOT: Path = Path.cwd()
MAIN = "main.tex"
OUT: Path = Path()
TRASH: Path = Path()


def tex_bin():
    """Directory holding latexmk: PATH first, then the usual TeX Live install folders."""
    found = shutil.which("latexmk")
    if found:
        return str(Path(found).parent)
    exe = "latexmk.exe" if WIN else "latexmk"
    pats = ["~/.local/texlive/*/bin/*", "/usr/local/texlive/*/bin/*", "C:/texlive/*/bin/*",
            "~/AppData/Local/Programs/MiKTeX/miktex/bin/*", "C:/Program Files/MiKTeX/miktex/bin/*"]
    cands = sorted(d for pat in pats for d in glob.glob(os.path.expanduser(pat))
                   if os.path.isfile(os.path.join(d, exe)))
    return cands[-1] if cands else None


TEXBIN = tex_bin()


def env():
    e = dict(os.environ)
    if TEXBIN:
        e["PATH"] = TEXBIN + os.pathsep + e.get("PATH", "")
    e["max_print_line"] = "10000"  # no wrapped log lines, so the parser sees whole messages
    return e


def safe(rel):
    """Resolve a project-relative path; refuse anything outside the project."""
    rel = (rel or "").lstrip("/")
    p = (ROOT / rel).resolve()
    if p != ROOT and ROOT not in p.parents:
        raise PermissionError(rel)
    return p


def relpath(p):
    return p.relative_to(ROOT).as_posix()


def is_text(p):
    try:
        with open(p, "rb") as f:
            head = f.read(8192)
    except OSError:
        return False
    if b"\0" in head:
        return False
    try:
        head.decode("utf-8")
        return True
    except UnicodeDecodeError as e:
        return e.start > len(head) - 4  # a multibyte char cut at the 8 KiB edge


def tree(d):
    out = []
    try:
        entries = sorted(os.scandir(d), key=lambda e: (not e.is_dir(), e.name.lower()))
    except OSError:
        return out
    for e in entries:
        if e.name in IGNORE:
            continue
        p = Path(e.path)
        if e.is_dir(follow_symlinks=False):
            out.append({"name": e.name, "path": relpath(p), "type": "dir", "children": tree(p)})
        elif e.is_file():
            st = e.stat()
            out.append({"name": e.name, "path": relpath(p), "type": "file",
                        "size": st.st_size, "mtime": str(st.st_mtime_ns), "junk": bool(LATEX_JUNK.search(e.name))})
    return out


# ---------------------------------------------------------------------------------------------
# Compile

def kill_tree(proc, hard=False):
    """Stop latexmk and the pdflatex/bibtex it started."""
    if WIN:
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], capture_output=True)
    else:
        os.killpg(proc.pid, signal.SIGKILL if hard else signal.SIGTERM)


class Compiler:
    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.stopped = False
        self.last = None

    def run(self):
        if not self.lock.acquire(blocking=False):
            return {"status": "busy"}
        try:
            if not TEXBIN:
                return {"status": "error", "message": "latexmk not found (no TeX Live or MiKTeX on PATH)"}
            OUT.mkdir(parents=True, exist_ok=True)
            stem = Path(MAIN).stem
            cmd = ["latexmk", "-pdf", "-f", "-interaction=nonstopmode", "-file-line-error",
                   "-synctex=1", f"-outdir={OUT}", MAIN]
            t0 = time.time()
            self.stopped = False
            self.proc = subprocess.Popen(cmd, cwd=ROOT, env=env(), stdout=subprocess.PIPE,
                                         stderr=subprocess.STDOUT, text=True, encoding="utf-8",
                                         errors="replace", start_new_session=not WIN)
            try:
                stdout, _ = self.proc.communicate(timeout=600)
                code = self.proc.returncode
            except subprocess.TimeoutExpired:
                kill_tree(self.proc, hard=True)
                stdout, code = self.proc.communicate()[0], -9
                self.stopped = True
            stopped = self.stopped or code < 0
            self.proc = None
            log = read(OUT / f"{stem}.log")
            blg = read(OUT / f"{stem}.blg")
            pdf = OUT / f"{stem}.pdf"
            entries = parse_log(log) + parse_blg(blg)
            self.last = {
                "status": "stopped" if stopped else ("success" if pdf.exists() and code == 0 else
                                                     ("partial" if pdf.exists() else "failure")),
                "seconds": round(time.time() - t0, 1),
                "pdf": f"/out/{stem}.pdf?t={int(pdf.stat().st_mtime_ns) if pdf.exists() else 0}" if pdf.exists() else None,
                "entries": entries,
                "log": log,
                "stdout": stdout[-20000:],
            }
            return self.last
        finally:
            self.lock.release()

    def stop(self):
        p = self.proc
        if p and p.poll() is None:
            self.stopped = True
            kill_tree(p)
            return True
        return False


def read(p):
    try:
        return Path(p).read_text(encoding="utf-8", errors="replace")
    except OSError:
        return ""


FILE_LINE = re.compile(r"^((?:[A-Za-z]:)?[^:\n]*?\.(?:tex|sty|cls|bib|bbl|cfg|def|clo|ltx)):(\d+): (.*)$")
WARN = re.compile(r"^(?:LaTeX|Package (\S+)|Class (\S+)) Warning: (.*)$")
BADBOX = re.compile(r"^((?:Over|Under)full \\[hv]box .*?)(?: (?:in paragraph |detected )?at lines? (\d+)(?:--\d+)?)?$")
INPUT_LINE = re.compile(r"on input line (\d+)")


def clean_file(f):
    """A path from TeX or SyncTeX as a project-relative path with / (Windows: \\, drive, any case)."""
    f = f.strip().replace("\\", "/")
    fold = (lambda x: x.lower()) if WIN else (lambda x: x)
    for base in (OUT, ROOT):
        b = base.as_posix().rstrip("/") if base.parts else ""
        if b and fold(f).startswith(fold(b) + "/"):
            f = f[len(b) + 1:]
            break
    f = re.sub(r"^(\./)+", "", f.lstrip("/"))
    return f


PAREN = re.compile(r"\(((?:[A-Za-z]:|\.{0,2})[/\\][^\s()]+)|\(|\)")


def parse_log(log):
    """Errors, warnings and bad boxes from a pdfTeX log (with -file-line-error, unwrapped lines).

    TeX writes "(file" when it opens a file and ")" when it closes it; a stack of those gives the
    file a warning or bad box belongs to. Bare parentheses in messages are pushed and popped too,
    so they stay balanced."""
    entries, stack = [], []
    lines = log.splitlines()

    def current():
        for f in reversed(stack):
            if f:
                return f
        return MAIN

    i = 0
    while i < len(lines):
        ln = lines[i]
        m = FILE_LINE.match(ln)
        if not m and not WARN.match(ln) and not BADBOX.match(ln):
            for t in PAREN.finditer(ln):
                if t.group(0) == ")":
                    if stack:
                        stack.pop()
                else:
                    stack.append(clean_file(t.group(1)) if t.group(1) else None)
        current_file = current()
        if m:
            msg, ctx = m.group(3), []
            j = i + 1
            while j < len(lines) and j < i + 8 and lines[j].strip() and not FILE_LINE.match(lines[j]):
                ctx.append(lines[j])
                j += 1
            entries.append({"level": "error", "file": clean_file(m.group(1)), "line": int(m.group(2)),
                            "message": msg, "context": "\n".join(ctx)})
            i = j
            continue
        if ln.startswith("! "):
            entries.append({"level": "error", "file": current_file, "line": None, "message": ln[2:], "context": ""})
        m = WARN.match(ln)
        if m:
            msg = m.group(3)
            j = i + 1
            while j < len(lines) and lines[j].startswith(" ") and lines[j].strip():
                msg += " " + lines[j].strip()
                j += 1
            lm = INPUT_LINE.search(msg)
            entries.append({"level": "warning", "file": current_file, "line": int(lm.group(1)) if lm else None,
                            "message": msg, "source": m.group(1) or m.group(2) or "LaTeX", "context": ""})
            i = j
            continue
        m = BADBOX.match(ln)
        if m:
            entries.append({"level": "typesetting", "file": current_file,
                            "line": int(m.group(2)) if m.group(2) else None, "message": m.group(1), "context": ""})
        i += 1
    seen, out = set(), []
    for e in entries:
        k = (e["level"], e["file"], e["line"], e["message"])
        if k not in seen:
            seen.add(k)
            out.append(e)
    order = {"error": 0, "warning": 1, "typesetting": 2}
    return sorted(out, key=lambda e: order[e["level"]])


def parse_blg(blg):
    out = []
    for ln in blg.splitlines():
        if ln.startswith("Warning--"):
            out.append({"level": "warning", "file": None, "line": None, "message": ln[9:], "source": "BibTeX", "context": ""})
        elif re.match(r"^(I couldn't|I found no|Repeated entry|.*---line \d+ of file)", ln):
            out.append({"level": "error", "file": None, "line": None, "message": ln, "source": "BibTeX", "context": ""})
    return out


# ---------------------------------------------------------------------------------------------
# SyncTeX

def synctex(args):
    try:
        r = subprocess.run(["synctex", *args], cwd=ROOT, env=env(), capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=20)
    except (OSError, subprocess.TimeoutExpired):
        return []
    recs, cur = [], None
    for ln in r.stdout.splitlines():
        if ":" not in ln:
            continue
        k, v = ln.split(":", 1)
        if k in ("Output", "Input") or (k == "Page" and (cur is None or "Page" in cur)):
            cur = {}
            recs.append(cur)
        if cur is not None:
            cur[k] = v
    return recs


def sync_edit(page, x, y):
    pdf = OUT / (Path(MAIN).stem + ".pdf")
    for r in synctex(["edit", "-o", f"{page}:{x}:{y}:{pdf}", "-d", str(OUT)]):
        if r.get("Input") and r.get("Line"):
            f = clean_file(os.path.normpath(r["Input"]) if os.path.isabs(r["Input"]) else r["Input"])
            return {"file": f, "line": max(1, int(r["Line"])), "column": max(0, int(r.get("Column", "0") or 0))}
    return None


def sync_view(file, line):
    pdf = OUT / (Path(MAIN).stem + ".pdf")
    names = dict.fromkeys((str(ROOT / file), (ROOT / file).as_posix(), "./" + file, file))
    for name in names:
        recs = [r for r in synctex(["view", "-i", f"{line}:0:{name}", "-o", str(pdf), "-d", str(OUT)])
                if "Page" in r and "h" in r]
        if recs:
            r = recs[0]
            return {"page": int(r["Page"]), "h": float(r["h"]), "v": float(r["v"]),
                    "width": float(r.get("W", 0)), "height": float(r.get("H", 0))}
    return None


# ---------------------------------------------------------------------------------------------
# HTTP

COMPILER = Compiler()


class Handler(BaseHTTPRequestHandler):
    server_version = "Underleaf"

    def log_message(self, *a):
        pass

    # helpers
    def send(self, code, body=b"", ctype="application/json", headers=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(n) if n else b""

    def json_body(self):
        return json.loads(self.body() or b"{}")

    def file(self, p, ctype=None):
        if not p.is_file():
            return self.send(404, {"error": "not found"})
        ctype = ctype or TYPES.get(p.suffix.lower()) or mimetypes.guess_type(p.name)[0] or "application/octet-stream"
        self.send(200, p.read_bytes(), ctype)

    def check_origin(self):
        # Only the page we serve may change files: blocks other sites posting to localhost.
        origin = self.headers.get("Origin")
        host = self.headers.get("Host", "")
        return origin is None or urllib.parse.urlparse(origin).netloc == host

    def route(self):
        u = urllib.parse.urlparse(self.path)
        q = {k: v[0] for k, v in urllib.parse.parse_qs(u.query).items()}
        return u.path, q

    # GET
    def do_GET(self):
        path, q = self.route()
        try:
            if path == "/":
                return self.file(STATIC / "index.html", "text/html; charset=utf-8")
            if path.startswith("/static/"):
                p = (STATIC / path[len("/static/"):]).resolve()
                if STATIC not in p.parents:
                    return self.send(403, {"error": "forbidden"})
                return self.file(p)
            if path == "/api/project":
                return self.send(200, {"name": ROOT.name, "root": str(ROOT), "main": MAIN,
                                       "texbin": TEXBIN, "out": str(OUT), "last": COMPILER.last})
            if path == "/api/tree":
                return self.send(200, tree(ROOT))
            if path == "/api/file":
                p = safe(q.get("path"))
                if not p.is_file():
                    return self.send(404, {"error": "not found"})
                st = p.stat()
                if not is_text(p):
                    return self.send(200, {"path": relpath(p), "binary": True, "size": st.st_size, "mtime": str(st.st_mtime_ns)})
                return self.send(200, {"path": relpath(p), "binary": False, "mtime": str(st.st_mtime_ns),
                                       "content": p.read_text(encoding="utf-8", errors="replace")})
            if path == "/api/stat":
                p = safe(q.get("path"))
                return self.send(200, {"exists": p.exists(), "mtime": str(p.stat().st_mtime_ns) if p.exists() else None})
            if path == "/raw":
                return self.file(safe(q.get("path")))
            if path.startswith("/out/"):
                p = (OUT / path[len("/out/"):]).resolve()
                if OUT not in p.parents:
                    return self.send(403, {"error": "forbidden"})
                return self.file(p)
            if path == "/api/synctex/edit":
                return self.send(200, sync_edit(int(q["page"]), float(q["x"]), float(q["y"])) or {})
            if path == "/api/synctex/view":
                return self.send(200, sync_view(q["file"], int(q["line"])) or {})
            return self.send(404, {"error": "not found"})
        except PermissionError:
            return self.send(403, {"error": "outside the project"})
        except (KeyError, ValueError) as e:
            return self.send(400, {"error": str(e)})

    # PUT: save a file
    def do_PUT(self):
        if not self.check_origin():
            return self.send(403, {"error": "origin"})
        path, q = self.route()
        if path != "/api/file":
            return self.send(404, {"error": "not found"})
        try:
            p = safe(q.get("path"))
        except PermissionError:
            return self.send(403, {"error": "outside the project"})
        base = q.get("base")
        if p.exists() and base and q.get("force") != "1" and str(p.stat().st_mtime_ns) != base:
            return self.send(409, {"error": "changed on disk", "mtime": str(p.stat().st_mtime_ns)})
        data = self.body()
        try:
            # The editor sends LF; keep CRLF files CRLF (git on Windows checks files out that way).
            if p.is_file() and b"\r\n" in p.read_bytes()[:65536]:
                data = data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
            p.parent.mkdir(parents=True, exist_ok=True)
            tmp = p.with_name(f".{p.name}.underleaf-tmp")
            tmp.write_bytes(data)
            replace(tmp, p)
        except OSError as e:
            return self.send(500, {"error": f"could not save: {e}"})
        return self.send(200, {"mtime": str(p.stat().st_mtime_ns)})

    # POST: compile, stop, file operations
    def do_POST(self):
        if not self.check_origin():
            return self.send(403, {"error": "origin"})
        path, _ = self.route()
        try:
            if path == "/api/compile":
                return self.send(200, COMPILER.run())
            if path == "/api/stop":
                return self.send(200, {"stopped": COMPILER.stop()})
            b = self.json_body()
            if path == "/api/new":
                p = safe(b["path"])
                if p.exists():
                    return self.send(409, {"error": f"{b['path']} already exists"})
                if b.get("type") == "dir":
                    p.mkdir(parents=True)
                else:
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_text("")
                return self.send(200, {"path": relpath(p)})
            if path == "/api/rename":
                src, dst = safe(b["from"]), safe(b["to"])
                # On a case-insensitive disk, a.tex -> A.tex "exists" but is the same file.
                if dst.exists() and not (src.exists() and os.path.samefile(src, dst)):
                    return self.send(409, {"error": f"{b['to']} already exists"})
                dst.parent.mkdir(parents=True, exist_ok=True)
                src.rename(dst)
                return self.send(200, {"path": relpath(dst)})
            if path == "/api/delete":
                p = safe(b["path"])
                if p == ROOT:
                    return self.send(403, {"error": "refusing to delete the project"})
                return self.send(200, {"trash": trash(p)})
            return self.send(404, {"error": "not found"})
        except PermissionError:
            return self.send(403, {"error": "outside the project"})
        except (KeyError, ValueError, OSError) as e:
            return self.send(400, {"error": str(e)})


def replace(tmp, p):
    """os.replace, retried: on Windows it fails while another program (antivirus, a sync client,
    a viewer) briefly has the file open."""
    for attempt in range(20):
        try:
            return os.replace(tmp, p)
        except PermissionError:
            if not WIN or attempt == 19:
                try:
                    tmp.unlink()
                except OSError:
                    pass
                raise
            time.sleep(0.1)


def trash(p):
    """Move to the desktop trash (recoverable); fall back to Underleaf's own trash folder."""
    if shutil.which("gio") and subprocess.run(["gio", "trash", str(p)], capture_output=True).returncode == 0:
        return "desktop trash"
    dst = TRASH / time.strftime("%Y%m%d-%H%M%S") / relpath(p)
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(p), str(dst))
    return str(dst)


def main():
    global ROOT, MAIN, OUT, TRASH
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("project", nargs="?", default=".", help="project folder (default: current folder)")
    ap.add_argument("--main", default=None, help="root .tex file (default: main.tex, else the only .tex with \\documentclass)")
    ap.add_argument("--port", type=int, default=8090)
    ap.add_argument("--open", action="store_true", help="open the browser")
    a = ap.parse_args()
    ROOT = Path(a.project).expanduser().resolve()
    MAIN = a.main or ("main.tex" if (ROOT / "main.tex").exists() else next(
        (relpath(p) for p in sorted(ROOT.glob("*.tex")) if "\\documentclass" in read(p)), "main.tex"))
    key = hashlib.sha1(str(ROOT).encode()).hexdigest()[:10]
    cache_home = os.environ.get("XDG_CACHE_HOME") or (os.environ.get("LOCALAPPDATA") if WIN else None)
    cache = Path(cache_home or Path.home() / ".cache") / "underleaf"
    OUT = cache / f"{ROOT.name}-{key}"
    TRASH = cache / "trash"
    srv = ThreadingHTTPServer(("127.0.0.1", a.port), Handler)
    url = f"http://127.0.0.1:{a.port}/"
    print(f"Underleaf: {ROOT} (main {MAIN})\n  build: {OUT}\n  TeX:   {TEXBIN or 'NOT FOUND'}\n  open:  {url}", flush=True)
    if a.open:
        webbrowser.open(url)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
