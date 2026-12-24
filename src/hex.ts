// Hex view: virtualized, so multi-GB files open instantly. Locked it is read-only; unlocked, typing
// replaces bytes in place. Bytes are never inserted or removed, so the file keeps its size and saving
// only has to write the bytes that changed.
import { lineHeight } from "./editor";

const BYTES = 16, CHUNK = 64 * 1024;

type Pane = "hex" | "asc";
/** A changed byte: what is on disk (-1 if we no longer know) and what replaces it. */
type Edit = { disk: number; val: number };
type Step = { off: number; from: number; to: number };
export type Patch = [offset: number, bytes: number[]];

/** The unsaved byte changes of one tab, kept while other tabs are in front. */
export class HexDoc {
  unlocked = false;
  caret = 0; low = false; pane: Pane = "hex";
  /** First row in view (a fraction when it is partly scrolled out). */
  scroll = 0;
  edits = new Map<number, Edit>();
  private undone: Step[] = [];
  private done: Step[] = [];

  private put(off: number, shown: number, val: number) {
    const disk = this.edits.get(off)?.disk ?? shown;
    if (val === disk) this.edits.delete(off); else this.edits.set(off, { disk, val });
  }
  /** Replaces the byte at `off`, which currently shows as `from`. */
  set(off: number, from: number, to: number) {
    if (from === to) return;
    this.put(off, from, to); this.done.push({ off, from, to }); this.undone = [];
  }
  /** Undoes (or redoes) one step and returns its offset, or null when there is none. */
  step(redo: boolean): number | null {
    const s = (redo ? this.undone : this.done).pop(); if (!s) return null;
    (redo ? this.done : this.undone).push(s);
    if (redo) this.put(s.off, s.from, s.to); else this.put(s.off, s.to, s.from);
    return s.off;
  }
  /** A copy of the changes to save, so typing can go on meanwhile. */
  snapshot(): Map<number, Edit> { return new Map([...this.edits].map(([off, e]) => [off, { ...e }])); }
  /** `snap` is on disk now. Anything typed or undone since it was taken stays unsaved. */
  saved(snap: Map<number, Edit>) {
    for (const [off, s] of snap) {
      const now = this.edits.get(off)?.val ?? s.disk;
      if (now === s.val) this.edits.delete(off); else this.edits.set(off, { disk: s.val, val: now });
    }
  }
  /** The file underneath was replaced. Keeps the changes that still fit; returns how many didn't. */
  rebase(size: number): number {
    let lost = 0;
    for (const [off, e] of this.edits) if (off >= size) { this.edits.delete(off); lost++; } else e.disk = -1;
    this.done = []; this.undone = [];
    return lost;
  }
  discard() { this.edits.clear(); this.done = []; this.undone = []; }
}

/** Changes as runs of neighbouring bytes, in file order. */
export function patchesOf(edits: Map<number, Edit>): Patch[] {
  const out: Patch[] = [];
  for (const [off, e] of [...edits].sort((a, b) => a[0] - b[0])) {
    const last = out[out.length - 1];
    if (last && last[0] + last[1].length === off) last[1].push(e.val); else out.push([off, [e.val]]);
  }
  return out;
}

export type HexView = {
  redraw(): void; focus(): void;
  /** Lay out again after the font changed, with the same row on top. */
  refont(): void;
  /** Update what we hold of the file after `snap` was written to it. */
  written(snap: Map<number, Edit>): void;
};
type Host = {
  size: number;
  read(offset: number, len: number): Promise<ArrayBuffer>;
  /** A byte changed. */
  onEdit(): void;
  onCaret(): void;
};

