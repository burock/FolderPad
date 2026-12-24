// Read-only table view for delimited (CSV/TSV/…) and fixed-width text.
import { lineHeight, monoStack, prefs } from "./editor";

export type GridOpts = {
  /** "auto" picks a delimiter, falling back to fixed width when columns line up on spaces. */
  mode: "auto" | "delim" | "fixed";
  delim: string;
  header: boolean | null;   // null = guess
  breaks: number[];         // fixed width: 0-based character positions where a new column starts
};
export const defaultOpts = (): GridOpts => ({ mode: "auto", delim: ",", header: null, breaks: [] });

const CANDIDATES = [",", ";", "\t", "|"];
export const delimName = (d: string) => ({ ",": "comma", ";": "semicolon", "\t": "tab", "|": "pipe" } as Record<string, string>)[d] ?? `“${d}”`;

/** RFC 4180 parser: quoted fields may hold delimiters, doubled quotes and line breaks. */
export function parseDelimited(text: string, delim: string, maxRows = Infinity): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", i = 0, quoted = false, fieldStart = true;
  const n = text.length, d = delim || ",";
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  while (i < n) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"' && fieldStart) { quoted = true; fieldStart = false; i++; continue; }
    if (text.startsWith(d, i)) { row.push(field); field = ""; fieldStart = true; i += d.length; continue; }
    if (ch === "\r" || ch === "\n") {
      row.push(field); rows.push(row); row = []; field = ""; fieldStart = true;
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      if (rows.length >= maxRows) return rows;
      continue;
    }
    field += ch; fieldStart = false; i++;
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  return rows;
}

/** The delimiter that splits the first lines into the same number (≥ 2) of fields most consistently. */
export function detectDelimiter(text: string): string | null {
  const sample = text.slice(0, 64 * 1024);
  let best: { d: string; score: number } | null = null;
  for (const d of CANDIDATES) {
    let rows = parseDelimited(sample, d, 60);
    if (rows.length > 1 && sample.length < text.length) rows = rows.slice(0, -1); // last row may be cut off
    rows = rows.filter(r => r.length > 1 || r[0] !== "");
    if (!rows.length) continue;
    const freq = new Map<number, number>();
    for (const r of rows) freq.set(r.length, (freq.get(r.length) ?? 0) + 1);
    const [mode, hits] = [...freq].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0];
    if (mode < 2) continue;
    const consistency = hits / rows.length;
    if (consistency < 0.6) continue;
    const score = consistency * 100 + Math.min(mode, 30);
    if (!best || score > best.score) best = { d, score };
  }
  return best?.d ?? null;
}

export const textLines = (text: string) => {
  const lines = text.replace(/^﻿/, "").split(/\r\n|\n|\r/);
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
};

/**
 * Column starts for fixed-width text: positions where a run of at least `minGap` columns that are blank
 * in every sampled line ends. A gap of 2 keeps "John Smith" in one column; `minGap` 1 is the fallback.
 */
export function detectBreaks(lines: string[], minGap = 2): number[] {
  const sample = lines.filter(l => l.trim()).slice(0, 300);
  if (sample.length < 2) return [];
  const width = Math.max(...sample.map(l => l.length));
  const blank: boolean[] = [];
  for (let c = 0; c < width; c++) blank[c] = sample.every(l => c >= l.length || l[c] === " ");
  const out: number[] = [];
  let run = 0;
  for (let c = 0; c < width; c++) {
    if (blank[c]) { run++; continue; }
    if (run >= minGap && c > run) out.push(c);
    run = 0;
  }
  return out;
}

export function splitFixed(line: string, breaks: number[]): string[] {
  const out: string[] = []; let from = 0;
  for (const b of breaks) { out.push(line.slice(from, b).trim()); from = b; }
  out.push(line.slice(from).trim());
  return out;
}

