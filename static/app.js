/* Lowerleaf client. One file open at a time, like Overleaf; every file keeps its own undo history. */
"use strict";

const $ = (id) => document.getElementById(id);
const store = {
  get(k, d) { try { const v = localStorage.getItem("ll:" + k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem("ll:" + k, JSON.stringify(v)); } catch { /* private mode */ } },
};

const S = {
  project: null,
  tree: [],
  treeSig: "",
  expanded: new Set(),
  selected: null,        // tree selection (file or dir path)
  showJunk: false,
  current: null,         // { path, binary, meta }
  metas: new Map(),      // path -> { doc, mtime, cleanGen, generated }
  saving: null,          // Promise while a save is in flight
  conflict: false,
  autoCompile: false,
  compiling: false,
  last: null,
  entries: [],
  pdf: { doc: null, url: null, sizes: [], scale: 1, zoom: "fit-width", dark: false, pages: [], observer: null, renderToken: 0 },
};

// ------------------------------------------------------------------------------------------
// HTTP

async function api(method, url, body, { raw = false, okStatuses = [] } = {}) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    if (raw) { opts.body = body; opts.headers["Content-Type"] = "text/plain; charset=utf-8"; }
    else { opts.body = JSON.stringify(body); opts.headers["Content-Type"] = "application/json"; }
  }
  const r = await fetch(url, opts);
  let data = null;
  try { data = await r.json(); } catch { /* empty */ }
  if (!r.ok && !okStatuses.includes(r.status)) {
    const err = new Error((data && data.error) || `${r.status} ${r.statusText}`);
    err.status = r.status; err.data = data;
    throw err;
  }
  return { status: r.status, data };
}
const q = (o) => new URLSearchParams(o).toString();

let toastTimer;
function toast(msg, error = false) {
  const t = $("toast");
  t.textContent = msg; t.className = "toast" + (error ? " error" : ""); t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), error ? 5000 : 2600);
}

// ------------------------------------------------------------------------------------------
// Editor

const editor = CodeMirror($("editor-host"), {
  value: "",
  mode: "stex",
  theme: "ll",
  lineNumbers: true,
  lineWrapping: true,
  matchBrackets: true,
  autoCloseBrackets: { pairs: "()[]{}$$", explode: "[]{}" },
  styleActiveLine: true,
  indentUnit: 2,
  tabSize: 2,
  gutters: ["lint-gutter", "CodeMirror-linenumbers"],
  extraKeys: {
    "Ctrl-S": () => saveAndCompile(), "Cmd-S": () => saveAndCompile(),
    "Ctrl-Enter": () => compile(), "Cmd-Enter": () => compile(),
    "Ctrl-/": (cm) => toggleComment(cm), "Cmd-/": (cm) => toggleComment(cm),
    "Ctrl-.": () => syncToPdf(), "Cmd-.": () => syncToPdf(),
    "Alt-F": "findPersistent", "Ctrl-F": "findPersistent", "Cmd-F": "findPersistent",
    "Ctrl-G": "jumpToLine",
    Tab: (cm) => (cm.somethingSelected() ? cm.indentSelection("add") : cm.replaceSelection("  ", "end")),
    "Shift-Tab": (cm) => cm.indentSelection("subtract"),
  },
});

function modeFor(path) {
  return /\.(tex|sty|cls|ltx|dtx|bbl)$/i.test(path) ? "stex" : null;
}

function toggleComment(cm) {
  const ranges = cm.listSelections();
  cm.operation(() => {
    for (const r of ranges) {
      const from = Math.min(r.anchor.line, r.head.line), to = Math.max(r.anchor.line, r.head.line);
      const lines = []; for (let l = from; l <= to; l++) lines.push(l);
      const nonEmpty = lines.filter((l) => cm.getLine(l).trim());
      const allCommented = nonEmpty.length && nonEmpty.every((l) => /^\s*%/.test(cm.getLine(l)));
      for (const l of lines) {
        const text = cm.getLine(l);
        if (allCommented) {
          const m = text.match(/^(\s*)% ?/);
          if (m) cm.replaceRange(m[1], { line: l, ch: 0 }, { line: l, ch: m[0].length });
        } else if (text.trim()) {
          cm.replaceRange("% ", { line: l, ch: 0 });
        }
      }
    }
  });
}

