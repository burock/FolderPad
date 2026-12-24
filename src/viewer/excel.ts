// Excel workbooks: sheet tabs over a read-only grid that only builds the cells in view.
import { Bar, el, PreviewError, step, wheelZoom, type Source, type Viewer } from "./index";
import { colName, readBook, type Book, type Sheet } from "./xlsx";

const ROW = 21, CHAR = 7.2, PAD = 8, SPARE_ROWS = 20, SPARE_COLS = 4;

export function mountExcel(parent: HTMLElement, src: Source, data: Uint8Array, _alive: () => boolean): Viewer {
  let book: Book;
  try { book = readBook(data); } catch (e) { console.error(e); throw new PreviewError("This Excel file can't be read."); }
  const shownSheets = book.sheets.map((s, i) => ({ ...s, i })).filter(s => !s.hidden);
  if (!shownSheets.length) throw new PreviewError("This workbook has no sheets to show.");

  const root = el("div", "file-view"), box = el("div", "view-scroll xl-view"), inner = el("div", "xl-inner"), tabs = el("div", "xl-tabs");
  box.tabIndex = -1;
  const cache = new Map<number, Sheet>();
  let sheet: Sheet, z = 1, lefts: number[] = [], frame = 0;
  const viewer: Viewer = {
    zoom(dir) { src.state.zoom = dir ? Math.max(0.25, step(z, dir, 4)) : 1; layout(); },
    dispose() { cancelAnimationFrame(frame); ro.disconnect(); root.remove(); },
  };
  const bar = new Bar(root, viewer, "100%");
  const note = el("span", "view-of", "Values as last saved. Charts and pictures are not shown."); bar.el.append(el("span", "view-gap"), note);

  const numW = () => Math.max(40, String(sheet.rowCount + SPARE_ROWS).length * CHAR + 16) * z;
  const cols = () => sheet.colCount + SPARE_COLS, rows = () => sheet.rowCount + SPARE_ROWS;
  const layout = () => {
    const pos = { r: box.scrollTop / z, c: box.scrollLeft / z }, was = z;
    z = typeof src.state.zoom === "number" ? src.state.zoom : 1;
    lefts = [0];
    for (let c = 0; c < cols(); c++) {
      const w = sheet.widths.get(c) ?? sheet.defaultWidth;   // 0: hidden column
      lefts.push(lefts[c] + (w ? Math.min(600, Math.max(w, sheet.numWidths.get(c) ?? 0) * CHAR + PAD) * z : 0));
    }
    inner.style.fontSize = 12 * z + "px";
    inner.style.width = numW() + lefts[lefts.length - 1] + "px"; inner.style.height = (rows() + 1) * ROW * z + "px";
    if (was !== z) { box.scrollTop = pos.r * z; box.scrollLeft = pos.c * z; }
    bar.zoom = z; draw();
  };
  const draw = () => {
    const h = ROW * z, nw = numW(), x0 = box.scrollLeft, x1 = x0 + box.clientWidth;
    const r0 = Math.max(0, Math.floor(box.scrollTop / h) - 4), r1 = Math.min(rows(), r0 + Math.ceil(box.clientHeight / h) + 9);
    let c0 = 0; while (c0 < cols() - 1 && lefts[c0 + 1] < x0) c0++;
    let c1 = c0; while (c1 < cols() && lefts[c1] < x1) c1++;
    const at = (e: HTMLElement, left: number, top: number, w: number) => { e.style.cssText += `;left:${left}px;top:${top}px;width:${w}px;height:${h}px;line-height:${h - 1}px`; return e; };
    const frag = document.createDocumentFragment();
    for (let r = r0; r < r1; r++) {
      const cells = sheet.rows.get(r) ?? [], y = (r + 1) * h;
      const byCol = new Map(cells.map(c => [c.col, c]));
      // Blank cells give the grid lines; then values, which may start left of the view when merged.
      for (let c = c0; c < c1; c++) if (!byCol.has(c) && lefts[c + 1] > lefts[c]) frag.append(at(el("div", "xl-cell"), nw + lefts[c], y, lefts[c + 1] - lefts[c]));
      cells.forEach((cell, k) => {
        const end = Math.min(sheet.merges.get(`${r},${cell.col}`) ?? cell.col, cols() - 1);
        if (end < c0 || cell.col >= c1) return;
        let w = lefts[end + 1] - lefts[cell.col]; if (w <= 0) return;
        const s = cell.style, d = el("div", "xl-cell val", cell.text.replace(/\s*\n\s*/g, " "));
        const align = s.align === "center" || s.align === "centerContinuous" || (cell.mid && !s.align) ? "center" : s.align === "right" || (cell.num && s.align !== "left") ? "right" : "left";
        // Like Excel: long text runs over the empty cells to its right.
        if (align === "left" && !cell.num && end === cell.col) {
          const stop = Math.min(cells[k + 1]?.col ?? cols(), cell.col + 12, cols()), need = cell.text.length * CHAR * z + PAD;
          for (let c = cell.col + 1; c < stop && w < need; c++) w += lefts[c + 1] - lefts[c];
        }
        d.style.textAlign = align;
        if (s.bold) d.style.fontWeight = "600";
        if (s.italic || cell.formula) d.style.fontStyle = "italic";
        if (s.fill) d.style.background = s.fill;
        const color = cell.color ?? s.color; if (color) d.style.color = color;
        if (cell.text) d.title = cell.text;
        frag.append(at(d, nw + lefts[cell.col], y, w));
      });
    }
    const top = el("div", "xl-top"); top.style.height = h + "px"; top.style.width = "100%";
    for (let c = c0; c < c1; c++) if (lefts[c + 1] > lefts[c]) top.append(at(el("div", "xl-head", colName(c)), nw + lefts[c], 0, lefts[c + 1] - lefts[c]));
    const side = el("div", "xl-side"); side.style.width = nw + "px"; side.style.height = "0";
    for (let r = r0; r < r1; r++) side.append(at(el("div", "xl-head", String(r + 1)), 0, (r + 1) * h - h, nw));
    const corner = el("div", "xl-corner"); corner.style.width = nw + "px"; corner.style.height = h + "px";
    top.append(corner);
    inner.replaceChildren(top, side, frag);
  };
  const show = (n: number, keep = false) => {
    let s = cache.get(n);
    if (!s) {
      try { s = book.load(shownSheets[n].i); } catch (e) { console.error(e); throw new PreviewError("This sheet can't be read."); }
      cache.set(n, s);
    }
    sheet = s; src.state.sheet = n;
    [...tabs.children].forEach((t, i) => t.classList.toggle("on", i === n));
    const { top = 0, left = 0 } = keep ? src.state : {};
    layout(); box.scrollTop = top; box.scrollLeft = left; draw();
    const hidden = book.sheets.length - shownSheets.length;
    src.onStatus(`Excel · ${s.rowCount.toLocaleString()} rows × ${s.colCount.toLocaleString()} columns` + (s.truncated ? " (very large sheet, only the start is shown)" : "")
      + (hidden ? ` · ${hidden} hidden sheet${hidden === 1 ? "" : "s"}` : ""));
  };
  shownSheets.forEach((s, n) => { const b = el("button", "", s.name); b.onclick = () => { if (n !== src.state.sheet) show(n); }; tabs.append(b); });
  box.append(inner); root.append(box, tabs); parent.append(root);
  const ro = new ResizeObserver(() => draw());
  show(Math.min(src.state.sheet ?? 0, shownSheets.length - 1), true);
  box.addEventListener("scroll", () => {
    src.state.top = box.scrollTop; src.state.left = box.scrollLeft;
    cancelAnimationFrame(frame); frame = requestAnimationFrame(draw);
  }, { passive: true });
  wheelZoom(box, viewer); ro.observe(box);
  box.focus({ preventScroll: true });
  return viewer;
}
