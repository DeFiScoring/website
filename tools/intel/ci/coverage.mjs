// Line, branch and function coverage from V8 (INT-009, #1077).
//
// `npm test` with CI_INTEL_COVERAGE=1 (and CI_INTEL_JSONL) sets
// NODE_V8_COVERAGE for every suite, so each Node process the suites start
// writes V8's precise coverage on exit. This module turns those files into
// per-file and per-run counts for the source files in scope (by default
// `worker/`), with no dependency beyond Node.
//
// Method (named in the records as "v8-precise"):
//   lines      every non-blank line outside a comment is a line. Its count in
//              one process is the count of the innermost V8 range containing
//              its first non-blank character; it is covered when any process
//              counted it.
//   functions  every V8 function range except the script's own; covered when
//              any process called it.
//   branches   every V8 block range below a function (if/else arms,
//              conditional and logical operands, loop bodies, catch blocks).
//              V8 reports a block only when its count differs from its
//              parent's, so this is a lower bound that depends on what ran;
//              it is not a static branch count.
//
// A file in scope that no process loaded is reported `not_loaded`, never as
// 0%. reconcile() recounts every file from the merged counts and checks the
// file records and the run totals against that recount.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const METHOD = "v8-precise";
export const DEFAULT_SCOPE = Object.freeze(["worker/"]);
const EXT = /\.(?:m?js|cjs)$/;

/** Repository-relative POSIX path for a file: URL inside root, else null. */
export function relInRoot(url, root) {
  if (typeof url !== "string" || !url.startsWith("file://")) return null;
  let p;
  try { p = fileURLToPath(url); } catch { return null; }
  const rel = path.relative(root, p);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}
/**
 * Scope entries as repository-relative directory prefixes ending in "/".
 * An absolute path, a segment that starts with "." (so "." and ".."), an
 * empty segment, a backslash or an empty entry is rejected, never
 * resolved: coverage stays inside the checkout.
 * Returns { scope, rejected }.
 */
export function normaliseScope(list) {
  const scope = [], rejected = [];
  for (const raw of list || []) {
    let s = String(raw).trim().replace(/^(\.\/)+/, "");
    if (!s || s.startsWith("/") || /^[A-Za-z]:/.test(s) || s.includes("\\") || s.replace(/\/$/, "").split("/").some((p) => !p || p.startsWith(".")) || !/^[A-Za-z0-9_.\/@+-]+$/.test(s)) { rejected.push(String(raw)); continue; }
    if (!s.endsWith("/")) s += "/";
    if (!scope.includes(s)) scope.push(s);
  }
  // The record holds the scope joined with "," in at most 300 characters.
  if (scope.join(",").length > SCOPE_CHARS) return { scope: [], rejected: [...rejected, ...scope] };
  return { scope, rejected };
}
export const SCOPE_CHARS = 300;
// The characters a path may have in a record (the schema's path format).
export const RECORD_PATH = /^[A-Za-z0-9_.\/@+-]+$/;
export const inScope = (rel, scope) => !!rel && EXT.test(rel) && !rel.split("/").includes("node_modules") && scope.some((s) => rel.startsWith(s));

/** Files in scope on disk (the denominator for not_loaded). */
export function scopeFiles(root, scope = DEFAULT_SCOPE) {
  const out = [];
  const walk = (dir) => {
    let ents;
    try { ents = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) { if (e.name !== "node_modules" && !e.name.startsWith(".")) walk(rel); }
      else if (inScope(rel, scope)) out.push(rel);
    }
  };
  for (const s of scope) walk(s.replace(/\/$/, ""));
  return [...new Set(out)].sort();
}

// Keywords after which a "/" starts a regular expression, not a division.
const REGEX_AFTER_WORD = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);

/**
 * Line starts and the set of countable lines (non-blank, not only comment).
 * A small lexer, not a parser: it skips comments, and it reads strings,
 * template literals (with nested `${ }` expressions) and regular expression
 * literals as single pieces, so a quote, backtick, // or /* inside them is
 * not misread. A "/" starts a regular expression where an expression may
 * begin: at the start, after an operator or opening bracket, or after a
 * keyword such as return. Checked against a full JavaScript tokenizer
 * (acorn) on every file under worker/, scripts/ and test/lib/, with no
 * line differing (see the INT-009 pull request); test/ci-intel-coverage.mjs
 * keeps the cases that the earlier scanner got wrong.
 */