// Saving works like JetBrains: silent and continuous. Shortly after typing stops, when the editor
// or the tab loses focus, when another file opens, and when the page closes. Nothing ever asks.
const SAVE_DELAY = 400;
let saveTimer = null;
editor.on("changes", () => {
  if (!S.current || S.current.binary) return;
  updateSaveState();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => save(), SAVE_DELAY);
});
editor.on("blur", () => save());
window.addEventListener("blur", () => save());
document.addEventListener("visibilitychange", () => { if (document.hidden) save(); });
window.addEventListener("pagehide", () => {
  // The page is going away: a keepalive request outlives it, an ordinary one may not.
  const cur = S.current;
  if (!cur || cur.binary || !isDirty(cur.meta) || S.conflict) return;
  fetch("/api/file?" + q({ path: cur.path, base: cur.meta.mtime }), {
    method: "PUT", body: cur.meta.doc.getValue(), keepalive: true,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
});

function isDirty(meta = S.current && S.current.meta) {
  return !!meta && !meta.doc.isClean(meta.cleanGen);
}

function updateSaveState(text) {
  const el = $("save-state");
  if (text) { el.textContent = text; el.className = "save-state error"; return; }
  if (!S.current || S.current.binary) { el.textContent = ""; return; }
  // No "unsaved" warning: a pending save is a fraction of a second away.
  el.textContent = S.saving || isDirty() ? "Saving…" : "Saved";
  el.className = "save-state";
}

async function save({ force = false } = {}) {
  clearTimeout(saveTimer);
  if (S.saving) await S.saving;
  const cur = S.current;
  if (!cur || cur.binary || S.conflict && !force) return false;
  const meta = cur.meta;
  if (!isDirty(meta) && !force) return true;
  const gen = meta.doc.changeGeneration(true);
  const text = meta.doc.getValue();
  const run = (async () => {
    try {
      const r = await api("PUT", "/api/file?" + q({ path: cur.path, base: meta.mtime, force: force ? 1 : 0 }), text,
        { raw: true, okStatuses: [409] });
      if (r.status === 409) {
        S.conflict = true;
        showBanner(`<b>${esc(cur.path)}</b> changed on disk while you were editing.`, [
          ["Load disk version", () => reloadFromDisk(true)],
          ["Keep mine (overwrite)", async () => { S.conflict = false; hideBanner(); await save({ force: true }); }],
        ]);
        return false;
      }
      meta.mtime = r.data.mtime;
      meta.cleanGen = gen;
      return true;
    } catch (e) {
      updateSaveState("Save failed: " + e.message);
      return false;
    }
  })();
  S.saving = run;
  updateSaveState();
  const ok = await run;
  S.saving = null;
  updateSaveState();
  if (ok && isDirty(meta)) { clearTimeout(saveTimer); saveTimer = setTimeout(() => save(), SAVE_DELAY); }
  if (ok && S.autoCompile && !force) compile();
  return ok;
}

async function saveAndCompile() {
  const auto = S.autoCompile; S.autoCompile = false;   // one compile, not two
  await save();
  S.autoCompile = auto;
  compile();
}

// ------------------------------------------------------------------------------------------
// Opening files

let openToken = 0;
async function openFile(path, line = null, { select = true } = {}) {
  const token = ++openToken;
  if (S.current && S.current.path !== path) await save();
  let r;
  try { r = (await api("GET", "/api/file?" + q({ path }))).data; }
  catch (e) { toast(`Can't open ${path}: ${e.message}`, true); return; }
  if (token !== openToken) return;
  S.conflict = false; hideBanner();
  if (select) { S.selected = path; expandTo(path); renderTree(); scrollTreeTo(path); }
  store.set("open:" + S.project.root, path);
  $("breadcrumb").innerHTML = crumbs(path);

  if (r.binary) {
    S.current = { path, binary: true };
    $("editor-host").hidden = true;
    const host = $("preview-host"); host.hidden = false; host.innerHTML = "";
    const url = "/raw?" + q({ path }) + "&t=" + r.mtime;
    if (/\.(png|jpe?g|gif|svg|webp|bmp)$/i.test(path)) host.innerHTML = `<img src="${url}" alt="">`;
    else if (/\.pdf$/i.test(path)) host.innerHTML = `<iframe src="${url}"></iframe>`;
    else host.innerHTML = `<div class="note">Binary file (${fmtSize(r.size)}). <a href="${url}" download style="color:var(--blue)">Download</a></div>`;
    updateSaveState();
    return;
  }

  $("preview-host").hidden = true; $("preview-host").innerHTML = "";
  $("editor-host").hidden = false;
  let meta = S.metas.get(path);
  if (!meta) {
    const doc = CodeMirror.Doc(r.content, modeFor(path));
    meta = { doc, mtime: r.mtime, cleanGen: doc.changeGeneration(true) };
    S.metas.set(path, meta);
  } else if (meta.mtime !== r.mtime) {
    if (isDirty(meta)) {
      S.current = { path, binary: false, meta };
      editor.swapDoc(meta.doc);
      showConflictBanner();
    } else {
      replaceDocText(meta, r.content, r.mtime);
    }
  }
  S.current = { path, binary: false, meta };
  if (editor.getDoc() !== meta.doc) editor.swapDoc(meta.doc);
  editor.refresh();
  meta.generated = /^%\s*Generated by\s+(\S+)/.exec(r.content);
  if (meta.generated) {
    showBanner(`Generated by <b>${esc(meta.generated[1])}</b>. Edits here are overwritten the next time it runs.`, [], "info");
  }
  applyLintMarks();
  updateSaveState();
  if (line) gotoLine(line); else editor.focus();
}

function replaceDocText(meta, text, mtime) {
  const doc = meta.doc;
  const cursor = doc.getCursor();
  const scroll = doc === editor.getDoc() ? editor.getScrollInfo() : null;
  doc.setValue(text);
  doc.setCursor({ line: Math.min(cursor.line, doc.lastLine()), ch: cursor.ch });
  if (scroll) editor.scrollTo(scroll.left, scroll.top);
  meta.mtime = mtime;
  meta.cleanGen = doc.changeGeneration(true);
}

async function reloadFromDisk(drop = false) {
  const cur = S.current;
  if (!cur || cur.binary) return;
  const r = (await api("GET", "/api/file?" + q({ path: cur.path }))).data;
  if (!drop && isDirty(cur.meta)) return;
  replaceDocText(cur.meta, r.content, r.mtime);
  S.conflict = false; hideBanner(); updateSaveState(); applyLintMarks();
}

function showConflictBanner() {
  S.conflict = true;
  showBanner(`<b>${esc(S.current.path)}</b> changed on disk and you have unsaved edits.`, [
    ["Load disk version", () => reloadFromDisk(true)],
    ["Keep mine (overwrite)", async () => { S.conflict = false; hideBanner(); await save({ force: true }); }],
  ]);
}

function gotoLine(line, ch = 0) {
  const l = Math.max(0, Math.min(line - 1, editor.lastLine()));
  editor.focus();
  editor.setCursor({ line: l, ch });
  const y = editor.charCoords({ line: l, ch: 0 }, "local").top;
  editor.scrollTo(null, Math.max(0, y - editor.getScrollInfo().clientHeight / 3));
  editor.addLineClass(l, "background", "line-flash");
  setTimeout(() => editor.removeLineClass(l, "background", "line-flash"), 1300);
}

function crumbs(path) {
  const parts = path.split("/");
  return parts.map((p, i) => (i === parts.length - 1 ? `<b>${esc(p)}</b>` : esc(p))).join(" / ");
}

function showBanner(html, actions = [], kind = "") {
  const b = $("banner");
  b.className = "banner" + (kind ? " " + kind : "");
  b.innerHTML = `<span style="flex:1">${html}</span>`;
  for (const [label, fn] of actions) {
    const btn = document.createElement("button"); btn.textContent = label; btn.onclick = fn; b.appendChild(btn);
  }
  if (kind === "info") {
    const x = document.createElement("button"); x.textContent = "Dismiss"; x.onclick = hideBanner; b.appendChild(x);
  }
  b.hidden = false;
}
function hideBanner() { $("banner").hidden = true; }

// Watch the open file and the tree for changes made outside (scripts, other editors, agents).
setInterval(async () => {
  const cur = S.current;
  if (!cur || cur.binary || S.saving || document.hidden) return;
  try {
    const st = (await api("GET", "/api/stat?" + q({ path: cur.path }))).data;
    if (cur !== S.current) return;
    if (!st.exists) { showBanner(`<b>${esc(cur.path)}</b> was deleted on disk. Saving will recreate it.`); return; }
    if (st.mtime !== cur.meta.mtime && !S.saving) {
      if (isDirty(cur.meta)) { if (!S.conflict) showConflictBanner(); }
      else { await reloadFromDisk(); toast(`Reloaded ${cur.path.split("/").pop()} from disk`); }
    }
  } catch { /* server restarting */ }
}, 2000);

setInterval(() => { if (!document.hidden) loadTree(); }, 4000);

// ------------------------------------------------------------------------------------------
// File tree

const ICONS = {
  caret: '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6z"/></svg>',
  dir: '<svg viewBox="0 0 24 24"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8z"/></svg>',
  dirOpen: '<svg viewBox="0 0 24 24"><path d="M20 6h-8l-2-2H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2zm0 12H4V8h16z"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zm4 18H6V4h7v5h5z"/></svg>',
  img: '<svg viewBox="0 0 24 24"><path d="M21 19V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2zM8.5 13.5l2.5 3 3.5-4.5 4.5 6H5z"/></svg>',
};

function iconFor(name) {
  if (/\.(tex|sty|cls)$/i.test(name)) return ["tex", ICONS.file];
  if (/\.bib$/i.test(name)) return ["bib", ICONS.file];
  if (/\.(png|jpe?g|gif|svg|webp)$/i.test(name)) return ["img", ICONS.img];
  if (/\.pdf$/i.test(name)) return ["pdf", ICONS.file];
  if (/\.py$/i.test(name)) return ["py", ICONS.file];
  return ["", ICONS.file];
}

async function loadTree() {
  try {
    const t = (await api("GET", "/api/tree")).data;
    const sig = JSON.stringify(t, ["name", "path", "type", "children"]);
    if (sig === S.treeSig) return;
    S.tree = t; S.treeSig = sig;
    renderTree();
  } catch { /* server restarting */ }
}

function renderTree() {
  const host = $("file-tree");
  if (host.querySelector("input.rename")) return;  // don't wipe an inline edit
  const top = host.scrollTop;
  host.innerHTML = "";
  const walk = (nodes, depth) => {
    for (const n of nodes) {
      if (n.type === "file" && n.junk && !S.showJunk) continue;
      host.appendChild(treeRow(n, depth));
      if (n.type === "dir" && S.expanded.has(n.path)) walk(n.children, depth + 1);
    }
  };
  walk(S.tree, 0);
  host.scrollTop = top;
}

function treeRow(n, depth) {
  const row = document.createElement("div");
  row.className = "tree-row";
  row.dataset.path = n.path; row.dataset.type = n.type;
  row.style.paddingLeft = 8 + depth * 14 + "px";
  if (S.selected === n.path) row.classList.add("selected");
  if (n.junk) row.classList.add("junk");
  if (n.type === "file" && S.project && n.path === S.project.main) row.classList.add("main-file");
  if (n.type === "dir") {
    const open = S.expanded.has(n.path);
    if (open) row.classList.add("open");
    row.innerHTML = `<span class="caret">${ICONS.caret}</span><span class="tree-icon">${open ? ICONS.dirOpen : ICONS.dir}</span><span class="tree-name"></span>`;
  } else {
    const [cls, svg] = iconFor(n.name);
    row.innerHTML = `<span class="caret"></span><span class="tree-icon ${cls}">${svg}</span><span class="tree-name"></span>`;
  }
  row.querySelector(".tree-name").textContent = n.name;
  row.title = n.path;
  row.onclick = () => {
    if (n.type === "dir") {
      S.expanded.has(n.path) ? S.expanded.delete(n.path) : S.expanded.add(n.path);
      saveExpanded(); S.selected = n.path; renderTree();
    } else {
      openFile(n.path);
    }
  };
  row.oncontextmenu = (e) => { e.preventDefault(); S.selected = n.path; renderTree(); showCtx(e, n); };
  return row;
}

function expandTo(path) {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) S.expanded.add(parts.slice(0, i).join("/"));
  saveExpanded();
}
function saveExpanded() { if (S.project) store.set("expanded:" + S.project.root, [...S.expanded]); }
function scrollTreeTo(path) {
  const row = $("file-tree").querySelector(`.tree-row[data-path="${CSS.escape(path)}"]`);
  if (row) row.scrollIntoView({ block: "nearest" });
}
function findNode(path, nodes = S.tree) {
  for (const n of nodes) {
    if (n.path === path) return n;
    if (n.type === "dir") { const f = findNode(path, n.children); if (f) return f; }
  }
  return null;
}
function targetDir() {
  if (!S.selected) return "";
  const n = findNode(S.selected);
  if (n && n.type === "dir") return n.path;
  return S.selected.includes("/") ? S.selected.slice(0, S.selected.lastIndexOf("/")) : "";
}

// Inline input row in the tree, used for new file / folder and rename.
function inlineInput({ afterRow, depth, value, onDone, replaceRow }) {
  const row = document.createElement("div");
  row.className = "tree-row renaming";
  row.style.paddingLeft = 8 + depth * 14 + "px";
  row.innerHTML = `<span class="caret"></span>`;
  const input = document.createElement("input");
  input.className = "rename"; input.value = value; input.spellcheck = false;
  row.appendChild(input);
  if (replaceRow) replaceRow.replaceWith(row);
  else if (afterRow) afterRow.after(row);
  else $("file-tree").prepend(row);
  input.focus();
  const dot = value.lastIndexOf(".");
  input.setSelectionRange(0, dot > 0 ? dot : value.length);
  let done = false;
  const finish = async (ok) => {
    if (done) return; done = true;
    const v = input.value.trim();
    row.remove();
    if (ok && v && v !== value) await onDone(v);
    renderTree();
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    if (e.key === "Escape") { e.preventDefault(); finish(false); }
  };
  input.onblur = () => finish(true);
}

function newEntry(type) {
  const dir = targetDir();
  if (dir) { S.expanded.add(dir); saveExpanded(); renderTree(); }
  const dirRow = dir ? $("file-tree").querySelector(`.tree-row[data-path="${CSS.escape(dir)}"]`) : null;
  const depth = dir ? dir.split("/").length : 0;
  inlineInput({
    afterRow: dirRow, depth, value: type === "dir" ? "new-folder" : "untitled.tex",
    onDone: async (name) => {
      const path = (dir ? dir + "/" : "") + name;
      try {
        await api("POST", "/api/new", { path, type });
        S.treeSig = ""; await loadTree();
        if (type === "dir") { S.expanded.add(path); saveExpanded(); S.selected = path; renderTree(); }
        else openFile(path);
      } catch (e) { toast(e.message, true); }
    },
  });
}

function renameSelected() {
  const path = S.selected;
  if (!path) return toast("Select a file or folder first");
  const row = $("file-tree").querySelector(`.tree-row[data-path="${CSS.escape(path)}"]`);
  const name = path.split("/").pop();
  const dir = path.slice(0, path.length - name.length);
  inlineInput({
    replaceRow: row, depth: path.split("/").length - 1, value: name,
    onDone: async (newName) => {
      const to = dir + newName;
      try {
        await save();
        await api("POST", "/api/rename", { from: path, to });
        // carry open documents over to their new paths
        for (const [p, meta] of [...S.metas]) {
          if (p === path || p.startsWith(path + "/")) { S.metas.delete(p); S.metas.set(to + p.slice(path.length), meta); }
        }
        S.selected = to; S.treeSig = ""; await loadTree();
        if (S.current && (S.current.path === path || S.current.path.startsWith(path + "/"))) {
          openFile(to + S.current.path.slice(path.length));
        }
      } catch (e) { toast(e.message, true); }
    },
  });
}

async function deleteSelected() {
  const path = S.selected;
  if (!path) return toast("Select a file or folder first");
  const n = findNode(path);
  if (!confirm(`Move ${n && n.type === "dir" ? "folder" : "file"} "${path}" to the trash?`)) return;
  try {
    const r = (await api("POST", "/api/delete", { path })).data;
    for (const p of [...S.metas.keys()]) if (p === path || p.startsWith(path + "/")) S.metas.delete(p);
    if (S.current && (S.current.path === path || S.current.path.startsWith(path + "/"))) {
      S.current = null; editor.swapDoc(CodeMirror.Doc("", null)); $("breadcrumb").innerHTML = ""; updateSaveState();
    }
    S.selected = null; S.treeSig = ""; await loadTree();
    toast(`Moved to ${r.trash}`);
  } catch (e) { toast(e.message, true); }
}

function showCtx(e, n) {
  const m = $("ctx-menu");
  m.innerHTML = "";
  const items = [];
  if (n.type === "file") items.push(["Open", () => openFile(n.path)]);
  items.push(["New file", () => newEntry("file")], ["New folder", () => newEntry("dir")],
    ["Rename", renameSelected], ["Copy path", () => navigator.clipboard.writeText(n.path).then(() => toast("Copied"))]);
  if (n.type === "file") items.push(["Download", () => { const a = document.createElement("a"); a.href = "/raw?" + q({ path: n.path }); a.download = n.name; a.click(); }]);
  items.push(["Delete", deleteSelected, "danger"]);
  for (const [label, fn, cls] of items) {
    const b = document.createElement("button"); b.textContent = label; if (cls) b.className = cls;
    b.onclick = () => { m.hidden = true; fn(); };
    m.appendChild(b);
  }
  m.hidden = false;
  const { innerWidth: W, innerHeight: H } = window;
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(e.clientX, W - r.width - 4) + "px";
  m.style.top = Math.min(e.clientY, H - r.height - 4) + "px";
}
document.addEventListener("click", (e) => {
  if (!$("ctx-menu").contains(e.target)) $("ctx-menu").hidden = true;
  if (!$("compile-menu").contains(e.target) && !$("btn-compile-menu").contains(e.target)) $("compile-menu").hidden = true;
});

$("btn-new-file").onclick = () => newEntry("file");
$("btn-new-dir").onclick = () => newEntry("dir");
$("btn-rename").onclick = renameSelected;
$("btn-delete").onclick = deleteSelected;
$("btn-junk").onclick = () => {
  S.showJunk = !S.showJunk; store.set("showJunk", S.showJunk);
  $("btn-junk").classList.toggle("active", S.showJunk); renderTree();
};
$("file-tree").addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT") return;
  if (e.key === "F2") { e.preventDefault(); renameSelected(); }
  if (e.key === "Delete") { e.preventDefault(); deleteSelected(); }
});

