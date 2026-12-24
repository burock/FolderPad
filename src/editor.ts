import { EditorView, basicSetup } from "codemirror";
import { Compartment, EditorState, StateEffect, StateField } from "@codemirror/state";
import { Decoration, highlightWhitespace, highlightTrailingWhitespace } from "@codemirror/view";
import { indentUnit, LanguageDescription, syntaxHighlighting, defaultHighlightStyle } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { oneDarkHighlightStyle } from "@codemirror/theme-one-dark";
import { indentationMarkers } from "@replit/codemirror-indentation-markers";
import { search, SearchQuery, setSearchQuery, getSearchQuery, openSearchPanel, closeSearchPanel, findNext, findPrevious, replaceNext, replaceAll, gotoLine } from "@codemirror/search";

export const languageNames = languages.map(l => l.name).sort((a, b) => a.localeCompare(b));
export const DEFAULT_FONT = 12.5;

// ---- persistent preferences ----
export type Prefs = {
  theme: "system" | "light" | "dark"; fontSize: number; /** Font family for file contents; "" is the default stack. */ fontFamily: string; tabWidth: number;
  invisibles: boolean; guides: boolean; pageGuide: boolean; rtl: boolean; wrap: boolean;
};
export const prefs: Prefs = { theme: "system", fontSize: DEFAULT_FONT, fontFamily: "", tabWidth: 4, invisibles: false, guides: false, pageGuide: false, rtl: false, wrap: false,
  ...JSON.parse(localStorage.getItem("prefs") || "{}") };
export const savePrefs = () => localStorage.setItem("prefs", JSON.stringify(prefs));

const DEFAULT_MONO = '"SF Mono", ui-monospace, Menlo, Consolas, monospace';
/** CSS font-family for file contents, in every view. Missing fonts fall back to the default ones. */
export const monoStack = (family = prefs.fontFamily) => (family ? `"${family.replace(/["\\]/g, "")}", ` : "") + DEFAULT_MONO;
/** Text row height that goes with a font size. */
export const lineHeight = (ratio: number) => Math.round(prefs.fontSize * ratio);
/** The stylesheet's --mono and --doc-size, which the grid, hex and search views use. */
function applyFontVars() {
  document.documentElement.style.setProperty("--mono", monoStack());
  document.documentElement.style.setProperty("--doc-size", prefs.fontSize + "px");
}
applyFontVars();

// ---- per-document state ----
export const meta = { syntax: "None", eol: "\n", encoding: "utf-8", readonly: false };

const c = { lang: new Compartment(), theme: new Compartment(), tab: new Compartment(), inv: new Compartment(),
  guides: new Compartment(), wrap: new Compartment(), dir: new Compartment(), ro: new Compartment(), look: new Compartment() };

export const isDark = () => prefs.theme === "dark" || (prefs.theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);

// The editor draws no chrome of its own; colours follow the design tokens.
function look() {
  const d = isDark();
  return [
    EditorView.theme({
      "&": { height: "100%", fontSize: prefs.fontSize + "px", color: d ? "#e5e5ea" : "#1d1d1f", backgroundColor: "transparent" },
      ".cm-scroller": { fontFamily: monoStack(), lineHeight: lineHeight(1.68) + "px" },
      ".cm-content": { padding: "10px 0", caretColor: d ? "#fff" : "#1d1d1f" },
      ".cm-gutters": { backgroundColor: "transparent", border: "none", color: d ? "#545458" : "#c7c7cc" },
      ".cm-lineNumbers .cm-gutterElement": { minWidth: "34px", padding: "0 18px 0 0", textAlign: "right" },
      ".cm-activeLine": { backgroundColor: d ? "rgba(255,255,255,.05)" : "rgba(0,122,255,.06)" },
      ".cm-activeLineGutter": { backgroundColor: "transparent", color: d ? "#e5e5ea" : "#3a3a3c" },
      "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground": { backgroundColor: d ? "rgba(10,132,255,.35)" : "rgba(0,122,255,.22)" },
      ".cm-searchMatch": { backgroundColor: "rgba(255,204,0,.45)", borderRadius: "2px", outline: "none" },
      ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "rgba(255,149,0,.65)" },
      ".cm-flashLine": { backgroundColor: "rgba(255,204,0,.22)" },
      ".cm-panels": { display: "none" },
      "&.cm-focused": { outline: "none" },
      ...(prefs.pageGuide ? { ".cm-content": { padding: "10px 0", backgroundImage: "linear-gradient(to right, transparent calc(80ch + 6px), rgba(128,128,128,.45) calc(80ch + 6px), rgba(128,128,128,.45) calc(80ch + 7px), transparent calc(80ch + 7px))" } } : {}),
    }, { dark: d }),
    syntaxHighlighting(d ? oneDarkHighlightStyle : defaultHighlightStyle),
  ];
}

// "Flash" highlight for a line we jumped to (from find in files).
const flashEffect = StateEffect.define<number | null>();
const flashField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) if (e.is(flashEffect)) {
      return e.value == null ? Decoration.none : Decoration.set([Decoration.line({ class: "cm-flashLine" }).range(tr.state.doc.line(Math.min(e.value, tr.state.doc.lines)).from)]);
    }
    return tr.docChanged ? Decoration.none : deco;
  },
  provide: f => EditorView.decorations.from(f),
});

