// Per-suite results for test/run.mjs: which suite failed, its check counts,
// its first failing check, how many outbound connections the net guard
// refused, and whether the suite reported a complete result. Output is
// streamed unchanged; this module reads it line by line as it streams.
//
// The result contract (#593). Every suite ends in exactly one of three states:
//   passed      exit 0 and a complete, consistent result;
//   failed      non-zero exit, a signal, a FAIL line, passed below total, a
//               result line naming another suite, or more PASS/FAIL lines
//               than the final total claims (conflicting counts);
//   incomplete  exit 0 without a complete result: no final total line, or a
//               total of zero checks.
// Failed and incomplete suites both fail `npm test`. A final total is one of
//   suite-result {"suite":"<id>","passed":n,"failed":m,"total":t}  (test/lib/suite-result.mjs)
//   n/m ... passed                                                  (the usual line)
//   N passed, M failed                                              (release-contract, release-boundary)
// PASS and FAIL lines are counted as they stream, never from a truncated tail.
//
// Every suite also gets test/lib/blocking-stdio.mjs preloaded, so a suite
// that ends with process.exit() cannot drop output the runner has not read.
//
// At the end the runner prints a compact table of suites that did not pass.
// Under GitHub Actions it also writes one row per suite to the job summary
// ($GITHUB_STEP_SUMMARY) and one `::error` annotation per suite that did not
// pass, so the suite, its counts and the reason show without opening the log.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SUITE_RESULT_PREFIX } from "./suite-result.mjs";

const TAIL = 64 * 1024;
const BLOCKING_STDIO = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "blocking-stdio.mjs")).href;
// "45/45 passed", "26/26 coverage-inventory checks passed", "3/4 passed".
const COUNT = /(\d+)\s*\/\s*(\d+)\b[^\n]*\bpassed\b/;
// "86 passed, 0 failed".
const PASSED_FAILED = /\b(\d+) passed, (\d+) failed\b/;
const PASS_LINE = /^PASS\b/;
const FAIL_LINE = /^FAIL\s+(.+)$/;
const GUARD = /net-guard: (\d+) outbound attempt\(s\) refused/;
// The first thrown error of a suite that crashed before printing a FAIL line.
const CRASH = /^((?:[A-Z]\w*)?Error(?: \[[A-Z_]+\])?: .+)$/m;

const failText = (s) => s.split("  →  ")[0].trim().slice(0, 200);
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

// Reads suite output one complete line at a time. Feed it chunks per stream
// (stdout and stderr keep separate partial lines), then call end().
export function createScanner() {
  const carry = { out: "", err: "" };
  const s = { pass: 0, fail: 0, firstFail: null, lastFail: null, final: null, finals: 0, refused: 0, tail: "", lines: 0 };
  const line = (raw) => {
    const l = strip(raw).replace(/\r$/, "");
    s.lines++;
    if (PASS_LINE.test(l)) { s.pass++; return; }
    let m = FAIL_LINE.exec(l);
    if (m) { s.fail++; const t = failText(m[1]); if (s.firstFail === null) s.firstFail = t; s.lastFail = t; return; }
    if (l.startsWith(SUITE_RESULT_PREFIX)) {
      let j = null;
      try { j = JSON.parse(l.slice(SUITE_RESULT_PREFIX.length)); } catch { /* malformed: treated as no result */ }
      if (j && Number.isInteger(j.passed) && Number.isInteger(j.failed)) {
        s.final = { source: "suite-result", suite: typeof j.suite === "string" ? j.suite : null, passed: j.passed, failed: j.failed, total: j.passed + j.failed };
        if (Number.isInteger(j.total) && j.total !== j.passed + j.failed) s.final.inconsistent = j.total;
        s.finals++;
      }
      return;
    }
    if ((m = PASSED_FAILED.exec(l))) { s.final = { source: "passed-failed", passed: +m[1], failed: +m[2], total: +m[1] + +m[2] }; s.finals++; return; }
    if ((m = COUNT.exec(l))) { s.final = { source: "count", passed: +m[1], failed: +m[2] - +m[1], total: +m[2] }; s.finals++; return; }
    if ((m = GUARD.exec(l))) s.refused = Number(m[1]);
  };
  const feed = (chunk, stream = "out") => {
    const t = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    s.tail = (s.tail + t).slice(-TAIL);
    const parts = (carry[stream] + t).split("\n");
    carry[stream] = parts.pop();
    // A line longer than the tail is still one line; keep its end only.
    if (carry[stream].length > TAIL) carry[stream] = carry[stream].slice(-TAIL);
    for (const p of parts) line(p);
  };
  const end = () => {
    for (const k of ["out", "err"]) { if (carry[k]) line(carry[k]); carry[k] = ""; }
    const crash = s.firstFail ? null : CRASH.exec(strip(s.tail));
    const f = s.final;
    const linesCounted = s.pass + s.fail;
    return {
      passed: f ? f.passed : linesCounted ? s.pass : null,
      total: f ? f.total : linesCounted ? linesCounted : null,
      failedChecks: f ? f.failed : linesCounted ? s.fail : null,
      firstFailure: s.firstFail ?? (crash ? ("crashed: " + crash[1].split(process.cwd() + path.sep).join("")).slice(0, 200) : null),
      lastFailure: s.lastFail,
      refused: s.refused,
      lines: { pass: s.pass, fail: s.fail },
      final: f,
      finals: s.finals,
      outputLines: s.lines,
    };
  };
  return { feed, end };
}