// ------------------------------------------------------------------------------------------
// Compile

async function compile() {
  if (S.compiling) return;
  if (S.current && !S.current.binary && isDirty()) await save();
  else if (S.saving) await S.saving;
  S.compiling = true;
  $("pdf-pane").classList.add("compiling");
  $("compile-label").textContent = "Compiling…";
  try {
    const r = (await api("POST", "/api/compile")).data;
    if (r.status === "busy") { toast("A compile is already running"); return; }
    if (r.status === "error") { toast(r.message, true); return; }
    applyCompile(r);
  } catch (e) {
    toast("Compile failed: " + e.message, true);
  } finally {
    S.compiling = false;
    $("pdf-pane").classList.remove("compiling");
    $("compile-label").textContent = "Recompile";
  }
}

function applyCompile(r, { initial = false } = {}) {
  S.last = r; S.entries = r.entries || [];
  const errors = S.entries.filter((e) => e.level === "error").length;
  const warnings = S.entries.filter((e) => e.level === "warning").length;
  const badge = $("logs-badge");
  if (errors || warnings) {
    badge.hidden = false; badge.textContent = errors || warnings; badge.className = "badge" + (errors ? "" : " warn");
    badge.title = `${errors} errors, ${warnings} warnings`;
  } else badge.hidden = true;
  $("compile-time").textContent = r.seconds != null ? `${r.seconds}s` : "";
  applyLintMarks();
  renderLogs();
  if (r.pdf) {
    $("btn-download").href = r.pdf.split("?")[0]; $("btn-download").classList.remove("disabled");
    loadPdf(r.pdf);
  } else if (!initial) {
    showLogs(true);
  }
  if (!initial && r.status === "stopped") toast("Compilation stopped");
}