export function countableLines(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
  const code = new Array(starts.length).fill(false);
  const firstCode = new Array(starts.length).fill(-1);
  let line = 0;
  const mark = (pos) => { if (!code[line]) { code[line] = true; firstCode[line] = pos; } };
  const isWord = (c) => /[A-Za-z0-9_$]/.test(c);
  let last = -1; // index of the last significant character outside comments
  const regexAllowed = () => {
    if (last < 0) return true;
    const c = src[last];
    if (c === ")" || c === "]" || c === "}" || c === '"' || c === "'" || c === "`") return false;
    if ((c === "+" || c === "-") && src[last - 1] === c) return false; // a++ / 2
    if (isWord(c)) {
      let k = last; while (k > 0 && isWord(src[k - 1])) k--;
      if (src[k - 1] === "." && src[k - 2] !== ".") return false; // a.in / b: a property, not a keyword
      return REGEX_AFTER_WORD.has(src.slice(k, last + 1));
    }
    return true; // an operator, "(", "[", "{", ",", ";", ":" or "?"
  };
  // Template nesting: each entry is the brace depth at which a `${` opened.
  const templ = [];
  let depth = 0, i = 0;
  // Reads a template literal's text from i (just after ` or }) to its end
  // or to a `${`. Returns the next index.
  const templateText = (j) => {
    while (j < src.length) {
      const c = src[j];
      if (c === "\n") { line++; j++; continue; }
      if (c === "\\") { mark(j); if (src[j + 1] === "\n") { line++; j += 2; continue; } if (src[j + 1] === "\r" && src[j + 2] === "\n") { line++; j += 3; continue; } j += 2; continue; }
      if (c === "`") { mark(j); last = j; return j + 1; }
      if (c === "$" && src[j + 1] === "{") { mark(j); templ.push(depth); depth++; last = j + 1; return j + 2; }
      if (c !== " " && c !== "\t" && c !== "\r") mark(j);
      j++;
    }
    return j;
  };
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (c === "\n") { line++; i++; continue; }
    if (c === " " || c === "\t" || c === "\r") { i++; continue; }
    if (c === "/" && n === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { i += 2; while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) { if (src[i] === "\n") line++; i++; } i += 2; continue; }
    if (c === "#" && n === "!" && i === 0) { while (i < src.length && src[i] !== "\n") i++; continue; }
    mark(i);
    if (c === '"' || c === "'") {
      // A string ends at its quote. An unescaped newline also ends it (an
      // error in JavaScript); the newline is left for the main loop to count.
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== "\n") {
        if (src[j] === "\\") {
          if (src[j + 1] === "\n") { line++; j += 2; mark(j); continue; }
          if (src[j + 1] === "\r" && src[j + 2] === "\n") { line++; j += 3; mark(j); continue; }
          j += 2; continue;
        }
        j++;
      }
      last = j;
      i = src[j] === c ? j + 1 : j; continue;
    }
    if (c === "`") { i = templateText(i + 1); continue; }
    if (c === "/" && regexAllowed()) {
      let j = i + 1, cls = false;
      while (j < src.length && src[j] !== "\n") {
        const d = src[j];
        if (d === "\\") { j += 2; continue; }
        if (cls) { if (d === "]") cls = false; }
        else if (d === "[") cls = true;
        else if (d === "/") break;
        j++;
      }
      if (src[j] === "/") { j++; while (j < src.length && /[a-z]/i.test(src[j])) j++; }
      // An unterminated "regular expression" (a misread division) stops at
      // the end of its line; the newline is left for the main loop.
      last = j - 1; i = j; continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      if (templ.length && templ[templ.length - 1] === depth - 1) { templ.pop(); depth--; i = templateText(i + 1); continue; }
      depth--;
    }
    last = i; i++;
  }
  return { starts, code, firstCode };
}

