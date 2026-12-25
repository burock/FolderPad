import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import * as ed from "./editor";
import type { EditorState } from "@codemirror/state";
import { icon } from "./icons";
import * as grid from "./grid";
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getVersion } from "@tauri-apps/api/app";
import * as beautify from "./beautify";
import * as md from "./markdown";
import * as viewer from "./viewer";
import * as hex from "./hex";
import "./styles.css";

type Entry = { name: string; path: string; is_dir: boolean; size: number };
type Info = { size: number; binary: boolean; encoding: string };
type SavedConn = { id: string; name: string; host: string; port: number; user: string; key: string; path: string };
type Status = "connected" | "connecting" | "error";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", html = "") => { const e = document.createElement(tag); if (cls) e.className = cls; if (html) e.innerHTML = html; return e; };
const isMac = /Mac/i.test(navigator.platform);
document.documentElement.dataset.os = isMac ? "mac" : /Win/i.test(navigator.platform) ? "win" : "linux";
/** Show shortcuts the way the platform writes them: ⇧⌘F on macOS, Ctrl+Shift+F elsewhere. */
const key = (s: string) => (isMac ? s : s.replace("⇧⌘", "Ctrl+Shift+").replace("⌘", "Ctrl+"));
const content = $("content");
const TEXT_LIMIT = 10 * 1024 * 1024;
const fmtSize = (n: number) => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : n < 1073741824 ? (n / 1048576).toFixed(1) + " MB" : (n / 1073741824).toFixed(2) + " GB";

// ======================= connections =======================
const saved: SavedConn[] = JSON.parse(localStorage.getItem("conns") || "[]");
saved.forEach(c => { c.id ||= crypto.randomUUID(); delete (c as any).password; });
const persist = () => localStorage.setItem("conns", JSON.stringify(saved));
const live = new Map<string, string>();          // saved conn id -> backend connection id
const inflight = new Map<string, Promise<string>>();
const status = new Map<string, Status>();
let homePath = "";
const isWin = () => /^[A-Za-z]:|\\/.test(homePath);
const sepOf = (p: string) => (p.includes("\\") && !p.includes("/") ? "\\" : "/");

// The inside of an archive is a connection too, read-only, whose key says where the archive file is.
const ARC = "archive\0";
const isArc = (key: string) => key.startsWith(ARC);
const arcKey = (conn: string, path: string) => `${ARC}${conn}\0${path}`;
/** The archive file behind an archive's key. Its `conn` can be an archive again. */
function arcFile(key: string) { const i = key.lastIndexOf("\0"); return { conn: key.slice(ARC.length, i), path: key.slice(i + 1) }; }
/** The file on disk or on a server that holds this one: the outermost archive, or the file itself. */
function outermost(conn: string, path: string) { while (isArc(conn)) ({ conn, path } = arcFile(conn)); return { conn, path }; }
const arcParent = new Map<string, string>();   // archive key -> backend id its file was opened with
async function ensureArchive(key: string): Promise<string> {
  const f = arcFile(key), parent = await ensureConn(f.conn), have = live.get(key);
  if (have && arcParent.get(key) === parent) return have;
  if (have) invoke("disconnect", { id: have });
  const id = await invoke<string>("open_archive", { id: parent, path: f.path });
  live.set(key, id); arcParent.set(key, parent);
  return id;
}
/** Forgets archives that no tab shows any more, nor a file from inside them. */
function dropArchives() {
  const used = new Set(tabs.flatMap(t => [t.conn, arcKey(t.conn, t.path)]));
  for (const [key, id] of live) if (isArc(key) && !used.has(key)) { live.delete(key); arcParent.delete(key); invoke("disconnect", { id }); }
}

function ensureConn(key: string): Promise<string> {
  if (key === "local") return Promise.resolve("local");
  if (isArc(key)) {
    let p = inflight.get(key);
    if (!p) inflight.set(key, p = ensureArchive(key).finally(() => inflight.delete(key)));
    return p;
  }
  const have = live.get(key); if (have) return Promise.resolve(have);
  let p = inflight.get(key); if (p) return p;
  const c = saved.find(s => s.id === key);
  if (!c) return Promise.reject("This connection was removed");
  status.set(key, "connecting"); renderRail();
  p = connectWithPrompts(c)
    .then(id => { live.set(key, id); status.set(key, "connected"); return id; })
    .catch(e => { status.set(key, "error"); throw e; })
    .finally(() => { inflight.delete(key); renderRail(); updateStatusBar(); });
  inflight.set(key, p);
  return p;
}
const connLabel = (key: string): string => { if (isArc(key)) return baseName(arcFile(key).path); const c = saved.find(s => s.id === key); return key === "local" ? "This computer" : c ? c.name || `${c.user}@${c.host}` : key; };

// ---- themed prompts ----
const askDlg = $<HTMLDialogElement>("ask-dialog");
let askRemember = false;
/** What `ask` resolves to when its optional third button is pressed. */
const ALT = "\u0000alt";
/** Resolves to the input's value (or "ok"), ALT for the optional third button, or null for Cancel. */
function ask(title: string, msg: string, opts: { secret?: boolean; input?: boolean; remember?: boolean; value?: string; ok?: string; alt?: string; cancel?: string; noCancel?: boolean } = {}): Promise<string | null> {
  $("ask-title").textContent = title; $("ask-msg").textContent = msg;
  $("ask-ok").textContent = opts.ok ?? "OK"; $("ask-cancel").textContent = opts.cancel ?? "Cancel"; $("ask-cancel").hidden = !!opts.noCancel;
  const alt = $("ask-alt"); alt.hidden = !opts.alt; alt.textContent = opts.alt ?? "";
  const inp = $<HTMLInputElement>("ask-input"); inp.hidden = !opts.input; inp.value = opts.value ?? ""; inp.type = opts.secret ? "password" : "text";
  const rem = $<HTMLInputElement>("ask-remember"); $("ask-remember-row").hidden = !opts.remember; rem.checked = !!opts.remember;
  return new Promise(res => {
    let result: string | null = null;
    $("ask-ok").onclick = () => { result = opts.input ? inp.value : "ok"; askRemember = rem.checked; };
    $("ask-cancel").onclick = () => askDlg.close();
    alt.onclick = () => { result = ALT; askDlg.close(); };
    askDlg.onclose = () => res(result);
    askDlg.showModal(); if (opts.input) inp.focus();
  });
}
const secretGet = (account: string) => invoke<string | null>("secret_get", { account });
const secretSet = (account: string, secret: string) => invoke("secret_set", { account, secret });
const secretDel = (account: string) => invoke("secret_delete", { account });

async function connectWithPrompts(c: SavedConn): Promise<string> {
  const pwAcct = `${c.id}:password`, ppAcct = `${c.id}:passphrase`;
  let password: string | null = null, passphrase: string | null = null, trust: string | null = null;
  let store = false;
  if (c.key) passphrase = await secretGet(ppAcct);
  else {
    password = await secretGet(pwAcct);
    if (password === null) {
      password = await ask("Password", `${c.user}@${c.host}`, { input: true, secret: true, remember: true });
      if (password === null) throw "Cancelled";
      store = askRemember;
    }
  }
  for (;;) {
    try {
      const id = await invoke<string>("connect_sftp", { host: c.host, port: c.port, user: c.user, password, keyPath: c.key || null, passphrase, trust });
      if (store && password !== null) await secretSet(pwAcct, password);
      if (store && passphrase !== null) await secretSet(ppAcct, passphrase);
      return id;
    } catch (e) {
      const s = String(e);
      if (s.startsWith("HOSTKEY_UNKNOWN:")) {
        const fp = s.split(":")[1];
        const ok = await ask("Unknown host", `The authenticity of ${c.host} can't be established.\nSHA-256 fingerprint:\n${fp}\nTrust this host?`);
        if (ok === null) throw "Host not trusted";
        trust = fp; continue;
      }
      if (s.startsWith("password auth")) {
        await secretDel(pwAcct);
        const pw = await ask("Password rejected", `${c.user}@${c.host} — enter the password again`, { input: true, secret: true, remember: true });
        if (pw === null) throw s;
        password = pw; store = askRemember; continue;
      }
      if (s.startsWith("key auth")) {
        if (passphrase !== null) await secretDel(ppAcct);
        const pp = await ask("Key passphrase", `${c.key}${passphrase !== null ? "\n(the saved passphrase didn't work)" : ""}`, { input: true, secret: true, remember: true });
        if (pp === null) throw s;
        passphrase = pp; store = askRemember; continue;
      }
      throw e;
    }
  }
}
const homeOf = (id: string) => invoke<string>("home_dir", { id });

// ======================= favorites =======================
type Fav = { conn: string; path: string; name: string; is_dir: boolean };
let favs: Fav[] = JSON.parse(localStorage.getItem("favs") || "[]");
const isFav = (conn: string, path: string) => favs.some(f => f.conn === conn && f.path === path);
const starRefreshers = new Set<() => void>();
function toggleFav(f: Fav) {
  const i = favs.findIndex(x => x.conn === f.conn && x.path === f.path);
  if (i >= 0) favs.splice(i, 1); else favs.push(f);
  localStorage.setItem("favs", JSON.stringify(favs));
  if (rail === "fav") buildView("fav"); // rebuild the pinned list
  for (const r of starRefreshers) r();
}
function addStar(row: HTMLElement, f: Fav) {
  const s = el("button", "star", icon("star", 13, 1.8));
  const refresh = () => { if (!s.isConnected) { starRefreshers.delete(refresh); return; } const on = isFav(f.conn, f.path); s.classList.toggle("on", on); s.title = on ? "Remove from Favorites" : "Add to Favorites"; };
  s.onclick = ev => { ev.stopPropagation(); toggleFav(f); };
  row.append(s); starRefreshers.add(refresh); queueMicrotask(refresh);
}

// ======================= recent files =======================
type Recent = { conn: string; path: string; name: string };
let recents: Recent[] = JSON.parse(localStorage.getItem("recent") || "[]");
const saveRecents = () => localStorage.setItem("recent", JSON.stringify(recents));
function addRecent(conn: string, path: string, name: string) {
  if (isArc(conn)) return;   // the archive itself is in the list
  recents = [{ conn, path, name }, ...recents.filter(r => !(r.conn === conn && r.path === path))].slice(0, 30);
  saveRecents();
  // Rebuild lazily so the list doesn't reshuffle under the cursor while it is open.
  if (rail !== "recent") { views.get("recent")?.remove(); views.delete("recent"); }
}
/** Rail entries that list items from several places instead of one folder tree. */
const isVirtual = (k: string) => k === "fav" || k === "recent";

// ======================= collapse / pin the folders pane =======================
// Pinned (default): the pane sits beside the editor and can be collapsed (⌘B, the button, or clicking the
// active rail icon). Unpinned: it auto-hides and slides out over the editor while the pointer is on the rail.
const sideEl = $("sidebar"), railEl = $("rail");
let sidePinned = localStorage.getItem("sidePinned") !== "0";
let sideCollapsed = localStorage.getItem("sideCollapsed") === "1";
let peekTimer: number | undefined;

function applySide() {
  const b = document.body.classList;
  b.toggle("autohide", !sidePinned);
  b.toggle("side-collapsed", sidePinned && sideCollapsed);
  if (sidePinned) b.remove("peek");
  const pin = $("pin-btn");
  pin.classList.toggle("off", !sidePinned);
  pin.title = sidePinned ? "Unpin: auto-hide the folders pane and show it on hover" : "Pin the folders pane open";
  $("collapse-btn").hidden = !sidePinned;
  $("show-side").hidden = !(sidePinned && sideCollapsed);
  localStorage.setItem("sidePinned", sidePinned ? "1" : "0");
  localStorage.setItem("sideCollapsed", sideCollapsed ? "1" : "0");
}
function setPinned(on: boolean) {
  sidePinned = on; sideCollapsed = false;
  applySide(); syncMenu();
  if (!on) { peek(true); schedulePeekClose(); }   // stay out while the pointer is still on it
}
function setCollapsed(on: boolean) { sideCollapsed = on; applySide(); }
function peek(on: boolean) { clearTimeout(peekTimer); document.body.classList.toggle("peek", on && !sidePinned); }
const peeking = () => document.body.classList.contains("peek");
/** ⌘B: collapse/expand when pinned, slide in/out when auto-hiding. */
function toggleSidebar() { if (sidePinned) setCollapsed(!sideCollapsed); else peek(!peeking()); }
/** Bring the pane into view for an action that needs it (Find in files, path bar, Reveal). */
function showSidebar() { if (sidePinned) { if (sideCollapsed) setCollapsed(false); } else peek(true); }
/** Something still needs the auto-hidden pane: the pointer, focus, a menu or dialog, a drag. */
const holdsPeek = () => sideEl.matches(":hover") || railEl.matches(":hover") || !!sideEl.querySelector("input:focus")
  || !$("ctx").hidden || !!document.querySelector("dialog[open]") || document.body.classList.contains("resizing");
function schedulePeekClose(ms = 350) {
  if (sidePinned) return;
  clearTimeout(peekTimer);
  peekTimer = setTimeout(() => { if (!holdsPeek()) peek(false); }, ms);
}
function railClick(key: RailKey) {
  if (sidePinned) {
    if (sideCollapsed) setCollapsed(false);
    else if (key === rail) { setCollapsed(true); return; }   // like VS Code: the active icon hides the pane
  } else if (peeking() && key === rail) { peek(false); return; }
  else peek(true);
  showRail(key);
}
$("pin-btn").innerHTML = icon("pin", 15, 1.8);
$("collapse-btn").innerHTML = icon("panel-close", 16, 1.7);
$("show-side").innerHTML = icon("panel-open", 16, 1.7);
$("pin-btn").onclick = () => setPinned(!sidePinned);
$("collapse-btn").onclick = () => setCollapsed(true);
$("show-side").onclick = () => setCollapsed(false);
$("rail-items").addEventListener("mouseenter", () => {
  if (sidePinned) return;
  clearTimeout(peekTimer);
  peekTimer = setTimeout(() => { if (railEl.matches(":hover")) peek(true); }, 200);
});
for (const e of [sideEl, railEl]) e.addEventListener("mouseleave", () => schedulePeekClose());
sideEl.addEventListener("mouseenter", () => { if (peeking()) clearTimeout(peekTimer); });
sideEl.addEventListener("focusout", () => schedulePeekClose());
$("editor-col").addEventListener("mouseenter", () => schedulePeekClose(150));
for (const d of document.querySelectorAll("dialog")) d.addEventListener("close", () => schedulePeekClose());
applySide();

// ======================= rail & sidebar =======================
type RailKey = string; // "fav" | "home" | "computer" | saved conn id
let rail: RailKey = "home";
const views = new Map<RailKey, HTMLElement>();
const trees = $("trees");

function renderRail() {
  const box = $("rail-items"); box.textContent = "";
  const item = (key: string, ic: string, title: string, st?: Status) => {
    const b = el("button", "rail-item" + (rail === key ? " on" : ""), icon(ic, 18, 1.6));
    b.title = title;
    if (st) b.append(el("span", "dot " + (st === "connected" ? "" : st)));
    b.onclick = () => railClick(key);
    box.append(b);
  };
  item("fav", "star", "Favorites");
  item("recent", "clock", "Recent files");
  item("home", "house", homePath.split(/[\\/]/).filter(Boolean).pop() || "Home");
  item("computer", "laptop", "Computer");
  for (const c of saved) {
    const b = el("button", "rail-item" + (rail === c.id ? " on" : ""), icon("server", 18, 1.6));
    b.title = `${c.name || c.host} — ${c.user}@${c.host}`;
    const st = status.get(c.id); if (st) b.append(el("span", "dot " + (st === "connected" ? "" : st)));
    b.onclick = () => railClick(c.id);
    b.oncontextmenu = ev => { ev.preventDefault(); showCtx(ev, [["Edit connection…", () => editConn(c)], ["Remove connection", () => removeConn(c)]]); };
    box.append(b);
  }
  const add = el("button", "rail-item rail-add", icon("plus", 20, 1.4)); add.title = "Add connection";
  add.onclick = () => openNewConn();
  box.append(add);
}

function openNewConn() {
  $("conn-title").textContent = "SFTP connection";
  (document.querySelector('#conn-form [name=password]') as HTMLInputElement).placeholder = "saved in system keychain (optional)";
  $<HTMLDialogElement>("conn-dialog").showModal();
}