function applyLintMarks() {
  editor.clearGutter("lint-gutter");
  if (!S.current || S.current.binary) return;
  const rank = { error: 0, warning: 1, typesetting: 2 };
  const byLine = new Map();
  for (const e of S.entries) {
    if (e.file !== S.current.path || !e.line) continue;
    const prev = byLine.get(e.line);
    if (!prev || rank[e.level] < rank[prev.level]) byLine.set(e.line, { level: e.level, msgs: [e.message, ...(prev ? prev.msgs : [])] });
    else prev.msgs.push(e.message);
  }
  for (const [line, v] of byLine) {
    if (line - 1 > editor.lastLine()) continue;
    const el = document.createElement("div");
    el.className = "lint-mark " + v.level; el.title = v.msgs.join("\n");
    editor.setGutterMarker(line - 1, "lint-gutter", el);
  }
}

function renderLogs() {
  const r = S.last, host = $("logs");
  if (!r) { host.innerHTML = "<h3>No compile yet</h3>"; return; }
  const errors = S.entries.filter((e) => e.level === "error");
  const warnings = S.entries.filter((e) => e.level === "warning");
  const boxes = S.entries.filter((e) => e.level === "typesetting");
  const status = { success: "Compiled", partial: "Compiled with errors", failure: "No PDF produced", stopped: "Stopped" }[r.status] || r.status;
  let html = `<h3>${esc(status)}${r.seconds != null ? ` · ${r.seconds}s` : ""} · ${errors.length} errors · ${warnings.length} warnings · ${boxes.length} bad boxes</h3>`;
  if (!S.entries.length) html += `<p class="ok">No errors or warnings.</p>`;
  html += S.entries.map((e, i) => `
    <div class="log-entry ${e.level}" data-i="${i}">
      <div class="log-head">
        <span class="log-level">${e.level === "typesetting" ? "badbox" : e.level}</span>
        <span class="log-msg">${esc(e.message)}</span>
        ${e.file ? `<span class="log-loc">${esc(e.file)}${e.line ? ":" + e.line : ""}</span>` : e.source ? `<span class="log-loc">${esc(e.source)}</span>` : ""}
      </div>
      ${e.context ? `<pre class="log-ctx">${esc(e.context)}</pre>` : ""}
    </div>`).join("");
  html += `<details><summary>Raw log</summary><pre class="raw">${esc(r.log || "(empty)")}</pre></details>`;
  html += `<details><summary>latexmk output</summary><pre class="raw">${esc(r.stdout || "")}</pre></details>`;
  host.innerHTML = html;
  host.querySelectorAll(".log-entry").forEach((el) => {
    el.querySelector(".log-head").onclick = () => {
      const e = S.entries[+el.dataset.i];
      if (e.file && findNode(e.file)) openFile(e.file, e.line);
    };
  });
}

