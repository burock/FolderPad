// Word documents through docx-preview, inside a shadow root so the document's styles can't touch the app.
import { renderAsync } from "docx-preview";
import { Bar, el, keepScroll, PreviewError, step, wheelZoom, type Source, type Viewer } from "./index";

const CSS = `
:host { display:block; contain:content; }
.docx-wrapper { background:none !important; padding:20px !important; display:flex; flex-flow:column; align-items:center; width:max-content; min-width:100%; box-sizing:border-box; }
.docx-wrapper > section.docx { box-shadow:0 1px 5px rgba(0,0,0,.3) !important; margin-bottom:20px !important; color:#000; }
`;

/** Bullets are often characters of the Symbol and Wingdings fonts, which not every system has: use their Unicode twins. */
const GLYPHS: Record<string, string> = {
  "\uf0b7": "•", "\uf0a7": "▪", "\uf0d8": "➢", "\uf076": "❖", "\uf0fc": "✓", "\uf0fb": "✗", "\uf0a8": "◻", "\uf06f": "□", "\uf071": "❑", "\uf06c": "●",
  "\uf06e": "■", "\uf0e0": "→", "\uf0e8": "➔", "\uf0f0": "⇨", "\uf0fe": "☑", "\uf0fd": "☒", "\uf02d": "−", "\uf0a3": "≤", "\uf0b3": "≥", "\uf0b1": "±", "\uf0b4": "×",
};
const glyphs = (s: string) => s.replace(/[\uf020-\uf0ff]/g, c => GLYPHS[c] ?? c);

export async function mountWord(parent: HTMLElement, src: Source, data: Uint8Array, alive: () => boolean): Promise<Viewer | null> {
  const host = el("div", "word-host"), shadow = host.attachShadow({ mode: "open" });
  const css = el("style", "", CSS), styles = el("div"), body = el("div");
  shadow.append(styles, css, body);
  try {
    // Alt chunks are whole HTML pages embedded in the document: never render them.
    await renderAsync(data, body, styles, { renderAltChunks: false, useBase64URL: true, ignoreLastRenderedPageBreak: false });
  } catch (e) { console.error(e); throw new PreviewError("This Word document can't be read."); }
  if (!alive()) return null;
  for (const st of styles.querySelectorAll("style")) { const t = st.textContent ?? "", g = glyphs(t); if (g !== t) st.textContent = g; }
  const texts = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) { const n = texts.currentNode as Text, g = glyphs(n.data); if (g !== n.data) n.data = g; }

  const root = el("div", "file-view"), box = el("div", "view-scroll word-view");
  box.tabIndex = -1;
  let shown = 1;
  const viewer: Viewer = {
    zoom(dir) { src.state.zoom = dir ? step(shown, dir, 5) : "fit"; layout(); },
    dispose() { ro.disconnect(); root.remove(); },
  };
  const bar = new Bar(root, viewer, "Fit width");
  box.append(host); root.append(box); parent.append(root);
  const pageW = Math.max(200, ...[...body.querySelectorAll<HTMLElement>("section")].map(s => s.offsetWidth));
  const layout = () => {
    if (!box.clientWidth) return;
    const z = src.state.zoom ?? "fit";
    shown = z === "fit" ? Math.min(1, (box.clientWidth - 2) / (pageW + 40)) : z;   // fitting never enlarges
    body.style.setProperty("zoom", String(shown));
    bar.zoom = shown;
  };
  layout(); keepScroll(box, src.state); wheelZoom(box, viewer);
  const ro = new ResizeObserver(() => { if ((src.state.zoom ?? "fit") === "fit") layout(); });
  ro.observe(box);
  const onLink = (e: Event) => {
    const a = (e.composedPath()[0] as Element).closest?.("a"); if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("href") ?? "";
    if (e.type !== "click") return;
    if (href.startsWith("#")) shadow.getElementById(decodeURIComponent(href.slice(1)))?.scrollIntoView();
    else if (/^(https?:|mailto:)/i.test(href)) src.openUrl(href);
  };
  shadow.addEventListener("click", onLink); shadow.addEventListener("auxclick", onLink);
  src.onStatus("Word document · simplified preview");
  box.focus({ preventScroll: true });
  return viewer;
}