function removeConn(c: SavedConn) {
  const id = live.get(c.id); if (id) invoke("disconnect", { id });
  live.delete(c.id); status.delete(c.id);
  secretDel(`${c.id}:password`); secretDel(`${c.id}:passphrase`);
  saved.splice(saved.indexOf(c), 1); persist();
  favs = favs.filter(f => f.conn !== c.id); localStorage.setItem("favs", JSON.stringify(favs));
  views.get(c.id)?.remove(); views.delete(c.id); rootOverride.delete(c.id); rootShown.delete(c.id);
  if (rail === c.id) showRail("home"); else renderRail();
}

/** Where each sidebar entry starts, before the user goes somewhere else with ↑ / Go. */
function defaultRoot(key: RailKey): { conn: string; path: () => Promise<string> } {
  if (key === "home") return { conn: "local", path: async () => homePath };
  if (key === "computer") return { conn: "local", path: async () => (isWin() ? "" : "/") };
  const c = saved.find(s => s.id === key)!;
  return { conn: key, path: async () => c.path || homeOf(await ensureConn(key)) };
}
/** Folder the user navigated to in a sidebar entry (path bar, ↑, "Open here"). */
const rootOverride = new Map<RailKey, string>();
function railRoot(key: RailKey): { conn: string; path: () => Promise<string> } {
  const d = defaultRoot(key), o = rootOverride.get(key);
  return o === undefined ? d : { conn: d.conn, path: async () => o };
}

function setHeader(key: RailKey) {
  let t = "", s = "";
  if (key === "fav") { t = "Favorites"; s = "Pinned items"; }
  else if (key === "recent") { t = "Recent"; s = "Last opened files"; }
  else if (key === "home") { t = homePath.split(/[\\/]/).filter(Boolean).pop() || "Home"; s = "This computer"; }
  else if (key === "computer") { t = "Computer"; s = "This computer"; }
  else { const c = saved.find(x => x.id === key); if (c) { t = c.name || c.host; s = `${c.host} · SFTP`; } }
  $("side-title").textContent = t; $("side-sub").textContent = s;
  $("edit-conn").hidden = !saved.some(x => x.id === key);
}

function showRail(key: RailKey) {
  rail = key; setSearchMode(false);
  renderRail(); setHeader(key);
  for (const [k, v] of views) v.hidden = k !== key;
  syncPathBar();
  if (!views.has(key) || views.get(key)!.dataset.failed) buildView(key);
}

async function buildView(key: RailKey) {
  views.get(key)?.remove();
  const v = el("div", "view"); v.hidden = key !== rail; trees.append(v); views.set(key, v);
  if (key === "recent") {
    const known = recents.filter(r => r.conn === "local" || saved.some(c => c.id === r.conn));
    if (!known.length) { v.append(el("div", "hint", "Files you open will show up here.")); return; }
    for (const r of known) {
      const x = makeRow({ name: r.name, path: r.path, is_dir: false }, r.conn, 0);
      const dir = parentOf(r.path), sub = el("span", "sub");
      sub.textContent = r.conn === "local" && homePath && dir.startsWith(homePath) ? "~" + dir.slice(homePath.length) : dir;
      x.row.querySelector(".name")!.after(sub);
      x.row.title = `${connLabel(r.conn)} — ${r.path}`; v.append(x.wrap);
    }
    const clear = el("button", "clear-recent", "Clear recent files");
    clear.onclick = () => { recents = []; saveRecents(); buildView("recent"); };
    v.append(clear);
    return;
  }
  if (key === "fav") {
    if (!favs.length) { v.append(el("div", "hint", "Hover a file or folder and click ☆ to pin it.")); return; }
    for (const f of favs) { const r = makeRow({ name: f.name, path: f.path, is_dir: f.is_dir }, f.conn, 0); r.row.title = `${connLabel(f.conn)} — ${f.path}`; v.append(r.wrap); }
    return;
  }
  const root = railRoot(key);
  try {
    const path = await root.path();
    rootShown.set(key, path); if (rail === key) syncPathBar();
    await mountDir(v, root.conn, path, 0);
  }
  catch (e) { v.dataset.failed = "1"; v.textContent = ""; v.append(el("div", "err", String(e))); }
}