function showLogs(on) {
  $("logs").hidden = !on;
  $("btn-logs").classList.toggle("active", on);
}

$("btn-compile").onclick = () => compile();
$("btn-compile-menu").onclick = (e) => { e.stopPropagation(); $("compile-menu").hidden = !$("compile-menu").hidden; };
document.querySelectorAll('input[name="auto"]').forEach((r) => {
  r.onchange = () => { S.autoCompile = r.value === "on"; store.set("autoCompile", S.autoCompile); };
});
$("btn-stop").onclick = async () => { $("compile-menu").hidden = true; await api("POST", "/api/stop"); };
$("btn-logs").onclick = () => showLogs($("logs").hidden);

// ------------------------------------------------------------------------------------------
// PDF viewer (PDF.js, pages rendered as they scroll into view)

pdfjsLib.GlobalWorkerOptions.workerSrc = "/static/vendor/pdfjs/pdf.worker.min.js";
const viewer = $("pdf-viewer");
const PAD_TOP = 14, GAP = 12;

async function loadPdf(url) {
  const P = S.pdf;
  let doc;
  try { doc = await pdfjsLib.getDocument({ url, isEvalSupported: false }).promise; }
  catch (e) { toast("Can't load the PDF: " + e.message, true); return; }
  const sizes = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const vp = (await doc.getPage(i)).getViewport({ scale: 1 });
    sizes.push({ w: vp.width, h: vp.height });
  }
  const anchor = P.doc ? scrollAnchor() : null;
  const old = P.doc;
  P.doc = doc; P.url = url; P.sizes = sizes;
  await layoutPdf(anchor);
  if (old) old.destroy();
}

