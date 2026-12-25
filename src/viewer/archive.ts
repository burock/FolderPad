// What is inside a .zip or .tar file, as a folder tree. The backend reads the archive (src-tauri/src/archive.rs)
// without unpacking it; clicking a file opens it in a tab of its own.
import { icon } from "../icons";
import { el, type Source, type Viewer } from "./index";

type Node = { name: string; path: string; is_dir: boolean; size: number; modified: number | null; kids: Node[] };
type Row = { node: Node; depth: number };

const ROW = 24;
const fmtSize = (n: number) => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : n < 1073741824 ? (n / 1048576).toFixed(1) + " MB" : (n / 1073741824).toFixed(2) + " GB";
const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });   // no time: most zips don't say in which time zone it is
const plural = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? "" : "s"}`;

export async function mountArchive(parent: HTMLElement, src: Source, alive: () => boolean): Promise<Viewer | null> {
  const { items, note } = await src.archive!.tree();
  if (!alive()) return null;

  const root: Node = { name: "", path: "/", is_dir: true, size: 0, modified: null, kids: [] };
  const byPath = new Map([["/", root]]);
  const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
  const files: Node[] = [];
  let total = 0;
  for (const it of items) {
    const n: Node = { ...it, name: it.path.slice(it.path.lastIndexOf("/") + 1), kids: [] };
    byPath.set(n.path, n);
    if (!n.is_dir) { files.push(n); total += n.size; }
  }
  for (const n of byPath.values()) if (n !== root) byPath.get(parentOf(n.path))?.kids.push(n);
  const order = new Intl.Collator(undefined, { sensitivity: "base", numeric: true }).compare;
  for (const n of byPath.values()) n.kids.sort((a, b) => Number(b.is_dir) - Number(a.is_dir) || order(a.name, b.name));

  const state = src.state;
  if (!state.open) {   // first time: go down as long as there is just one folder
    state.open = [];
    for (let n = root; n.kids.length === 1 && n.kids[0].is_dir; n = n.kids[0]) state.open.push(n.kids[0].path);
  }
  const open = new Set(state.open);
  // A file picked in the breadcrumbs or a changed archive: make sure the folders above the selection are open.
  if (state.sel && byPath.has(state.sel)) for (let p = parentOf(state.sel); p !== "/"; p = parentOf(p)) open.add(p);

  const view = el("div", "file-view"), bar = el("div", "view-bar"), box = el("div", "view-scroll arc-view"), inner = el("div", "arc-inner");
  const filter = el("input", "arc-filter"); filter.type = "search"; filter.placeholder = "Filter by name"; filter.spellcheck = false; filter.value = state.filter ?? "";
  const head = el("div", "arc-row arc-head");
  head.append(el("span", "name", "Name"), el("span", "size", "Size"), el("span", "date", "Modified"));
  const summary = `${plural(files.length, "file")} · ${fmtSize(total)} unpacked`;
  bar.append(el("span", "view-of", summary), el("span", "spacer"), filter);
  view.append(bar);
  if (note) view.append(el("div", "arc-note", note));
  box.append(inner); view.append(head, box); parent.append(view);
  box.tabIndex = 0;

  let rows: Row[] = [], busy = false;
  const layout = () => {
    rows = [];
    const q = filter.value.trim().toLowerCase();
    if (q) for (const n of files) { if (n.path.toLowerCase().includes(q)) rows.push({ node: n, depth: 0 }); }
    else {
      const walk = (n: Node, depth: number) => { for (const k of n.kids) { rows.push({ node: k, depth }); if (k.is_dir && open.has(k.path)) walk(k, depth + 1); } };
      walk(root, 0);
    }
    state.open = [...open]; state.filter = filter.value;
    inner.style.height = rows.length * ROW + "px";
    draw();
  };
  /** Draws the rows on screen: an archive can hold a lot of files. */
  const draw = () => {
    const flat = !!filter.value.trim();
    const from = Math.max(0, Math.floor(box.scrollTop / ROW) - 10), to = Math.min(rows.length, Math.ceil((box.scrollTop + box.clientHeight) / ROW) + 10);
    inner.replaceChildren(...rows.slice(from, to).map(({ node: n, depth }, i) => {
      const r = el("div", "arc-row" + (n.path === state.sel ? " sel" : ""));
      r.style.top = (from + i) * ROW + "px"; r.style.paddingLeft = 14 + depth * 16 + "px";
      const chev = el("span", "chev" + (n.is_dir ? open.has(n.path) ? " open" : "" : " none")); chev.innerHTML = icon("chevron", 10, 3);
      const ico = el("span", n.is_dir ? "ico-folder" : "ico-file"); ico.innerHTML = icon(n.is_dir ? "folder" : "file", 15, 1.6);
      r.append(chev, ico, el("span", "name", flat ? n.path.slice(1) : n.name), el("span", "size", n.is_dir ? "" : fmtSize(n.size)),
        el("span", "date", n.modified ? dateFmt.format(n.modified * 1000) : ""));
      if (n.path.length > 60) r.title = n.path.slice(1);   // may be cut off
      r.onclick = () => { state.sel = n.path; pick(n); };
      return r;
    }));
    if (!rows.length) inner.append(el("div", "arc-none", flat ? "No matches" : "This archive is empty."));
  };
  const pick = async (n: Node) => {
    if (n.is_dir) { if (!open.delete(n.path)) open.add(n.path); layout(); return; }
    draw();
    if (busy) return;
    busy = true; src.onStatus(`Opening ${n.name}…`);
    try { await src.archive!.open(n.path, n.name); }
    finally { busy = false; src.onStatus(summary); }
  };
  const show = (i: number) => {
    if (i * ROW < box.scrollTop) box.scrollTop = i * ROW;
    else if ((i + 1) * ROW > box.scrollTop + box.clientHeight) box.scrollTop = (i + 1) * ROW - box.clientHeight;
  };
  const move = (i: number) => { if (!rows.length) return; i = Math.max(0, Math.min(rows.length - 1, i)); state.sel = rows[i].node.path; show(i); draw(); };
  view.onkeydown = e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const i = rows.findIndex(r => r.node.path === state.sel), n = rows[i]?.node, typing = e.target === filter;
    const page = Math.max(1, Math.floor(box.clientHeight / ROW) - 1);
    if (e.key === "ArrowDown") move(i + 1);
    else if (e.key === "ArrowUp") move(i - 1);
    else if (e.key === "PageDown") move(i + page);
    else if (e.key === "PageUp") move(i - page);
    else if (e.key === "Enter") { if (n) void pick(n); }
    else if (e.key === "Escape" && typing) { filter.value = ""; layout(); box.focus(); }
    else if (typing) return;
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(rows.length - 1);
    else if (e.key === "ArrowRight" && n?.is_dir) { if (open.has(n.path)) move(i + 1); else void pick(n); }
    else if (e.key === "ArrowLeft" && n) { if (n.is_dir && open.has(n.path)) void pick(n); else move(rows.findIndex(r => r.node.path === parentOf(n.path))); }
    else return;
    e.preventDefault();
  };
  filter.oninput = () => { box.scrollTop = 0; layout(); };
  box.addEventListener("scroll", () => { state.top = box.scrollTop; draw(); }, { passive: true });
  const ro = new ResizeObserver(draw); ro.observe(box);
  const top = state.top ?? 0;
  layout();
  box.scrollTop = top;
  if (state.reveal) { state.reveal = false; const i = rows.findIndex(r => r.node.path === state.sel); if (i >= 0) show(i); }
  draw(); box.focus({ preventScroll: true });
  src.onStatus(summary);
  return { zoom() {}, dispose() { ro.disconnect(); view.remove(); } };
}
