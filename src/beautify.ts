// Beautify ("pretty print") for the open document. Formatters are loaded on first use, so they cost nothing at startup.

/** What we know how to format: a SQL dialect, JSON, XML, or a Prettier parser. */
export type Kind =
  | { type: "sql"; dialect: string; label: string }
  | { type: "json"; label: string }
  | { type: "xml"; label: string }
  | { type: "prettier"; parser: string; label: string };

// CodeMirror language name -> sql-formatter dialect
const SQL: Record<string, string> = {
  "SQL": "sql", "MySQL": "mysql", "MariaDB SQL": "mariadb", "PostgreSQL": "postgresql", "MS SQL": "transactsql",
  "PLSQL": "plsql", "SQLite": "sqlite", "CQL": "sql",
};
// CodeMirror language name -> Prettier parser
const PRETTIER: Record<string, string> = {
  "JavaScript": "babel", "JSX": "babel", "TypeScript": "typescript", "TSX": "typescript",
  "CSS": "css", "SCSS": "scss", "LESS": "less", "HTML": "html", "Vue": "vue", "Angular Template": "angular",
  "Markdown": "markdown", "YAML": "yaml",
};

/** Pick a formatter from the editor's syntax, or failing that from what the text looks like. */
export function detect(syntax: string, text: string): Kind | null {
  if (SQL[syntax]) return { type: "sql", dialect: SQL[syntax], label: "SQL" };
  if (syntax === "JSON" || syntax === "JSON-LD") return { type: "json", label: "JSON" };
  if (syntax === "XML" || syntax === "DTD") return { type: "xml", label: "XML" };
  if (PRETTIER[syntax]) return { type: "prettier", parser: PRETTIER[syntax], label: syntax };
  if (syntax !== "None" && syntax !== "AUTO" && syntax !== "Plain text") return null;
  // No syntax chosen (e.g. a blank page someone pasted into): guess from the content.
  const t = text.trimStart();
  if (/^[{[]/.test(t)) { try { JSON.parse(text); return { type: "json", label: "JSON" }; } catch { /* not JSON */ } }
  if (/^<(\?xml|[A-Za-z!])/.test(t)) return /^<(!doctype\s+html|html)/i.test(t) ? { type: "prettier", parser: "html", label: "HTML" } : { type: "xml", label: "XML" };
  if (/^(--[^\n]*\n\s*)*(select|insert|update|delete|with|create|alter|drop|merge|declare|begin|exec|truncate|grant)\b/i.test(t)) return { type: "sql", dialect: "sql", label: "SQL" };
  return null;
}

const plugins: Record<string, () => Promise<any[]>> = {
  babel: () => Promise.all([import("prettier/plugins/babel"), import("prettier/plugins/estree")]),
  typescript: () => Promise.all([import("prettier/plugins/typescript"), import("prettier/plugins/estree")]),
  css: () => Promise.all([import("prettier/plugins/postcss")]),
  html: () => Promise.all([import("prettier/plugins/html"), import("prettier/plugins/postcss"), import("prettier/plugins/babel"), import("prettier/plugins/estree")]),
  angular: () => Promise.all([import("prettier/plugins/html"), import("prettier/plugins/angular")]),
  markdown: () => Promise.all([import("prettier/plugins/markdown")]),
  yaml: () => Promise.all([import("prettier/plugins/yaml")]),
};
const pluginsFor = (parser: string) => (plugins[parser] ?? plugins[{ scss: "css", less: "css", vue: "html" }[parser] ?? ""])();

/** Returns the formatted text; throws with a readable message if the input can't be parsed. */
export async function format(text: string, kind: Kind, tabWidth: number): Promise<string> {
  const indent = " ".repeat(tabWidth);
  switch (kind.type) {
    case "sql": {
      const { format } = await import("sql-formatter");
      return format(text, { language: kind.dialect as any, tabWidth, keywordCase: "upper", linesBetweenQueries: 1 });
    }
    case "json":
      try { return JSON.stringify(JSON.parse(text), null, indent); }
      catch (e) { throw `Not valid JSON: ${(e as Error).message}`; }
    case "xml": {
      const { default: xmlFormat } = await import("xml-formatter");
      try { return xmlFormat(text, { indentation: indent, collapseContent: true, lineSeparator: "\n", throwOnFailure: true }); }
      catch (e) { throw `Not valid XML: ${(e as Error).message}`; }
    }
    case "prettier": {
      const [prettier, ps] = await Promise.all([import("prettier/standalone"), pluginsFor(kind.parser)]);
      try { return await prettier.format(text, { parser: kind.parser, plugins: ps, tabWidth, printWidth: 100 }); }
      catch (e) { throw String((e as Error).message ?? e).split("\n")[0]; }
    }
  }
}