// ---- path bar: ↑, a path box and Go ----
const rootShown = new Map<RailKey, string>();   // the folder each sidebar entry is showing now
const pathQ = $<HTMLInputElement>("path-q"), upBtn = $<HTMLButtonElement>("up-btn");
upBtn.innerHTML = icon("up", 14, 2);
const isTopPath = (p: string) => p === "" || p === "/";
function syncPathBar() {
  const bar = $("pathbar"); bar.hidden = isVirtual(rail);
  if (bar.hidden) return;
  const p = rootShown.get(rail);
  if (document.activeElement !== pathQ) { pathQ.value = p ?? ""; pathQ.classList.remove("bad"); pathQ.title = ""; }
  pathQ.placeholder = p === "" ? "This PC — type a folder or \\\\server\\share path" : "Type a folder path";
  upBtn.disabled = p === undefined || isTopPath(p);
}
/** Parent folder for ↑. A Windows drive root goes up to the drive list (""), a share to its server's shares. */
function upOf(conn: string, p: string) {
  if (conn === "local" && isWin() && (/^[A-Za-z]:\\?$/.test(p) || uncServer(p))) return "";
  return parentOf(p);
}
/** Make `raw` absolute (relative to `base`, with ~ for home) and resolve . and .. */
async function resolvePath(conn: string, raw: string, base: string): Promise<string> {
  const win = conn === "local" && isWin();
  let p = raw.trim().replace(/^["']|["']$/g, "");
  if (p === "~" || /^~[\\/]/.test(p)) p = (conn === "local" ? homePath : await homeOf(await ensureConn(conn))) + p.slice(1);
  if (win) p = p.replace(/\//g, "\\");
  const sep = win ? "\\" : "/";
  const abs = win ? /^([A-Za-z]:|\\\\)/.test(p) : p.startsWith("/");
  if (!abs) p = base ? joinPath(base, p) : p;
  if (win && /^[A-Za-z]:$/.test(p)) return p + "\\";
  if (win && uncServer(p)) return p.replace(/\\+$/, "");
  const m = win ? p.match(/^([A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\?)/) : null;
  const head = m ? m[0].replace(/\\?$/, "\\") : win ? "" : "/";
  const out: string[] = [];
  for (const part of p.slice(m ? m[0].length : 0).split(sep)) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop(); else out.push(part);
  }
  const res = head + out.join(sep);
  return m && !out.length ? head : res.length > 1 && res.endsWith(sep) ? res.slice(0, -1) : res;
}
/** Show `path` as the root of sidebar entry `key`. */
async function navigate(key: RailKey, path: string) {
  rootOverride.set(key, path); rootShown.set(key, path);
  views.get(key)?.remove(); views.delete(key);
  if (lastSel && lastSel.conn === railRoot(key).conn) lastSel = null;
  if (rail !== key) showRail(key); else { syncPathBar(); await buildView(key); }
}
/** The path bar's Go: a folder becomes the sidebar root; a file opens (its folder becomes the root). */
async function goTo(raw: string) {
  if (isVirtual(rail)) return;
  const key = rail, conn = railRoot(key).conn;
  try {
    const path = await resolvePath(conn, raw, rootShown.get(key) ?? "");
    if (conn === "local" && isWin() && path === "") { pathQ.blur(); await navigate(key, ""); return; }
    const id = await ensureConn(conn);
    const st = await invoke<{ is_dir: boolean }>("file_stat", { id, path }).catch(() => null);
    if (!st) { pathQ.classList.add("bad"); pathQ.title = `Not found: ${path}`; return; }
    pathQ.classList.remove("bad"); pathQ.title = ""; pathQ.blur();
    if (st.is_dir) { await navigate(key, path); return; }
    await navigate(key, parentOf(path));
    await openFile(conn, path, baseName(path));
    reveal(conn, path);
  } catch (e) { pathQ.classList.add("bad"); pathQ.title = String(e); }
}
$("pathbar").onsubmit = ev => { ev.preventDefault(); goTo(pathQ.value); };
pathQ.oninput = () => pathQ.classList.remove("bad");
pathQ.onkeydown = ev => { if (ev.key === "Escape") { pathQ.blur(); pathQ.value = rootShown.get(rail) ?? ""; pathQ.classList.remove("bad"); } };
pathQ.onblur = () => setTimeout(() => { if (!pathQ.classList.contains("bad")) syncPathBar(); }, 150);
upBtn.onclick = () => { const p = rootShown.get(rail); if (p !== undefined && !isTopPath(p)) navigate(rail, upOf(railRoot(rail).conn, p)); };
function focusPathBar() { showSidebar(); if (isVirtual(rail)) showRail("home"); pathQ.focus(); pathQ.select(); }
/** Which sidebar entry shows files of `conn` (local files go to Home when they are under it). */
const railFor = (conn: string, path: string) => (conn !== "local" ? conn : homePath && (path === homePath || path.startsWith(homePath + sepOf(homePath))) ? "home" : "computer");

// ---- tree ----
let selectedRow: HTMLElement | null = null;
let lastSel: { conn: string; path: string; is_dir: boolean } | null = null;
function select(row: HTMLElement) { selectedRow?.classList.remove("sel"); selectedRow = row; row.classList.add("sel"); }
const ctrls = new Map<string, { row: HTMLElement; expand: () => Promise<void> }>();
const ckey = (conn: string, path: string) => conn + "\0" + path;
/** Folders the user has open in the tree, so Refresh can re-open them. */
const expanded = new Set<string>();

const rowPad = (depth: number) => 6 + depth * 16;
/** Left edge of the names in rows at `depth`: past the chevron (10px), the icon (15px) and their gaps (5px each). */
const nameLeft = (depth: number) => rowPad(depth) + 35;

function makeRow(e: { name: string; path: string; is_dir: boolean }, connKey: string, depth: number) {
  const wrap = el("div");
  const row = el("div", "trow");
  row.style.paddingLeft = rowPad(depth) + "px";
  const chev = el("span", "chev" + (e.is_dir ? "" : " none"), icon("chevron", 10, 3));
  const ico = el("span", e.is_dir ? "ico-folder" : "ico-file", icon(e.is_dir ? "folder" : "file", 15, 1.6));
  const name = el("span", "name"); name.textContent = e.name;
  row.append(chev, ico, name);
  addStar(row, { conn: connKey, path: e.path, name: e.name, is_dir: e.is_dir });
  const kids = el("div"); kids.hidden = true;
  wrap.append(row, kids);
  let loaded = false;
  const expand = async () => {
    if (!e.is_dir) return;
    kids.hidden = false; chev.classList.add("open"); expanded.add(ckey(connKey, e.path));
    if (!loaded) { loaded = true; await mountDir(kids, connKey, e.path, depth + 1); }
  };
  ctrls.set(ckey(connKey, e.path), { row, expand });
  row.onclick = () => {
    select(row); lastSel = { conn: connKey, path: e.path, is_dir: e.is_dir };
    if (e.is_dir) { if (kids.hidden) expand(); else { kids.hidden = true; chev.classList.remove("open"); expanded.delete(ckey(connKey, e.path)); } }
    else openFile(connKey, e.path, e.name);
  };
  const rename = () => startRename(row, name, e, connKey);
  renameFns.set(row, rename);
  row.oncontextmenu = async ev => {
    ev.preventDefault(); select(row); lastSel = { conn: connKey, path: e.path, is_dir: e.is_dir };
    const items: [string, () => void][] = [];
    if (!e.is_dir) items.push(...await openInItems(connKey, e));
    if (e.is_dir) items.push(["Open here", () => navigate(railFor(connKey, e.path), e.path)], ["New File…", () => createItem(connKey, e.path, false)], ["New Folder…", () => createItem(connKey, e.path, true)], ["Find in folder…", () => openSearch({ conn: connKey, path: e.path })]);
    items.push(["Rename", rename], [connKey === "local" ? "Move to Trash" : "Delete…", () => deleteItem(connKey, e)]);
    showCtx(ev, items);
  };
  return { wrap, row };
}

const dirBoxes = new Map<string, { box: HTMLElement; depth: number }>();
const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
/** Windows network paths: `\\server\share` of a path on a share, or a bare `\\server` (which lists its shares). */
const uncShare = (p: string) => p.match(/^\\\\[^\\?.][^\\]*\\[^\\]+/)?.[0] ?? null;
const uncServer = (p: string) => /^\\\\[^\\?.][^\\]*\\?$/.test(p);
/** The folder to show for a network path in Computer: its share, or the server's share list for a share or server. */
function netRootOf(p: string) {
  const sh = uncShare(p);
  if (sh && p.replace(/\\$/, "") !== sh) return sh;
  return sh ? parentOf(sh) : uncServer(p) ? p.replace(/\\$/, "") : null;
}
function parentOf(p: string) {
  const share = uncShare(p);
  if (share && p.replace(/\\$/, "") === share) return share.slice(0, share.lastIndexOf("\\"));
  if (uncServer(p)) return "";
  const s = sepOf(p), i = p.lastIndexOf(s);
  if (i === 2 && p[1] === ":") return p.slice(0, 3);
  return i <= 0 ? s : p.slice(0, i);
}
const joinPath = (dir: string, name: string) => { const s = sepOf(dir || "/"); return dir.endsWith(s) ? dir + name : dir + s + name; };
const refreshDir = async (conn: string, path: string) => { const d = dirBoxes.get(ckey(conn, path)); if (d) await mountDir(d.box, conn, path, d.depth); };

async function mountDir(parent: HTMLElement, connKey: string, path: string, depth: number) {
  dirBoxes.set(ckey(connKey, path), { box: parent, depth });
  parent.textContent = "";
  // Messages about a folder in the tree line up with its name; the top folder has no row of its own.
  const note = (cls: string, text: string) => { const n = el("div", cls); n.textContent = text; if (depth) n.style.paddingLeft = nameLeft(depth - 1) + "px"; parent.append(n); };
  try {
    const id = await ensureConn(connKey);
    const entries = await invoke<Entry[]>("list_dir", { id, path });
    for (const e of entries) parent.append(makeRow(e, connKey, depth).wrap);
    if (!entries.length) note("hint", "Empty folder");
  } catch (err) { note("err", String(err)); if (needsAdmin(connKey, err)) parent.lastElementChild!.append(adminButton(path)); }
}

// ---- create / rename / delete ----
const renameFns = new WeakMap<HTMLElement, () => void>();

function startRename(_row: HTMLElement, nameEl: HTMLElement, e: { name: string; path: string; is_dir: boolean }, conn: string) {
  const inp = el("input", "rename"); inp.value = e.name; inp.spellcheck = false;
  nameEl.replaceWith(inp); inp.focus();
  const dot = e.name.lastIndexOf("."); inp.setSelectionRange(0, e.is_dir || dot <= 0 ? e.name.length : dot);
  let done = false;
  const finish = async (commit: boolean) => {
    if (done) return; done = true;
    const nn = inp.value.trim();
    if (!commit || !nn || nn === e.name || /[\\/]/.test(nn)) { inp.replaceWith(nameEl); return; }
    try { await renameItem(conn, e, nn); }
    catch (err) { inp.replaceWith(nameEl); await ask("Rename failed", String(err)); }
  };
  inp.onkeydown = ev => { ev.stopPropagation(); if (ev.key === "Enter") finish(true); else if (ev.key === "Escape") finish(false); };
  inp.onblur = () => finish(true);
  inp.onclick = ev => ev.stopPropagation();
}

/** Apply a path change to open tabs and favorites. `to === null` means the item was deleted. */
function remapPaths(conn: string, from: string, to: string | null) {
  const s = sepOf(from), under = (p: string) => p === from || p.startsWith(from + s);
  const moved = (key: string): string => {   // the key of an archive whose file was renamed
    const f = arcFile(key);
    return isArc(f.conn) ? arcKey(moved(f.conn), f.path) : arcKey(f.conn, to + f.path.slice(from.length));
  };
  for (const t of [...tabs]) {
    const o = outermost(t.conn, t.path);
    if (isArc(t.conn) && o.conn === conn && under(o.path)) {
      if (to === null) closeTab(t, true);
      else { t.conn = moved(t.conn); ensureConn(t.conn).then(id => (t.id = id), () => {}); }
      continue;
    }
    if (t.conn !== conn || !under(t.path)) continue;
    if (to === null) closeTab(t, true);
    else { t.path = to + t.path.slice(from.length); t.name = baseName(t.path); }
  }
  favs = favs.flatMap(f => {
    if (f.conn !== conn || !under(f.path)) return [f];
    if (to === null) return [];
    const p = to + f.path.slice(from.length); return [{ ...f, path: p, name: baseName(p) }];
  });
  localStorage.setItem("favs", JSON.stringify(favs));
  recents = recents.flatMap(r => {
    if (r.conn !== conn || !under(r.path)) return [r];
    if (to === null) return [];
    const p = to + r.path.slice(from.length); return [{ ...r, path: p, name: baseName(p) }];
  });
  saveRecents(); views.get("recent")?.remove(); views.delete("recent");
  renderTabs(); renderCrumbs(); if (rail === "fav") buildView("fav");
}

async function renameItem(conn: string, e: { name: string; path: string; is_dir: boolean }, newName: string) {
  const id = await ensureConn(conn), dir = parentOf(e.path), to = joinPath(dir, newName);
  await invoke("fs_rename", { id, from: e.path, to });
  remapPaths(conn, e.path, to);
  await refreshDir(conn, dir);
}

async function deleteItem(conn: string, e: { name: string; path: string; is_dir: boolean }) {
  // Network drives and shares have no Recycle Bin, so deleting there is for good.
  const net = conn === "local" && isWin() && await invoke<boolean>("local_is_network", { path: e.path }).catch(() => false);
  const local = conn === "local" && !net;
  const ok = await ask(local ? "Move to Trash" : "Delete", local ? `Move “${e.name}” to the Trash?`
    : net ? `Permanently delete “${e.name}”${e.is_dir ? " and everything in it" : ""} from the network drive?\nNetwork locations have no Recycle Bin, so this can't be undone.`
    : `Permanently delete “${e.name}” from ${connLabel(conn)}?\nThis can't be undone.`);
  if (ok === null) return;
  try {
    const id = await ensureConn(conn);
    await invoke("fs_delete", { id, path: e.path, isDir: e.is_dir });
    remapPaths(conn, e.path, null);
    await refreshDir(conn, parentOf(e.path));
  } catch (err) { await ask("Delete failed", String(err)); }
}

async function createItem(conn: string, dir: string, isDir: boolean) {
  const name = (await ask(isDir ? "New Folder" : "New File", `in ${scopeLabel({ conn, path: dir })}`, { input: true, value: isDir ? "untitled folder" : "untitled.txt" }))?.trim();
  if (!name) return;
  if (/[\\/]/.test(name)) { await ask("Invalid name", "Names can't contain / or \\."); return; }
  try {
    const id = await ensureConn(conn), path = joinPath(dir, name);
    await invoke("fs_create", { id, path, isDir });
    await ctrls.get(ckey(conn, dir))?.expand();
    await refreshDir(conn, dir);
    if (!isDir) { await openFile(conn, path, name); ctrls.get(ckey(conn, path)) && select(ctrls.get(ckey(conn, path))!.row); }
  } catch (err) { await ask("Couldn't create", String(err)); }
}

/** Folder that "New File/Folder" and "Find in files" act on: the selected folder, else the sidebar root. */
async function currentScope(): Promise<Scope> {
  if (lastSel && (isVirtual(rail) || lastSel.conn === railRoot(rail).conn))
    return { conn: lastSel.conn, path: lastSel.is_dir ? lastSel.path : parentOf(lastSel.path) };
  if (!isVirtual(rail)) { const r = railRoot(rail); return { conn: r.conn, path: await r.path() }; }
  return { conn: "local", path: homePath };
}

// ---- reveal in sidebar ----
function ancestors(path: string): string[] {
  const sep = sepOf(path), out: string[] = [];
  const parts = path.split(sep).filter(Boolean);
  let acc = path.startsWith(sep) && sep === "/" ? "" : "";
  const unc = sep === "\\" && path.startsWith("\\\\");
  parts.forEach((p, i) => {
    if (i === 0 && unc) acc = "\\\\" + p;
    else if (i === 0 && /^[A-Za-z]:$/.test(p)) acc = p + sep;
    else acc = acc === "" && sep === "/" ? "/" + p : acc.endsWith(sep) ? acc + p : acc + sep + p;
    out.push(acc);
  });
  return out;
}
const isUnder = (path: string, root: string) => {
  if (root === "" || root === "/") return true;
  const s = sepOf(root); return path === root || path.startsWith(root.endsWith(s) ? root : root + s);
};
async function reveal(conn: string, path: string) {
  ({ conn, path } = outermost(conn, path));
  const key = railFor(conn, path);
  // If the user navigated that entry somewhere else, go back to a folder that holds the file.
  let root = await railRoot(key).path();
  // A \\server\share path isn't under This PC's drive list: show its share instead.
  const net = conn === "local" && isWin() ? netRootOf(path) : null;
  if (!isUnder(path, root) || (net && root === "")) {
    const d = await defaultRoot(key).path();
    root = net && d === "" ? net : isUnder(path, d) ? d : parentOf(path);
    if (root === d) rootOverride.delete(key); else rootOverride.set(key, root);
    views.get(key)?.remove(); views.delete(key);
  }
  showRail(key);
  for (const a of ancestors(path)) {
    if (a === path) break;
    if (root && (a.length <= root.length || !path.startsWith(root))) continue;
    for (let i = 0; i < 40 && !ctrls.get(ckey(conn, a))?.row.isConnected; i++) await new Promise(r => setTimeout(r, 50));
    await ctrls.get(ckey(conn, a))?.expand();
  }
  for (let i = 0; i < 40 && !ctrls.get(ckey(conn, path))?.row.isConnected; i++) await new Promise(r => setTimeout(r, 50));
  const t = ctrls.get(ckey(conn, path));
  if (t) { select(t.row); t.row.scrollIntoView({ block: "center" }); }
}

/** Opens the contents of the archive `key`, with `path` selected. */
async function showInArchive(key: string, path: string) {
  const f = arcFile(key);
  let t = tabs.find(t => t.conn === f.conn && t.path === f.path);
  if (t && t === current && t.mode !== "view") await setMode("view");
  else if (t) t.mode = "view";
  if (t && current === t) { select_(t); await render(); return; }
  if (t) { select_(t); await activate(t); return; }
  await openFile(f.conn, f.path, baseName(f.path));
  t = tabs.find(t => t.conn === f.conn && t.path === f.path);
  if (t) { select_(t); await render(); }
  function select_(t: Tab) { t.view = { ...t.view, filter: "", sel: path, reveal: true }; }
}

// ======================= viewer & tabs =======================
type Tab = { id: string; conn: string; name: string; path: string; info: Info; mode: "text" | "hex" | "grid" | "preview" | "split" | "view"; dirty: boolean;
  state?: EditorState; meta?: typeof ed.meta; grid?: grid.GridOpts; gridInfo?: string;
  /** A blank page that has never been saved: no path yet, Save asks where to put it. */
  untitled?: boolean;
  /** Preview of an image, PDF or Office file or contents of an archive ("view" mode): zoom, scroll position, sheet; and its status bar text. */
  view?: viewer.ViewState; viewInfo?: string;
  /** Hex view: lock, caret and unsaved byte changes. While it has changes there is no unsaved text (`state`). */
  hex?: hex.HexDoc;
  /** The file on disk as we last read, saved or acknowledged it (see "files changed by other programs"). */
  disk?: Stamp;
  /** Another program changed or removed the file and we haven't asked about it yet. */
  ext?: "changed" | "deleted" };
const tabs: Tab[] = [];
let current: Tab | null = null;
let cursor = { line: 1, col: 1 };
const saveBtn = $<HTMLButtonElement>("save"), infoBtn = $<HTMLButtonElement>("info");
const segText = $<HTMLButtonElement>("seg-text"), segHex = $<HTMLButtonElement>("seg-hex"), segGrid = $<HTMLButtonElement>("seg-grid");
const segSplit = $<HTMLButtonElement>("seg-split"), segPreview = $<HTMLButtonElement>("seg-preview");
/** Modes with a live editor ("split" is the editor with a Markdown preview beside it). */
const isEditMode = (m: Tab["mode"]) => m === "text" || m === "split";
/** Markdown by file name, or (for blank pages and odd names) by the syntax picked in Format ▸ Syntax. */
const isMarkdown = (t: Tab) => md.MD_EXT.test(t.name) || (t === current ? ed.meta.syntax : t.meta?.syntax) === "Markdown";
/** Markdown files open in the view last picked for one (Text, Split or Preview). */
const mdMode = (): Tab["mode"] => { const m = localStorage.getItem("mdMode"); return m === "split" || m === "preview" ? m : "text"; };
/** Images, PDF and Office files and archives, which have a "view" mode. SVG is the one that is also text. */
const isViewable = (t: Tab) => !t.untitled && viewer.kindOf(t.name) !== null;
const isSvg = (t: Tab) => viewer.extOf(t.name) === "svg";
let gridView: ReturnType<typeof grid.mountGrid> | null = null;
let preview: md.Preview | null = null, previewTimer = 0;
let fileView: viewer.Viewer | null = null;
function dropPreview() { clearTimeout(previewTimer); preview?.dispose(); preview = null; fileView?.dispose(); fileView = null; }
/** Re-render the side-by-side preview shortly after typing stops. */
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = window.setTimeout(() => { if (preview && ed.view) preview.update(ed.view.state.doc.toString()); }, 150);
}
/** Files that open in the table view by default. */
const GRID_EXT = /\.(csv|tsv|tab|psv)$/i;
const findQ = $<HTMLInputElement>("find-q");
$("find-ic").innerHTML = icon("search", 13, 1.8);
infoBtn.innerHTML = icon("info", 20, 1.6);
$("fif-btn").innerHTML = icon("search", 16, 1.8);
$("refresh-btn").innerHTML = icon("refresh", 15, 1.8);
$("pal-ic").innerHTML = icon("search", 17, 1.8);
$("repl-close").innerHTML = icon("x", 14, 1.8);
const beautifyBtn = $<HTMLButtonElement>("beautify");
beautifyBtn.innerHTML = icon("wand", 18, 1.6);

const editorCb = {
  onChange: () => { setDirty(true); if (current?.mode === "split") schedulePreview(); },
  onCursor: (line: number, col: number) => { cursor = { line, col }; if (current && isEditMode(current.mode)) updateStatusBar(); },
};

function setDirty(d: boolean) { if (current) current.dirty = d; saveBtn.disabled = !d; renderCrumbs(); renderTabs(); }

function renderTabs() {
  const bar = $("tabs"); bar.hidden = !tabs.length; bar.textContent = "";
  for (const t of tabs) {
    const d = el("div", "tab" + (t === current ? " on" : ""));
    d.title = t.untitled ? "Blank page (not saved yet)" : `${t.conn === "local" ? "" : connLabel(t.conn) + ": "}${t.path}`
      + (t.ext === "changed" ? "\nChanged by another program" : t.ext === "deleted" ? "\nDeleted by another program" : "");
    if (t.ext) d.classList.add("ext");
    if (t.conn !== "local") d.insertAdjacentHTML("beforeend", icon(isArc(t.conn) ? "archive" : "server", 12, 1.8));
    const n = el("span", "tn"); n.textContent = t.name;
    const x = el("span", "tx", t.dirty ? '<span class="dirty-dot"></span>' : icon("x", 11, 2));
    if (t.dirty) { x.onmouseenter = () => (x.innerHTML = icon("x", 11, 2)); x.onmouseleave = () => (x.innerHTML = '<span class="dirty-dot"></span>'); }
    x.onclick = ev => { ev.stopPropagation(); closeTab(t); };
    d.append(n, x);
    d.onmousedown = ev => { if (ev.button === 1) { ev.preventDefault(); closeTab(t); } };
    d.onclick = () => activate(t);
    d.oncontextmenu = async ev => {
      ev.preventDefault();
      const items: [string, () => void][] = [...(t.untitled ? [] : await openInItems(t.conn, t)), ["Close", () => closeTab(t)], ["Close All", () => closeTabs([...tabs])]];
      if (tabs.length > 1) items.push(["Close All But This", () => closeTabs(tabs.filter(x => x !== t), t)]);
      showCtx(ev, items);
    };
    bar.append(d);
    if (t === current) queueMicrotask(() => d.scrollIntoView({ inline: "nearest", block: "nearest" }));
  }
  const plus = el("button", "tab-new", icon("plus", 14, 1.8)); plus.title = `New blank page (${key("⌘T")})`;
  plus.onclick = () => newBlank(); bar.append(plus);
}
$("tabs").ondblclick = ev => { if (ev.target === $("tabs")) newBlank(); };

function renderCrumbs() {
  const box = $("crumbs"); box.textContent = "";
  if (!current) { box.append(el("span", "none", "No file selected")); return; }
  const c = current;
  if (isArc(c.conn)) {
    const chip = el("span", "conn-chip", icon("archive", 13, 1.8)); chip.append(document.createTextNode(connLabel(c.conn)));
    chip.title = "Show what is in this archive"; chip.onclick = () => showInArchive(c.conn, c.path);
    box.append(chip, el("span", "sepc", "›"));
  } else if (c.conn !== "local") {
    const chip = el("span", "conn-chip", icon("server", 13, 1.8)); chip.append(document.createTextNode(connLabel(c.conn)));
    chip.title = "Show this connection in the sidebar"; chip.onclick = () => { showSidebar(); showRail(c.conn); };
    box.append(chip, el("span", "sepc", "›"));
  }
  const sep = sepOf(c.path);
  let parts = c.path.split(sep).filter(Boolean); parts.pop();
  let acc: string[] = ancestors(c.path); acc.pop();
  if (c.conn === "local" && homePath && c.path.startsWith(homePath + sep)) {
    const n = homePath.split(sep).filter(Boolean).length;
    parts = ["~", ...parts.slice(n)]; acc = [homePath, ...acc.slice(n)];
  }
  const skipped = parts.length > 5; if (skipped) { parts = parts.slice(-5); acc = acc.slice(-5); }
  if (skipped) box.append(el("span", "sepc", "…"), el("span", "sepc", "›"));
  parts.forEach((p, i) => {
    const s = el("span", "seg"); s.textContent = p; s.onclick = () => isArc(c.conn) ? showInArchive(c.conn, acc[i]) : reveal(c.conn, acc[i]);
    box.append(s, el("span", "sepc", "›"));
  });
  const cur = el("span", "cur"); cur.textContent = c.name + (c.dirty ? " •" : ""); box.append(cur);
}

function updateStatusBar() {
  const left = $("st-left"); left.textContent = "";
  if (!current) { $("st-pos").textContent = $("st-enc").textContent = $("st-eol").textContent = ""; return; }
  if (isArc(current.conn)) left.append(document.createTextNode(`Read-only, inside ${connLabel(current.conn)} · `));
  else if (current.conn !== "local") { left.append(el("span", "dot6"), document.createTextNode(`Connected to ${connLabel(current.conn)} · `)); }
  const txt = current.mode === "hex" ? hexStatus(current) : current.mode === "grid" ? current.gridInfo ?? "Table" : current.mode === "preview" ? "Markdown preview" : current.mode === "view" ? current.viewInfo ?? "Preview" : ed.meta.syntax === "None" ? "Plain text" : ed.meta.syntax;
  left.append(document.createTextNode(txt));
  if (isEditMode(current.mode)) {
    $("st-pos").textContent = `Ln ${cursor.line}, Col ${cursor.col}`;
    $("st-enc").textContent = ed.meta.encoding.toUpperCase();
    $("st-eol").textContent = { "\n": "LF", "\r\n": "CRLF", "\r": "CR" }[ed.meta.eol] ?? "LF";
  } else if (current.mode === "grid" || current.mode === "preview") {
    $("st-pos").textContent = fmtSize(current.info.size); $("st-enc").textContent = ed.meta.encoding.toUpperCase(); $("st-eol").textContent = "";
  } else { $("st-pos").textContent = (current.hex?.unlocked ? `Offset 0x${current.hex.caret.toString(16)} · ` : "") + fmtSize(current.info.size); $("st-enc").textContent = $("st-eol").textContent = ""; }
}

function showEmpty() {
  ed.destroy(); dropPreview(); current = null; setDirty(false);
  content.innerHTML = `<div class="empty">${icon("file", 40, 1.2)}<div class="a">Select a file on the left</div><div class="b">or press ${key("⌘K")} to search</div></div>`;
  const nb = el("button", "new-blank"); nb.textContent = `New blank page (${key("⌘T")})`; nb.onclick = () => newBlank();
  content.querySelector(".empty")!.append(nb);
  for (const id of ["find-field", "seg", "info", "save", "beautify", "hex-lock"]) $(id).hidden = true;
  $("replace-bar").hidden = true; $("info-pop").hidden = true;
  renderCrumbs(); renderTabs(); updateStatusBar();
}

/** Remember the live editor (text, selection, undo history, per-file settings) before leaving a tab. */
function stash() {
  if (current && isEditMode(current.mode) && ed.view) { current.state = ed.view.state; current.meta = { ...ed.meta }; }
  else if (current) current.meta = { ...ed.meta };   // grid/hex: keep the encoding and line endings with the tab
}
function resetFind() { findQ.value = ""; $("find-count").textContent = ""; syncFindField(); }

async function activate(t: Tab) {
  if (current === t) return;
  stash(); current = t; $("info-pop").hidden = true; resetFind();
  saveBtn.disabled = !t.dirty;
  renderTabs(); await render();
  handlePending();
}

/** Previewable files open in the preview; SVG in whichever of Text and Preview was last picked for one. */
const opensInView = (name: string) => viewer.kindOf(name) !== null && !(viewer.extOf(name) === "svg" && localStorage.getItem("svgMode") === "text");

async function openFile(connKey: string, path: string, name: string) {
  const ex = tabs.find(t => t.conn === connKey && t.path === path);
  if (ex) { addRecent(connKey, path, name); await activate(ex); return; }
  try {
    const id = await ensureConn(connKey);
    const info = await invoke<Info>("file_info", { id, path });
    const t: Tab = { id, conn: connKey, name, path, info, mode: opensInView(name) && info.size ? "view" : info.binary || info.size > TEXT_LIMIT ? "hex" : GRID_EXT.test(name) ? "grid" : md.MD_EXT.test(name) ? mdMode() : "text", dirty: false };
    addRecent(connKey, path, name);
    if (t.mode === "hex") void stampTab(t);   // text views stamp when they read the file (render)
    stash(); tabs.push(t); current = t; resetFind(); $("info-pop").hidden = true;
    Object.assign(ed.meta, { encoding: info.encoding, readonly: isArc(connKey), syntax: "AUTO" });
    saveBtn.disabled = true;
    renderTabs(); await render();
    if (connKey === "local" && !info.binary) offerDefaultApp();
  } catch (err) {
    if (isArc(connKey)) { await ask(`Couldn't open “${name}”`, String(err), { noCancel: true }); return; }   // keep the archive on screen
    const box = el("div", "err"); box.textContent = String(err);
    if (needsAdmin(connKey, err)) box.append(adminButton(path));
    content.textContent = ""; content.append(box);
  }
}

/** Opens an empty, unsaved page. Save asks where to put it; closing it asks to save or discard. */
function newBlank() {
  const used = new Set(tabs.filter(t => t.untitled).map(t => t.name));
  let n = 1; while (used.has(n === 1 ? "Untitled" : `Untitled ${n}`)) n++;
  const t: Tab = { id: "local", conn: "local", name: n === 1 ? "Untitled" : `Untitled ${n}`, path: "", untitled: true,
    info: { size: 0, binary: false, encoding: "utf-8" }, mode: "text", dirty: false };
  stash(); tabs.push(t); current = t; resetFind(); $("info-pop").hidden = true;
  Object.assign(ed.meta, { encoding: "utf-8", readonly: false, syntax: "None", eol: isWin() ? "\r\n" : "\n" });
  t.meta = { ...ed.meta };
  saveBtn.disabled = true;
  renderTabs(); render().then(() => ed.view?.focus());
}

async function closeTab(t: Tab, force = false) {
  if (t.dirty && !force) {
    const r = await ask("Unsaved changes", `Do you want to save the changes to “${t.name}”?`, { ok: t.untitled ? "Save…" : "Save", alt: "Don't Save" });
    if (r === null) return;
    if (r !== ALT) {
      if (current !== t) await activate(t);
      await (t.untitled ? saveAs() : save());
      if (t.dirty) return;   // the save was cancelled or failed
    }
  }
  const i = tabs.indexOf(t); if (i < 0) return;
  tabs.splice(i, 1);
  if (current === t) {
    current = null; ed.destroy();
    const next = tabs[i] ?? tabs[i - 1];
    if (next) await activate(next); else showEmpty();
  }
  renderTabs(); dropArchives();
}
/**
 * Closes several tabs, leaving `keep` in front. Asks once about unsaved changes, before anything closes:
 * Cancel, or a save that fails or is cancelled, leaves every tab open.
 */
async function closeTabs(list: Tab[], keep?: Tab) {
  if (!list.length || handling || document.querySelector("dialog[open]")) return;
  handling = true;   // no "changed on disk" questions in between; saving checks that itself
  try {
    const dirty = list.filter(t => t.dirty);
    if (dirty.length) {
      const one = dirty.length === 1, names = dirty.slice(0, 8).map(t => `“${t.name}”`).join("\n") + (dirty.length > 8 ? `\nand ${dirty.length - 8} more` : "");
      const r = await ask("Unsaved changes", one ? `Do you want to save the changes to “${dirty[0].name}”?` : `Do you want to save the changes to these ${dirty.length} files?\n${names}`,
        { ok: !one ? "Save All" : dirty[0].untitled ? "Save…" : "Save", alt: "Don't Save" });
      if (r === null) return;
      if (r !== ALT) {
        for (const t of dirty) {
          if (!tabs.includes(t)) continue;   // an earlier Save As replaced this file
          await activate(t);
          await (t.untitled ? saveAs() : save());
          if (t.dirty) return;
        }
        if (list.some(t => t.dirty && tabs.includes(t))) return;   // edited meanwhile
      }
    }
    for (const t of list) { const i = tabs.indexOf(t); if (i >= 0) tabs.splice(i, 1); }
    if (current && !tabs.includes(current)) { current = null; ed.destroy(); }
    const next = keep && tabs.includes(keep) ? keep : current ?? tabs[0];
    if (next) await activate(next); else showEmpty();
  } finally { handling = false; }
  renderTabs(); dropArchives(); handlePending();
}
const closeOthers = () => { if (current) closeTabs(tabs.filter(t => t !== current), current); };
function cycleTab(dir: number) { if (tabs.length > 1 && current) activate(tabs[(tabs.indexOf(current) + dir + tabs.length) % tabs.length]); }

async function render() {
  if (!current) return;
  const c = current;
  for (const id of ["seg", "info", "save"]) $(id).hidden = false;
  $("find-field").hidden = beautifyBtn.hidden = !isEditMode(c.mode);
  infoBtn.hidden = segHex.hidden = !!c.untitled;
  if (c.meta) Object.assign(ed.meta, c.meta);
  syncSeg(); syncHexLock();
  renderCrumbs();
  dropPreview();
  if (c.mode === "view") { await renderView(c); return; }
  if (c.mode === "grid" || c.mode === "preview") {
    ed.destroy(); $("replace-bar").hidden = true;
    let text: string;
    if (c.state) text = c.state.doc.toString();
    else if (c.untitled) text = "";
    else {
      try { [text] = await Promise.all([invoke<string>("read_text", { id: c.id, path: c.path, encoding: ed.meta.encoding }), stampTab(c)]); }
      catch (e) { content.textContent = ""; content.append(el("div", "err", String(e))); syncMenu(); updateStatusBar(); return; }
      if (current !== c) return;
      ed.meta.eol = ed.detectEol(text);
    }
    content.textContent = "";
    if (c.mode === "preview") {
      const p = preview = new md.Preview(content, mdHost(c));
      await p.update(text);
      if (current === c && preview === p) p.el.focus();
      syncMenu(); updateStatusBar(); return;
    }
    gridView = grid.mountGrid(content, text, c.grid ?? grid.defaultOpts(), o => (c.grid = o),
      (kind, rows) => { c.gridInfo = `${kind} · ${rows.toLocaleString()} rows`; if (current === c) updateStatusBar(); });
  } else if (isEditMode(c.mode)) {
    if (c.state) {
      Object.assign(ed.meta, c.meta);
      ed.mountState(editorHost(c), c.state);
    } else if (c.untitled) {
      ed.mount(editorHost(c), "", editorCb);
      await ed.setSyntax(ed.meta.syntax === "AUTO" ? "None" : ed.meta.syntax);
    } else {
      let text: string;
      try { [text] = await Promise.all([invoke<string>("read_text", { id: c.id, path: c.path, encoding: ed.meta.encoding }), stampTab(c)]); }
      catch (e) { ed.destroy(); content.textContent = ""; content.append(el("div", "err", String(e))); syncMenu(); updateStatusBar(); return; }
      if (current !== c) return;
      ed.meta.eol = ed.detectEol(text);
      ed.mount(editorHost(c), text, editorCb);
      await ed.setSyntax(ed.meta.syntax === "AUTO" ? "AUTO" : ed.meta.syntax, c.name);
    }
    const h = ed.view!.state.selection.main.head, l = ed.view!.state.doc.lineAt(h); cursor = { line: l.number, col: h - l.from + 1 };
    if (c.mode === "split" && preview) {
      const p = preview, sc = ed.view!.scrollDOM;
      await p.update(ed.view!.state.doc.toString());
      // Keep the preview roughly level with the editor: same fraction of the way down.
      const sync = () => p.scrollTo(sc.scrollTop / Math.max(1, sc.scrollHeight - sc.clientHeight));
      sc.addEventListener("scroll", sync, { passive: true }); sync();
    }
  } else { ed.destroy(); $("replace-bar").hidden = true; renderHex(c); }
  syncMenu(); updateStatusBar();
}

/** Shows the preview of an image, PDF or Office file or what is in an archive, or says why there is none. */
async function renderView(c: Tab) {
  ed.destroy(); $("replace-bar").hidden = true;
  content.textContent = "";
  const loading = el("div", "view-msg"); loading.textContent = "Loading preview…"; content.append(loading);
  c.viewInfo = undefined; syncMenu(); updateStatusBar();
  const alive = () => current === c && c.mode === "view" && loading.isConnected;
  try {
    await Promise.all([stampTab(c), refreshInfo(c)]);   // the size may have changed since: saved text or bytes
    if (!alive()) return;
    const text = c.dirty ? tabText(c) ?? undefined : undefined;
    const v = await viewer.mount(content, {
      name: c.name, size: c.info.size, state: c.view ??= {}, text,
      read: (offset, len) => invoke<ArrayBuffer>("read_chunk", { id: c.id, path: c.path, offset, len }),
      openUrl: mdHost(c).openUrl,
      askPassword: retry => ask(retry ? "Wrong password" : "Password needed", `“${c.name}” is protected. Enter its password to open it.`, { input: true, secret: true, ok: "Open" }),
      onStatus: s => { c.viewInfo = s; if (current === c) updateStatusBar(); },
      archive: {
        tree: async () => invoke("archive_tree", { id: await ensureConn(arcKey(c.conn, c.path)) }),
        open: (path, name) => openFile(arcKey(c.conn, c.path), path, name),
      },
    }, alive);
    if (!v) return;
    if (!alive()) { v.dispose(); return; }
    loading.remove(); fileView = v;
  } catch (e) {
    if (!alive()) return;
    if (!(e instanceof viewer.PreviewError)) console.error(e);
    const box = el("div", "view-msg", icon("file", 40, 1.2)), p = el("p"), b = el("button");
    p.textContent = e instanceof viewer.PreviewError ? e.message : `This file can't be previewed.\n${e instanceof Error ? e.message : e}`;
    const text = !c.info.binary && c.info.size <= TEXT_LIMIT;
    b.textContent = text ? "Show as text" : "Show as hex"; b.onclick = () => setMode(text ? "text" : "hex");
    box.append(p, b); content.replaceChildren(box);
  }
}

/** Clears the content area and returns where the editor goes: all of it, or the left half in Split. */
function editorHost(c: Tab): HTMLElement {
  content.textContent = "";
  if (c.mode !== "split") return content;
  const box = el("div", "md-split"), left = el("div", "md-edit");
  box.append(left); content.append(box);
  preview = new md.Preview(box, mdHost(c));
  return left;
}

/** What links and images in a Markdown preview can reach: the web via the system browser, files next to this one. */
function mdHost(c: Tab): md.PreviewHost {
  const base = c.untitled ? "" : parentOf(c.path);
  return {
    openUrl: url => { invoke("open_url", { url }).catch(e => ask("Couldn't open link", `${url}\n${e}`)); },
    openPath: async rel => {
      try {
        const path = await resolvePath(c.conn, rel, base), id = await ensureConn(c.conn);
        const st = await invoke<{ is_dir: boolean }>("file_stat", { id, path }).catch(() => null);
        if (!st) { await ask("Link not found", `There is no file at\n${path}`); return; }
        if (st.is_dir) { showSidebar(); await reveal(c.conn, path); return; }
        await openFile(c.conn, path, baseName(path)); reveal(c.conn, path);
      } catch (e) { await ask("Couldn't open link", String(e)); }
    },
    loadImage: async rel => {
      const path = await resolvePath(c.conn, rel, base), id = await ensureConn(c.conn);
      const info = await invoke<Info>("file_info", { id, path });
      if (info.size > 20 * 1024 * 1024) return null;
      const buf = await invoke<ArrayBuffer>("read_chunk", { id, path, offset: 0, len: info.size });
      const ext = path.split(".").pop()!.toLowerCase();
      const type = ext === "svg" ? "image/svg+xml" : ext === "jpg" ? "image/jpeg" : `image/${ext}`;
      return new Blob([buf], { type });
    },
  };
}

/** The Text / Hex / Grid / Split / Preview switch for the current tab. */
function syncSeg() {
  const c = current; if (!c) return;
  const textOk = !c.info.binary && c.info.size <= TEXT_LIMIT, mdOk = textOk && isMarkdown(c);
  segText.classList.toggle("on", c.mode === "text"); segHex.classList.toggle("on", c.mode === "hex"); segGrid.classList.toggle("on", c.mode === "grid");
  segSplit.classList.toggle("on", c.mode === "split"); segPreview.classList.toggle("on", c.mode === "preview");
  segText.disabled = c.info.size > TEXT_LIMIT;
  segGrid.hidden = !textOk || mdOk;
  segSplit.hidden = !mdOk; segPreview.hidden = !mdOk && !isViewable(c);
  if (isViewable(c)) { segText.hidden = c.info.binary; segGrid.hidden = true; if (c.mode === "view") segPreview.classList.add("on"); }
  else segText.hidden = false;
  const arc = isViewable(c) && viewer.kindOf(c.name) === "archive";
  segPreview.textContent = arc ? "Contents" : "Preview";
  segPreview.title = `${arc ? "What is in this archive" : isViewable(c) ? "Preview" : "Rendered Markdown"} (${key("⇧⌘V")})`;
}

function setMode(m: Tab["mode"]): Promise<unknown> | undefined {
  const text = m !== "hex" && m !== "view";
  if (m === "view" && !(current && isViewable(current))) return;
  if (!current || current.mode === m || (text && current.info.size > TEXT_LIMIT) || (text && m !== "text" && current.info.binary) || (m === "hex" && current.untitled)) return;
  if ((m === "split" || m === "preview") && !isMarkdown(current)) return;
  if (current.hex?.edits.size) return leaveHex(current, m);
  if (isEditMode(m) || m === "preview") { if (isMarkdown(current)) localStorage.setItem("mdMode", m); }
  if (isSvg(current) && (m === "text" || m === "view")) localStorage.setItem("svgMode", m);
  stash(); current.mode = m;
  return render().catch(e => (content.textContent = String(e)));
}
segText.onclick = () => setMode("text"); segHex.onclick = () => setMode("hex"); segGrid.onclick = () => setMode("grid");
segSplit.onclick = () => setMode("split"); segPreview.onclick = () => setMode(current && isViewable(current) ? "view" : "preview");
/** What to show instead of the preview or the hex view: text when the file is text. */
const plainMode = (t: Tab): Tab["mode"] => (t.info.binary || t.info.size > TEXT_LIMIT ? "hex" : "text");
/** ⇧⌘H: hex on / off. Leaving it returns to the preview for files that have one and aren't text. */
const toggleHex = () => { if (current) setMode(current.mode !== "hex" ? "hex" : isViewable(current) && current.info.binary ? "view" : "text"); };
/** ⇧⌘V: preview on / off. */
function togglePreview() {
  if (current && isViewable(current)) setMode(current.mode === "view" ? plainMode(current) : "view");
  else if (current && isMarkdown(current)) setMode(current.mode === "preview" ? "text" : "preview");
}

/** The tab's text with its own line endings, from the live editor or the stashed one; null for hex/unread tabs. */
function tabText(t: Tab): string | null {
  if (t === current && isEditMode(t.mode) && ed.view) return ed.getText();
  return t.state ? t.state.doc.toString().replace(/\n/g, ed.meta.eol) : null;
}

/** The menu accelerator and our own key handler can both fire for one key press. */
const lastRun = new Map<string, number>();
function once(name: string, fn: () => unknown) {
  const now = Date.now(); if (now - (lastRun.get(name) ?? 0) < 400) return;
  lastRun.set(name, now); fn();
}

async function save() {
  if (current?.untitled) return saveAs();
  if (!current || !current.dirty) return;
  if (isArc(current.conn)) return saveAs();   // archives are read-only: save a copy
  if (current.hex?.edits.size) return saveHex(current);
  const c = current, text = tabText(c); if (text === null) return;
  // Don't silently overwrite what another program wrote since we read the file.
  if (extMode !== "off" && c.disk) {
    const s = await diskStamp(c);
    if (s && s !== "gone" && !sameStamp(s, c.disk)
      && (await ask("File changed on disk", `“${c.name}” was changed by another program since you opened it.\nOverwrite it with your version?`, { ok: "Overwrite" })) === null) return;
    if (current !== c) return;
  }
  try { await invoke("write_text", { id: c.id, path: c.path, content: text, encoding: ed.meta.encoding }); setDirty(false); await stampTab(c); }
  catch (e) { await saveFailed(c, e); return; }
  if (c.mode === "hex") {   // the bytes on screen are from before the save
    await refreshInfo(c);
    if (current === c && c.mode === "hex") { syncSeg(); renderHex(c); updateStatusBar(); }
  }
}
saveBtn.onclick = save;

async function saveAs() {
  if (!current || current.mode === "hex" || (current.mode === "view" && !isSvg(current))) return;
  const c = current;
  let text = tabText(c) ?? (c.untitled ? "" : null);
  if (text === null) {   // opened in grid view and never edited: save the file's text as read
    try { text = (await invoke<string>("read_text", { id: c.id, path: c.path, encoding: ed.meta.encoding })).replace(/\r\n|\r|\n/g, ed.meta.eol); }
    catch (e) { await ask("Save As failed", String(e)); return; }
  }
  let to: string | null, conn = c.conn;
  const askRemote = async (rc: string, value: string, extra: { alt?: string } = {}) => {
    const r = await ask(c.untitled ? "Save" : "Save As", `Path on ${connLabel(rc)}`, { input: true, value, ...extra });
    if (r === ALT) return r;
    const p = r?.trim() || null;
    if (p && p !== c.path && (await invoke("file_stat", { id: await ensureConn(rc), path: p }).then(() => true, () => false))
      && (await ask("Replace file?", `“${baseName(p)}” already exists. Replace it?`)) === null) return null;
    return p;
  };
  if (c.untitled) {
    // Put a blank page next to whatever the sidebar is showing; on a server, offer this computer instead.
    const s = await currentScope().catch(() => ({ conn: "local", path: homePath }));
    const name = /\.[^.\s]+$/.test(c.name) ? c.name : c.name + ed.extFor(ed.meta.syntax);
    to = s.conn === "local" ? null : await askRemote(s.conn, joinPath(s.path || "/", name), { alt: "Save on this computer…" });
    if (s.conn !== "local" && to !== ALT) conn = s.conn;
    else { conn = "local"; to = await saveDialog({ title: "Save", defaultPath: joinPath(s.conn === "local" && s.path ? s.path : homePath, name) }); }
  } else if (isArc(c.conn)) {   // a copy on this computer, next to the archive when that is here
    const o = outermost(c.conn, c.path);
    conn = "local"; to = await saveDialog({ title: "Save As", defaultPath: joinPath(o.conn === "local" ? parentOf(o.path) : homePath, c.name) });
  } else if (c.conn === "local") {
    to = await saveDialog({ title: "Save As", defaultPath: c.path });   // the native dialog asks before replacing
  } else to = await askRemote(c.conn, c.path);
  if (!to || current !== c) return;
  let id: string;
  try { id = await ensureConn(conn); await invoke("write_text", { id, path: to, content: text, encoding: ed.meta.encoding }); }
  catch (e) { await ask("Save As failed", String(e)); return; }
  const other = tabs.find(t => t !== c && t.conn === conn && t.path === to); if (other) await closeTab(other, true);
  const oldName = c.name, wasUntitled = c.untitled;
  if (isArc(c.conn)) { ed.meta.readonly = false; ed.reconfigure(); }   // the copy can be edited
  c.conn = conn; c.id = id; c.untitled = false;
  c.path = to; c.name = baseName(to); c.info = { ...c.info, size: text.length };
  setDirty(false); addRecent(c.conn, c.path, c.name); await stampTab(c);
  if (isEditMode(c.mode) && (wasUntitled ? ed.meta.syntax === "None" : oldName.split(".").pop() !== c.name.split(".").pop())) await ed.setSyntax("AUTO", c.name);
  infoBtn.hidden = segHex.hidden = false; syncSeg();
  syncMenu(); updateStatusBar(); renderTabs(); renderCrumbs();
  dropArchives();
  await refreshDir(c.conn, parentOf(to));
}

// ======================= files changed by other programs =======================
// Each open file remembers its size and modified time as we last read or saved it. Local files are
// checked every 2 s, files on servers every 15 s, and all of them when FolderPad comes to the front.
// A change shows on the tab and is asked about when the tab is in front and the window has focus.
type Stamp = { size: number; mtime: number | null };
type ExtMode = "ask" | "auto" | "off";
let extMode: ExtMode = (["ask", "auto", "off"] as const).find(m => m === localStorage.getItem("extChange")) ?? "ask";
function setExtMode(m: ExtMode) {
  if (!["ask", "auto", "off"].includes(m)) return;
  extMode = m; localStorage.setItem("extChange", m);
  if (m === "off") { for (const t of tabs) t.ext = undefined; renderTabs(); }
  else { for (const t of tabs) void stampTab(t); }   // start from what is on disk now
}
const sameStamp = (a: Stamp, b: Stamp) => a.size === b.size && a.mtime === b.mtime;
const MISSING = /no such file|not found|cannot find|os error [23]\b/i;
/** The file's stamp, "gone" if it no longer exists, or null if we can't tell right now (server offline…). */
async function diskStamp(t: Tab): Promise<Stamp | "gone" | null> {
  try {
    const st = await invoke<{ size: number; is_dir: boolean; modified: number | null; modified_ms?: number | null }>("file_stat", { id: t.id, path: t.path });
    return st.is_dir ? "gone" : { size: st.size, mtime: st.modified_ms ?? st.modified };
  } catch (e) { return MISSING.test(String(e)) ? "gone" : null; }
}
async function stampTab(t: Tab) {
  if (t.untitled || isArc(t.conn)) return;   // for files in an archive, the archive is what changes
  const s = await diskStamp(t);
  if (s && s !== "gone") { t.disk = s; t.ext = undefined; }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let checking = false;
async function checkTabs(remoteToo: boolean) {
  if (extMode === "off" || checking) return;
  checking = true;
  let marked = false;
  try {
    for (const t of [...tabs]) {
      if (t.untitled || !t.disk || t.ext) continue;
      if (t.conn !== "local" && (!remoteToo || live.get(t.conn) !== t.id)) continue;   // never reconnect just to look
      let s = await diskStamp(t);
      // Many programs save by writing a temporary file and renaming it over the old one: look twice.
      if (s === "gone") { await sleep(700); s = await diskStamp(t); }
      if (s === null || !tabs.includes(t) || !t.disk) continue;
      if (s === "gone") { t.ext = "deleted"; marked = true; }
      else if (!sameStamp(s, t.disk)) { t.ext = "changed"; marked = true; }
    }
  } finally { checking = false; }
  if (marked) renderTabs();
  handlePending();
}
let handling = false;
/** Asks about the front tab's file if another program changed it, once nothing else needs the user. */
async function handlePending() {
  const t = current;
  if (handling || extMode === "off" || !t?.ext || !document.hasFocus() || document.querySelector("dialog[open]")) return;
  handling = true;
  try { await resolveExternal(t); }
  catch (e) { console.error(e); }
  finally { handling = false; }
  renderTabs();
}
/** Marks a tab unsaved, so Save writes the version on screen. Hex tabs only ever save changed bytes: they stay as they are. */
function keepMine(t: Tab) {
  if (t.dirty || (t.mode === "hex" && t.hex?.unlocked) || tabText(t) === null) return;
  if (t === current) setDirty(true); else { t.dirty = true; renderTabs(); }
}
async function resolveExternal(t: Tab) {
  const s = await diskStamp(t);   // look again: it may be back, or changed back
  if (s === null) return;          // can't tell now; keep the mark and try later
  if (s !== "gone" && t.disk && sameStamp(s, t.disk)) { t.ext = undefined; return; }
  t.ext = undefined;
  const bytes = t.hex?.edits.size ?? 0;
  if (s === "gone") {
    t.disk = undefined;   // stop watching until it is saved again
    if (bytes) {   // there is no file left to put the changed bytes in
      if ((await ask("File deleted", `“${t.name}” was deleted, moved or renamed by another program, so your ${nBytes(bytes)} can't be saved unless it comes back.\nKeep it open?`,
        { ok: "Keep Open", cancel: "Close Tab" })) === null) await closeTab(t, true);
      return;
    }
    const r = await ask("File deleted", `“${t.name}” was deleted, moved or renamed by another program.\nKeep it open? Saving will create it again.`,
      { ok: "Keep Open", cancel: "Close Tab" });
    if (r === null) await closeTab(t); else keepMine(t);
    return;
  }
  if (!t.dirty && extMode === "auto") { await reloadTab(t, s); return; }
  const r = bytes
    ? await ask("File changed on disk", `“${t.name}” was changed by another program, and you have ${nBytes(bytes)} not saved yet.\nReload it and lose your changes, or keep them on top of the new version?`,
        { ok: "Reload and Discard Mine", cancel: "Keep Mine" })
    : t.dirty
    ? await ask("File changed on disk", `“${t.name}” was changed by another program, and you have unsaved changes here.\nReload it and lose your changes, or keep your version? If you keep yours, saving overwrites the other program's changes.`,
        { ok: "Reload and Discard Mine", cancel: "Keep Mine" })
    : await ask("File changed on disk", `“${t.name}” was changed by another program.\nReload it?`, { ok: "Reload", cancel: "Keep This Version" });
  if (r !== null) await reloadTab(t, s);
  else if (bytes) { t.disk = s; await rebaseHex(t); }
  else { t.disk = s; keepMine(t); }   // don't ask again about this version
}
/** Reads the file again. In the editor this is one undoable change, so ⌘Z brings the old text back. */
async function reloadTab(t: Tab, s: Stamp) {
  try {
    const info = await invoke<Info>("file_info", { id: t.id, path: t.path });
    t.info = info; t.disk = s; t.ext = undefined;
    const textOk = !info.binary && info.size <= TEXT_LIMIT;
    if (t === current && isEditMode(t.mode) && ed.view && textOk) {
      const text = await invoke<string>("read_text", { id: t.id, path: t.path, encoding: ed.meta.encoding });
      if (current !== t || !ed.view) return;
      const v = ed.view, head = v.state.selection.main.head, top = v.scrollDOM.scrollTop;
      ed.meta.eol = ed.detectEol(text);
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text }, userEvent: "reload",
        selection: { anchor: Math.min(head, v.state.toText(text).length) } });
      v.scrollDOM.scrollTop = top;
      setDirty(false); syncMenu(); updateStatusBar();
    } else {
      t.state = undefined; t.dirty = false; t.hex?.discard();
      if (!textOk && t.mode !== "hex" && t.mode !== "view") t.mode = "hex";
      if (t === current) { setDirty(false); await render(); }
    }
  } catch (e) { await ask("Reload failed", String(e)); }
  renderTabs();
}
let remoteTick = 0;
setInterval(() => { remoteTick = (remoteTick + 1) % 8; checkTabs(remoteTick === 0); }, 2000);
addEventListener("focus", () => checkTabs(true));
getCurrentWindow().onFocusChanged(e => { if (e.payload) checkTabs(true); }).catch(() => {});

