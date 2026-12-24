// Images. The webview decodes everything except TIFF, which is drawn from utif2's pixels.
import { Bar, el, extOf, keepScroll, PreviewError, step, wheelZoom, type Source, type Viewer } from "./index";

const MIME: Record<string, string> = { svg: "image/svg+xml", jpg: "image/jpeg", jfif: "image/jpeg", ico: "image/x-icon", heif: "image/heic" };
const MAX_TIFF_PAGES = 50;

type Pic = { node: HTMLElement; w: number; h: number };

async function tiffPages(data: Uint8Array): Promise<{ pics: Pic[]; total: number }> {
  const UTIF = await import("utif2");
  const buf = data.buffer as ArrayBuffer, ifds = UTIF.decode(buf).filter(i => i.t256);   // t256: width
  const pics: Pic[] = [];
  for (const ifd of ifds.slice(0, MAX_TIFF_PAGES)) {
    UTIF.decodeImage(buf, ifd);
    if (!ifd.width || !ifd.height) continue;
    const node = el("canvas"); node.width = ifd.width; node.height = ifd.height;
    node.getContext("2d")!.putImageData(new ImageData(new Uint8ClampedArray(UTIF.toRGBA8(ifd)), ifd.width, ifd.height), 0, 0);
    pics.push({ node, w: ifd.width, h: ifd.height });
  }
  return { pics, total: ifds.length };
}

export async function mountImage(parent: HTMLElement, src: Source, data: Uint8Array, alive: () => boolean): Promise<Viewer | null> {
  const ext = extOf(src.name);
  let pics: Pic[], total = 1, url = "";
  if (ext === "tif" || ext === "tiff") {
    try { ({ pics, total } = await tiffPages(data)); } catch { pics = []; }
    if (!pics.length) throw new PreviewError("This TIFF file can't be read.");
  } else {
    url = URL.createObjectURL(new Blob([data as BlobPart], { type: MIME[ext] ?? `image/${ext}` }));
    const img = new Image();   // an <img> never runs the scripts an SVG may contain
    img.draggable = false;
    const ok = await new Promise<boolean>(res => { img.onload = () => res(true); img.onerror = () => res(false); img.src = url; });
    if (!ok) {
      URL.revokeObjectURL(url);
      throw new PreviewError(ext === "heic" || ext === "heif" || ext === "avif"
        ? `This system can't show ${ext.toUpperCase()} images.` : "This image can't be shown. It may be damaged or in a different format than its name says.");
    }
    pics = [{ node: img, w: img.naturalWidth || 300, h: img.naturalHeight || 150 }];
  }
  if (!alive()) { if (url) URL.revokeObjectURL(url); return null; }

  const root = el("div", "file-view"), box = el("div", "view-scroll img-view"), pad = el("div", "img-pad");
  box.tabIndex = -1;
  const maxW = Math.max(...pics.map(p => p.w));
  let shown = 1;
  const viewer: Viewer = {
    zoom(dir) { src.state.zoom = dir ? step(shown, dir) : "fit"; layout(true); },
    dispose() { ro.disconnect(); if (url) URL.revokeObjectURL(url); root.remove(); },
  };
  const bar = new Bar(root, viewer);
  const actual = el("button", "", "100%"); actual.title = "Actual size";
  actual.onclick = () => { src.state.zoom = 1; layout(true); };
  bar.el.append(actual);
  const layout = (keepCenter: boolean) => {
    if (!box.clientWidth) return;
    const cx = (box.scrollLeft + box.clientWidth / 2) / box.scrollWidth, cy = (box.scrollTop + box.clientHeight / 2) / box.scrollHeight;
    const z = src.state.zoom ?? "fit";
    // "Fit" never enlarges. A multi-page TIFF fits its width, like a document.
    const fit = Math.min(1, (box.clientWidth - 40) / maxW, pics.length > 1 ? 1 : (box.clientHeight - 40) / pics[0].h);
    shown = z === "fit" ? Math.max(fit, 0.01) : z;
    for (const p of pics) { p.node.style.width = p.w * shown + "px"; p.node.style.height = p.h * shown + "px"; p.node.classList.toggle("pixels", shown >= 3); }
    bar.zoom = shown;
    if (keepCenter) { box.scrollLeft = cx * box.scrollWidth - box.clientWidth / 2; box.scrollTop = cy * box.scrollHeight - box.clientHeight / 2; }
  };
  for (const p of pics) { p.node.classList.add("img-pic"); pad.append(p.node); }
  box.append(pad); root.append(box); parent.append(root);
  const ro = new ResizeObserver(() => { if ((src.state.zoom ?? "fit") === "fit") layout(false); });
  layout(false); keepScroll(box, src.state); wheelZoom(box, viewer); ro.observe(box);
  pad.ondblclick = () => { src.state.zoom = (src.state.zoom ?? "fit") === "fit" ? 1 : "fit"; layout(true); };
  const dims = `${pics[0].w.toLocaleString()} × ${pics[0].h.toLocaleString()}`;
  src.onStatus(`${ext.toUpperCase()} image · ${dims}` + (total > 1 ? ` · ${total} pages${total > pics.length ? `, first ${pics.length} shown` : ""}` : ""));
  box.focus({ preventScroll: true });
  return viewer;
}
