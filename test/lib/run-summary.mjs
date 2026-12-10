// Per-suite results for test/run.mjs: which suite failed, its check count,
// its first failing check, and how many outbound connections the net guard
// refused. Output is streamed unchanged; this module only keeps a short tail
// of each suite's output to read those facts from.
//
// At the end the runner prints a compact table of failed suites. Under GitHub
// Actions it also writes the full table to the job summary
// ($GITHUB_STEP_SUMMARY) and one `::error` annotation per failed suite, so the
// failing suite and its counts show on the PR without opening the log.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";

const TAIL = 64 * 1024;
// "45/45 passed", "26/26 coverage-inventory checks passed", "3/4 passed".
const COUNT = /(\d+)\s*\/\s*(\d+)\b[^\n]*\bpassed\b/g;
const FAIL_LINE = /^(?:\x1b\[[0-9;]*m)*FAIL\s+(.+)$/m;
const GUARD = /net-guard: (\d+) outbound attempt\(s\) refused/;
// The first thrown error of a suite that crashed before printing a FAIL line.
const CRASH = /^((?:[A-Z]\w*)?Error(?: \[[A-Z_]+\])?: .+)$/m;

const failText = (s) => s.split("  →  ")[0].trim().slice(0, 200);
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

export function parseSuiteOutput(out) {
  const text = strip(out);
  let m, last = null;
  COUNT.lastIndex = 0;
  while ((m = COUNT.exec(text))) last = m;
  const fail = FAIL_LINE.exec(text);
  const guard = GUARD.exec(text);
  const crash = fail ? null : CRASH.exec(text);
  // Assertion-style suites print PASS/FAIL lines but no "n/m passed" total.
  const pass = (text.match(/^PASS\b/gm) || []).length, failN = (text.match(/^FAIL\b/gm) || []).length;
  const lines = !last && pass + failN > 0;
  return {
    passed: last ? Number(last[1]) : lines ? pass : null,
    total: last ? Number(last[2]) : lines ? pass + failN : null,
    firstFailure: fail ? failText(fail[1])
      : crash ? ("crashed: " + crash[1].split(process.cwd() + path.sep).join("")).slice(0, 200) : null,
    refused: guard ? Number(guard[1]) : 0,
  };
}

// Runs one suite with output streamed to this process, and returns its exit
// code plus what parseSuiteOutput read from the tail of its output.
// `echo: false` keeps the output only for parsing (used by test/run-summary.mjs).
export function runSuite(cmd, args, { echo = true, ...opts } = {}) {
  // A SUITES entry whose file is missing gets an actionable message instead
  // of a module-resolution stack trace.
  const cwd = opts.cwd || process.cwd();
  const file = args[args.length - 1];
  if (typeof file === "string" && /\.[cm]?js$/.test(file) && !existsSync(path.resolve(cwd, file))) {
    const rel = path.relative(cwd, path.resolve(cwd, file));
    const msg = `suite file ${rel} does not exist: add it, or remove its SUITES entry in test/run.mjs`;
    if (echo) console.error(msg);
    return Promise.resolve({ code: 1, signal: null, passed: null, total: null, firstFailure: msg, refused: 0, missing: true });
  }
  return new Promise((resolve) => {
    let tail = "", firstFail = null, carry = "";
    // The first FAIL line is kept as it streams: a long suite can push it out of the tail.
    const keep = (chunk) => {
      const t = chunk.toString("utf8");
      tail = (tail + t).slice(-TAIL);
      if (firstFail === null) {
        const lines = (carry + t).split("\n");
        carry = lines.pop().slice(-4096);
        for (const l of lines) { const m = FAIL_LINE.exec(strip(l)); if (m) { firstFail = failText(m[1]); break; } }
      }
    };
    const p = spawn(cmd, args, { ...opts, stdio: ["inherit", "pipe", "pipe"] });
    p.stdout.on("data", (c) => { if (echo) process.stdout.write(c); keep(c); });
    p.stderr.on("data", (c) => { if (echo) process.stderr.write(c); keep(c); });
    p.on("close", (code, signal) => {
      const r = { code: code ?? 1, signal, ...parseSuiteOutput(tail) };
      if (firstFail === null && carry) { const m = FAIL_LINE.exec(strip(carry)); if (m) firstFail = failText(m[1]); }
      if (firstFail !== null) r.firstFailure = firstFail;
      // A failure always says why: interrupted, or exited before printing a check.
      if (signal && !(r.firstFailure && !/^crashed: /.test(r.firstFailure))) {
        r.firstFailure = `interrupted by ${signal} after ${r.passed ?? 0} check(s)` + (r.firstFailure ? `; ${r.firstFailure}` : "");
      } else if (r.code !== 0 && r.firstFailure == null && r.total == null) {
        r.firstFailure = `exited with code ${r.code} before printing a check`;
      }
      resolve(r);
    });
  });
}

const counts = (r) => (r.total == null ? "no count printed" : `${r.passed}/${r.total}`);
// Annotation text: one line, with the characters workflow commands reserve escaped.
// Job-summary table cell: backslashes first, then pipes, on one line.
export const mdCell = (s) => (s == null ? "" : String(s).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/[\r\n]+/g, " "));
const esc = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

export function report(results, { env = process.env, log = console.log } = {}) {
  const failed = results.filter((r) => r.code !== 0);
  const checks = results.reduce((a, r) => a + (r.passed || 0), 0);
  const total = results.reduce((a, r) => a + (r.total || 0), 0);
  log(`\n\x1b[1m── summary\x1b[0m  ${results.length - failed.length}/${results.length} suites passed, ${checks}/${total} checks`);
  for (const r of failed) {
    log(`  FAILED  ${r.name}  ${counts(r)}` + (r.refused ? `  net-guard refused ${r.refused}` : "") +
      (r.signal ? `  signal ${r.signal}` : "") + (r.firstFailure ? `\n          first failing check: ${r.firstFailure}` : ""));
  }
  if (env.GITHUB_ACTIONS === "true") {
    for (const r of failed) {
      log(`::error title=Suite ${esc(r.name)} failed (${esc(counts(r))})::` +
        esc(r.firstFailure ? `First failing check: ${r.firstFailure}` : `exit code ${r.code}${r.refused ? `, net-guard refused ${r.refused}` : ""}`));
    }
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const md = [
      `### Worker suites: ${results.length - failed.length}/${results.length} passed (${checks}/${total} checks)`, "",
      "| Suite | Result | Checks | Net-guard refused | First failing check |",
      "|---|---|---|---|---|",
      ...[...failed, ...results.filter((r) => r.code === 0)].map((r) =>
        `| \`${r.name}\` | ${r.code === 0 ? "pass" : "**FAIL**"} | ${counts(r)} | ${r.refused || 0} | ${r.code === 0 ? "" : mdCell(r.firstFailure)} |`),
      "",
    ].join("\n");
    try { appendFileSync(env.GITHUB_STEP_SUMMARY, md); } catch { /* the summary is a convenience, never the gate */ }
  }
  return failed.length;
}
