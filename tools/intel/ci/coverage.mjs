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
// 0%. Run totals are the sums of the measured files, so they reconcile by
// construction, and reconcile() checks that they do.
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

/**
 * Line starts and the set of countable lines (non-blank, not only comment).
 * A simple scanner: strings and template literals are skipped so a // or /*
 * inside them does not start a comment.
 */
export function countableLines(src) {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src[i] === "\n") starts.push(i + 1);
  const code = new Array(starts.length).fill(false);
  const firstCode = new Array(starts.length).fill(-1);
  let i = 0, line = 0, mode = null; // null | "line" | "block" | quote char
  const mark = (pos) => { if (!code[line]) { code[line] = true; firstCode[line] = pos; } };
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    // A newline ends a // comment, and also a ' or " string: those cannot span
    // lines, so a quote inside a regular expression literal cannot swallow
    // the rest of the file.
    if (c === "\n") { line++; if (mode === "line" || mode === '"' || mode === "'") mode = null; i++; continue; }
    if (mode === "line") { i++; continue; }
    if (mode === "block") { if (c === "*" && n === "/") { mode = null; i += 2; } else i++; continue; }
    if (mode) { mark(i); if (c === "\\") { i += 2; if (src[i - 1] === "\n") line++; continue; } if (c === mode) mode = null; i++; continue; }
    if (c === "/" && n === "/") { mode = "line"; i += 2; continue; }
    if (c === "/" && n === "*") { mode = "block"; i += 2; continue; }
    if (c === '"' || c === "'" || c === "`") { mark(i); mode = c; i++; continue; }
    if (c !== " " && c !== "\t" && c !== "\r") mark(i);
    i++;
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
        f = { layout: countableLines(src), processes: [] };
        perFile.set(rel, f);
      }
      const fns = new Map();
      for (const fn of script.functions || []) {
        if (!fn.ranges?.length) continue;
        const r0 = fn.ranges[0];
        const key = `${r0.startOffset}:${r0.endOffset}`;
        // Two entries for one range (rare): keep the one with more detail.
        if (!fns.has(key) || fn.ranges.length > fns.get(key).ranges.length) fns.set(key, { ranges: fn.ranges, script: r0.startOffset === 0 && fn.functionName === "" });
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

/** Problems if the run totals are not the sums of the file totals. */
export function reconcile(summary) {
  const problems = [];
  const measured = summary.files.filter((f) => f.status === "measured");
  for (const k of ["lines", "branches", "functions"]) {
    const c = measured.reduce((a, f) => a + f[k].covered, 0), t = measured.reduce((a, f) => a + f[k].total, 0);
    const run = summary.run[k];
    if (measured.length === 0 ? run !== null : !run || run.covered !== c || run.total !== t) problems.push(`run_${k}_not_sum_of_files`);
    if (measured.some((f) => f[k].covered > f[k].total)) problems.push(`${k}_covered_exceeds_total`);
  }
  if (summary.files.some((f) => f.status === "not_loaded" && (f.lines || f.branches || f.functions))) problems.push("not_loaded_with_counts");
  if (summary.run.files_measured + summary.run.files_not_loaded !== summary.files.length) problems.push("file_count_mismatch");
  return problems;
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
