// Per-suite results for test/run.mjs: which suite failed, its check counts,
// its first failing check, how many outbound connections the net guard
// refused, and whether the suite reported a complete result. Output is
// streamed unchanged; this module reads it line by line as it streams.
//
// The result contract (#593). Every suite ends in exactly one of three states:
//   passed      exit 0 and a complete, consistent result;
//   failed      non-zero exit, a signal, a FAIL line, passed not equal to total, a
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
// A suite given `timeoutMs` that is still running at that point is stopped
// (SIGTERM, then SIGKILL after a grace period) and reported failed with
// "timed out after N s", its counts so far and its last check, instead of
// holding the job until the workflow's own timeout cancels it unnamed (#556).
//
// Suites that read test/known-failures.json print one `known-failures {...}`
// line; the summary adds up the allowances by cause group, with the oldest
// age, in the log and the job summary (#568).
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
const KNOWN_FAILURES_PREFIX = "known-failures ";
const KILL_GRACE_MS = 5000;
// The first thrown error of a suite that crashed before printing a FAIL line.
const CRASH = /^((?:[A-Z]\w*)?Error(?: \[[A-Z_]+\])?: .+)$/m;

const failText = (s) => s.split("  →  ")[0].trim().slice(0, 200);
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

// Reads suite output one complete line at a time. Feed it chunks per stream
// (stdout and stderr keep separate partial lines), then call end().
// With `collectAssertions`, the names and outcomes of PASS/FAIL lines are kept
// in order (at most ASSERTION_CAP per suite) for the CI intelligence records
// (INT-008, #1076); without it the scanner keeps counts only, as before.
export const ASSERTION_CAP = 20000;
// The name of a check, the same whether it passed or failed (INT-008). A
// PASS line is the name, kept whole: 2,000+ check names contain "→". A FAIL
// line is the name plus whatever detail the suite appends; the detail is cut
// at the first separator found, in this order:
//   "  →  x"   the usual form
//   "  → x"    security-authz-identity
//   "  — x"    class-evidence-residual
//   " → x"     security-authz-sharing and -control-plane, whose names start
//              with "[n] "; cut at the last arrow, and only for such names,
//              so "a → b" with no detail keeps its arrow
//   "  {json}" pro-flows, pro-news, pro-usage (two spaces, then a value)
// Other forms (a detail on the next lines, "name: message") are not cut; a
// failed check written that way gets a key of its own.
export function checkName(text, { failed = false } = {}) {
  const t = String(text);
  if (!failed) return t.trim();
  let i = t.indexOf("  →  ");
  if (i < 0) i = t.indexOf("  → ");
  if (i < 0) i = t.indexOf("  — ");
  if (i < 0 && /^\[[^\]\s]+\] /.test(t)) i = t.lastIndexOf(" → ");
  if (i < 0) { const m = / {2,}(?:[{["]|-?\d|true\b|false\b|null\b|undefined\b)/.exec(t); i = m ? m.index : -1; }
  return (i > 0 ? t.slice(0, i) : t).trim();
}

export function createScanner({ collectAssertions = false } = {}) {
  const carry = { out: "", err: "" };
  const s = { pass: 0, fail: 0, firstFail: null, lastFail: null, lastPass: null, final: null, finals: 0, refused: 0, tail: "", lines: 0, knownFailures: null };
  const assertions = collectAssertions ? [] : null;
  let assertionsDropped = 0;
  const keep = (outcome, name) => {
    if (!assertions) return;
    if (assertions.length < ASSERTION_CAP) assertions.push({ outcome, name: name.trim().slice(0, 1000) });
    else assertionsDropped++;
  };
  const line = (raw) => {
    const l = strip(raw).replace(/\r$/, "");
    s.lines++;
    if (PASS_LINE.test(l)) { s.pass++; s.lastPass = l.replace(/^PASS\s+/, "").slice(0, 200); keep("passed", checkName(l.replace(/^PASS\s+/, ""))); return; }
    let m = FAIL_LINE.exec(l);
    if (m) { s.fail++; const t = failText(m[1]); if (s.firstFail === null) s.firstFail = t; s.lastFail = t; keep("failed", checkName(m[1], { failed: true })); return; }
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
    if (l.startsWith(KNOWN_FAILURES_PREFIX)) {
      try {
        const j = JSON.parse(l.slice(KNOWN_FAILURES_PREFIX.length));
        if (j && Number.isInteger(j.allowed)) s.knownFailures = { allowed: j.allowed, byCause: j.byCause || {}, oldestDays: Number.isInteger(j.oldestDays) ? j.oldestDays : null };
      } catch { /* malformed: ignored, the suite's own checks gate it */ }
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
      lastPass: s.lastPass,
      knownFailures: s.knownFailures,
      refused: s.refused,
      lines: { pass: s.pass, fail: s.fail },
      final: f,
      finals: s.finals,
      outputLines: s.lines,
      ...(assertions ? { assertions, assertionsDropped } : {}),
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
  if (f.failed > 0 || f.passed !== f.total) return { status: "failed", reason: `exit 0 but ${f.passed}/${f.total} passed` };
  if (f.total === 0) return { status: "incomplete", reason: "exit 0 with a total of zero checks" };
  if (lines.pass + lines.fail > f.total) {
    return { status: "failed", reason: `conflicting counts: ${lines.pass + lines.fail} PASS/FAIL lines but a final total of ${f.total}` };
  }
  return { status: "passed", reason: null };
}

// Runs one suite with output streamed to this process, and returns its exit
// code, what the scanner counted, and its verdict.
// `echo: false` keeps the output only for scanning (used by test/run-summary.mjs).
// `echo: (chunk, stream) => …` hands it over instead, for a caller that prints
// each suite as one block (test/run.mjs with several jobs).
// `blockingStdio: false` starts a node suite without the preload (tests only).
// `suite` names the suite the result line must report; it defaults to the file name.
// `timeoutMs` stops a suite that runs longer and reports it failed as timed out.
export function runSuite(cmd, args, { echo = true, blockingStdio = true, suite, timeoutMs, killGraceMs = KILL_GRACE_MS, collectAssertions = false, ...opts } = {}) {
  // A SUITES entry whose file is missing gets an actionable message instead
  // of a module-resolution stack trace.
  const cwd = opts.cwd || process.cwd();
  const file = args[args.length - 1];
  const isFile = typeof file === "string" && /\.[cm]?js$/.test(file);
  if (isFile && !existsSync(path.resolve(cwd, file))) {
    const rel = path.relative(cwd, path.resolve(cwd, file));
    const msg = `suite file ${rel} does not exist: add it, or remove its SUITES entry in test/run.mjs`;
    if (typeof echo === "function") echo(msg + "\n", "err"); else if (echo) console.error(msg);
    return Promise.resolve({ code: 1, signal: null, passed: null, total: null, firstFailure: msg, refused: 0, missing: true, status: "failed", reason: msg });
  }
  const write = typeof echo === "function" ? echo : echo ? (c, stream) => (stream === "err" ? process.stderr : process.stdout).write(c) : null;
  const expectedSuite = suite ?? (isFile ? path.basename(file).replace(/\.[cm]?js$/, "") : null);
  const node = cmd === process.execPath || /(^|[\\/])node(\.exe)?$/.test(cmd);
  const argv = node && blockingStdio ? ["--import", BLOCKING_STDIO, ...args] : args;
  const env = { ...(opts.env || process.env), ...(expectedSuite ? { DEFI_SUITE_ID: expectedSuite } : {}) };
  return new Promise((resolve) => {
    const sc = createScanner({ collectAssertions });
    const started = Date.now();
    const p = spawn(cmd, argv, { ...opts, env, stdio: ["inherit", "pipe", "pipe"] });
    let timedOut = false, done = false;
    const timers = [];
    const stop = (sig) => { try { p.kill(sig); } catch { /* already gone */ } };
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timers.push(setTimeout(() => {
        timedOut = true;
        stop("SIGTERM");
        timers.push(setTimeout(() => stop("SIGKILL"), killGraceMs));
      }, timeoutMs));
    }
    p.stdout.on("data", (c) => { if (write) write(c, "out"); sc.feed(c, "out"); });
    p.stderr.on("data", (c) => { if (write) write(c, "err"); sc.feed(c, "err"); });
    // A child of the suite that outlives it keeps the pipes open, and "close"
    // never comes. After a timeout, the suite's own exit is enough.
    p.on("exit", (code, signal) => {
      if (!timedOut) return;
      timers.push(setTimeout(() => { p.stdout.destroy(); p.stderr.destroy(); finish(code, signal); }, killGraceMs));
    });
    p.on("close", (code, signal) => finish(code, signal));
    function finish(code, signal) {
      if (done) return;
      done = true;
      for (const t of timers) clearTimeout(t);
      const r = { code: code ?? 1, signal, expectedSuite, ms: Date.now() - started, ...(collectAssertions ? { startedAt: started } : {}), ...sc.end() };
      if (timedOut) {
        r.timedOut = true;
        if (r.code === 0 && !signal) r.code = 1;
        r.firstFailure = `timed out after ${Math.round(timeoutMs / 1000)} s with ${r.lines.pass} PASS line(s)` +
          (r.lastPass ? `; last check: ${r.lastPass}` : "") + (r.firstFailure ? `; ${r.firstFailure}` : "");
        r.status = "failed";
        r.reason = r.firstFailure;
        resolve(r);
        return;
      }
      // A failure always says why: interrupted, or exited before printing a check.
      if (signal && !(r.firstFailure && !/^crashed: /.test(r.firstFailure))) {
        r.firstFailure = `interrupted by ${signal} after ${r.passed ?? 0} check(s)` + (r.firstFailure ? `; ${r.firstFailure}` : "");
      } else if (r.code !== 0 && r.firstFailure == null && r.total == null) {
        r.firstFailure = `exited with code ${r.code} before printing a check`;
      }
      Object.assign(r, classify(r));
      resolve(r);
    }
  });
}

const counts = (r) => (r.total == null ? "no count printed" : `${r.passed}/${r.total}`);
// Annotation text: one line, with the characters workflow commands reserve escaped.
// Job-summary table cell: backslashes first, then pipes, on one line.
export const mdCell = (s) => (s == null ? "" : String(s).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " "));
const esc = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const verdict = (r) => (r.status ? { status: r.status, reason: r.reason ?? null } : classify(r));

// Expected-failure allowances across suites (#568): totals by cause group and
// the oldest allowance, from each suite's `known-failures {...}` line.
export function knownFailureTotals(rows) {
  const byCause = {}, bySuite = {};
  let allowed = 0, oldestDays = null;
  for (const r of rows) {
    const k = r.knownFailures;
    if (!k) continue;
    allowed += k.allowed;
    if (k.allowed) bySuite[r.name] = k.allowed;
    for (const [c, n] of Object.entries(k.byCause || {})) byCause[c] = (byCause[c] || 0) + n;
    if (k.oldestDays != null) oldestDays = oldestDays == null ? k.oldestDays : Math.max(oldestDays, k.oldestDays);
  }
  return { allowed, byCause, bySuite, oldestDays };
}
const secs = (ms) => (ms == null ? "" : (ms / 1000).toFixed(1));

// The slowest suites of a run and the time of all of them (#1729). `ms` is
// null when no suite was timed. Suites run side by side, so the total is work,
// not waiting time.
export const SLOWEST = 20;
export function slowest(rows, n = SLOWEST) {
  const timed = rows.filter((r) => Number.isFinite(r.ms));
  return { ms: timed.length ? timed.reduce((a, r) => a + r.ms, 0) : null, timed: timed.length, rows: [...timed].sort((a, b) => b.ms - a.ms || String(a.name).localeCompare(String(b.name))).slice(0, n) };
}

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
  const kf = knownFailureTotals(rows);
  if (kf.allowed) {
    log(`  expected failures: ${kf.allowed} allowance(s) in test/known-failures.json, oldest ${kf.oldestDays ?? "?"} day(s); by cause ` +
      Object.entries(kf.byCause).sort().map(([c, n]) => `${c} ${n}`).join(", "));
  }
  const over = rows.filter((r) => r.budgetMs && r.ms != null && r.ms > r.budgetMs);
  if (over.length) log(`  over time budget (test/manifest.json budget_s): ` + over.map((r) => `${r.name} ${secs(r.ms)} s > ${secs(r.budgetMs)} s`).join(", "));
  for (const r of bad) {
    const why = r.firstFailure && r.code !== 0 ? r.firstFailure : r.reason || r.firstFailure;
    log(`  ${r.status === "failed" ? "FAILED" : "INCOMPLETE"}  ${r.name}  ${counts(r)}` + (r.refused ? `  net-guard refused ${r.refused}` : "") +
      (r.signal ? `  signal ${r.signal}` : "") + (r.timedOut ? `  timed out` : "") +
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
    const slow = slowest(rows);
    const md = [
      `### Worker suites: ${rows.length - bad.length}/${rows.length} passed${tail} (${checks}/${total} checks)`, "",
      // The table below already shows every time when there are only a few.
      ...(slow.timed <= SLOWEST ? [] : [
        `#### Slowest ${slow.rows.length} of ${slow.timed} timed suites; all together ${secs(slow.ms)} s of work`, "",
        "| Suite | Seconds | Time budget |", "|---|---|---|",
        ...slow.rows.map((r) => `| \`${r.name}\` | ${secs(r.ms)} | ${secs(r.budgetMs)} |`), "",
      ]),
      "| Suite | Result | Checks | Passed | Failed | Total | Complete | Net-guard refused | Seconds | First failing check or reason |",
      "|---|---|---|---|---|---|---|---|---|---|",
      ...[...bad, ...rows.filter((r) => r.status === "passed")].map((r) =>
        `| \`${r.name}\` | ${r.status === "passed" ? "pass" : r.status === "failed" ? "**FAIL**" : "**INCOMPLETE**"} | ${counts(r)} | ` +
        `${cell(r.passed)} | ${cell(r.failedChecks ?? (r.total != null && r.passed != null ? r.total - r.passed : null))} | ${cell(r.total)} | ` +
        `${r.status === "incomplete" ? "no" : r.total != null ? "yes" : "no"} | ${r.refused || 0} | ${secs(r.ms)} | ` +
        `${r.status === "passed" ? "" : mdCell(r.code !== 0 ? r.firstFailure || r.reason : r.reason)} |`),
      "",
      ...(kf.allowed ? [
        `#### Expected failures: ${kf.allowed} allowance(s), oldest ${kf.oldestDays ?? "?"} day(s) (test/known-failures.json)`, "",
        "| Cause group | Allowances |", "|---|---|",
        ...Object.entries(kf.byCause).sort().map(([c, n]) => `| ${mdCell(c)} | ${n} |`), "",
      ] : []),
    ].join("\n");
    try { appendFileSync(env.GITHUB_STEP_SUMMARY, md); } catch { /* the summary is a convenience, never the gate */ }
  }
  return bad.length;
}

// Machine-readable totals for validation evidence (#571): one row per suite
// with its verdict and counts, and the run totals. test/run.mjs writes it to
// $RUN_SUMMARY_JSON when that is set; scripts/validation-evidence.mjs reads it,
// and scripts/suite-budgets.mjs reads the times (`ms`, null when not measured).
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
    rows: rows.map((r) => ({ name: r.name, status: r.status, passed: r.passed ?? null, total: r.total ?? null, ms: Number.isFinite(r.ms) ? r.ms : null })),
  };
}
