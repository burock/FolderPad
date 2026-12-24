// PowerPoint slides drawn on canvases by PptxViewJS, one after the other as they scroll into view.
import { PPTXViewer } from "pptxviewjs";
import { Bar, el, keepScroll, PreviewError, step, wheelZoom, type Source, type Viewer } from "./index";

type Deck = PPTXViewer & { processor: { getSlideDimensions(): { cx: number; cy: number } } };
const BASE = 960;   // slide width in CSS pixels at 100%

export async function mountPowerPoint(parent: HTMLElement, src: Source, data: Uint8Array, alive: () => boolean): Promise<Viewer | null> {
  const deck = new PPTXViewer({ autoChartRerenderDelayMs: 0 }) as Deck;
  try { await deck.loadFile(data); }
  catch (e) { console.error(e); throw new PreviewError("This PowerPoint file can't be read."); }
  if (!alive()) { deck.destroy(); return null; }
  const count = deck.getSlideCount(), { cx, cy } = deck.processor.getSlideDimensions(), ratio = cy / cx;

  const root = el("div", "file-view"), box = el("div", "view-scroll ppt-view"), list = el("div", "ppt-list");
  box.tabIndex = -1;
  let shown = 1, gone = false;
  const slides: HTMLElement[] = Array.from({ length: count }, (_, i) => {
    const s = el("div", "ppt-slide"); s.title = `Slide ${i + 1}`; list.append(s); return s;
  });
  const visible = new Set<number>(), drawnAt = new Map<number, number>();   // slide -> width it was drawn at
  let busy = false;
  /** The library draws one slide at a time, so visible slides queue up here. */
  const pump = async () => {
    if (busy) return;
    busy = true;
    for (;;) {
      const width = Math.round(BASE * shown);
      const i = [...visible].sort((a, b) => a - b).find(n => drawnAt.get(n) !== width);
      if (gone || i === undefined) break;
      drawnAt.set(i, width);
      const c = el("canvas"), dpr = devicePixelRatio || 1;
      c.width = Math.round(width * dpr); c.height = Math.round(width * ratio * dpr);
      c.style.width = width + "px"; c.style.height = width * ratio + "px";
      try { await deck.render(c, { slideIndex: i }); c.style.width = c.style.height = "100%"; slides[i].replaceChildren(c); }
      catch (e) { console.error(e); slides[i].replaceChildren(el("div", "ppt-err", `Slide ${i + 1} can't be shown.`)); }
    }
    busy = false;
    if (gone) deck.destroy();
  };
  const viewer: Viewer = {
    zoom(dir) { src.state.zoom = dir ? step(shown, dir, 3) : "fit"; layout(); },
    dispose() { gone = true; ro.disconnect(); io.disconnect(); root.remove(); if (!busy) deck.destroy(); },
  };
  const bar = new Bar(root, viewer, "Fit width");
  let redraw = 0;
  const layout = () => {
    if (!box.clientWidth) return;
    const frac = box.scrollTop / Math.max(1, box.scrollHeight);
    const z = src.state.zoom ?? "fit";
    shown = z === "fit" ? Math.max(0.1, Math.min(1.5, (box.clientWidth - 40) / BASE)) : z;
    for (const s of slides) { s.style.width = BASE * shown + "px"; s.style.height = BASE * shown * ratio + "px"; }
    box.scrollTop = frac * box.scrollHeight;
    bar.zoom = shown;
    clearTimeout(redraw); redraw = window.setTimeout(pump, 120);   // the old drawing is stretched until then
  };
  box.append(list); root.append(box); parent.append(root);
  const io = new IntersectionObserver(es => {
    for (const e of es) {
      const i = slides.indexOf(e.target as HTMLElement);
      if (e.isIntersecting) visible.add(i);
      else { visible.delete(i); if (drawnAt.delete(i)) slides[i].replaceChildren(); }   // canvases are big: keep only nearby ones
    }
    void pump();
  }, { root: box, rootMargin: "600px 0px" });
  layout(); keepScroll(box, src.state); wheelZoom(box, viewer);
  for (const s of slides) io.observe(s);
  const ro = new ResizeObserver(() => { if ((src.state.zoom ?? "fit") === "fit") layout(); });
  ro.observe(box);
  src.onStatus(`PowerPoint · ${count} slide${count === 1 ? "" : "s"} · simplified preview`);
  box.focus({ preventScroll: true });
  return viewer;
}
