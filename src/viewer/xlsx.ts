// A small reader for .xlsx/.xlsm: cell values as Excel last calculated them, number formats, and the
// formatting that helps reading (bold, italic, colors, alignment, column widths, merged cells).
import { strFromU8, unzipSync } from "fflate";
import SSF from "ssf";

export type Style = { bold?: boolean; italic?: boolean; color?: string; fill?: string; align?: string; fmt: string | number };
export type Cell = { col: number; text: string; style: Style; num?: boolean; /** TRUE/FALSE or an error, which Excel centers. */ mid?: boolean; color?: string; formula?: boolean };
export type Sheet = {
  name: string;
  /** Row number (from 0) to its cells, in column order. */
  rows: Map<number, Cell[]>;
  rowCount: number; colCount: number;
  widths: Map<number, number>;   // in characters
  defaultWidth: number;
  /** Longest number in each column, in characters: a cut-off number would read as a different one. */
  numWidths: Map<number, number>;
  /** "row,col" of a merged range's first cell -> last column; covered cells are not in `rows`. */
  merges: Map<string, number>;
  /** Rows were left out because the sheet is very large. */
  truncated: boolean;
};
export type Book = { sheets: { name: string; hidden: boolean }[]; load: (i: number) => Sheet };

const MAX_CELLS = 1_500_000;
const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unesc = (s: string) => (s.includes("&") || s.includes("_x")
  ? s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (m, h, d, n) => (h ? String.fromCodePoint(parseInt(h, 16)) : d ? String.fromCodePoint(Number(d)) : ENT[n] ?? m))
    .replace(/_x([0-9A-Fa-f]{4})_/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
  : s);
/** Text of a shared or inline string: its runs joined, without phonetic hints. */
const richText = (xml: string) => {
  let out = "";
  for (const m of xml.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, "").matchAll(/<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g)) out += m[1];
  return unesc(out);
};
const attr = (attrs: string, name: string) => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs)?.[1];

export function colIndex(letters: string): number {
  let n = 0; for (const ch of letters) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}
export function colName(i: number): string {
  let s = ""; for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + (n - 1) % 26) + s;
  return s;
}

const INDEXED = ("000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF 000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF "
  + "800000 008000 000080 808000 800080 008080 C0C0C0 808080 9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF "
  + "000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF 00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 "
  + "3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696 003366 339966 003300 333300 993300 993366 333399 333333").split(" ");
/** Excel's tint: towards white when positive, towards black when negative. */
function tinted(rgb: string, tint: number): string {
  if (!tint) return "#" + rgb;
  const ch = [0, 2, 4].map(i => parseInt(rgb.slice(i, i + 2), 16));
  return "#" + ch.map(c => Math.round(tint < 0 ? c * (1 + tint) : c + (255 - c) * tint).toString(16).padStart(2, "0")).join("");
}

const parse = (xml: string) => new DOMParser().parseFromString(xml, "application/xml");
const all = (n: Document | Element, tag: string) => [...n.getElementsByTagNameNS("*", tag)];
const kid = (n: Element | undefined, tag: string) => (n ? [...n.children].find(c => c.localName === tag) : undefined);

function readStyles(xml: string | null, themeXml: string | null): Style[] {
  if (!xml) return [];
  const doc = parse(xml);
  const scheme = themeXml ? all(parse(themeXml), "clrScheme")[0] : undefined;
  const theme = scheme ? [...scheme.children].map(c => c.firstElementChild?.getAttribute("lastClr") ?? c.firstElementChild?.getAttribute("val") ?? "000000") : [];
  // The file stores dark1, light1, dark2, light2; the color numbers mean light1, dark1, light2, dark2.
  [theme[0], theme[1], theme[2], theme[3]] = [theme[1] ?? "FFFFFF", theme[0] ?? "000000", theme[3] ?? "FFFFFF", theme[2] ?? "000000"];
  const color = (c?: Element): string | undefined => {
    if (!c) return undefined;
    const rgb = c.getAttribute("rgb"), th = c.getAttribute("theme"), ix = c.getAttribute("indexed");
    const base = rgb ? rgb.slice(-6) : th !== null ? theme[Number(th)] : ix !== null ? INDEXED[Number(ix)] : undefined;
    return base && /^[0-9a-f]{6}$/i.test(base) ? tinted(base, Number(c.getAttribute("tint")) || 0) : undefined;
  };
  const fmts = new Map(all(doc, "numFmt").map(n => [Number(n.getAttribute("numFmtId")), n.getAttribute("formatCode") ?? "General"]));
  const on = (n?: Element) => !!n && !["0", "false"].includes(n.getAttribute("val") ?? "1");
  const fonts = [...(all(doc, "fonts")[0]?.children ?? [])].map(f => ({ bold: on(kid(f, "b")), italic: on(kid(f, "i")), color: color(kid(f, "color")) }));
  const fills = [...(all(doc, "fills")[0]?.children ?? [])].map(f => {
    const p = kid(f, "patternFill"); return p?.getAttribute("patternType") === "solid" ? color(kid(p, "fgColor")) : undefined;
  });
  return [...(all(doc, "cellXfs")[0]?.children ?? [])].map(x => {
    const id = Number(x.getAttribute("numFmtId")) || 0;
    return { ...fonts[Number(x.getAttribute("fontId")) || 0], fill: fills[Number(x.getAttribute("fillId")) || 0],
      align: kid(x, "alignment")?.getAttribute("horizontal") ?? undefined, fmt: fmts.get(id) ?? id };
  });
}