// Facts from a complete output text (fixtures and the tests).
export function parseSuiteOutput(out) {
  const sc = createScanner();
  sc.feed(out);
  return sc.end();
}

// The verdict for one suite: { status: passed|failed|incomplete, reason }.
// Rows built by hand (tests, older callers) without `lines`/`final` are judged
// from code, passed and total alone.
export function classify(r, { expectedSuite = r.expectedSuite ?? null } = {}) {
  if (r.code !== 0 || r.signal) {
    return { status: "failed", reason: r.firstFailure || `exit code ${r.code}` };
  }
  const lines = r.lines || { pass: 0, fail: 0 };
  const f = r.final !== undefined ? r.final : (r.total != null ? { source: "count", passed: r.passed, total: r.total, failed: r.total - r.passed } : null);
  if (lines.fail > 0) return { status: "failed", reason: `exit 0 but a FAIL line was printed: ${r.firstFailure}` };
  if (f && f.source === "suite-result" && expectedSuite && f.suite !== expectedSuite) {
    return { status: "failed", reason: `result line names suite "${f.suite}", but "${expectedSuite}" was run` };
  }
  if (f && f.inconsistent != null) return { status: "failed", reason: `result line total ${f.inconsistent} is not passed + failed (${f.total})` };
  if (!f) {
    if (lines.pass > 0) return { status: "incomplete", reason: `exit 0 with ${lines.pass} PASS line(s) but no final total line` };
    return { status: "incomplete", reason: r.outputLines ? "exit 0 without a final total line" : "exit 0 with no output" };
  }
  if (f.failed > 0 || f.passed < f.total) return { status: "failed", reason: `exit 0 but ${f.passed}/${f.total} passed` };
  if (f.total === 0) return { status: "incomplete", reason: "exit 0 with a total of zero checks" };
  if (lines.pass + lines.fail > f.total) {
    return { status: "failed", reason: `conflicting counts: ${lines.pass + lines.fail} PASS/FAIL lines but a final total of ${f.total}` };
  }
  return { status: "passed", reason: null };
}

// Runs one suite with output streamed to this process, and returns its exit
// code, what the scanner counted, and its verdict.
// `echo: false` keeps the output only for scanning (used by test/run-summary.mjs).
// `blockingStdio: false` starts a node suite without the preload (tests only).
// `suite` names the suite the result line must report; it defaults to the file name.
export function runSuite(cmd, args, { echo = true, blockingStdio = true, suite, ...opts } = {}) {
  // A SUITES entry whose file is missing gets an actionable message instead
  // of a module-resolution stack trace.
  const cwd = opts.cwd || process.cwd();
  const file = args[args.length - 1];
  const isFile = typeof file === "string" && /\.[cm]?js$/.test(file);
  if (isFile && !existsSync(path.resolve(cwd, file))) {
    const rel = path.relative(cwd, path.resolve(cwd, file));
    const msg = `suite file ${rel} does not exist: add it, or remove its SUITES entry in test/run.mjs`;
    if (echo) console.error(msg);
    return Promise.resolve({ code: 1, signal: null, passed: null, total: null, firstFailure: msg, refused: 0, missing: true, status: "failed", reason: msg });
  }
  const expectedSuite = suite ?? (isFile ? path.basename(file).replace(/\.[cm]?js$/, "") : null);
  const node = cmd === process.execPath || /(^|[\\/])node(\.exe)?$/.test(cmd);
  const argv = node && blockingStdio ? ["--import", BLOCKING_STDIO, ...args] : args;
  const env = { ...(opts.env || process.env), ...(expectedSuite ? { DEFI_SUITE_ID: expectedSuite } : {}) };
  return new Promise((resolve) => {
    const sc = createScanner();
    const started = Date.now();
    const p = spawn(cmd, argv, { ...opts, env, stdio: ["inherit", "pipe", "pipe"] });
    p.stdout.on("data", (c) => { if (echo) process.stdout.write(c); sc.feed(c, "out"); });
    p.stderr.on("data", (c) => { if (echo) process.stderr.write(c); sc.feed(c, "err"); });
    p.on("close", (code, signal) => {
      const r = { code: code ?? 1, signal, expectedSuite, ms: Date.now() - started, ...sc.end() };
      // A failure always says why: interrupted, or exited before printing a check.
      if (signal && !(r.firstFailure && !/^crashed: /.test(r.firstFailure))) {
        r.firstFailure = `interrupted by ${signal} after ${r.passed ?? 0} check(s)` + (r.firstFailure ? `; ${r.firstFailure}` : "");
      } else if (r.code !== 0 && r.firstFailure == null && r.total == null) {
        r.firstFailure = `exited with code ${r.code} before printing a check`;
      }
      Object.assign(r, classify(r));
      resolve(r);
    });
  });
}