// ---- beautify ----
const ARC_READONLY = `Files inside an archive are read-only. Save As (${key("⇧⌘S")}) makes a copy you can edit.`;
/** Pretty-prints the selection, or the whole document when nothing is selected. One undo step. */
async function runBeautify() {
  if (!current || !isEditMode(current.mode) || !ed.view) return;
  if (ed.meta.readonly) { await ask("Beautify", isArc(current.conn) ? ARC_READONLY : "Editing is turned off for this file (Format ▸ Prevent Editing)."); return; }
  const v = ed.view, sel = v.state.selection.main, whole = sel.empty;
  const src = whole ? v.state.doc.toString() : v.state.sliceDoc(sel.from, sel.to);
  if (!src.trim()) return;
  const kind = beautify.detect(ed.meta.syntax, src);
  if (!kind) {
    await ask("Beautify", `There is no formatter for ${ed.meta.syntax === "None" ? "plain text" : ed.meta.syntax}.\nPick SQL, JSON, XML, HTML, CSS, JavaScript, TypeScript, YAML or Markdown in Format ▸ Syntax and try again.`);
    return;
  }
  let out: string;
  try { out = await beautify.format(src, kind, ed.prefs.tabWidth); }
  catch (e) { await ask(`Couldn't beautify ${kind.label}`, String(e)); return; }
  if (ed.view !== v) return;
  out = out.replace(/\n+$/, "") + (whole && /\n$/.test(src) ? "\n" : "");
  if (out !== src) {
    const from = whole ? 0 : sel.from, to = whole ? v.state.doc.length : sel.to;
    v.dispatch({ changes: { from, to, insert: out }, userEvent: "input.format", scrollIntoView: true,
      selection: whole ? { anchor: Math.min(sel.head, out.length) } : { anchor: from, head: from + out.length } });
  }
  if (ed.meta.syntax === "None") { await ed.setSyntax(kind.label); syncMenu(); updateStatusBar(); }
  v.focus();
}
beautifyBtn.onclick = () => runBeautify();