export let view: EditorView | null = null;

/** Push current prefs / meta into the live editor. */
export function reconfigure() {
  document.documentElement.dataset.theme = isDark() ? "dark" : "light";
  applyFontVars();
  if (!view) return;
  view.dispatch({ effects: [
    c.tab.reconfigure([EditorState.tabSize.of(prefs.tabWidth), indentUnit.of(" ".repeat(prefs.tabWidth))]),
    c.inv.reconfigure(prefs.invisibles ? [highlightWhitespace(), highlightTrailingWhitespace()] : []),
    c.guides.reconfigure(prefs.guides ? indentationMarkers() : []),
    c.wrap.reconfigure(prefs.wrap ? EditorView.lineWrapping : []),
    c.dir.reconfigure(EditorView.contentAttributes.of({ dir: prefs.rtl ? "rtl" : "ltr" })),
    c.ro.reconfigure([EditorState.readOnly.of(meta.readonly), EditorView.editable.of(!meta.readonly)]),
    c.look.reconfigure(look()),
  ] });
}

export async function setSyntax(name: string, filename?: string) {
  let desc: LanguageDescription | null = null;
  if (name === "AUTO") desc = filename ? LanguageDescription.matchFilename(languages, filename) : null;
  else if (name !== "None") desc = languages.find(l => l.name === name) ?? null;
  meta.syntax = desc ? desc.name : "None";
  const support = desc ? await desc.load() : null;
  view?.dispatch({ effects: c.lang.reconfigure(support ?? []) });
}

export function mount(parent: HTMLElement, text: string, cb: { onChange: () => void; onCursor: (line: number, col: number) => void }): EditorView {
  view?.destroy();
  // Our own (invisible) search panel: the toolbar field drives searching, but CodeMirror only
  // highlights matches while "a panel is open".
  const hidden = () => ({ dom: Object.assign(document.createElement("div"), { hidden: true }), top: true });
  view = new EditorView({
    parent,
    state: EditorState.create({
      doc: text,
      extensions: [search({ top: true, createPanel: hidden }), basicSetup, flashField,
        c.lang.of([]), c.theme.of([]), c.tab.of([]), c.inv.of([]), c.guides.of([]), c.wrap.of([]), c.dir.of([]), c.ro.of([]), c.look.of(look()),
        EditorView.updateListener.of(u => {
          if (u.docChanged) cb.onChange();
          if (u.docChanged || u.selectionSet) { const h = u.state.selection.main.head, l = u.state.doc.lineAt(h); cb.onCursor(l.number, h - l.from + 1); }
        })],
    }),
  });
  reconfigure();
  cb.onCursor(1, 1);
  return view;
}

export const getState = (): EditorState | null => view?.state ?? null;
/** Re-open a previously stashed editor state (keeps doc, selection, undo history). */
export function mountState(parent: HTMLElement, state: EditorState): EditorView {
  view?.destroy();
  view = new EditorView({ parent, state });
  reconfigure();
  return view;
}

export function destroy() { view?.destroy(); view = null; }

/** Text with the document's line endings applied (the editor itself always uses \n). */
export const getText = () => (view ? view.state.doc.toString().replace(/\n/g, meta.eol) : "");

export function detectEol(text: string): string {
  const crlf = (text.match(/\r\n/g) || []).length, lf = (text.match(/(?<!\r)\n/g) || []).length, cr = (text.match(/\r(?!\n)/g) || []).length;
  return crlf > lf && crlf >= cr ? "\r\n" : cr > lf && cr > crlf ? "\r" : "\n";
}

// ---- find / replace in the open file ----
export function setQuery(q: string, replace = "") {
  if (!view) return;
  openSearchPanel(view);
  view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: q, replace })) });
}
export function clearQuery() { if (view) { view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "" })) }); closeSearchPanel(view); } }
/** Number of matches and the 1-based index of the one at/after the cursor. */
export function matchStats(): { count: number; index: number } {
  if (!view) return { count: 0, index: 0 };
  const q = getSearchQuery(view.state);
  if (!q.valid) return { count: 0, index: 0 };
  const from = view.state.selection.main.from;
  let count = 0, index = 0;
  const cur = q.getCursor(view.state);
  for (let r = cur.next(); !r.done && count < 20000; r = cur.next()) { count++; if (!index && r.value.from >= from) index = count; }
  return { count, index: index || (count ? 1 : 0) };
}
export const find = {
  next: () => view && findNext(view),
  prev: () => view && findPrevious(view),
  replaceOne: () => view && replaceNext(view),
  replaceAll: () => view && replaceAll(view),
  goto: () => view && (view.focus(), gotoLine(view)),
};

export function goToLine(line: number, flash = true) {
  if (!view) return;
  const l = view.state.doc.line(Math.max(1, Math.min(line, view.state.doc.lines)));
  view.dispatch({ selection: { anchor: l.from }, effects: [EditorView.scrollIntoView(l.from, { y: "center" }), ...(flash ? [flashEffect.of(l.number)] : [])] });
}

/** File extension to suggest when saving a blank page with this syntax (".txt" when there is none). */
export function extFor(syntax: string): string {
  const ext = languages.find(l => l.name === syntax)?.extensions[0];
  return ext ? "." + ext : ".txt";
}