/**
 * Merges V8 coverage files into per-file facts for the files in scope.
 * covFiles: parsed NODE_V8_COVERAGE JSON objects ({ result: [...] }).
 * Returns Map(rel -> { layout, lines: Map(lineNo -> hits),
 *   functions: Map(key -> hits), branches: Map(key -> hits) }).
 *
 * V8 leaves out what did not differ: a block whose count equals its
 * parent's is not reported, and a function that was never compiled may be
 * absent. So the union of functions and blocks over all processes is built
 * first, and each is then counted in every process that loaded the file:
 *   function  its own count, or 0 where it is absent (never compiled)
 *   block     the innermost range of its own function containing it, so an
 *             unreported block takes its parent's count; 0 where the
 *             function is absent
 *   line      the same, using the innermost function (from the union) that
 *             contains the line's first code character
 */
export function mergeV8(covFiles, { root, scope = DEFAULT_SCOPE, read = (p) => fs.readFileSync(p, "utf8") }) {
  const perFile = new Map(); // rel -> { src, layout, processes: [Map(fnKey -> ranges)] }
  for (const cov of covFiles) {
    for (const script of cov?.result || []) {
      const rel = relInRoot(script.url, root);
      if (!inScope(rel, scope)) continue;
      let f = perFile.get(rel);
      if (!f) {
        let src;
        try { src = read(path.join(root, rel)); } catch { continue; }
        // Node drops a byte order mark before compiling, so V8's offsets
        // count from the character after it.
        if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
        f = { layout: countableLines(src), length: src.length, processes: [] };
        perFile.set(rel, f);
      }
      const fns = new Map();
      for (const fn of script.functions || []) {
        if (!fn.ranges?.length) continue;
        const r0 = fn.ranges[0];
        const key = `${r0.startOffset}:${r0.endOffset}`;
        // Two entries for one range (rare): keep the one with more detail.
        // The script's own range starts at 0 and runs to the end of the
        // source; an anonymous function that merely starts at offset 0 is a
        // function, not the script.
        if (!fns.has(key) || fn.ranges.length > fns.get(key).ranges.length) fns.set(key, { ranges: fn.ranges, script: r0.startOffset === 0 && r0.endOffset >= f.length });
      }
      f.processes.push(fns);
    }
  }
  const files = new Map();
  for (const [rel, f] of perFile) {
    // The union of functions (by range) and of blocks (by function and range).
    const fnUnion = new Map(), blocks = new Map();
    for (const fns of f.processes) for (const [k, fn] of fns) {
      if (!fnUnion.has(k)) { const [s, e] = k.split(":").map(Number); fnUnion.set(k, { s, e, script: fn.script }); }
      fn.ranges.slice(1).forEach((r) => blocks.set(`${k}|${r.startOffset}:${r.endOffset}`, { fn: k, s: r.startOffset, e: r.endOffset }));
    }
    const byWidth = [...fnUnion.entries()].sort((a, b) => (a[1].e - a[1].s) - (b[1].e - b[1].s));
    const innermostFn = (pos) => byWidth.find(([, v]) => v.s <= pos && pos < v.e)?.[0] ?? null;
    const countIn = (fns, fnKey, s, e) => {
      const fn = fns.get(fnKey);
      if (!fn) return 0;
      let best = null;
      for (const r of fn.ranges) if (r.startOffset <= s && e <= r.endOffset && (!best || r.endOffset - r.startOffset < best.endOffset - best.startOffset)) best = r;
      return best ? best.count : 0;
    };
    const functions = new Map(), branches = new Map(), lines = new Map();
    for (const [k, v] of fnUnion) if (!v.script) functions.set(k, f.processes.reduce((n, fns) => n + (fns.get(k)?.ranges[0].count ?? 0), 0));
    for (const [k, b] of blocks) branches.set(k, f.processes.reduce((n, fns) => n + countIn(fns, b.fn, b.s, b.e), 0));
    const { code, firstCode } = f.layout;
    for (let ln = 0; ln < code.length; ln++) {
      if (!code[ln]) continue;
      const pos = firstCode[ln];
      const fk = innermostFn(pos);
      lines.set(ln + 1, fk ? f.processes.reduce((n, fns) => n + countIn(fns, fk, pos, pos + 1), 0) : 0);
    }
    files.set(rel, { layout: f.layout, lines, functions, branches, processes: f.processes.length });
  }
  return files;
}