// ---- hex ----
// Opens locked. Unlocked, typing replaces bytes (src/hex.ts); Save writes only the changed ones in place.
const lockBtn = $<HTMLButtonElement>("hex-lock");
let hexView: hex.HexView | null = null;
const nBytes = (n: number) => `${n.toLocaleString()} changed byte${n === 1 ? "" : "s"}`;
const hexStatus = (t: Tab) => `Binary · ${t.hex?.unlocked ? "editing" : "locked"}` + (t.hex?.edits.size ? ` · ${nBytes(t.hex.edits.size)}` : "");

function renderHex(c: Tab) {
  const doc = c.hex ??= new hex.HexDoc();
  if (c.dirty && !doc.edits.size) doc.unlocked = false;   // text changed since: unlocking asks to save it first
  hexView = hex.mountHex(content, doc, {
    size: c.info.size,
    read: (offset, len) => invoke<ArrayBuffer>("read_chunk", { id: c.id, path: c.path, offset, len }),
    onEdit: () => {
      c.state = undefined;   // clean text from before the change: read it again when it is shown next
      if (c === current) { if (c.dirty !== doc.edits.size > 0) setDirty(doc.edits.size > 0); updateStatusBar(); }
    },
    onCaret: () => { if (c === current) updateStatusBar(); },
  });
  syncHexLock();
}
function syncHexLock() {
  const on = !!current?.hex?.unlocked;
  lockBtn.hidden = current?.mode !== "hex";
  lockBtn.innerHTML = icon(on ? "unlock" : "lock", 14, 1.8) + `<span>${on ? "Lock" : "Unlock"}</span>`;
  lockBtn.classList.toggle("on", on);
  lockBtn.title = on ? "Editing is on. Click to lock the bytes again" : "The bytes are locked. Click to edit them";
}
async function toggleHexLock() {
  const c = current; if (c?.mode !== "hex" || !c.hex) return;
  if (!c.hex.unlocked) {
    if (isArc(c.conn)) { await ask("Hex mode", "Files inside an archive are read-only.", { noCancel: true }); return; }
    if (ed.meta.readonly) { await ask("Hex mode", "Editing is turned off for this file (Format ▸ Prevent Editing)."); return; }
    if (c.dirty && !c.hex.edits.size) {   // unsaved text: the bytes shown here are still the old ones
      if ((await ask("Unsaved text changes", `“${c.name}” has changes from the Text view that aren't saved yet. Save them before editing the bytes?`, { ok: "Save and Unlock" })) === null) return;
      await save();
      if (c.dirty || current !== c || c.mode !== "hex") return;
    }
  }
  c.hex.unlocked = !c.hex.unlocked;
  syncHexLock(); hexView?.redraw(); updateStatusBar();
  if (c.hex.unlocked) hexView?.focus();
}
lockBtn.onclick = () => toggleHexLock();