export function mountHex(parent: HTMLElement, doc: HexDoc, host: Host): HexView {
  const total = host.size, rows = Math.ceil(total / BYTES), offW = Math.max(8, total.toString(16).length);
  const box = document.createElement("div"); box.id = "hex"; box.tabIndex = 0;
  const spacer = document.createElement("div"); spacer.style.position = "relative";
  let ROW = 18;
  const setRow = () => { ROW = lineHeight(1.44); box.style.setProperty("--row-h", ROW + "px"); spacer.style.height = rows * ROW + 20 + "px"; };
  setRow();
  box.append(spacer); parent.replaceChildren(box);
  if (doc.caret >= total) { doc.caret = Math.max(0, total - 1); doc.low = false; }
  const cache = new Map<number, Uint8Array>(), pending = new Set<number>(), failed = new Set<number>();
  let writes = 0;   // a chunk read while the file was being written may hold old bytes: read it again
  const fetchChunk = (ci: number) => {
    if (cache.has(ci) || pending.has(ci) || failed.has(ci)) return;
    pending.add(ci); const w = writes;
    host.read(ci * CHUNK, CHUNK)
      .then(buf => { if (w !== writes) return; cache.set(ci, new Uint8Array(buf)); if (cache.size > 40) cache.delete(cache.keys().next().value!); },
        () => failed.add(ci))
      .finally(() => { pending.delete(ci); draw(); });
  };
  /** The byte as shown (changed or not), or undefined while it is still loading. */
  const byteAt = (off: number) => doc.edits.get(off)?.val ?? cache.get(Math.floor(off / CHUNK))?.[off % CHUNK];
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

  const draw = () => {
    if (!box.isConnected) return;
    const first = Math.max(0, Math.floor(box.scrollTop / ROW) - 5);
    const last = Math.min(rows, first + Math.ceil(box.clientHeight / ROW) + 10);
    box.classList.toggle("unlocked", doc.unlocked);
    // Only bytes that can be clicked or look different need an element of their own.
    const cell = (off: number, txt: string, pane: Pane) => {
      const changed = doc.edits.has(off), at = doc.unlocked && off === doc.caret;
      if (!doc.unlocked && !changed) return esc(txt);
      const cls = (changed ? "chg " : "") + (at ? (pane === doc.pane ? "at" : "at2") : "");
      const body = at && pane === "hex" && doc.pane === "hex" ? (doc.low ? `${txt[0]}<u>${txt[1]}</u>` : `<u>${txt[0]}</u>${txt[1]}`) : esc(txt);
      return `<b data-o="${off}" data-p="${pane}"${cls ? ` class="${cls.trim()}"` : ""}>${body}</b>`;
    };
    const frag = document.createDocumentFragment();
    for (let r = first; r < last; r++) {
      const off = r * BYTES, ci = Math.floor(off / CHUNK);
      const line = document.createElement("div"); line.className = "hrow"; line.style.top = 10 + r * ROW + "px";
      frag.append(line);
      if (!cache.has(ci)) { fetchChunk(ci); line.textContent = off.toString(16).padStart(offW, "0"); continue; }
      let hex = "", asc = "";
      for (let i = 0; i < BYTES; i++) {
        const b = off + i < total ? byteAt(off + i) : undefined;
        if (b === undefined) { hex += "   " + (i === 7 ? " " : ""); continue; }
        hex += cell(off + i, b.toString(16).padStart(2, "0"), "hex") + (i === 7 ? "  " : " ");
        asc += cell(off + i, b >= 32 && b < 127 ? String.fromCharCode(b) : "·", "asc");
      }
      line.innerHTML = `<span class="off">${off.toString(16).padStart(offW, "0")}</span>  ${hex} <span class="asc">${asc}</span>`;
    }
    spacer.replaceChildren(frag);
  };

  const moveTo = (off: number, low = false) => {
    doc.caret = Math.max(0, Math.min(total - 1, off)); doc.low = low;
    const top = 10 + Math.floor(doc.caret / BYTES) * ROW;
    if (top < box.scrollTop) box.scrollTop = top - 10;
    else if (top + ROW > box.scrollTop + box.clientHeight) box.scrollTop = top + ROW + 10 - box.clientHeight;
    draw(); host.onCaret();
  };
  const type = (ch: string) => {
    const off = doc.caret, old = byteAt(off);
    if (old === undefined) return;   // still loading
    if (doc.pane === "asc") {
      const c = ch.charCodeAt(0); if (c < 32 || c > 126) return;
      doc.set(off, old, c); moveTo(off + 1);
    } else {
      if (!/^[0-9a-f]$/i.test(ch)) return;
      const n = parseInt(ch, 16);
      doc.set(off, old, doc.low ? (old & 0xf0) | n : (n << 4) | (old & 0x0f));
      if (!doc.low) moveTo(off, true); else if (off + 1 < total) moveTo(off + 1); else moveTo(off, true);
    }
    host.onEdit();
  };

  box.onmousedown = e => {
    const b = (e.target as HTMLElement).closest<HTMLElement>("b[data-o]");
    if (!b || !doc.unlocked) return;
    e.preventDefault(); box.focus({ preventScroll: true });
    doc.pane = b.dataset.p as Pane; moveTo(Number(b.dataset.o));
  };
  box.onkeydown = e => {
    if (!doc.unlocked || !total) return;
    const mod = e.ctrlKey || e.metaKey, k = e.key, c = doc.caret, page = Math.max(1, Math.floor(box.clientHeight / ROW) - 1) * BYTES;
    // AltGr arrives as Ctrl+Alt on Windows and types characters.
    const typed = k.length === 1 && (!mod || e.getModifierState("AltGraph"));
    if (typed) type(k);
    else if (mod && !e.altKey && (k.toLowerCase() === "z" || (k.toLowerCase() === "y" && !e.shiftKey))) {
      const off = doc.step(e.shiftKey || k.toLowerCase() === "y");
      if (off !== null) { moveTo(off); host.onEdit(); }
    }
    else if (k === "Home") moveTo(mod ? 0 : c - c % BYTES);
    else if (k === "End") moveTo(mod ? total - 1 : c - c % BYTES + BYTES - 1);
    else if (mod || e.altKey) return;
    else if (k === "ArrowLeft") doc.pane === "hex" && doc.low ? moveTo(c) : c > 0 && moveTo(c - 1, doc.pane === "hex");
    else if (k === "ArrowRight") doc.pane === "hex" && !doc.low ? moveTo(c, true) : c + 1 < total && moveTo(c + 1);
    else if (k === "ArrowUp") c >= BYTES && moveTo(c - BYTES, doc.low);
    else if (k === "ArrowDown") c + BYTES < total && moveTo(c + BYTES, doc.low);
    else if (k === "PageUp") moveTo(c - page);
    else if (k === "PageDown") moveTo(c + page);
    else if (k === "Backspace") moveTo(c - 1);
    else if (k === "Tab" && !e.shiftKey) { doc.pane = doc.pane === "hex" ? "asc" : "hex"; moveTo(c); }
    else return;
    e.preventDefault();
  };
  box.onscroll = () => { doc.scroll = box.scrollTop / ROW; draw(); };
  new ResizeObserver(draw).observe(box);
  box.scrollTop = doc.scroll * ROW; draw();

  return {
    redraw: draw,
    refont: () => { const top = doc.scroll; setRow(); box.scrollTop = top * ROW; draw(); },
    focus: () => { if (total) moveTo(doc.caret, doc.low); box.focus({ preventScroll: true }); },
    written: snap => {
      writes++;
      for (const [off, s] of snap) { const d = cache.get(Math.floor(off / CHUNK)); if (d) d[off % CHUNK] = s.val; }
      draw();
    },
  };
}
