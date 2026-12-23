// Reference extractor for the code index (INT-035, #1103).
//
// STAND-IN. Symbol, import and dependency extraction belongs to INT-032
// (#1100), which is unclaimed at main 681edb54. The index takes any extractor
// with the interface below. This one is deliberately small: regular
// expressions over a masked copy of the source, not a parser. INT-032 replaces
// it by passing its own extractor; the index then rebuilds everything, because
// the extractor's name and version are part of the index identity.
//
// Interface (intel.code-index.v1, "extractor"):
//   extractor.name, extractor.version     strings; part of the index identity
//   extractor.extract(path, text) -> {
//     language: "js" | "markdown" | "json" | "text",
//     symbols:  [{ name, kind, line, end_line, exported }],
//     imports:  [{ specifier, line, kind: "static" | "dynamic" | "require" | "reexport" }],
//   }
// It must be a pure function of (path, text): the index reuses an extract
// for every revision in which the file's blob is unchanged.

export const NAME = "ref-js-regex";
export const VERSION = "2";

const JS = /\.(?:m?js|cjs)$/;
export const languageOf = (p) => JS.test(p) ? "js" : /\.md$/.test(p) ? "markdown" : /\.json$/.test(p) ? "json" : "text";

/**
 * Replaces comments and template-literal text with spaces, keeping newlines
 * and the length, so offsets and line numbers are unchanged. Quoted strings
 * are kept, because import specifiers are quoted strings. A `${…}` inside a
 * template is masked with it. Regular-expression literals are not recognised:
 * a quote or slash inside one can mis-mask the rest of that line (limitation).
 */
export function mask(src) {
  const out = src.split("");
  const blank = (a, b) => { for (let k = a; k < b && k < out.length; k++) if (out[k] !== "\n") out[k] = " "; };
  let i = 0;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === "/" && n === "/") { const e = src.indexOf("\n", i); const end = e < 0 ? src.length : e; blank(i, end); i = end; continue; }
    if (c === "/" && n === "*") { const e = src.indexOf("*/", i + 2); const end = e < 0 ? src.length : e + 2; blank(i, end); i = end; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      i = j + 1; continue;
    }
    if (c === "`") {
      let j = i + 1, depth = 0;
      while (j < src.length) {
        if (src[j] === "\\") { j += 2; continue; }
        if (depth === 0 && src[j] === "`") break;
        if (src[j] === "$" && src[j + 1] === "{") { depth++; j += 2; continue; }
        if (depth > 0 && src[j] === "}") depth--;
        j++;
      }
      blank(i + 1, j); i = j + 1; continue;
    }
    i++;
  }
  return out.join("");
}

const lineAt = (starts, off) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= off) lo = m; else hi = m - 1; } return lo + 1; };
const lineStarts = (s) => { const r = [0]; for (let i = 0; i < s.length; i++) if (s[i] === "\n") r.push(i + 1); return r; };

const STATIC = /(?:^|[;\n])[ \t]*(import|export)\b(?:[^;'"`]*?\bfrom)?\s*(['"])([^'"\n]+)\2/g;
const CALL = /\b(import|require)\s*\(\s*(['"])([^'"\n]+)\2\s*\)/g;
const DECL = /^(export[ \t]+(?:default[ \t]+)?)?(?:(async[ \t]+)?(function)\*?[ \t]*\*?[ \t]*([A-Za-z_$][\w$]*)|(class)[ \t]+([A-Za-z_$][\w$]*)|(const|let|var)[ \t]+([A-Za-z_$][\w$]*))/;
const EXPORT_LIST = /^export[ \t]*\{([^}]*)\}(?![ \t]*from)/gm;

function extractJs(text) {
  const m = mask(text), starts = lineStarts(text);
  const imports = [];
  for (const x of m.matchAll(STATIC)) {
    const off = x.index + x[0].lastIndexOf(x[2] + x[3]);
    imports.push({ specifier: x[3], line: lineAt(starts, off), kind: x[1] === "export" ? "reexport" : "static" });
  }
  for (const x of m.matchAll(CALL)) imports.push({ specifier: x[3], line: lineAt(starts, x.index), kind: x[1] === "require" ? "require" : "dynamic" });
  const lines = m.split("\n");
  const symbols = [];
  lines.forEach((l, i) => {
    const d = DECL.exec(l);
    if (!d) return;
    const kind = d[3] ? "function" : d[5] ? "class" : d[7];
    symbols.push({ name: d[4] || d[6] || d[8], kind, line: i + 1, end_line: null, exported: !!d[1] });
  });
  const listed = new Set();
  for (const x of m.matchAll(EXPORT_LIST)) for (const part of x[1].split(",")) { const local = part.trim().split(/\s+as\s+/)[0].trim(); if (local) listed.add(local); }
  for (const s of symbols) if (listed.has(s.name)) s.exported = true;
  closeSymbols(symbols, text.split("\n"));
  return { language: "js", symbols, imports: sortImports(imports) };
}

function extractMarkdown(text) {
  const lines = text.split("\n");
  const symbols = [];
  let fence = false;
  lines.forEach((l, i) => {
    if (/^(```|~~~)/.test(l)) fence = !fence;
    const h = !fence && /^(#{1,6})[ \t]+(.+?)[ \t#]*$/.exec(l);
    if (h) symbols.push({ name: h[2], kind: "heading", line: i + 1, end_line: null, exported: false });
  });
  closeSymbols(symbols, lines);
  return { language: "markdown", symbols, imports: [] };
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
const sortImports = (a) => a.sort((x, y) => x.line - y.line || byCodeUnit(x.specifier, y.specifier) || byCodeUnit(x.kind, y.kind));

export function extract(path, text) {
  const language = languageOf(path);
  if (language === "js") return extractJs(text);
  if (language === "markdown") return extractMarkdown(text);
  return { language, symbols: [], imports: [] };
}

export const referenceExtractor = Object.freeze({ name: NAME, version: VERSION, extract });