/** Size, binary or not: may differ after bytes changed. */
async function refreshInfo(t: Tab) {
  try { t.info = await invoke<Info>("file_info", { id: t.id, path: t.path }); } catch { /* keep what we had */ }
}
async function saveHex(c: Tab) {
  const doc = c.hex!;
  if (extMode !== "off" && c.disk) {
    const s = await diskStamp(c);
    if (s && s !== "gone" && !sameStamp(s, c.disk)
      && (await ask("File changed on disk", `“${c.name}” was changed by another program since you opened it.\nWrite your ${nBytes(doc.edits.size)} into the new version?`, { ok: "Write" })) === null) return;
  }
  const snap = doc.snapshot(), view = hexView;
  try { await invoke("write_patches", { id: c.id, path: c.path, patches: hex.patchesOf(snap) }); }
  catch (e) { await saveFailed(c, e); return; }
  doc.saved(snap); if (view === hexView) view?.written(snap);
  c.dirty = doc.edits.size > 0;
  await Promise.all([stampTab(c), refreshInfo(c)]);
  if (current === c) { setDirty(doc.edits.size > 0); syncSeg(); updateStatusBar(); } else renderTabs();
}
/** Keeps the changed bytes on top of a file another program rewrote. */
async function rebaseHex(t: Tab) {
  await refreshInfo(t);
  const lost = t.hex!.rebase(t.info.size);
  t.dirty = t.hex!.edits.size > 0;
  if (t === current) { setDirty(t.dirty); await render(); } else renderTabs();
  if (lost) await ask("File is shorter now", `“${t.name}” now ends earlier, so ${nBytes(lost)} past its new end had to be dropped.`, { noCancel: true });
}
/** The other views read the file from disk, so changed bytes are saved or dropped first. */
async function leaveHex(c: Tab, m: Tab["mode"]) {
  const r = await ask("Unsaved byte changes", `Save the ${nBytes(c.hex!.edits.size)} in “${c.name}” before leaving the hex view?`, { ok: "Save", alt: "Don't Save" });
  if (r === null || current !== c) return;
  if (r === ALT) { c.hex!.discard(); setDirty(false); } else await save();
  if (!c.hex!.edits.size && current === c) await setMode(m);
}

// ======================= find in this file =======================
const findPrev = $<HTMLButtonElement>("find-prev"), findNext = $<HTMLButtonElement>("find-next");
findPrev.innerHTML = icon("chevron-up", 14, 2.2); findNext.innerHTML = icon("chevron-down", 14, 2.2);
function syncFindField() {
  $("find-field").classList.toggle("has", !!findQ.value);
  findPrev.disabled = findNext.disabled = !findQ.value;
}
function stepFind(dir: "next" | "prev") { ed.find[dir](); updateFindCount(); }
function updateFindCount() {
  const { count, index } = ed.matchStats();
  $("find-count").textContent = findQ.value ? (count ? `${index}/${count}` : "0") : "";
  syncFindField();
}
const pushQuery = () => { ed.setQuery(findQ.value, $<HTMLInputElement>("repl-q").value); updateFindCount(); };
findQ.oninput = pushQuery;
findQ.onkeydown = e => {
  if (e.key === "Enter") { e.preventDefault(); stepFind(e.shiftKey ? "prev" : "next"); }
  else if (e.key === "Escape") { findQ.value = ""; ed.clearQuery(); updateFindCount(); ed.view?.focus(); }
};
$("find-nav").onmousedown = e => e.preventDefault();   // keep the focus (and caret) where it is
findPrev.onclick = () => stepFind("prev");
findNext.onclick = () => stepFind("next");
function focusFind() { if (!current || !isEditMode(current.mode)) return; findQ.focus(); findQ.select(); }
$("repl-q").oninput = pushQuery;
$("repl-one").onclick = () => { ed.find.replaceOne(); updateFindCount(); };
$("repl-all").onclick = () => { ed.find.replaceAll(); updateFindCount(); };
$("repl-close").onclick = () => ($("replace-bar").hidden = true);
function showReplace() { if (!current || !isEditMode(current.mode)) return; $("replace-bar").hidden = false; $<HTMLInputElement>("repl-q").focus(); }

// ======================= info popover =======================
const pop = $("info-pop");
const fmtDate = (s?: number | null) => (s ? new Date(s * 1000).toLocaleString() : "—");
function fmtMode(mode?: number | null) {
  if (mode == null) return "—";
  const rwx = "rwxrwxrwx".split("").map((ch, i) => (mode & (1 << (8 - i)) ? ch : "-")).join("");
  return `${rwx}  (${(mode & 0o777).toString(8).padStart(3, "0")})`;
}
async function toggleInfo() {
  if (!current || current.untitled) return;
  if (!pop.hidden) { pop.hidden = true; return; }
  const c = current;
  const st = await invoke<{ size: number; is_symlink: boolean; modified: number | null; created: number | null; mode: number | null }>("file_stat", { id: c.id, path: c.path }).catch(() => null);
  if (!st) return;
  const rows: [string, string][] = [
    ["Name", c.name], ["Path", c.path], ["Connection", connLabel(c.conn)],
    ["Size", `${fmtSize(st.size)} (${st.size.toLocaleString()} bytes)`],
    ["Kind", (c.info.binary ? "Binary" : "Text") + (st.is_symlink ? " · symlink" : "")],
    ["Modified", fmtDate(st.modified)], ["Created", fmtDate(st.created)], ["Permissions", fmtMode(st.mode)],
  ];
  if (isEditMode(c.mode) && ed.view) rows.push(["Encoding", ed.meta.encoding.toUpperCase()], ["Line endings", { "\n": "LF (Unix)", "\r\n": "CRLF (Windows)", "\r": "CR (classic Mac)" }[ed.meta.eol]!],
    ["Lines", ed.view.state.doc.lines.toLocaleString()], ["Syntax", ed.meta.syntax]);
  pop.textContent = ""; pop.append(el("h4", "", "File info"));
  const tbl = el("table");
  for (const [k, v] of rows) { const tr = tbl.insertRow(); tr.insertCell().textContent = k; tr.insertCell().textContent = v; }
  const tr = tbl.insertRow(); tr.insertCell().textContent = "SHA-256";
  const cell = tr.insertCell(), btn = el("button", "", "Compute");
  btn.onclick = async () => { btn.disabled = true; cell.textContent = "Computing…"; try { cell.textContent = await invoke<string>("file_hash", { id: c.id, path: c.path }); } catch (e) { cell.textContent = String(e); } };
  cell.append(btn); pop.append(tbl); pop.hidden = false;
}
infoBtn.onclick = ev => { ev.stopPropagation(); toggleInfo(); };
document.addEventListener("mousedown", ev => { if (!pop.hidden && !pop.contains(ev.target as Node) && !infoBtn.contains(ev.target as Node)) pop.hidden = true; });

// ======================= context menu =======================
const ctx = $("ctx");
function showCtx(ev: MouseEvent, items: [string, () => void][]) {
  ctx.textContent = "";
  for (const [label, fn] of items) { const d = el("div"); d.textContent = label; d.onclick = () => { ctx.hidden = true; fn(); }; ctx.append(d); }
  // Measure at the corner, where the window edges can't squeeze the menu, then place it so that all of it shows.
  ctx.style.left = ctx.style.top = "0"; ctx.hidden = false; ctx.scrollTop = 0;
  const { width, height } = ctx.getBoundingClientRect(), gap = 6;
  const fit = (at: number, size: number, room: number) => Math.max(gap, Math.min(at, room - size - gap));
  const above = ev.clientY + height + gap > innerHeight && ev.clientY - height >= gap;
  ctx.style.left = fit(ev.clientX, width, innerWidth) + "px";
  ctx.style.top = fit(above ? ev.clientY - height : ev.clientY, height, innerHeight) + "px";
}
addEventListener("resize", () => { ctx.hidden = true; });
addEventListener("mousedown", ev => { if (!ctx.contains(ev.target as Node)) ctx.hidden = true; });

// ======================= find in files (4c) =======================
type Scope = { conn: string; path: string };
let scope: Scope | null = null, searching = false, sid = 0, hitCount = 0, fileCount = 0;
let searchMode = false, caseOn = false, regexOn = false, debounce: number | undefined;
const fifQ = $<HTMLInputElement>("fif-q"), fifRes = $("fif-results");
const groups = new Map<string, { box: HTMLElement; n: HTMLElement; count: number }>();
const hitRows: HTMLElement[] = [];
let hitSel = -1;

function setSearchMode(on: boolean) {
  searchMode = on;
  $("search-panel").hidden = !on; trees.hidden = on;
  $("fif-btn").classList.toggle("on", on);
  if (!on) cancelSearch();
}
function scopeLabel(s: Scope) {
  let p = s.path || "/";
  if (s.conn === "local" && homePath && p.startsWith(homePath)) p = "~" + p.slice(homePath.length);
  return s.conn === "local" ? p : `${connLabel(s.conn)}:${p}`;
}
async function openSearch(s?: Scope) {
  s ??= await currentScope();
  scope = s; showSidebar(); setSearchMode(true);
  $("fif-scope").textContent = "in " + scopeLabel(s);
  fifQ.focus(); fifQ.select();
  if (fifQ.value) runSearch();
}
function cancelSearch() { if (searching) { invoke("cancel_search"); searching = false; sid++; updateFifCount(); } }
function updateFifCount() {
  const c = $("fif-count"); c.textContent = "";
  if (searching) { c.append(document.createTextNode("Searching… ")); const b = el("button", "", "Cancel"); b.style.color = "var(--accent)"; b.onclick = cancelSearch; c.append(b); }
  else if (fifQ.value && scope) c.textContent = `${hitCount} result${hitCount === 1 ? "" : "s"} · ${fileCount} file${fileCount === 1 ? "" : "s"}`;
}
async function runSearch() {
  if (!scope) return;
  fifRes.textContent = ""; groups.clear(); hitRows.length = 0; hitSel = -1; hitCount = fileCount = 0;
  if (!fifQ.value) { searching = false; updateFifCount(); return; }
  const mine = ++sid; searching = true; updateFifCount();
  try {
    const id = await ensureConn(scope.conn);
    await invoke("search_files", { id, root: scope.path, query: fifQ.value, caseSensitive: caseOn, regex: regexOn, sid: mine });
  } catch (e) { if (mine === sid) { searching = false; fifRes.append(el("div", "err", String(e))); updateFifCount(); } }
}
type Hit = { sid: number; path: string; name: string; line: number; text: string; start: number; end: number };
listen<Hit>("search-hit", ({ payload: h }) => {
  if (h.sid !== sid || !scope) return;
  let g = groups.get(h.path);
  if (!g) {
    const box = el("div"), head = el("div", "fhead", `<span class="chev open">${icon("chevron", 10, 3)}</span>`);
    const nm = el("span"); nm.textContent = h.name; nm.title = h.path;
    const n = el("span", "n"); head.append(nm, n); box.append(head);
    const hits = el("div"); box.append(hits);
    head.onclick = () => { hits.hidden = !hits.hidden; head.querySelector(".chev")!.classList.toggle("open", !hits.hidden); };
    fifRes.append(box); g = { box: hits, n, count: 0 }; groups.set(h.path, g); fileCount++;
  }
  g.count++; g.n.textContent = String(g.count); hitCount++;
  const r = el("div", "hit"); r.dataset.i = String(hitRows.length);
  const tx = el("span", "tx");
  tx.append(document.createTextNode(h.text.slice(0, h.start)));
  const m = el("mark"); m.textContent = h.text.slice(h.start, h.end); tx.append(m, document.createTextNode(h.text.slice(h.end)));
  r.append(el("span", "ln", String(h.line)), tx);
  const idx = hitRows.length; hitRows.push(r);
  r.onclick = () => pickHit(idx, h);
  hitData[idx] = h;
  g.box.append(r); updateFifCount();
});
const hitData: Hit[] = [];
listen<{ sid: number }>("search-done", ({ payload }) => { if (payload.sid === sid) { searching = false; updateFifCount(); if (!hitCount) fifRes.append(el("div", "hint", "No results")); } });

async function pickHit(i: number, h: Hit) {
  hitRows[hitSel]?.classList.remove("sel"); hitSel = i; hitRows[i].classList.add("sel"); hitRows[i].scrollIntoView({ block: "nearest" });
  if (!scope) return;
  if (!(current && current.conn === scope.conn && current.path === h.path)) await openFile(scope.conn, h.path, h.name);
  if (current?.path === h.path && (current.mode === "preview" || (current.mode === "view" && isSvg(current)))) await setMode("text");
  if (current?.path === h.path && isEditMode(current.mode)) ed.goToLine(h.line);
}
fifQ.oninput = () => { clearTimeout(debounce); debounce = window.setTimeout(runSearch, 250); };
$("search-panel").addEventListener("keydown", e => {
  const ke = e as KeyboardEvent;
  if (ke.key === "Enter") { clearTimeout(debounce); runSearch(); }
  else if (ke.key === "Escape") { setSearchMode(false); }
  else if ((ke.key === "ArrowDown" || ke.key === "ArrowUp") && hitRows.length) {
    ke.preventDefault();
    const n = Math.max(0, Math.min(hitRows.length - 1, hitSel + (ke.key === "ArrowDown" ? 1 : -1)));
    pickHit(n, hitData[n]);
  }
});
$("fif-case").onclick = () => { caseOn = !caseOn; $("fif-case").classList.toggle("on", caseOn); runSearch(); };
$("fif-regex").onclick = () => { regexOn = !regexOn; $("fif-regex").classList.toggle("on", regexOn); runSearch(); };
$("fif-btn").onclick = () => (searchMode ? setSearchMode(false) : openSearch());

// ======================= command palette (⌘K / ⌘P) =======================
type PalItem = { kind: "recent" | "file" | "action"; label: string; sub?: string; run: () => void; shortcut?: string };
const pal = $("palette"), palQ = $<HTMLInputElement>("pal-q"), palRes = $("pal-results");
const index = new Map<string, { at: number; files: { name: string; path: string }[]; loading?: boolean }>();
let palItems: PalItem[] = [], palIdx = 0, palFilesOnly = false, palScope: Scope | null = null;

