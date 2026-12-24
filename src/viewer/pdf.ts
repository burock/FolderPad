// PDF through Mozilla's pdf.js. Pages are drawn as they scroll into view, and the file is read in pieces,
// so large PDFs open quickly over SFTP too. Scripts and form filling are off.
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import PdfWorker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?worker";
import type { PDFViewer as PDFViewerType } from "pdfjs-dist/legacy/web/pdf_viewer.mjs";
import "pdfjs-dist/legacy/web/pdf_viewer.css";
import { Bar, el, PreviewError, step, wheelZoom, type Source, type Viewer } from "./index";

class Reader extends pdfjs.PDFDataRangeTransport {
  constructor(private src: Source, private fail: (e: unknown) => void) { super(src.size, null); }
  requestDataRange(begin: number, end: number) {
    this.src.read(begin, end - begin).then(b => this.onDataRange(begin, new Uint8Array(b)), this.fail);
  }
}

export async function mountPdf(parent: HTMLElement, src: Source, alive: () => boolean): Promise<Viewer | null> {
  // The viewer half of pdf.js looks for the library half on the global object.
  (globalThis as { pdfjsLib?: unknown }).pdfjsLib = pdfjs;
  const { EventBus, PDFLinkService, PDFViewer } = await import("pdfjs-dist/legacy/web/pdf_viewer.mjs");
  const assets = new URL("pdfjs/", document.baseURI).href;   // copied by vite.config.ts
  const port = new PdfWorker(), worker = pdfjs.PDFWorker.create({ port });
  const stop = () => { worker.destroy(); port.terminate(); };
  let doc: pdfjs.PDFDocumentProxy;
  try {
    doc = await new Promise((res, rej) => {
      const task = pdfjs.getDocument({
        range: new Reader(src, rej), worker, disableAutoFetch: true, disableStream: true, enableXfa: false,
        cMapUrl: assets + "cmaps/", standardFontDataUrl: assets + "standard_fonts/", wasmUrl: assets + "wasm/", iccUrl: assets + "iccs/",
      });
      task.onPassword = (use: (pw: string) => void, reason: number) => {
        src.askPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD)
          .then(pw => (pw === null ? rej(new PreviewError("This PDF needs a password.")) : use(pw)));
      };
      task.promise.then(res, rej);
    });
  } catch (e) {
    stop();
    if ((e as Error)?.name === "InvalidPDFException") throw new PreviewError("This PDF is damaged or isn't a PDF file.");
    throw e;
  }
  if (!alive()) { void doc.loadingTask.destroy().finally(stop); return null; }

  const root = el("div", "file-view"), wrap = el("div", "pdf-wrap"), box = el("div", "view-scroll pdf-view"), pages = el("div", "pdfViewer");
  box.tabIndex = -1; box.append(pages); wrap.append(box);
  let pdf: PDFViewerType;
  const setScale = (z: number | "fit") => { pdf.currentScaleValue = z === "fit" ? "page-width" : String(z); };
  const viewer: Viewer = {
    zoom(dir) { src.state.zoom = dir ? step(pdf.currentScale, dir, 8) : "fit"; setScale(src.state.zoom); },
    dispose() {
      ro.disconnect(); root.remove();
      pdf.setDocument(null as unknown as pdfjs.PDFDocumentProxy); links.setDocument(null);
      void doc.loadingTask.destroy().finally(stop);
    },
  };
  const bar = new Bar(root, viewer, "Fit width");
  const pageQ = el("input", "view-page"), of = el("span", "view-of", `of ${doc.numPages}`);
  pageQ.value = "1"; pageQ.title = "Go to page"; pageQ.inputMode = "numeric";
  bar.el.append(el("span", "view-gap"), el("span", "view-of", "Page"), pageQ, of);
  root.append(wrap); parent.append(root);

  const eventBus = new EventBus(), links = new PDFLinkService({ eventBus });
  pdf = new PDFViewer({ container: box, viewer: pages, eventBus, linkService: links, annotationMode: pdfjs.AnnotationMode.ENABLE,
    annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE });
  links.setViewer(pdf);
  // Read before pdf.js lays the pages out: its first scroll events would overwrite them.
  const { top, left, zoom } = src.state;
  eventBus.on("pagesinit", () => {
    setScale(zoom ?? "fit");
    if (top !== undefined) requestAnimationFrame(() => { box.scrollTop = top; box.scrollLeft = left ?? 0; });
    box.addEventListener("scroll", () => { src.state.top = box.scrollTop; src.state.left = box.scrollLeft; }, { passive: true });
  });
  eventBus.on("scalechanging", (e: { scale: number }) => { bar.zoom = e.scale; });
  eventBus.on("pagechanging", (e: { pageNumber: number }) => { if (document.activeElement !== pageQ) pageQ.value = String(e.pageNumber); });
  links.setDocument(doc); pdf.setDocument(doc);

  const go = () => {
    const n = Math.round(Number(pageQ.value));
    if (n >= 1 && n <= doc.numPages) pdf.currentPageNumber = n;
    pageQ.value = String(pdf.currentPageNumber);
  };
  pageQ.onkeydown = e => { if (e.key === "Enter") { go(); box.focus(); } };
  pageQ.onblur = go;
  // Web links go to the system browser; links inside the document are handled by pdf.js.
  const onLink = (e: MouseEvent) => {
    const a = (e.target as Element).closest("a"); if (!a) return;
    const href = a.getAttribute("href") ?? "";
    if (/^(https?:|mailto:)/i.test(href)) { e.preventDefault(); e.stopPropagation(); if (e.type === "click") src.openUrl(a.href); }
    else if (!href.startsWith("#") && href) e.preventDefault();
  };
  box.addEventListener("click", onLink, true); box.addEventListener("auxclick", onLink, true);
  wheelZoom(box, viewer);
  const ro = new ResizeObserver(() => { if ((src.state.zoom ?? "fit") === "fit" && pdf.pagesCount && box.clientWidth) setScale("fit"); });
  ro.observe(box);
  src.onStatus(`PDF · ${doc.numPages.toLocaleString()} page${doc.numPages === 1 ? "" : "s"}`);
  box.focus({ preventScroll: true });
  return viewer;
}