function computeScale() {
  const P = S.pdf;
  if (!P.sizes.length) return 1;
  const maxW = Math.max(...P.sizes.map((s) => s.w));
  const fitW = (viewer.clientWidth - 40) / maxW;
  if (P.zoom === "fit-width") return Math.max(0.2, fitW);
  if (P.zoom === "fit-page") {
    const maxH = Math.max(...P.sizes.map((s) => s.h));
    return Math.max(0.2, Math.min(fitW, (viewer.clientHeight - PAD_TOP - GAP) / maxH));
  }
  return parseFloat(P.zoom);
}

function pageTops(scale) {
  const tops = []; let y = PAD_TOP;
  for (const s of S.pdf.sizes) { tops.push(y); y += Math.round(s.h * scale) + GAP; }
  return tops;
}

function scrollAnchor() {
  const P = S.pdf; if (!P.sizes.length) return null;
  const tops = pageTops(P.scale), y = viewer.scrollTop;
  let i = 0; while (i + 1 < tops.length && tops[i + 1] <= y) i++;
  const h = P.sizes[i].h * P.scale;
  return { page: i, frac: (y - tops[i]) / h, left: viewer.scrollLeft / Math.max(1, viewer.scrollWidth) };
}

async function layoutPdf(anchor) {
  const P = S.pdf; if (!P.doc) return;
  const token = ++P.renderToken;
  const scale = computeScale();
  P.scale = scale;
  const wrap = document.createElement("div");
  wrap.className = "pdf-pages";
  const pages = P.sizes.map((s, i) => {
    const div = document.createElement("div");
    div.className = "pdf-page"; div.dataset.page = i + 1;
    div.style.width = Math.round(s.w * scale) + "px"; div.style.height = Math.round(s.h * scale) + "px";
    div.ondblclick = (e) => syncFromPdf(e, i + 1, div);
    wrap.appendChild(div);
    return { div, rendered: false };
  });
  // Render the pages that will be on screen before swapping, so a recompile doesn't flash.
  const tops = pageTops(scale);
  const targetTop = anchor ? tops[anchor.page] + anchor.frac * P.sizes[anchor.page].h * scale : 0;
  const visible = [];
  for (let i = 0; i < pages.length; i++) {
    const top = tops[i], bottom = top + P.sizes[i].h * scale;
    if (bottom >= targetTop - 50 && top <= targetTop + viewer.clientHeight + 50) visible.push(i);
  }
  await Promise.all(visible.map((i) => renderPage(pages[i], i, scale, token)));
  if (token !== P.renderToken) return;
  if (P.observer) P.observer.disconnect();
  viewer.innerHTML = "";
  viewer.appendChild(wrap);
  viewer.scrollTop = targetTop;
  if (anchor) viewer.scrollLeft = anchor.left * viewer.scrollWidth;
  P.pages = pages;
  P.observer = new IntersectionObserver((ents) => {
    for (const en of ents) {
      if (!en.isIntersecting) continue;
      const i = +en.target.dataset.page - 1;
      if (!pages[i].rendered) renderPage(pages[i], i, scale, token);
    }
  }, { root: viewer, rootMargin: "800px 0px" });
  pages.forEach((p) => P.observer.observe(p.div));
  updateZoomSelect();
  updatePageNav();
}