async function palScopeNow(): Promise<Scope> {
  if (!isVirtual(rail)) { const r = railRoot(rail); return { conn: r.conn, path: await r.path() }; }
  if (current && isArc(current.conn)) { const o = outermost(current.conn, current.path); return { conn: o.conn, path: parentOf(o.path) }; }
  return { conn: current?.conn ?? "local", path: current && !current.untitled ? current.path.replace(/[\\/][^\\/]*$/, "") || "/" : homePath };
}
async function loadIndex(s: Scope) {
  const k = ckey(s.conn, s.path), have = index.get(k);
  if (have && (have.loading || Date.now() - have.at < 60000)) return;
  const rec = { at: Date.now(), files: have?.files ?? [], loading: true }; index.set(k, rec);
  try {
    const id = await ensureConn(s.conn);
    rec.files = await invoke<{ name: string; path: string }[]>("list_files", { id, root: s.path, limit: 30000 });
  } catch { /* leave whatever we had */ }
  rec.loading = false; rec.at = Date.now();
  if (!pal.hidden) palRefresh();
}
function fuzzy(q: string, name: string, path: string): number {
  q = q.toLowerCase(); const n = name.toLowerCase();
  if (!q) return 1;
  const at = n.indexOf(q);
  if (at >= 0) return 1000 - at * 2 - n.length + (at === 0 ? 200 : 0);
  const hay = path.toLowerCase(); let qi = 0, score = 0, last = -2;
  for (let i = 0; i < hay.length && qi < q.length; i++) if (hay[i] === q[qi]) { score += i === last + 1 ? 8 : 2; last = i; qi++; }
  return qi === q.length ? score - hay.length * 0.05 : -1;
}
function palRefresh() {
  const q = palQ.value.trim(); palItems = [];
  const rec = palScope ? index.get(ckey(palScope.conn, palScope.path)) : undefined;
  if (!q) {
    for (const r of recents.filter(r => r.conn === "local" || saved.some(c => c.id === r.conn)).slice(0, 8)) {
      const dir = parentOf(r.path);
      palItems.push({ kind: "recent", label: r.name, sub: r.conn === "local" ? (homePath && dir.startsWith(homePath) ? "~" + dir.slice(homePath.length) : dir) : `${connLabel(r.conn)}: ${dir}`,
        run: async () => { await openFile(r.conn, r.path, r.name); reveal(r.conn, r.path); } });
    }
  }
  const files = (!q ? [] : rec?.files ?? []).map(f => ({ f, s: fuzzy(q, f.name, f.path) })).filter(x => x.s >= 0).sort((a, b) => b.s - a.s).slice(0, 40);
  for (const { f } of files) {
    const dir = f.path.slice(0, f.path.length - f.name.length).replace(/[\\/]$/, "");
    palItems.push({ kind: "file", label: f.name, sub: palScope && palScope.conn === "local" && homePath && dir.startsWith(homePath) ? "~" + dir.slice(homePath.length) : dir,
      run: async () => { const c = palScope!.conn; await openFile(c, f.path, f.name); reveal(c, f.path); } });
  }
  if (!palFilesOnly) {
    if (q) palItems.push({ kind: "action", label: `Search “${q}” in contents`, shortcut: key("⇧⌘F"), run: () => { fifQ.value = q; openSearch(palScope ?? undefined); runSearch(); } });
    const acts: PalItem[] = [];
    acts.push({ kind: "action", label: "New blank page", shortcut: key("⌘T"), run: () => newBlank() });
    if (!isVirtual(rail)) acts.push({ kind: "action", label: "Go to folder…", shortcut: key("⇧⌘L"), run: () => focusPathBar() });
    if (current && isEditMode(current.mode)) acts.push({ kind: "action", label: "Beautify (format SQL, JSON, XML…)", shortcut: isMac ? "⌥⇧F" : "Shift+Alt+F", run: () => runBeautify() });
    if (current && !current.untitled) {
      if (current.conn === "local") { const c = current; acts.push({ kind: "action", label: "Open in default app", run: () => openInDefaultApp(c) }); }
      acts.push({ kind: "action", label: "Reveal in sidebar", run: () => { showSidebar(); reveal(current!.conn, current!.path); } });
      acts.push({ kind: "action", label: current.mode !== "hex" ? "Show as hex" : isViewable(current) && current.info.binary ? "Show preview" : "Show as text", shortcut: key("⇧⌘H"), run: toggleHex });
      if (current.mode === "hex") acts.push({ kind: "action", label: current.hex?.unlocked ? "Lock hex editing" : "Unlock hex editing", run: () => toggleHexLock() });
      if (isViewable(current) && !current.info.binary) acts.push({ kind: "action", label: current.mode === "view" ? "Show as text" : "Show preview", shortcut: key("⇧⌘V"), run: togglePreview });
      if (!current.info.binary && current.info.size <= TEXT_LIMIT && !isViewable(current)) acts.push({ kind: "action", label: current.mode === "grid" ? "Show as text" : "Show as table (CSV / fixed width)", run: () => setMode(current!.mode === "grid" ? "text" : "grid") });
      acts.push({ kind: "action", label: "File info", shortcut: key("⌘I"), run: toggleInfo });
    }
    if (current && isMarkdown(current) && !current.info.binary && current.info.size <= TEXT_LIMIT) {
      acts.push({ kind: "action", label: current.mode === "preview" ? "Edit Markdown" : "Preview Markdown", shortcut: key("⇧⌘V"), run: togglePreview });
      acts.push({ kind: "action", label: current.mode === "split" ? "Close side-by-side preview" : "Markdown: edit and preview side by side", run: () => setMode(current!.mode === "split" ? "text" : "split") });
    }
    if (tabs.length) acts.push({ kind: "action", label: "Close all tabs", shortcut: key("⇧⌘W"), run: () => closeTabs([...tabs]) });
    if (tabs.length > 1) acts.push({ kind: "action", label: "Close all tabs but this", run: closeOthers });
    acts.push({ kind: "action", label: "Font and size…", run: () => chooseFont() });
    acts.push({ kind: "action", label: "Add connection…", run: () => openNewConn() });
    for (const a of acts) if (!q || a.label.toLowerCase().includes(q.toLowerCase())) palItems.push(a);
  }
  palIdx = Math.min(palIdx, Math.max(0, palItems.length - 1));
  palDraw(rec?.loading ?? false, !!q);
}
function palDraw(loading: boolean, _hasQ: boolean) {
  palRes.textContent = "";
  let lastKind = "";
  palItems.forEach((it, i) => {
    if (it.kind !== lastKind) { lastKind = it.kind; palRes.append(el("div", "pal-head", it.kind === "recent" ? "Recent" : it.kind === "file" ? "Files" : "Actions")); }
    const r = el("div", "pal-row" + (i === palIdx ? " on" : ""), icon(it.kind === "action" ? "search" : "file", 15, 1.6));
    const n = el("span"); n.textContent = it.label; r.append(n);
    const sub = el("span", "sub"); sub.textContent = it.shortcut ?? it.sub ?? ""; if (sub.textContent) r.append(sub);
    r.onmousemove = () => { if (palIdx !== i) { palIdx = i; palRes.querySelector(".pal-row.on")?.classList.remove("on"); r.classList.add("on"); } };
    r.onclick = () => palRun(i);
    palRes.append(r);
  });
  if (loading) palRes.append(el("div", "pal-head", "Indexing files…"));
  else if (!palItems.length) palRes.append(el("div", "pal-head", "No matches"));
  palRes.querySelector(".pal-row.on")?.scrollIntoView({ block: "nearest" });
}
function palRun(i: number) { const it = palItems[i]; if (!it) return; closePalette(); it.run(); }
async function openPalette(filesOnly: boolean) {
  palFilesOnly = filesOnly; palQ.value = ""; palIdx = 0; pal.hidden = false; palQ.focus();
  palQ.placeholder = filesOnly ? "Go to file…" : "Go to file or run a command…";
  palScope = await palScopeNow(); palRefresh(); loadIndex(palScope);
}
function closePalette() { pal.hidden = true; }
palQ.oninput = () => { palIdx = 0; palRefresh(); };
palQ.onkeydown = e => {
  if (e.key === "ArrowDown") { e.preventDefault(); palIdx = Math.min(palItems.length - 1, palIdx + 1); palDraw(false, !!palQ.value); }
  else if (e.key === "ArrowUp") { e.preventDefault(); palIdx = Math.max(0, palIdx - 1); palDraw(false, !!palQ.value); }
  else if (e.key === "Enter") { e.preventDefault(); palRun(palIdx); }
  else if (e.key === "Escape") closePalette();
};
pal.addEventListener("mousedown", e => { if (e.target === pal) closePalette(); });

// ======================= menu (Format / Find) =======================
function syncMenu() {
  const p = ed.prefs, on: string[] = [`theme:${p.theme}`, `tab:${p.tabWidth}`, `dir:${p.rtl ? "rtl" : "ltr"}`,
    `eol:${{ "\n": "lf", "\r\n": "crlf", "\r": "cr" }[ed.meta.eol]}`, `enc:${ed.meta.encoding}`, `syntax:${ed.meta.syntax === "AUTO" ? "None" : ed.meta.syntax}`];
  if (p.invisibles) on.push("invisibles"); if (p.guides) on.push("guides"); if (p.pageGuide) on.push("pageguide");
  if (p.wrap) on.push("wrap"); if (ed.meta.readonly) on.push("readonly");
  if (explorerMenuOn()) on.push("explorer-menu");
  if (sidePinned) on.push("sidebar-pin");
  on.push(`extchange:${extMode}`);
  if (updateAuto) on.push("update:auto");
  invoke("set_menu_checks", { on });
}
async function onMenu(id: string) {
  const p = ed.prefs, kind = id.split(":")[0], val = id.slice(id.indexOf(":") + 1);
  if (kind === "tab" && !/^\d+$/.test(val)) {   // tab:2, tab:4… is the tab width, below
    if (val === "close") { if (current) closeTab(current); }
    else if (val === "closeall") once("closeall", () => closeTabs([...tabs]));
    else if (val === "closeothers") closeOthers();
    else cycleTab(val === "next" ? 1 : -1);
    return;
  }
  if (kind === "file") {
    if (val === "save") once("save", save);
    else if (val === "saveas") once("saveas", saveAs);
    else if (val === "refresh") refreshView();
    else if (val === "newblank") once("newblank", newBlank);
    else if (val === "goto") focusPathBar();
    else if (val === "sidebar") once("sidebar", toggleSidebar);
    else { const s = await currentScope(); createItem(s.conn, s.path, val === "newfolder"); }
    return;
  }
  if (id === "font:choose") { chooseFont(); return; }
  if (id === "sidebar-pin") { setPinned(!sidePinned); return; }
  if (kind === "update") {
    if (val === "check") once("update", () => checkForUpdates(false));
    else { updateAuto = !updateAuto; localStorage.setItem("updateAuto", updateAuto ? "on" : "off"); syncMenu(); }
    return;
  }
  if (kind === "extchange") { setExtMode(val as ExtMode); syncMenu(); return; }
  if (fileView && ["font:bigger", "font:smaller", "font:reset"].includes(id)) { fileView.zoom(val === "bigger" ? 1 : val === "smaller" ? -1 : 0); return; }
  if (id === "beautify") { once("beautify", runBeautify); return; }
  if (id === "admin") { once("admin", () => runAsAdmin()); return; }
  if (id === "default-app") { once("default-app", chooseDefaultApp); return; }
  if (id === "explorer-menu") { await setExplorerMenu(!explorerMenuOn()); syncMenu(); return; }
  if (kind === "find") {
    if (val === "open") focusFind(); else if (val === "replace") showReplace();
    else if (val === "next" || val === "prev") stepFind(val); else if (val === "goto") ed.find.goto();
    return;
  }
  switch (kind) {
    case "syntax": await ed.setSyntax(val, current?.name ?? ""); syncSeg(); break;
    case "syntax-reset": await ed.setSyntax("AUTO", current?.name ?? ""); syncSeg(); break;
    case "eol": ed.meta.eol = { lf: "\n", crlf: "\r\n", cr: "\r" }[val]!; if (ed.view) setDirty(true); break;
    case "enc":
      ed.meta.encoding = val;
      if (current && isEditMode(current.mode) && !current.dirty) { current.state = undefined; await render(); } else if (ed.view) setDirty(true);
      break;
    case "font": p.fontSize = val === "bigger" ? Math.min(40, p.fontSize + 1) : val === "smaller" ? Math.max(8, p.fontSize - 1) : ed.DEFAULT_FONT; break;
    case "theme": p.theme = val as any; break;
    case "tab": p.tabWidth = Number(val); break;
    case "dir": p.rtl = val === "rtl"; break;
    case "invisibles": p.invisibles = !p.invisibles; break;
    case "guides": p.guides = !p.guides; break;
    case "pageguide": p.pageGuide = !p.pageGuide; break;
    case "wrap": p.wrap = !p.wrap; break;
    case "readonly":
      ed.meta.readonly = !ed.meta.readonly;
      if (ed.meta.readonly && current?.hex?.unlocked) { current.hex.unlocked = false; syncHexLock(); hexView?.redraw(); }
      break;
    default: return;
  }
  ed.savePrefs(); ed.reconfigure(); if (kind === "font") refont();
  syncMenu(); updateStatusBar();
}

// ---- font for file contents ----
/** The grid and hex views lay their rows out themselves, so they need telling when the font changes. */
function refont() {
  if (current?.mode === "grid") gridView?.refont();
  else if (current?.mode === "hex") hexView?.refont();
}
const fontDlg = $<HTMLDialogElement>("font-dialog"), fontSel = $<HTMLSelectElement>("font-family"), fontSize = $<HTMLInputElement>("font-size");
let monoFonts: string[] | null = null;
function fillFonts() {
  const fam = ed.prefs.fontFamily, opt = (value: string, text: string) => { const o = el("option"); o.value = value; o.textContent = text; return o; };
  fontSel.replaceChildren(opt("", "Default"));
  if (fam && !monoFonts?.includes(fam)) fontSel.append(opt(fam, monoFonts ? `${fam} (not installed)` : fam));
  for (const f of monoFonts ?? []) { const o = opt(f, f); o.style.fontFamily = ed.monoStack(f); fontSel.append(o); }
  if (!monoFonts) { const o = opt("", "Loading fonts…"); o.disabled = true; fontSel.append(o); }
  fontSel.value = fam;
}
/** Changes show in the open file right away; Cancel puts the old font back. */
async function chooseFont() {
  if (document.querySelector("dialog[open]")) return;
  const p = ed.prefs, before = { fontFamily: p.fontFamily, fontSize: p.fontSize };
  const show = () => { ed.reconfigure(); refont(); };
  let ok = false;
  fillFonts(); fontSize.value = String(p.fontSize);
  fontSel.onchange = () => { p.fontFamily = fontSel.value; show(); };
  fontSize.oninput = () => { if (fontSize.value && fontSize.checkValidity()) { p.fontSize = Number(fontSize.value); show(); } };
  $("font-reset").onclick = () => { p.fontFamily = ""; p.fontSize = ed.DEFAULT_FONT; fontSel.value = ""; fontSize.value = String(p.fontSize); show(); };
  $("font-cancel").onclick = () => fontDlg.close();
  $("font-form").onsubmit = () => { ok = true; };
  fontDlg.onclose = () => { if (ok) ed.savePrefs(); else { Object.assign(p, before); show(); } ed.view?.focus(); };
  fontDlg.showModal();
  if (!monoFonts) {
    monoFonts = await invoke<string[]>("mono_fonts").catch(() => []);
    if (fontDlg.open) fillFonts();
  }
}
listen<string>("menu", e => onMenu(e.payload));
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => ed.reconfigure());

// ======================= shortcuts =======================
addEventListener("keydown", e => {
  const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
  if (e.ctrlKey && e.key === "Tab") { e.preventDefault(); cycleTab(e.shiftKey ? -1 : 1); return; }
  if (e.key === "F5") { e.preventDefault(); refreshView(); return; }
  if (e.key === "F2" && selectedRow && !(e.target instanceof HTMLInputElement)) { renameFns.get(selectedRow)?.(); return; }
  if (e.altKey && e.shiftKey && !mod && e.code === "KeyF") { e.preventDefault(); once("beautify", runBeautify); return; }
  if (!mod) { if (e.key === "Escape") { if (!pop.hidden) pop.hidden = true; else if (peeking() && !holdsPeek()) peek(false); } return; }
  if (k === "t" && !e.shiftKey) { e.preventDefault(); once("newblank", newBlank); return; }
  if (k === "b" && !e.shiftKey && !e.altKey) { e.preventDefault(); once("sidebar", toggleSidebar); return; }
  if (k === "l" && e.shiftKey) { e.preventDefault(); focusPathBar(); return; }
  if (k === "s") { e.preventDefault(); e.shiftKey ? once("saveas", saveAs) : once("save", save); }
  else if (k === "k") { e.preventDefault(); pal.hidden ? openPalette(false) : closePalette(); }
  else if (k === "p") { e.preventDefault(); openPalette(true); }
  else if (k === "f" && e.shiftKey) { e.preventDefault(); openSearch(); }
  else if (k === "i") { e.preventDefault(); toggleInfo(); }
  else if (k === "h" && e.shiftKey) { e.preventDefault(); toggleHex(); }
  else if (k === "v" && e.shiftKey && !e.altKey && current && (isMarkdown(current) || isViewable(current))) { e.preventDefault(); togglePreview(); }
});

// ======================= add-connection dialog =======================
const dlg = $<HTMLDialogElement>("conn-dialog"), form = $<HTMLFormElement>("conn-form");
let editing: SavedConn | null = null;
$("edit-conn").innerHTML = icon("pencil", 15, 1.8);
$("edit-conn").onclick = () => { const c = saved.find(x => x.id === rail); if (c) editConn(c); };
$("conn-cancel").onclick = () => dlg.close();
dlg.addEventListener("close", () => { editing = null; form.reset(); });

function editConn(c: SavedConn) {
  editing = c;
  $("conn-title").textContent = "Edit connection";
  const set = (n: string, v: string | number) => ((form.elements.namedItem(n) as HTMLInputElement).value = String(v));
  set("name", c.name); set("host", c.host); set("port", c.port); set("user", c.user); set("key", c.key); set("path", c.path); set("password", "");
  (form.elements.namedItem("password") as HTMLInputElement).placeholder = "leave blank to keep the saved password";
  dlg.showModal();
}

form.onsubmit = async () => {
  const f = new FormData(form); const g = (k: string) => String(f.get(k) || "").trim();
  const fields = { name: g("name"), host: g("host"), port: Number(g("port")) || 22, user: g("user"), key: g("key"), path: g("path") };
  const pw = String(f.get("password") || "");
  if (editing) {
    const c = editing;
    const reconnect = fields.host !== c.host || fields.port !== c.port || fields.user !== c.user || fields.key !== c.key || !!pw;
    Object.assign(c, fields); persist();
    if (pw) await secretSet(`${c.id}:password`, pw);
    if (reconnect) {                                  // drop the old session; it reconnects on next use
      const id = live.get(c.id); if (id) invoke("disconnect", { id });
      live.delete(c.id); status.delete(c.id);
    }
    views.get(c.id)?.remove(); views.delete(c.id);    // the start folder may have changed
    rootOverride.delete(c.id); rootShown.delete(c.id);
    renderRail(); showRail(c.id);
    return;
  }
  const id = crypto.randomUUID();
  if (pw) secretSet(`${id}:password`, pw);
  saved.push({ id, ...fields });
  persist(); renderRail(); showRail(id);
};