const tally = (m) => ({ covered: [...m.values()].filter((n) => n > 0).length, total: m.size });

/**
 * Per-file and per-run counts.
 * Returns { method, scope, files: [{ path, status, lines, branches, functions }], run }.
 * A file in scope that is on disk but in no coverage file is not_loaded with
 * null counts. The run line total is over measured files only; the number of
 * not_loaded files is reported beside it, never folded into a percentage.
 */
export function summarise(merged, { root, scope = DEFAULT_SCOPE, onDisk = scopeFiles(root, scope) }) {
  const files = [];
  for (const rel of [...new Set([...onDisk, ...merged.keys()])].sort()) {
    const f = merged.get(rel);
    if (!f) { files.push({ path: rel, status: "not_loaded", lines: null, branches: null, functions: null }); continue; }
    const lines = f.lines;
    files.push({ path: rel, status: "measured", lines: tally(lines), branches: tally(f.branches), functions: tally(f.functions) });
  }
  const measured = files.filter((f) => f.status === "measured");
  const sum = (k) => measured.length ? measured.reduce((a, f) => ({ covered: a.covered + f[k].covered, total: a.total + f[k].total }), { covered: 0, total: 0 }) : null;
  return {
    method: METHOD, scope: [...scope],
    files,
    run: { lines: sum("lines"), branches: sum("branches"), functions: sum("functions"), files_measured: measured.length, files_not_loaded: files.length - measured.length },
  };
}

/**
 * Problems found by recounting. Each measured file's counts are recounted
 * from the merged hit maps (independently of summarise), the run totals
 * are recounted from those, and both are compared with the summary.
 */
export function reconcile(summary, merged) {
  const problems = [];
  const recount = (m) => { let covered = 0, total = 0; for (const n of m.values()) { total++; if (n > 0) covered++; } return { covered, total }; };
  const same = (x, y) => !!x && !!y && x.covered === y.covered && x.total === y.total;
  const measured = summary.files.filter((f) => f.status === "measured");
  if (merged) {
    for (const f of measured) {
      const m = merged.get(f.path);
      if (!m) { problems.push("measured_file_not_merged"); continue; }
      if (!same(f.lines, recount(m.lines)) || !same(f.branches, recount(m.branches)) || !same(f.functions, recount(m.functions))) problems.push("file_counts_differ_from_recount");
    }
    for (const rel of merged.keys()) if (!measured.some((f) => f.path === rel)) problems.push("merged_file_not_reported");
  }
  for (const k of ["lines", "branches", "functions"]) {
    const src = merged ? measured.map((f) => merged.get(f.path)).filter(Boolean).map((m) => recount(m[k])) : measured.map((f) => f[k]);
    const c = src.reduce((a, x) => a + x.covered, 0), t = src.reduce((a, x) => a + x.total, 0);
    const run = summary.run[k];
    if (measured.length === 0 ? run !== null : !run || run.covered !== c || run.total !== t) problems.push(`run_${k}_not_sum_of_files`);
    if (measured.some((f) => f[k].covered > f[k].total)) problems.push(`${k}_covered_exceeds_total`);
  }
  if (summary.files.some((f) => f.status === "not_loaded" && (f.lines || f.branches || f.functions))) problems.push("not_loaded_with_counts");
  if (summary.run.files_measured + summary.run.files_not_loaded !== summary.files.length) problems.push("file_count_mismatch");
  return [...new Set(problems)];
}

/** Reads every coverage-*.json in a NODE_V8_COVERAGE directory. Unreadable files are counted. */
export function readCoverageDir(dir) {
  const out = [];
  let unreadable = 0;
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => /^coverage-.*\.json$/.test(n)); } catch { return { files: out, unreadable: 0, missing: true }; }
  for (const n of names) {
    try { out.push(JSON.parse(fs.readFileSync(path.join(dir, n), "utf8"))); } catch { unreadable++; }
  }
  return { files: out, unreadable, missing: false };
}