async function renderPage(p, i, scale, token) {
  if (p.rendered) return;
  p.rendered = true;
  const P = S.pdf;
  const page = await P.doc.getPage(i + 1);
  if (token !== P.renderToken) return;
  const dpr = window.devicePixelRatio || 1;
  const vp = page.getViewport({ scale: scale * dpr });
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height);
  try { await page.render({ canvasContext: canvas.getContext("2d"), viewport: vp }).promise; }
  catch { p.rendered = false; return; }
  if (token !== P.renderToken) return;
  p.div.querySelector("canvas")?.remove();
  p.div.prepend(canvas);
}

function updateZoomSelect() {
  const sel = $("zoom"), P = S.pdf;
  if ([...sel.options].some((o) => o.value === P.zoom)) sel.value = P.zoom;
  sel.title = `Zoom: ${Math.round(P.scale * 100)}%`;
}

function setZoom(z) {
  S.pdf.zoom = String(z); store.set("zoom", S.pdf.zoom);
  layoutPdf(scrollAnchor());
}
$("zoom").onchange = (e) => setZoom(e.target.value);
const STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4];
$("btn-zoom-in").onclick = () => setZoom(STEPS.find((s) => s > S.pdf.scale + 0.01) || 4);
$("btn-zoom-out").onclick = () => setZoom([...STEPS].reverse().find((s) => s < S.pdf.scale - 0.01) || 0.25);
viewer.addEventListener("wheel", (e) => {
  if (!e.ctrlKey) return;
  e.preventDefault();
  setZoom(Math.min(4, Math.max(0.25, +(S.pdf.scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1)).toFixed(3))));
}, { passive: false });

// Page box: shows the page at the top of the view; type a number and Enter to jump.
function currentPage() {
  const a = scrollAnchor();
  if (!a) return 1;
  // Count the next page once most of the current one has scrolled past.
  return Math.min(S.pdf.sizes.length, a.page + (a.frac > 0.5 ? 2 : 1));
}
function updatePageNav() {
  const P = S.pdf, nav = $("page-nav");
  nav.hidden = !P.sizes.length;
  if (!P.sizes.length) return;
  $("page-count").textContent = "/ " + P.sizes.length;
  if (document.activeElement !== $("page-input")) $("page-input").value = currentPage();
}
function goToPage(n) {
  const P = S.pdf;
  if (!P.sizes.length) return;
  n = Math.max(1, Math.min(P.sizes.length, n));
  viewer.scrollTo({ top: pageTops(P.scale)[n - 1] - 6 });
  $("page-input").value = n;
}
let pageRaf = 0;
viewer.addEventListener("scroll", () => {
  if (pageRaf) return;
  pageRaf = requestAnimationFrame(() => { pageRaf = 0; updatePageNav(); });
});
$("page-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); goToPage(parseInt(e.target.value, 10) || 1); viewer.focus(); }
  if (e.key === "Escape") { e.target.value = currentPage(); viewer.focus(); }
});
$("page-input").addEventListener("focus", (e) => e.target.select());
$("page-input").addEventListener("blur", updatePageNav);
$("btn-page-prev").onclick = () => goToPage(currentPage() - 1);
$("btn-page-next").onclick = () => goToPage(currentPage() + 1);
// Click the PDF and the keyboard scrolls it: arrows, PageUp/PageDown, Space, Home/End (native).
viewer.addEventListener("mousedown", () => viewer.focus({ preventScroll: true }));

$("btn-pdf-dark").onclick = () => {
  S.pdf.dark = !S.pdf.dark; store.set("pdfDark", S.pdf.dark);
  viewer.classList.toggle("pdf-dark", S.pdf.dark); $("btn-pdf-dark").classList.toggle("active", S.pdf.dark);
};

let resizeTimer;
new ResizeObserver(() => {
  if (!S.pdf.doc || !S.pdf.zoom.startsWith("fit")) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (Math.abs(computeScale() - S.pdf.scale) > 0.005) layoutPdf(scrollAnchor());
  }, 120);
}).observe(viewer);

// ------------------------------------------------------------------------------------------
// SyncTeX