/** `[Red]` and friends in the section of a number format that applies to `v`. */
function formatColor(fmt: string | number, v: number): string | undefined {
  if (typeof fmt === "number") return fmt === 38 || fmt === 40 ? (v < 0 ? "#ff0000" : undefined) : undefined;
  if (!fmt.includes("[")) return undefined;
  const parts = fmt.split(";"), sec = v < 0 ? parts[1] : v === 0 ? parts[2] ?? parts[0] : parts[0];
  const m = /\[(red|blue|green|magenta|cyan|yellow)\]/i.exec(sec ?? "");
  return m ? { red: "#ff0000", blue: "#0000ff", green: "#008000", magenta: "#c000c0", cyan: "#008b8b", yellow: "#b8860b" }[m[1].toLowerCase()] : undefined;
}

export function readBook(data: Uint8Array): Book {
  const files = unzipSync(data, { filter: f => /\.(xml|rels)$/i.test(f.name) && !/\/(drawings|charts|pivot\w*)\//i.test(f.name) });
  const names = new Map(Object.keys(files).map(n => [n.toLowerCase().replace(/^\//, ""), n]));
  const get = (path: string) => { const n = names.get(path.toLowerCase().replace(/^\//, "")); return n ? strFromU8(files[n]) : null; };
  const rels = (path: string) => {
    const x = get(path); return x ? all(parse(x), "Relationship") : [];
  };
  const wbPath = rels("_rels/.rels").find(r => /\/officeDocument$/.test(r.getAttribute("Type") ?? ""))?.getAttribute("Target")?.replace(/^\//, "") ?? "xl/workbook.xml";
  const wbXml = get(wbPath); if (!wbXml) throw new Error("no workbook");
  const dir = wbPath.slice(0, wbPath.lastIndexOf("/") + 1), wb = parse(wbXml);
  const wbRels = rels(`${dir}_rels/${wbPath.slice(dir.length)}.rels`);
  const target = (r?: Element) => { const t = r?.getAttribute("Target") ?? ""; return t.startsWith("/") ? t.slice(1) : dir + t; };
  const part = (type: string) => { const r = wbRels.find(r => (r.getAttribute("Type") ?? "").endsWith("/" + type)); return r ? get(target(r)) : null; };
  const d1904 = ["1", "true"].includes(all(wb, "workbookPr")[0]?.getAttribute("date1904") ?? "");
  const styles = readStyles(part("styles"), part("theme")), plain: Style = { fmt: 0 };
  const shared = [...(part("sharedStrings") ?? "").matchAll(/<(?:\w+:)?si(?:\s[^>]*)?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?si>)/g)].map(m => richText(m[1] ?? ""));
  const list = all(wb, "sheet").map(s => {
    const id = [...s.attributes].find(a => a.localName === "id" && a.name !== "id" && a.name !== "sheetId")?.value;
    const rel = wbRels.find(r => r.getAttribute("Id") === id);
    return { name: s.getAttribute("name") ?? "", hidden: (s.getAttribute("state") ?? "visible") !== "visible", path: target(rel),
      chart: !(rel?.getAttribute("Type") ?? "").endsWith("/worksheet") };
  }).filter(s => !s.chart);

  const format = (v: number, st: Style) => {
    try { return SSF.format(st.fmt, v, { date1904: d1904 }); } catch { return String(v); }
  };
  return {
    sheets: list.map(({ name, hidden }) => ({ name, hidden })),
    load(i) {
      const xml = get(list[i].path) ?? "";
      const at = xml.search(/<(?:\w+:)?sheetData\b/), head = at < 0 ? xml : xml.slice(0, at);
      const widths = new Map<number, number>();
      for (const m of head.matchAll(/<(?:\w+:)?col\s([^>]*)>/g)) {
        const w = ["1", "true"].includes(attr(m[1], "hidden") ?? "") ? 0 : Number(attr(m[1], "width")) || 0;
        const a = Number(attr(m[1], "min")), b = Math.min(Number(attr(m[1], "max")), 1000);
        for (let c = a; c <= b; c++) widths.set(c - 1, w);
      }
      const defaultWidth = Number(attr(/<(?:\w+:)?sheetFormatPr\s([^>]*)>/.exec(head)?.[1] ?? "", "defaultColWidth")) || 9;
      const merges = new Map<string, number>(), covered: { r1: number; c1: number; r2: number; c2: number }[] = [];
      for (const m of xml.matchAll(/<(?:\w+:)?mergeCell\s[^>]*ref="([A-Z]+)(\d+):([A-Z]+)(\d+)"/g)) {
        const g = { c1: colIndex(m[1]), r1: Number(m[2]) - 1, c2: colIndex(m[3]), r2: Number(m[4]) - 1 };
        merges.set(`${g.r1},${g.c1}`, g.c2); covered.push(g);
      }
      const rows = new Map<number, Cell[]>(), numWidths = new Map<number, number>();
      let rowCount = 0, colCount = 0, cells = 0, truncated = false, prevRow = -1;
      const rowRe = /<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g;
      rowRe.lastIndex = Math.max(0, at);
      for (let rm; (rm = rowRe.exec(xml));) {
        const r = Number(attr(rm[1], "r") ?? prevRow + 2) - 1; prevRow = r;
        if (!rm[2]) continue;
        const out: Cell[] = [];
        let prevCol = -1;
        for (const m of rm[2].matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
          const ref = /^[A-Z]+/.exec(attr(m[1], "r") ?? "")?.[0], col = ref ? colIndex(ref) : prevCol + 1; prevCol = col;
          const st = styles[Number(attr(m[1], "s")) || 0] ?? plain, inner = m[2] ?? "", type = attr(m[1], "t") ?? "n";
          if (covered.length && covered.some(g => r >= g.r1 && r <= g.r2 && col >= g.c1 && col <= g.c2 && (r !== g.r1 || col !== g.c1))) continue;
          const raw = /<(?:\w+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/.exec(inner)?.[1];
          const cell: Cell = { col, text: "", style: st };
          if (type === "inlineStr") cell.text = richText(inner);
          else if (raw === undefined) {
            // Never calculated (written by a program other than Excel): show the formula itself.
            const f = /<(?:\w+:)?f(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?f>/.exec(inner)?.[1];
            if (f) { cell.text = "=" + unesc(f); cell.formula = true; }
          } else if (type === "s") cell.text = shared[Number(raw)] ?? "";
          else if (type === "b") cell.text = raw.trim() === "1" ? "TRUE" : "FALSE";
          else if (type === "n") {
            const v = Number(raw); cell.num = true; cell.color = formatColor(st.fmt, v);
            cell.text = Number.isFinite(v) ? format(v, st) : raw;
          } else cell.text = unesc(raw);   // str (a formula's text), e (an error), d (an ISO date)
          cell.mid = type === "b" || type === "e";
          if (!cell.text && !st.fill) continue;
          if (cell.num && !merges.has(`${r},${col}`) && cell.text.length > (numWidths.get(col) ?? 0)) numWidths.set(col, cell.text.length);
          out.push(cell); cells++; colCount = Math.max(colCount, col + 1);
        }
        if (out.length) { rows.set(r, out); rowCount = Math.max(rowCount, r + 1); }
        if (cells > MAX_CELLS) { truncated = true; break; }
      }
      for (const g of covered) if (rows.has(g.r1)) colCount = Math.max(colCount, Math.min(g.c2 + 1, colCount + 50));
      return { name: list[i].name, rows, rowCount, colCount, widths, defaultWidth, numWidths, merges, truncated };
    },
  };
}
