// The code index's extractor (INT-035, #1103): what each file declares and
// imports, read with the INT-032 (#1100) parsers.
//
// Interface (intel.code-index.v1, "extractor"):
//   extractor.name, extractor.version     strings; part of the index identity
//   extractor.extract(path, text) -> {
//     language: "js" | "markdown" | "sql" | "json" | "text",
//     symbols:  [{ name, kind, line, end_line, exported }],
//     imports:  [{ specifier, line, kind }],
//   }
// It must be a pure function of (path, text): the index reuses an extract
// for every revision in which the file's blob is unchanged. Changing what any
// part returns needs a new version, so that every index is built again.

import { parseModule, PARSER } from "./js-parse.mjs";
import { classify, statements } from "./sql.mjs";

export const LIQUID_PARSER = Object.freeze({ name: "intel-liquid-includes", version: "1" });
const JS = /\.(?:m?js|cjs)$/;
const PAGE = /\.(?:html|md|xml|markdown)$/;
export const languageOf = (p) => JS.test(p) ? "js" : /\.md$/.test(p) ? "markdown" : /\.sql$/.test(p) ? "sql" : /\.json$/.test(p) ? "json" : "text";

function extractJs(text) {
  const r = parseModule(text);
  return {
    symbols: r.symbols.map((s) => ({ name: s.name, kind: s.kind, line: s.start.line, end_line: s.end.line, exported: s.exported })),
    imports: r.imports.filter((i) => i.specifier !== null).map((i) => ({ specifier: i.specifier, line: i.start.line, kind: i.kind })),
  };
}

/** The tables, indexes, views and triggers a migration creates, with the lines of each statement. */
function sqlSymbols(text) {
  const line = (off) => text.slice(0, off).split("\n").length;
  return statements(text).flatMap((st) => {
    const f = classify(st), name = f.name ?? f.table;
    return f.kind.startsWith("create-") && name ? [{ name, kind: f.kind.slice(7), line: line(st[0].s), end_line: line(st.at(-1).e - 1), exported: false }] : [];
  });
}

/** Jekyll renders a page only if it has front matter; includes and layouts always. */
export const isLiquidPage = (file, text) => PAGE.test(file) && (/^_(?:includes|layouts)\//.test(file) || /^---[ \t]*\r?\n/.test(text));

/** Jekyll edges: {% include x %}, {% include_relative x %}, front matter layout. */
export function parseLiquid(file, text) {
  const imports = [];
  const lineOf = (off) => text.slice(0, off).split("\n").length;
  const colOf = (off) => off - (text.lastIndexOf("\n", off - 1) + 1) + 1;
  const add = (kind, specifier, s, e) => imports.push({ specifier, kind, bindings: [], start: { line: lineOf(s), col: colOf(s) }, end: { line: lineOf(e - 1), col: colOf(e - 1) }, ...(specifier === null ? { computed: true } : {}) });
  const fm = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  const layout = fm && /^layout:[ \t]*(["']?)([\w./-]+)\1[ \t]*(?:#.*)?$/m.exec(fm[1]);
  if (layout && !["null", "none", "false"].includes(layout[2])) {
    const s = fm[0].indexOf(fm[1]) + layout.index;
    add("layout", `/_layouts/${layout[2]}${/\.\w+$/.test(layout[2]) ? "" : ".html"}`, s, s + layout[0].length);
  }
  // Tags inside {% raw %} or {% comment %} are text.
  const live = text.replace(/\{%-?\s*(raw|comment)\s*-?%\}[\s\S]*?\{%-?\s*end\1\s*-?%\}/g, (m) => m.replace(/[^\n]/g, " "));
  for (const m of live.matchAll(/\{%-?\s*(include|include_relative)\s+(?:"([^"]+)"|'([^']+)'|([^\s%]+))[\s\S]*?%\}/g)) {
    const name = m[2] ?? m[3] ?? m[4], computed = name.includes("{{") || name.includes("{%");
    add("include", computed ? null : m[1] === "include" ? `/_includes/${name}` : `./${name}`, m.index, m.index + m[0].length);
  }
  return { module: "liquid", symbols: [], imports: imports.sort((a, b) => a.start.line - b.start.line || a.start.col - b.start.col), exports: [], errors: [] };
}

function headings(text) {
  const lines = text.split("\n");
  const symbols = [];
  let fence = false;
  lines.forEach((l, i) => {
    if (/^(```|~~~)/.test(l)) fence = !fence;
    const h = !fence && /^(#{1,6})[ \t]+(.+?)[ \t#]*$/.exec(l);
    if (h) symbols.push({ name: h[2], kind: "heading", line: i + 1, end_line: null, exported: false });
  });
  closeSymbols(symbols, lines);
  return symbols;
}

/** end_line: the line before the next symbol, without trailing blank lines. */
function closeSymbols(symbols, lines) {
  for (let k = 0; k < symbols.length; k++) {
    let end = k + 1 < symbols.length ? symbols[k + 1].line - 1 : lines.length;
    while (end > symbols[k].line && !lines[end - 1].trim()) end--;
    symbols[k].end_line = end;
  }
}

/** Order by UTF-16 code unit. localeCompare would make the index depend on the machine's locale. */
export const byCodeUnit = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function extract(file, text) {
  const language = languageOf(file);
  if (language === "js") return { language, ...extractJs(text) };
  const symbols = language === "markdown" ? headings(text) : language === "sql" ? sqlSymbols(text) : [];
  const imports = isLiquidPage(file, text) ? parseLiquid(file, text).imports.filter((i) => i.specifier !== null).map((i) => ({ specifier: i.specifier, line: i.start.line, kind: i.kind })) : [];
  return { language, symbols, imports };
}

export const structuralExtractor = Object.freeze({
  name: PARSER.name,
  version: `${PARSER.version}+${LIQUID_PARSER.name}.${LIQUID_PARSER.version}+headings.2+sql.1`,
  extract,
});