// ======================= refresh =======================
/** Re-read the sidebar (or re-run the search) and re-open the folders that were open. */
async function refreshView() {
  const btn = $("refresh-btn"); btn.classList.add("spin"); setTimeout(() => btn.classList.remove("spin"), 600);
  if (searchMode) { runSearch(); return; }
  const key = rail, open = [...expanded];
  expanded.clear();
  await buildView(key);
  if (isVirtual(key)) return;
  const conn = railRoot(key).conn;
  for (const k of open.filter(k => k.startsWith(conn + "\0")).sort((a, b) => a.length - b.length)) {
    const c = ctrls.get(k);
    if (c?.row.isConnected) await c.expand();
  }
}
$("refresh-btn").onclick = () => refreshView();

// ======================= resizable sidebar =======================
{
  const side = $("sidebar"), split = $("splitter"), MIN = 160, DEF = 240;
  // Measured from the rail, not the pane: a collapsed or slid-away pane has no useful position.
  const clamp = (w: number) => Math.round(Math.max(MIN, Math.min(w, innerWidth - $("rail").getBoundingClientRect().right - 320)));
  const apply = (w: number) => (side.style.width = clamp(w) + "px");
  apply(Number(localStorage.getItem("sideW")) || DEF);
  split.onpointerdown = ev => {
    ev.preventDefault(); split.setPointerCapture(ev.pointerId); document.body.classList.add("resizing");
    const left = side.getBoundingClientRect().left;
    split.onpointermove = e => apply(e.clientX - left);
    split.onpointerup = split.onpointercancel = () => {
      split.onpointermove = split.onpointerup = split.onpointercancel = null; document.body.classList.remove("resizing");
      localStorage.setItem("sideW", String(side.getBoundingClientRect().width));
    };
  };
  split.ondblclick = () => { apply(DEF); localStorage.setItem("sideW", String(DEF)); };
  addEventListener("resize", () => apply(parseFloat(side.style.width) || DEF));
}

// ======================= "Open with FolderPad" =======================
/** Opens a file or folder handed to us by the OS (command line, Explorer/Finder "Open with", a drop on the window). */
async function openPath(path: string, show = true) {
  const st = await invoke<{ is_dir: boolean }>("file_stat", { id: "local", path }).catch(() => null);
  if (!st) return;
  if (st.is_dir) {
    await reveal("local", path);
    const c = ctrls.get(ckey("local", path));
    if (c) { await c.expand(); lastSel = { conn: "local", path, is_dir: true }; }
  } else {
    await openFile("local", path, baseName(path));
    if (show) reveal("local", path);
  }
}
/** With several files, only the last one (the tab left in front) is shown in the sidebar. */
const openPaths = async (paths: string[]) => { for (const [i, p] of paths.entries()) await openPath(p, i === paths.length - 1); };
listen<string[]>("open-paths", e => openPaths(e.payload));

// Files and folders dropped on the window. Tauri reports these itself, with full paths; the page's own drop
// events have none. Dragged text comes without paths. A dialog waits for its answer first.
const dropHint = $("drop-hint");
const modalOpen = () => !!document.querySelector("dialog[open]");
getCurrentWindow().onDragDropEvent(({ payload: d }) => {
  if (d.type === "enter") dropHint.hidden = !d.paths.length || modalOpen();
  else if (d.type === "leave") dropHint.hidden = true;
  else if (d.type === "drop") {
    dropHint.hidden = true;
    if (!d.paths.length || modalOpen()) return;
    closePalette(); openPaths(d.paths);
  }
}).catch(() => {});

// Windows: the Explorer right-click entry lives in the user's registry; we (re)write it at startup so it
// follows the app if it moves, and the File menu can turn it off.
const explorerMenuOn = () => document.documentElement.dataset.os === "win" && localStorage.getItem("explorerMenu") !== "off";
async function setExplorerMenu(on: boolean) {
  localStorage.setItem("explorerMenu", on ? "on" : "off");
  try { await invoke("shell_integration", { on }); }
  catch (e) { await ask("Explorer menu", String(e)); }
}

// ======================= open a file in its default app =======================
type AppInfo = { name: string | null; is_self: boolean; runs: boolean };
const appFor = (path: string) => invoke<AppInfo>("default_app_for", { path }).catch(() => null);

/** The "Open in Excel" menu item. None for SFTP files (other programs can't reach them) or when FolderPad is the default. */
async function openInItems(conn: string, f: { name: string; path: string }): Promise<[string, () => void][]> {
  if (conn !== "local") return [];
  // The menu shouldn't wait for a slow answer: then it shows without the app's name.
  const app = await Promise.race([appFor(f.path), sleep(250).then(() => null)]);
  return app?.is_self ? [] : [[`Open in ${app?.name ?? "Default App"}`, () => openInDefaultApp(f)]];
}

async function openInDefaultApp(f: { name: string; path: string }) {
  const app = await appFor(f.path);
  if (app?.is_self) { await ask("Open in default app", `FolderPad is the default app for “${f.name}”.`, { noCancel: true }); return; }
  if (app?.runs && await ask("Open in default app", `“${f.name}” is a program or script. Opening it can run it.`, { ok: "Open" }) === null) return;
  // The other app reads the file from disk, so it wouldn't see unsaved changes.
  const t = tabs.find(t => t.conn === "local" && t.path === f.path);
  if (t?.dirty) {
    const answered = ask("Unsaved changes", `“${t.name}” has changes that aren't saved yet. ${app?.name ?? "The other app"} would open the last saved version.`, { ok: "Save and Open", alt: "Open Anyway" });
    $("ask-ok").focus();   // Enter saves, rather than opening the old version
    const r = await answered;
    if (r === null) return;
    if (r !== ALT) {
      if (current !== t) await activate(t);
      await save();
      if (t.dirty) return;   // the save was cancelled or failed
    }
  }
  try { await invoke("open_in_default_app", { path: f.path }); }
  catch (e) { await ask(`Couldn't open “${f.name}”`, String(e), { noCancel: true }); }
}

// ======================= default app for text files (Windows) =======================
// Windows only lets the user change a default app, in Settings. So we ask, open FolderPad's page there,
// and look again when the user comes back.
type DefaultApp = { supported: boolean; is_default: boolean; own_page: boolean };
const DEFAULT_ASK_AGAIN = 7 * 24 * 3600_000;
let defaultOffered = false;   // at most once per run

/** After a text file opens: offers to become the default app, unless it is already or the user said no. */
async function offerDefaultApp() {
  const answer = localStorage.getItem("defaultApp") ?? "";   // "never", or when the user said "Not Now"
  if (defaultOffered || !isWin() || answer === "never" || Date.now() - Number(answer) < DEFAULT_ASK_AGAIN) return;
  defaultOffered = true;
  await sleep(1200);   // let the file show first
  const s = await invoke<DefaultApp>("default_app_status").catch(() => null);
  if (!s?.supported || s.is_default) return;
  if (document.querySelector("dialog[open]")) { defaultOffered = false; return; }   // busy: try with the next file
  const answered = ask("FolderPad", `Would you like to make it default for your text files?\n\n${defaultAppSteps(s)}`,
    { ok: "Open Settings", cancel: "Not Now", alt: "Don't Ask Again" });
  $("ask-cancel").focus();   // it appears unasked: a stray Enter should only put it off
  const r = await answered;
  if (r === "ok") await openDefaultApps();
  else localStorage.setItem("defaultApp", r === ALT ? "never" : String(Date.now()));
}

const defaultAppSteps = (s: DefaultApp) => s.own_page
  ? "Windows asks you to confirm this in Settings: click .txt, pick FolderPad, then Set default."
  : "Windows asks you to confirm this in Settings: click “Choose default apps by file type”, find .txt and pick FolderPad.";

/** File ▸ Make Default for Text Files… */
async function chooseDefaultApp() {
  const s = await invoke<DefaultApp>("default_app_status");
  if (s.is_default) { await ask("Default text editor", "FolderPad is already the default for .txt files.", { noCancel: true }); return; }
  if (await ask("Default text editor", defaultAppSteps(s), { ok: "Open Settings" }) !== null) await openDefaultApps();
}

async function openDefaultApps() {
  try { await invoke("default_app_register"); await invoke("default_app_settings"); }
  catch (e) { await ask("Default text editor", String(e), { noCancel: true }); return; }
  // Confirm once the user is back from Settings. If nothing changed, stay quiet and ask again in a week.
  localStorage.setItem("defaultApp", String(Date.now()));
  removeEventListener("focus", confirmDefaultApp); addEventListener("focus", confirmDefaultApp);
}
async function confirmDefaultApp() {
  const s = await invoke<DefaultApp>("default_app_status").catch(() => null);
  if (!s?.is_default || document.querySelector("dialog[open]")) return;
  removeEventListener("focus", confirmDefaultApp);
  await ask("Default text editor", "FolderPad now opens your .txt files.", { noCancel: true });
}

// ======================= administrator mode (Windows) =======================
// Windows gives administrator rights to a program only when it starts, so this restarts FolderPad with
// Windows' own permission prompt and opens the same files again.
let admin = { supported: false, elevated: false };
const DENIED = /\(os error 5\)/;
const needsAdmin = (conn: string, err: unknown) => conn === "local" && admin.supported && !admin.elevated && DENIED.test(String(err));
/** Shown under an "Access is denied" message; `path` is opened after the restart. */
function adminButton(path: string) {
  const b = el("button", "admin-btn", "Open in administrator mode…");
  b.onclick = () => runAsAdmin(path);
  return b;
}
async function runAsAdmin(path?: string) {
  if (!admin.supported || admin.elevated || modalOpen()) return;
  const dirty = tabs.filter(t => t.dirty), remote = tabs.some(t => t.conn !== "local");
  let msg = "FolderPad restarts, and Windows asks for your permission. The files you have open are opened again" + (remote ? ", except those on servers." : ".")
    + "\n\nUntil you close it, you can't drag files in from Explorer, and network drives may have to reconnect. Both are Windows restrictions.";
  if (dirty.length) msg += "\n\n" + (dirty.length === 1 ? `“${dirty[0].name}” has unsaved changes, which will be lost.` : `${dirty.length} tabs have unsaved changes, which will be lost.`);
  if ((await ask("Administrator mode", msg, { ok: dirty.length ? "Discard and Restart" : "Restart" })) === null) return;
  // The last one ends up in front and is shown in the sidebar.
  const open = [...tabs.filter(t => t !== current), ...(current ? [current] : [])].filter(t => t.conn === "local" && !t.untitled).map(t => t.path);
  const paths = path === undefined ? open : [...open.filter(p => p !== path), path];
  // Resolves to false when the user says no to Windows: everything stays as it is.
  try { await invoke<boolean>("restart_as_admin", { paths }); }
  catch (e) { await ask("Administrator mode", String(e), { noCancel: true }); }
}
const saveFailed = (c: Tab, e: unknown) => ask("Save failed", String(e) + (needsAdmin(c.conn, e)
  ? "\n\nThis file may need administrator rights. Save your changes elsewhere with Save As, or copy them, then use File ▸ Run in Administrator Mode." : ""));

// ======================= updates =======================
// Help/FolderPad ▸ Check for Updates… asks GitHub (the latest release's latest.json) through the
// updater plugin. With "Check for Updates Automatically" on, a quiet check runs at most once a day
// and only speaks up when there is a new version the user hasn't skipped.
type UpdateInfo = { version: string; current: string; notes: string | null };
let updateAuto = localStorage.getItem("updateAuto") !== "off";
const updDlg = $<HTMLDialogElement>("update-dialog");
updDlg.addEventListener("cancel", e => e.preventDefault()); // no Esc while installing

async function checkForUpdates(quiet: boolean) {
  let u: UpdateInfo | null;
  try { u = await invoke<UpdateInfo | null>("update_check"); }
  catch (e) {
    if (quiet) return;
    const s = String(e);
    await ask("Check for Updates", s === "NOT_CONFIGURED"
      ? "This copy of FolderPad can't update itself. Copies installed from the GitHub Releases page can."
      : `Couldn't check for updates.\n${s}`, { noCancel: true });
    return;
  }
  localStorage.setItem("updateChecked", String(Date.now()));
  if (!u) {
    if (!quiet) await ask("You're up to date", `FolderPad ${await getVersion().catch(() => "")} is the newest version.`, { noCancel: true });
    return;
  }
  if (quiet && localStorage.getItem("updateSkip") === u.version) return;
  while (quiet && document.querySelector("dialog[open]")) await sleep(1000);   // don't replace a question that is on screen
  // The Build workflow's stock release text is for the web page, not for here.
  let notes = (u.notes ?? "").replace("See the assets below to download and install.", "").trim();
  if (notes.length > 500) notes = notes.slice(0, 500) + "…";
  const r = await ask("Update available", `FolderPad ${u.version} is available. You have ${u.current}.${notes ? `\n\n${notes}` : ""}`,
    { ok: "Install and Restart", cancel: "Later", alt: quiet ? "Skip This Version" : undefined });
  if (r === ALT) { localStorage.setItem("updateSkip", u.version); return; }
  if (r === null) return;
  const dirty = tabs.filter(t => t.dirty);
  if (dirty.length) {
    const what = dirty.length === 1 ? `“${dirty[0].name}” has unsaved changes.` : `${dirty.length} tabs have unsaved changes.`;
    if ((await ask("Unsaved changes", `${what}\nFolderPad restarts to finish the update. Discard them and update?`, { ok: "Discard and Update" })) === null) return;
  }
  await installUpdate(u.version);
}

async function installUpdate(version: string) {
  const bar = $<HTMLProgressElement>("update-bar"), msg = $("update-msg");
  msg.textContent = `Downloading FolderPad ${version}…`; bar.removeAttribute("value");
  updDlg.showModal();
  const off = await listen<[number, number | null]>("update-progress", e => {
    const [got, total] = e.payload;
    if (total) { bar.max = total; bar.value = got; msg.textContent = `Downloading FolderPad ${version}… ${Math.round(got / total * 100)}%`; }
  });
  try {
    await invoke("update_install");
    msg.textContent = "Restarting…"; bar.removeAttribute("value");
    await invoke("restart_app");
  } catch (e) {
    updDlg.close();
    await ask("Update failed", `FolderPad ${version} couldn't be installed.\n${e}`, { noCancel: true });
  } finally { off(); }
}

function autoCheckForUpdates() {
  const last = Number(localStorage.getItem("updateChecked") || 0);
  if (updateAuto && Date.now() - last > 20 * 3600_000) checkForUpdates(true);
}

// ======================= quitting with unsaved work =======================
getCurrentWindow().onCloseRequested(async ev => {
  const dirty = tabs.filter(t => t.dirty);
  if (!dirty.length) return;
  ev.preventDefault();
  const what = dirty.length === 1 ? `“${dirty[0].name}” has unsaved changes.` : `${dirty.length} tabs have unsaved changes.`;
  if ((await ask("Unsaved changes", `${what}\nClose FolderPad and discard them?`, { ok: "Discard and Close" })) !== null) getCurrentWindow().destroy();
}).catch(() => {});

// ======================= boot =======================
beautifyBtn.title = `Beautify: format SQL, JSON, XML, HTML… (${isMac ? "⌥⇧F" : "Shift+Alt+F"})`; upBtn.title = "Parent folder";
$("fif-btn").title = `Find in files (${key("⇧⌘F")})`; $("collapse-btn").title = `Hide folders pane (${key("⌘B")})`;
$("show-side").title = `Show folders pane (${key("⌘B")})`; $("refresh-btn").title = `Refresh (${key("⌘R")})`; infoBtn.title = `File info (${key("⌘I")})`;
findPrev.title = `Previous match (${isMac ? "⇧↩" : "Shift+Enter"})`; findNext.title = `Next match (${isMac ? "↩" : "Enter"})`;
document.querySelector("#find-field kbd")!.textContent = key("⌘F");
(async () => {
  homePath = await homeOf("local");
  if (isWin()) admin = await invoke<typeof admin>("admin_status").catch(() => admin);
  showEmpty(); renderRail(); showRail("home");
  invoke("build_menu", { languages: ed.languageNames }).then(() => { ed.reconfigure(); syncMenu(); });
  if (explorerMenuOn()) invoke("shell_integration", { on: true }).catch(() => {});
  if (isWin()) invoke("default_app_register").catch(() => {});
  openPaths(await invoke<string[]>("take_open_paths"));
  setTimeout(autoCheckForUpdates, 8000);
  document.documentElement.dataset.theme = ed.isDark() ? "dark" : "light";
})();