const NUM = /^[-+(]?[$€£¥₺]?\s?\d[\d,.'\s]*\)?%?$/;
export const isNumeric = (s: string) => s.length > 0 && s.length < 40 && NUM.test(s.trim());

/** A first row of labels over rows that hold some numbers looks like a header. */
function guessHeader(rows: string[][]): boolean {
  if (rows.length < 2) return false;
  const first = rows[0], rest = rows.slice(1, 50);
  if (first.some(isNumeric) || first.some(c => !c.trim())) return false;
  return rest.some(r => r.some(isNumeric)) || new Set(first).size === first.length;
}

export type Parsed = { rows: string[][]; cols: number; kind: string; opts: GridOpts };

export function parse(text: string, opts: GridOpts): Parsed {
  const o = { ...opts, breaks: [...opts.breaks] };
  if (o.mode === "auto") {
    const d = detectDelimiter(text);
    if (d) { o.mode = "delim"; o.delim = d; }
    else {
      const b = detectBreaks(textLines(text));
      if (b.length) { o.mode = "fixed"; o.breaks = b; } else { o.mode = "delim"; o.delim = ","; }
    }
  }
  let rows: string[][];
  if (o.mode === "fixed") {
    if (!o.breaks.length) { const l = textLines(text); o.breaks = detectBreaks(l); if (!o.breaks.length) o.breaks = detectBreaks(l, 1); }
    o.breaks = [...new Set(o.breaks)].filter(b => b > 0).sort((a, b) => a - b);
    rows = textLines(text).map(l => splitFixed(l, o.breaks));
  } else rows = parseDelimited(text, o.delim);
  if (o.header === null) o.header = guessHeader(rows);
  const cols = Math.min(1000, rows.reduce((m, r) => Math.max(m, r.length), 0));
  return { rows, cols, kind: o.mode === "fixed" ? "Fixed width" : `${o.delim === "," ? "CSV" : "Delimited"} · ${delimName(o.delim)}`, opts: o };
}

const colName = (i: number) => { let s = ""; i++; while (i > 0) { const m = (i - 1) % 26; s = String.fromCharCode(65 + m) + s; i = Math.floor((i - 1) / 26); } return s; };

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") => { const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e; };

/**
 * Mounts the grid in `parent`. `onOpts` is called whenever the user changes the parse settings,
 * `onInfo` with a short description for the status bar.
 */
export function mountGrid(parent: HTMLElement, text: string, start: GridOpts,
  onOpts: (o: GridOpts) => void, onInfo: (kind: string, rows: number, cols: number) => void) {
  let opts = start;
  const root = el("div", "grid");
  const bar = el("div", "grid-bar");
  const sel = el("select");
  for (const [v, t] of [["auto", "Auto-detect"], [",", "Comma ,"], [";", "Semicolon ;"], ["\t", "Tab"], ["|", "Pipe |"], ["other", "Other…"], ["fixed", "Fixed width"]])
    sel.append(Object.assign(document.createElement("option"), { value: v, textContent: t }));
  const other = el("input", "grid-other"); other.maxLength = 3; other.placeholder = "char"; other.spellcheck = false;
  const breaksIn = el("input", "grid-breaks"); breaksIn.placeholder = "e.g. 10, 25, 40"; breaksIn.spellcheck = false;
  breaksIn.title = "Character positions where a new column starts. You can also click the ruler below.";
  const detectBtn = el("button", "", "Detect");
  const hdrLbl = el("label", "check"), hdr = el("input"); hdr.type = "checkbox"; hdrLbl.append(hdr, document.createTextNode(" First row is header"));
  const meta = el("span", "grid-meta");
  const lblCols = el("span", "lbl", "Columns"), lblBreaks = el("span", "lbl", "Breaks at");
  bar.append(lblCols, sel, other, lblBreaks, breaksIn, detectBtn, hdrLbl, el("span", "spacer"), meta);
  const ruler = el("div", "fw-ruler");
  const wrap = el("div", "grid-wrap");
  root.append(bar, ruler, wrap); parent.append(root);

  let parsed: Parsed;
  const lines = () => textLines(text);

  function update(next: GridOpts) {
    opts = next; parsed = parse(text, opts);
    // Keep what auto-detect resolved, so further tweaks start from it.
    const shown = parsed.opts;
    sel.value = shown.mode === "fixed" ? "fixed" : CANDIDATES.includes(shown.delim) ? (opts.mode === "auto" ? "auto" : shown.delim) : "other";
    other.hidden = sel.value !== "other"; if (sel.value === "other") other.value = shown.delim;
    const fixed = shown.mode === "fixed";
    breaksIn.hidden = detectBtn.hidden = lblBreaks.hidden = ruler.hidden = !fixed;
    if (fixed && document.activeElement !== breaksIn) breaksIn.value = shown.breaks.join(", ");
    hdr.checked = !!shown.header;
    meta.textContent = `${(parsed.rows.length - (shown.header ? 1 : 0)).toLocaleString()} rows × ${parsed.cols} columns · read-only, edit in Text`;
    onInfo(parsed.kind, parsed.rows.length - (shown.header ? 1 : 0), parsed.cols);
    if (fixed) drawRuler(shown.breaks);
    drawTable();
  }
  const commit = (o: GridOpts) => { onOpts(o); update(o); };

  sel.onchange = () => {
    const v = sel.value, base = { ...parsed.opts, header: opts.header };
    if (v === "auto") commit({ ...defaultOpts(), header: opts.header });
    else if (v === "fixed") commit({ ...base, mode: "fixed", breaks: base.mode === "fixed" ? base.breaks : [] });
    else if (v === "other") { other.hidden = false; other.focus(); if (other.value) commit({ ...base, mode: "delim", delim: other.value }); }
    else commit({ ...base, mode: "delim", delim: v });
  };
  other.oninput = () => { if (other.value) commit({ ...parsed.opts, header: opts.header, mode: "delim", delim: other.value }); };
  breaksIn.onchange = () => {
    const b = breaksIn.value.split(/[\s,;]+/).map(Number).filter(n => Number.isInteger(n) && n > 0);
    commit({ ...parsed.opts, header: opts.header, mode: "fixed", breaks: b });
  };
  detectBtn.onclick = () => { const l = lines(); const b = detectBreaks(l); commit({ ...parsed.opts, header: opts.header, mode: "fixed", breaks: b.length ? b : detectBreaks(l, 1) }); };
  hdr.onchange = () => commit({ ...parsed.opts, mode: opts.mode === "auto" ? "auto" : parsed.opts.mode, header: hdr.checked });

  // ---- fixed-width ruler: the first lines in monospace; click between characters to add or remove a break ----
  function drawRuler(breaks: number[]) {
    ruler.textContent = "";
    const sample = lines().slice(0, 6), width = Math.max(10, ...sample.map(l => l.length));
    const scale = el("pre", "fw-scale");
    let s = ""; for (let c = 0; c < width; c += 10) s += String(c).padEnd(10, " ");
    scale.textContent = s;
    const pre = el("pre", "fw-text"); pre.textContent = sample.join("\n") || " ";
    const inner = el("div", "fw-inner"); inner.append(scale, pre);
    for (const b of breaks) { const m = el("div", "fw-mark"); m.style.left = `calc(${b}ch + 12px)`; m.title = `Column starts at ${b}`; inner.append(m); }
    ruler.append(inner);
    inner.onclick = ev => {
      const ch = pre.getBoundingClientRect().width / Math.max(1, ...pre.textContent!.split("\n").map(l => l.length));
      const x = ev.clientX - pre.getBoundingClientRect().left;
      const pos = Math.round(x / ch);
      if (pos <= 0) return;
      const cur = parsed.opts.breaks;
      const next = cur.includes(pos) ? cur.filter(b => b !== pos) : [...cur, pos];
      commit({ ...parsed.opts, header: opts.header, mode: "fixed", breaks: next });
    };
    ruler.title = "Click between characters to add a column break, click a break to remove it";
  }

  // ---- virtualized table ----
  let ROW_H = 24;
  let widths: number[] = [], body: string[][] = [], head: string[] = [], numCols: boolean[] = [];
  const canvas = document.createElement("canvas").getContext("2d")!;
  function drawTable() {
    const header = !!parsed.opts.header;
    head = header ? parsed.rows[0] ?? [] : [];
    body = header ? parsed.rows.slice(1) : parsed.rows;
    ROW_H = Math.max(18, lineHeight(1.92)); wrap.style.setProperty("--row-h", ROW_H + "px");
    canvas.font = `${prefs.fontSize}px ${monoStack()}`;
    const chW = canvas.measureText("0").width;
    const sample = body.slice(0, 400);
    widths = []; numCols = [];
    for (let c = 0; c < parsed.cols; c++) {
      let w = canvas.measureText(header ? head[c] ?? "" : colName(c)).width + (header ? 6 : 0), nums = 0, filled = 0;
      for (const r of sample) { const v = r[c] ?? ""; if (v) { filled++; if (isNumeric(v)) nums++; } if (v.length < 200) w = Math.max(w, canvas.measureText(v).width); }
      widths[c] = Math.round(Math.min(360, Math.max(48, w + 22)));
      numCols[c] = filled > 0 && nums / filled > 0.8;
    }
    const gutter = Math.max(40, String(body.length).length * chW + 18);
    const total = gutter + widths.reduce((a, b) => a + b, 0);
    wrap.textContent = "";
    const inner = el("div", "grid-inner"); inner.style.width = total + "px"; inner.style.height = (body.length + 1) * ROW_H + "px";
    const hrow = el("div", "grid-row grid-head"); hrow.style.width = total + "px";
    const corner = el("div", "gcell gnum"); corner.style.width = gutter + "px"; hrow.append(corner);
    for (let c = 0; c < parsed.cols; c++) {
      const h = el("div", "gcell" + (numCols[c] ? " num" : ""), header ? head[c] ?? "" : colName(c));
      h.style.width = widths[c] + "px"; if (header) h.title = `${colName(c)} · ${head[c] ?? ""}`; hrow.append(h);
    }
    const rowsBox = el("div");
    inner.append(hrow, rowsBox); wrap.append(inner);
    const draw = () => {
      const first = Math.max(0, Math.floor(wrap.scrollTop / ROW_H) - 5);
      const last = Math.min(body.length, first + Math.ceil(wrap.clientHeight / ROW_H) + 10);
      const frag = document.createDocumentFragment();
      for (let r = first; r < last; r++) {
        const row = el("div", "grid-row"); row.style.top = (r + 1) * ROW_H + "px"; row.style.width = total + "px";
        const n = el("div", "gcell gnum", String(r + 1)); n.style.width = gutter + "px"; row.append(n);
        const data = body[r];
        for (let c = 0; c < parsed.cols; c++) {
          const v = data[c] ?? "";
          const cell = el("div", "gcell" + (numCols[c] && isNumeric(v) ? " num" : ""), v);
          cell.style.width = widths[c] + "px";
          if (v.length > 30) cell.title = v;
          row.append(cell);
        }
        frag.append(row);
      }
      rowsBox.replaceChildren(frag);
    };
    wrap.onscroll = draw; draw();
  }

  update(opts);
  /** Lay out again after the font changed, with the same rows and columns in view. */
  function refont() {
    const row = wrap.scrollTop / ROW_H, x = wrap.scrollLeft / Math.max(1, wrap.scrollWidth);
    if (parsed.opts.mode === "fixed") drawRuler(parsed.opts.breaks);
    drawTable();
    wrap.scrollTop = row * ROW_H; wrap.scrollLeft = x * wrap.scrollWidth;
  }
  return { root, refont };
}
