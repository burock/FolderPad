// Read-only previews of images, PDF and Office files, and the contents of archives. Each format lives in its own module and is only
// loaded when a file of that kind is shown. Files are untrusted: nothing in them may run script here.

export type Kind = "image" | "pdf" | "word" | "excel" | "powerpoint" | "archive";

const EXT: Record<string, Kind> = {
  png: "image", jpg: "image", jpeg: "image", jfif: "image", gif: "image", webp: "image", avif: "image", bmp: "image", ico: "image", svg: "image",
  tif: "image", tiff: "image", heic: "image", heif: "image",
  pdf: "pdf", docx: "word", docm: "word", xlsx: "excel", xlsm: "excel", pptx: "powerpoint", pptm: "powerpoint", ppsx: "powerpoint",
  zip: "archive", jar: "archive", war: "archive", tar: "archive", tgz: "archive", tbz: "archive", tbz2: "archive", txz: "archive", tzst: "archive",
};
/** Compressed tars with two extensions; other .gz, .xz… files are not archives. */
const TAR_EXT = /\.tar\.(gz|bz2|xz|zst)$/i;
export const extOf = (name: string) => (/\.([^.\\/]+)$/.exec(name)?.[1] ?? "").toLowerCase();
/** The kind of preview a file name gets, or null when there is none for it. */
export const kindOf = (name: string): Kind | null => (TAR_EXT.test(name) ? "archive" : EXT[extOf(name)] ?? null);

const MB = 1024 * 1024;
/** Files that have to be read whole. PDFs and archives are read piece by piece, so they have no limit. */
const LIMIT: Record<Kind, number> = { image: 150 * MB, pdf: Infinity, word: 60 * MB, excel: 60 * MB, powerpoint: 150 * MB, archive: Infinity };

/** What a tab remembers about its preview: zoom ("fit" adapts to the window), scroll position, sheet; for an
 *  archive its open folders, filter and selected item (`reveal`: scroll to it next time). */
export type ViewState = { zoom?: number | "fit"; top?: number; left?: number; sheet?: number; open?: string[]; filter?: string; sel?: string; reveal?: boolean };

export type ArchiveItem = { path: string; is_dir: boolean; size: number; modified: number | null };

export type Source = {
  name: string;
  size: number;
  state: ViewState;
  read: (offset: number, len: number) => Promise<ArrayBuffer>;
  /** Unsaved text of the file (SVG edited in the Text view), shown instead of what is on disk. */
  text?: string;
  /** Open a web or mail link outside the app. */
  openUrl: (url: string) => void;
  /** Asks for a PDF's password; null cancels. */
  askPassword: (retry: boolean) => Promise<string | null>;
  onStatus: (text: string) => void;
  /** Archives: everything inside (paths start with "/"), and opening one of the files. */
  archive?: { tree: () => Promise<{ items: ArchiveItem[]; note: string | null }>; open: (path: string, name: string) => Promise<void> };
};

export interface Viewer {
  /** 1 = closer, -1 = further away, 0 = back to fitting the window. */
  zoom(dir: 1 | -1 | 0): void;
  dispose(): void;
}

/** A message for the user, as opposed to an unexpected failure. */
export class PreviewError extends Error {}

export const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") => {
  const e = document.createElement(tag); if (cls) e.className = cls; if (text) e.textContent = text; return e;
};

const STEPS = [0.1, 0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 6, 8, 12, 16];
export function step(z: number, dir: 1 | -1, max = 16): number {
  const next = dir > 0 ? STEPS.find(s => s > z + 0.005) : [...STEPS].reverse().find(s => s < z - 0.005);
  return Math.min(max, next ?? z);
}

/** The strip above a preview: − 100% + Fit, and whatever the format adds. */
export class Bar {
  readonly el = el("div", "view-bar");
  private pct = el("span", "view-pct");
  constructor(parent: HTMLElement, viewer: Pick<Viewer, "zoom">, fitLabel = "Fit") {
    const btn = (label: string, title: string, dir: 1 | -1 | 0) => {
      const b = el("button", "", label); b.title = title; b.onclick = () => viewer.zoom(dir); return b;
    };
    this.el.append(btn("−", "Zoom out", -1), this.pct, btn("+", "Zoom in", 1), btn(fitLabel, "Fit the window", 0));
    parent.append(this.el);
  }
  set zoom(z: number) { this.pct.textContent = Math.round(z * 100) + "%"; }
}

/** Ctrl/⌘ + wheel, which is also how a trackpad pinch arrives, zooms the preview. */
export function wheelZoom(target: HTMLElement, viewer: Pick<Viewer, "zoom">) {
  let acc = 0;
  target.addEventListener("wheel", e => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    acc += e.deltaY;
    if (Math.abs(acc) >= 30) { viewer.zoom(acc < 0 ? 1 : -1); acc = 0; }
  }, { passive: false });
}

/** Restores the scroll position a tab had, and keeps it up to date. */
export function keepScroll(box: HTMLElement, state: ViewState) {
  box.scrollTop = state.top ?? 0; box.scrollLeft = state.left ?? 0;
  box.addEventListener("scroll", () => { state.top = box.scrollTop; state.left = box.scrollLeft; }, { passive: true });
}

/** Word, Excel and PowerPoint files are ZIP archives: check that this is one that can be unpacked safely. */
async function checkOffice(data: Uint8Array, app: string) {
  if (data[0] === 0xd0 && data[1] === 0xcf) throw new PreviewError(`This file is password-protected or in the old ${app} format, which can't be previewed.`);
  const { unzipSync } = await import("fflate");
  let total = 0;
  try { unzipSync(data, { filter: f => { total += f.originalSize; return false; } }); }
  catch { throw new PreviewError(`This doesn't look like a valid ${app} file.`); }
  if (total > 600 * MB) throw new PreviewError("This file is too large to preview once it is unpacked.");
}

/**
 * Shows a preview in `parent`. Resolves to null when `alive` turned false while loading (the user moved on).
 * Throws PreviewError with a readable reason when the file can't be shown.
 */
export async function mount(parent: HTMLElement, src: Source, alive: () => boolean): Promise<Viewer | null> {
  const kind = kindOf(src.name)!;
  if (!src.size && src.text === undefined) throw new PreviewError("This file is empty.");
  if (src.size > LIMIT[kind]) throw new PreviewError(`Previews of these files work up to ${LIMIT[kind] / MB} MB.`);
  if (kind === "archive") return (await import("./archive")).mountArchive(parent, src, alive);
  if (kind === "pdf") {
    const m = await import("./pdf");
    return alive() ? m.mountPdf(parent, src, alive) : null;
  }
  const data = src.text !== undefined ? new TextEncoder().encode(src.text) : new Uint8Array(await src.read(0, src.size));
  if (!alive()) return null;
  if (kind === "image") return (await import("./image")).mountImage(parent, src, data, alive);
  await checkOffice(data, { word: "Word", excel: "Excel", powerpoint: "PowerPoint" }[kind]);
  if (kind === "word") return (await import("./word")).mountWord(parent, src, data, alive);
  if (kind === "excel") return (await import("./excel")).mountExcel(parent, src, data, alive);
  return (await import("./powerpoint")).mountPowerPoint(parent, src, data, alive);
}
