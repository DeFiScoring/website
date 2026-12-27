/* The SQL a Worker bundle carries, and which of it scans a whole table (#1732).
 *
 * collectSql() reads string and template literals from esbuild's output. A
 * value put in at run time (`${…}`) becomes HOLE. judge() asks SQLite for the
 * plan of each statement on the migrated schema. SQL whose table or columns
 * are only known at run time cannot be planned: it is returned as `unjudged`,
 * never as passed.
 */
import { build } from "esbuild";

export const HOLE = "\u0001";
/** What Cloudflare runs: the site Worker, the analysis workflow and the Pages router. */
export const DEPLOYED = ["worker/index.js", "worker/analysis-workflow-entry.js", "functions-src/pages-router.js"];

const OPTIONS = { bundle: true, write: false, format: "esm", platform: "node", external: ["cloudflare:*"], outdir: "out",
  minifySyntax: true, minifyWhitespace: true, legalComments: "none", logLevel: "error" };
export const bundle = async (entryPoints) => (await build({ ...OPTIONS, entryPoints })).outputFiles.map((f) => f.text);
export const bundleSource = async (contents) => (await build({ ...OPTIONS, stdin: { contents, resolveDir: process.cwd() } })).outputFiles.map((f) => f.text);

const NAMED = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", v: "\v", 0: "\0", "\n": "" };
/** The text a literal stands for. It is decoded, never evaluated. */
const cooked = (raw) => raw.replace(/\\(?:u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2})|([^]))/gi,
  (_, point, unit, byte, one) => (one === undefined ? String.fromCodePoint(parseInt(point ?? unit ?? byte, 16)) : NAMED[one] ?? one));
const REGEX_AFTER = new Set(["return", "typeof", "case", "of", "in", "delete", "void", "throw", "new", "else", "do", "await", "yield"]);

/** Every string and template literal of one script, in order. */
export function literals(code) {
  const out = [];
  let i = 0;
  const template = () => {
    let raw = "", value = "";
    for (i++; ;) {
      const c = code[i];
      if (c === undefined) throw new Error("unterminated template literal");
      if (c === "\\") { raw += code.slice(i, i + 2); i += 2; }
      else if (c === "`") { i++; out.push(value + cooked(raw)); return; }
      else if (c === "$" && code[i + 1] === "{") { value += cooked(raw) + HOLE; raw = ""; i += 2; scan(true); }
      else { raw += c; i++; }
    }
  };
  const scan = (nested) => {
    let depth = 0, prev = "";
    while (i < code.length) {
      const c = code[i];
      if (nested && c === "}" && depth === 0) { i++; return; }
      if (c === '"' || c === "'") {
        let j = i + 1;
        while (code[j] !== c) { if (code[j] === undefined) throw new Error("unterminated string"); j += code[j] === "\\" ? 2 : 1; }
        out.push(cooked(code.slice(i + 1, j)));
        i = j + 1; prev = "value";
      } else if (c === "`") { template(); prev = "value"; }
      else if (c === "/" && (REGEX_AFTER.has(prev) || !/[\w$)\]}]$/.test(prev))) {
        let j = i + 1;
        for (let inClass = false; code[j] !== "/" || inClass; j++) {
          if (code[j] === undefined || code[j] === "\n") throw new Error(`not a regular expression: ${code.slice(i, i + 40)}`);
          if (code[j] === "\\") j++; else if (code[j] === "[") inClass = true; else if (code[j] === "]") inClass = false;
        }
        i = j + 1; while (/[a-z]/.test(code[i] ?? "")) i++;
        prev = "value";
      } else {
        const word = /[\w$]+/y; word.lastIndex = i;
        const m = word.exec(code);
        if (m) { prev = m[0]; i += m[0].length; continue; }
        if (c === "{") depth++; else if (c === "}") depth--;
        if (!/\s/.test(c)) prev = c;
        i++;
      }
    }
    if (nested) throw new Error("unterminated template expression");
  };
  scan(false);
  return out;
}

const SQL = /^(SELECT|WITH|INSERT (OR \w+ )?INTO|REPLACE INTO|DELETE FROM|UPDATE (OR \w+ )?\S+ SET)\b/i;
export const collectSql = (scripts) => [...new Set(scripts.flatMap(literals).map((s) => s.replace(/\s+/g, " ").trim()).filter((s) => SQL.test(s)))];

/** A read that stops at its LIMIT: one table, no condition, no sort, no grouping. */
const stopsAtLimit = (sql, plan) => /^SELECT (?!DISTINCT)[^()]* FROM \w+( ORDER BY [^()]*)? LIMIT (\?|\d+)( OFFSET (\?|\d+))?$/i.test(sql)
  && plan.length === 1;

/** { scans: [{ table, sql }], unjudged: [{ sql, error }] } */
export function judge(db, statements) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name.toLowerCase()));
  const scans = [], unjudged = [];
  for (const sql of statements) {
    let plan = null, text = "", error = "";
    for (const value of ["?", "1", "(1)", "id", ""]) {
      text = sql.replaceAll(HOLE, value);
      try { plan = db.prepare("EXPLAIN QUERY PLAN " + text).all().map((r) => r.detail); break; } catch (e) { error ||= e.message; }
    }
    const shown = sql.replaceAll(HOLE, "${}");
    if (!plan) { unjudged.push({ sql: shown, error }); continue; }
    if (stopsAtLimit(text, plan)) continue;
    const named = new Map();
    for (const m of text.matchAll(/\b(?:FROM|JOIN|UPDATE|INTO|,)\s+(\w+)(?:\s+AS)?\s+(\w+)/gi)) if (tables.has(m[1].toLowerCase())) named.set(m[2].toLowerCase(), m[1].toLowerCase());
    const found = new Set();
    for (const d of plan) {
      const m = /^SCAN (\S+)/.exec(d);
      if (!m || d === "SCAN CONSTANT ROW" || / VIRTUAL TABLE /.test(d)) continue;
      const name = m[1].toLowerCase();
      if (tables.has(name)) found.add(name); else if (named.has(name)) found.add(named.get(name));
    }
    for (const table of found) scans.push({ table, sql: shown });
  }
  return { scans, unjudged };
}

/** Compare scans with the list. Counts must match exactly, so that the list cannot go stale. */
export function compare(scans, allowed) {
  const count = new Map(), problems = [];
  for (const s of scans) count.set(s.table, (count.get(s.table) || 0) + 1);
  const listed = new Map();
  for (const a of allowed) {
    if (listed.has(a.table)) problems.push(`${a.table}: listed twice`);
    listed.set(a.table, a.statements);
    if (!a.reason || !/^#\d+$/.test(a.issue || "")) problems.push(`${a.table}: an entry needs a reason and an issue number`);
  }
  for (const [table, n] of count) if (n > (listed.get(table) || 0)) problems.push(`${table}: ${n} statement(s) scan the whole table, ${listed.get(table) || 0} allowed`);
  for (const [table, n] of listed) if ((count.get(table) || 0) < n) problems.push(`${table}: the list allows ${n}, only ${count.get(table) || 0} left; lower or remove the entry`);
  return problems.sort();
}