const counts = (r) => (r.total == null ? "no count printed" : `${r.passed}/${r.total}`);
// Annotation text: one line, with the characters workflow commands reserve escaped.
// Job-summary table cell: backslashes first, then pipes, on one line.
export const mdCell = (s) => (s == null ? "" : String(s).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " "));
const esc = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const verdict = (r) => (r.status ? { status: r.status, reason: r.reason ?? null } : classify(r));

// Returns the number of suites that did not pass (failed + incomplete).
export function report(results, { env = process.env, log = console.log } = {}) {
  const rows = results.map((r) => ({ ...r, ...verdict(r) }));
  const failed = rows.filter((r) => r.status === "failed");
  const incomplete = rows.filter((r) => r.status === "incomplete");
  const bad = [...failed, ...incomplete];
  const checks = rows.reduce((a, r) => a + (r.passed || 0), 0);
  const total = rows.reduce((a, r) => a + (r.total || 0), 0);
  const tail = (failed.length ? `, ${failed.length} failed` : "") + (incomplete.length ? `, ${incomplete.length} incomplete` : "");
  log(`\n\x1b[1m── summary\x1b[0m  ${rows.length - bad.length}/${rows.length} suites passed${tail}, ${checks}/${total} checks`);
  for (const r of bad) {
    const why = r.firstFailure && r.code !== 0 ? r.firstFailure : r.reason || r.firstFailure;
    log(`  ${r.status === "failed" ? "FAILED" : "INCOMPLETE"}  ${r.name}  ${counts(r)}` + (r.refused ? `  net-guard refused ${r.refused}` : "") +
      (r.signal ? `  signal ${r.signal}` : "") +
      (r.code !== 0 && why ? `\n          first failing check: ${why}` : why ? `\n          reason: ${why}` : ""));
  }
  if (env.GITHUB_ACTIONS === "true") {
    for (const r of bad) {
      const label = r.status === "failed" ? "failed" : "incomplete";
      const body = r.code !== 0
        ? (r.firstFailure ? `First failing check: ${r.firstFailure}` : `exit code ${r.code}${r.refused ? `, net-guard refused ${r.refused}` : ""}`)
        : (r.firstFailure ? `${r.reason}` : r.reason);
      log(`::error title=Suite ${esc(r.name)} ${label} (${esc(counts(r))})::` + esc(body));
    }
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const cell = (v) => (v == null ? "" : String(v));
    const md = [
      `### Worker suites: ${rows.length - bad.length}/${rows.length} passed${tail} (${checks}/${total} checks)`, "",
      "| Suite | Result | Checks | Passed | Failed | Total | Complete | Net-guard refused | First failing check or reason |",
      "|---|---|---|---|---|---|---|---|---|",
      ...[...bad, ...rows.filter((r) => r.status === "passed")].map((r) =>
        `| \`${r.name}\` | ${r.status === "passed" ? "pass" : r.status === "failed" ? "**FAIL**" : "**INCOMPLETE**"} | ${counts(r)} | ` +
        `${cell(r.passed)} | ${cell(r.failedChecks ?? (r.total != null && r.passed != null ? r.total - r.passed : null))} | ${cell(r.total)} | ` +
        `${r.status === "incomplete" ? "no" : r.total != null ? "yes" : "no"} | ${r.refused || 0} | ` +
        `${r.status === "passed" ? "" : mdCell(r.code !== 0 ? r.firstFailure || r.reason : r.reason)} |`),
      "",
    ].join("\n");
    try { appendFileSync(env.GITHUB_STEP_SUMMARY, md); } catch { /* the summary is a convenience, never the gate */ }
  }
  return bad.length;
}

// Machine-readable totals for validation evidence (#571): one row per suite
// with its verdict and counts, and the run totals. test/run.mjs writes it to
// $RUN_SUMMARY_JSON when that is set; scripts/validation-evidence.mjs reads it.
export function summaryRecord(results) {
  const rows = results.map((r) => ({ ...r, ...verdict(r) }));
  const names = (s) => rows.filter((r) => r.status === s).map((r) => r.name);
  return {
    schema: "run-summary/1",
    suites: rows.length,
    suites_passed: names("passed").length,
    failed_suites: names("failed"),
    incomplete_suites: names("incomplete"),
    checks_passed: rows.reduce((a, r) => a + (r.passed || 0), 0),
    checks_total: rows.reduce((a, r) => a + (r.total || 0), 0),
    rows: rows.map((r) => ({ name: r.name, status: r.status, passed: r.passed ?? null, total: r.total ?? null })),
  };
}