async function syncFromPdf(e, page, div) {
  const rect = div.getBoundingClientRect();
  const x = (e.clientX - rect.left) / S.pdf.scale, y = (e.clientY - rect.top) / S.pdf.scale;
  try {
    const r = (await api("GET", "/api/synctex/edit?" + q({ page, x: x.toFixed(2), y: y.toFixed(2) }))).data;
    if (!r.file) return toast("No source location here");
    if (!findNode(r.file)) return toast(`Source is outside the project: ${r.file}`);
    if ($("layout").classList.contains("l-pdf")) setLayout("split");
    openFile(r.file, r.line);
  } catch (err) { toast(err.message, true); }
}

async function syncToPdf() {
  if (!S.current || S.current.binary) return;
  if (!S.pdf.doc) return toast("Compile first");
  const line = editor.getCursor().line + 1;
  try {
    const r = (await api("GET", "/api/synctex/view?" + q({ file: S.current.path, line }))).data;
    if (!r.page) return toast("No PDF location for this line");
    if ($("layout").classList.contains("l-editor")) setLayout("split");
    showLogs(false);
    const P = S.pdf, p = P.pages[r.page - 1];
    if (!p) return;
    const top = pageTops(P.scale)[r.page - 1];
    const y = (r.v - Math.max(r.height, 10)) * P.scale;
    viewer.scrollTo({ top: Math.max(0, top + y - viewer.clientHeight / 3), behavior: "smooth" });
    const mark = document.createElement("div");
    mark.className = "sync-marker"; mark.style.top = y - 4 + "px"; mark.style.height = Math.max(r.height, 10) * P.scale + 10 + "px";
    p.div.appendChild(mark);
    setTimeout(() => mark.remove(), 2400);
  } catch (err) { toast(err.message, true); }
}
$("btn-sync-pdf").onclick = syncToPdf;

// ------------------------------------------------------------------------------------------
// Layout: splitters and editor/split/pdf modes

function setLayout(mode) {
  const L = $("layout");
  L.classList.remove("l-editor", "l-pdf");
  if (mode !== "split") L.classList.add("l-" + mode);
  document.querySelectorAll("[data-layout]").forEach((b) => b.classList.toggle("active", b.dataset.layout === mode));
  store.set("layout", mode);
  editor.refresh();
}
document.querySelectorAll("[data-layout]").forEach((b) => (b.onclick = () => setLayout(b.dataset.layout)));

function applySizes() {
  const sb = store.get("sidebarW", 240), ratio = store.get("editorRatio", 0.5);
  $("sidebar").style.width = sb + "px";
  $("editor-pane").style.flex = `${ratio} 1 0`;
  $("pdf-pane").style.flex = `${1 - ratio} 1 0`;
}

document.querySelectorAll(".splitter").forEach((sp) => {
  sp.addEventListener("mousedown", (e) => {
    e.preventDefault();
    sp.classList.add("dragging"); document.body.classList.add("dragging");
    const which = sp.dataset.split;
    const move = (ev) => {
      if (which === "sidebar") {
        const w = Math.max(140, Math.min(560, ev.clientX));
        $("sidebar").style.width = w + "px"; store.set("sidebarW", w);
      } else {
        const ed = $("editor-pane").getBoundingClientRect(), pdf = $("pdf-pane").getBoundingClientRect();
        const total = ed.width + pdf.width;
        const ratio = Math.max(0.15, Math.min(0.85, (ev.clientX - ed.left) / total));
        $("editor-pane").style.flex = `${ratio} 1 0`; $("pdf-pane").style.flex = `${1 - ratio} 1 0`;
        store.set("editorRatio", ratio);
      }
      editor.refresh();
    };
    const up = () => {
      sp.classList.remove("dragging"); document.body.classList.remove("dragging");
      window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move); window.addEventListener("mouseup", up);
  });
});

// ------------------------------------------------------------------------------------------
// Global keys and start-up

window.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === "s") { e.preventDefault(); saveAndCompile(); }
  else if (mod && e.key === "Enter") { e.preventDefault(); compile(); }
});

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function fmtSize(n) { return n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB"; }

(async function init() {
  S.project = (await api("GET", "/api/project")).data;
  document.title = `${S.project.name} · Lowerleaf`;
  $("project-title").textContent = S.project.name;
  S.expanded = new Set(store.get("expanded:" + S.project.root, []));
  S.showJunk = store.get("showJunk", false); $("btn-junk").classList.toggle("active", S.showJunk);
  S.autoCompile = store.get("autoCompile", false);
  document.querySelector(`input[name="auto"][value="${S.autoCompile ? "on" : "off"}"]`).checked = true;
  S.pdf.zoom = store.get("zoom", "fit-width");
  S.pdf.dark = store.get("pdfDark", false);
  viewer.classList.toggle("pdf-dark", S.pdf.dark); $("btn-pdf-dark").classList.toggle("active", S.pdf.dark);
  $("btn-download").classList.add("disabled");
  if (!S.project.texbin) toast("No TeX found: install TeX Live or put latexmk on PATH", true);
  applySizes();
  setLayout(store.get("layout", "split"));
  await loadTree();
  const last = store.get("open:" + S.project.root, null);
  await openFile(last && findNode(last) ? last : S.project.main);
  if (S.project.last) applyCompile(S.project.last, { initial: true });
  else compile();
})();
