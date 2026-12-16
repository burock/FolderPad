// Rendered Markdown preview. marked turns the text into HTML, DOMPurify strips anything that
// could run script or restyle the app, and links/images are routed through the host.

type Lib = { parse: (s: string) => string; purify: (html: string) => string };
let lib: Promise<Lib> | null = null;

/** marked and DOMPurify are only fetched the first time a preview is shown. */
function load(): Promise<Lib> {
  return (lib ??= Promise.all([import("marked"), import("dompurify")]).then(([m, d]) => {
    const md = new m.Marked({ gfm: true });
    const purify = d.default;
    return {
      parse: s => md.parse(s, { async: false }) as string,
      // No style (tags or attributes), ids or names: rendered HTML must not restyle, cover or clobber the app's own elements.
      purify: h => purify.sanitize(h, {
        USE_PROFILES: { html: true },
        FORBID_TAGS: ["style", "form", "button", "textarea", "select", "option", "dialog"],
        FORBID_ATTR: ["style", "id", "name", "class", "form", "formaction", "srcset"],
      }) as string,
    };
  }));
}

export type PreviewHost = {
  /** Open a web or mail link in the system browser / mail app. */
  openUrl: (url: string) => void;
  /** Open a relative or absolute file link (already stripped of #fragment and ?query). */
  openPath: (path: string) => void;
  /** Bytes of a local image referenced by a relative path, or null when it can't be read. */
  loadImage: (path: string) => Promise<Blob | null>;
};

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const EXTERNAL = /^(https?:|mailto:)/i;

/** GitHub-style heading anchors: lower case, punctuation dropped, spaces to dashes. */
export function slug(text: string): string {
  return text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");
}

export class Preview {
  readonly el: HTMLElement;
  private body: HTMLElement;
  private images = new Map<string, Promise<string | null>>();
  private seq = 0;

  constructor(parent: HTMLElement, private host: PreviewHost) {
    this.el = document.createElement("div");
    this.el.className = "md-view";
    this.el.tabIndex = -1;   // focusable, so arrow keys and Page Up/Down scroll it
    this.body = document.createElement("article");
    this.body.className = "md-body";
    this.el.append(this.body);
    parent.append(this.el);
    this.el.addEventListener("click", e => this.onClick(e));
    // Middle-click / ⌘-click would otherwise try to navigate the webview.
    this.el.addEventListener("auxclick", e => { if ((e.target as Element).closest("a")) e.preventDefault(); });
  }

  async update(text: string) {
    const n = ++this.seq;
    const { parse, purify } = await load();
    if (n !== this.seq) return;
    const html = purify(parse(text));
    this.body.innerHTML = html;
    const used = new Map<string, number>();
    for (const h of this.body.querySelectorAll<HTMLElement>("h1, h2, h3, h4, h5, h6")) {
      const base = slug(h.textContent ?? ""), k = used.get(base) ?? 0;
      used.set(base, k + 1);
      h.dataset.anchor = k ? `${base}-${k}` : base;
    }
    for (const a of this.body.querySelectorAll<HTMLAnchorElement>("a[href]")) a.title ||= a.getAttribute("href")!;
    for (const img of this.body.querySelectorAll<HTMLImageElement>("img[src]")) {
      const src = img.getAttribute("src")!;
      if (SCHEME.test(src) || src.startsWith("//")) { if (!/^(https?:|data:image\/)/i.test(src)) img.removeAttribute("src"); continue; }
      img.removeAttribute("src");
      const path = localPath(src);
      if (!path) continue;
      let p = this.images.get(path);
      if (!p) {
        p = this.host.loadImage(path).then(b => (b ? URL.createObjectURL(b) : null)).catch(() => null);
        this.images.set(path, p);
      }
      p.then(url => { if (url && n === this.seq) img.src = url; else if (!url) img.classList.add("md-broken"); });
    }
  }

  /** Scroll so that `frac` (0–1) of the document is at the top, for side-by-side scrolling. */
  scrollTo(frac: number) {
    const max = this.el.scrollHeight - this.el.clientHeight;
    this.el.scrollTop = Math.max(0, max * frac);
  }

  dispose() {
    this.seq++;
    for (const p of this.images.values()) p.then(u => u && URL.revokeObjectURL(u));
    this.images.clear();
    this.el.remove();
  }

  private onClick(e: MouseEvent) {
    const a = (e.target as Element).closest("a");
    if (!a || !this.el.contains(a)) return;
    e.preventDefault();
    const href = a.getAttribute("href")?.trim();
    if (!href) return;
    if (href.startsWith("#")) {
      const id = decodeURIComponent(href.slice(1));
      const t = [...this.body.querySelectorAll<HTMLElement>("[data-anchor]")].find(h => h.dataset.anchor === id || h.dataset.anchor === slug(id));
      t?.scrollIntoView({ block: "start" });
    } else if (EXTERNAL.test(href)) this.host.openUrl(href);
    else if (!SCHEME.test(href) && !href.startsWith("//")) {
      const path = localPath(href);
      if (path) this.host.openPath(path);
    }
  }
}

/** A link or image target as a file path: no #fragment or ?query, %-escapes decoded. */
function localPath(ref: string): string | null {
  const p = ref.replace(/[?#].*$/, "");
  if (!p) return null;
  try { return decodeURIComponent(p); } catch { return p; }
}

export const MD_EXT = /\.(md|markdown|mdown|mkdn|mkd|mdwn)$/i;
