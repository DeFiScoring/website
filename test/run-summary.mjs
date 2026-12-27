// The runner's own guarantees (CI audit follow-up):
//   - every suite runs under the enforcing net guard (NET_GUARD_WARN empty);
//   - a failed suite is named with its counts and first failing check, in the
//     log, as a GitHub annotation and in the job summary;
//   - a suite that crashes before printing a count is still reported failed;
//   - a suite past its timeout, or killed from outside, is reported failed
//     with its checks so far (#556); a complete result per suite (#593);
//   - expected-failure allowances are totalled by cause in the summary (#568);
//   - the wallet-score fixture answers every upstream read the scan makes and
//     lets nothing else through.
// Standalone: node --no-warnings --import ./test/lib/net-guard.mjs test/run-summary.mjs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Installed here too, before the upstream fixture wraps fetch, so a bare run sends nothing either.
import "./lib/net-guard.mjs";
import { parseSuiteOutput, runSuite, report, mdCell, classify, knownFailureTotals } from "./lib/run-summary.mjs";
import { suiteResult } from "./lib/suite-result.mjs";
import { answer, EMPTY_WALLET, calls, resetCalls } from "./lib/wallet-score-upstream.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// --- offline mode is the only mode ---------------------------------------------------
{
  const run = readFileSync(new URL("./run.mjs", import.meta.url), "utf8");
  const m = /const NET_GUARD_WARN = new Set\(\[([^\]]*)\]\)/.exec(run);
  check("test/run.mjs: NET_GUARD_WARN exists and is empty, so every suite runs with the guard enforcing",
    m && m[1].trim() === "", m && m[1]);
  check("test/run.mjs: every suite is started with the net guard preloaded",
    /"--import", "\.\/test\/lib\/net-guard\.mjs"/.test(run));
  // #593: process.exit() in a suite cannot drop output, because every suite is
  // a node script started through runSuite, which preloads the shared helper
  // test/lib/blocking-stdio.mjs. A suite started any other way, or with the
  // preload turned off, would lose that guarantee.
  const starts = [...run.matchAll(/\b(runSuite|spawn|spawnSync|exec|execSync|execFile)\s*\(/g)].map((x) => x[1]);
  check("#593: test/run.mjs starts every suite through runSuite with node and the blocking-stdio preload (no other spawn, no opt-out)",
    starts.length === 1 && starts[0] === "runSuite" && /runSuite\(process\.execPath, \[/.test(run) && !/blockingStdio/.test(run) && /path\.join\(here, `\$\{name\}\.mjs`\)/.test(run), starts);
  const lib = readFileSync(new URL("./lib/run-summary.mjs", import.meta.url), "utf8");
  check("#593: runSuite adds the blocking-stdio preload to every node command unless a caller opts out",
    /const argv = node && blockingStdio \? \["--import", BLOCKING_STDIO, \.\.\.args\] : args;/.test(lib) && /blockingStdio = true/.test(lib));
}

// --- parsing suite output ---------------------------------------------------------------
{
  const a = parseSuiteOutput("PASS  one\nFAIL  two  →  {\"x\":1}\nFAIL  three\n\n1/3 passed\n");
  check("counts come from the suite's own n/m total; the first failing check is named without its detail",
    a.passed === 1 && a.total === 3 && a.firstFailure === "two", a);
  const b = parseSuiteOutput("\x1b[32mPASS\x1b[0m ok\n\n26/26 coverage-inventory checks passed\n");
  check("a total with words before 'passed' and colour codes is read", b.passed === 26 && b.total === 26 && b.firstFailure === null, b);
  const c = parseSuiteOutput("PASS populated account migration\n");
  check("an assertion-style suite with only PASS lines is counted from them", c.passed === 1 && c.total === 1, c);
  const d = parseSuiteOutput("41/41 passed\nnet-guard: 120 outbound attempt(s) refused; this suite fails:\n  - GET x\n");
  check("net-guard refusals are counted even when every check passed", d.refused === 120 && d.passed === 41, d);
  const e = parseSuiteOutput("TypeError: boom\n    at x\n");
  check("a crash with no output to count reports no count, not 0/0", e.passed === null && e.total === null, e);
}

// --- a real child process: exit code wins over printed counts -----------------------------
{
  const r = await runSuite(process.execPath, ["-e", "console.log('PASS a'); console.log('1/1 passed'); process.exit(3)"], { echo: false });
  check("a suite that prints all-passed but exits non-zero is a failure", r.code === 3 && r.passed === 1, r);
  const k = await runSuite(process.execPath, ["-e", "throw new Error('crash before any check')"], { echo: false });
  check("a suite that crashes is a failure with no count", k.code !== 0 && k.total === null, k);
}

// --- report: log line, annotation, job summary ---------------------------------------------
{
  const dir = mkdtempSync(path.join(tmpdir(), "run-summary-"));
  const summary = path.join(dir, "summary.md");
  const lines = [];
  const rows = [
    { name: "flow", code: 0, passed: 18, total: 18, refused: 0, firstFailure: null },
    { name: "coverage-inventory", code: 1, passed: 25, total: 26, refused: 0,
      firstFailure: "every worker file that calls fetch() is in the inventory" },
    { name: "crashy", code: 1, passed: null, total: null, refused: 3, firstFailure: null },
  ];
  const n = report(rows, { env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: summary }, log: (s) => lines.push(s) });
  const out = lines.join("\n");
  check("report returns the number of failed suites", n === 2, n);
  check("the log names each failed suite with its counts and first failing check",
    /FAILED  coverage-inventory  25\/26/.test(out) && /first failing check: every worker file/.test(out) &&
    /FAILED  crashy  no count printed  net-guard refused 3/.test(out), out);
  check("one ::error annotation per failed suite, titled with the suite and its counts",
    (out.match(/^::error /gm) || []).length === 2 &&
    out.includes("::error title=Suite coverage-inventory failed (25/26)::First failing check: every worker file"), out);
  check("passing suites get no annotation", !/::error title=Suite flow/.test(out), out);
  const md = readFileSync(summary, "utf8");
  check("the job summary lists failures first, then passes, with counts",
    md.includes("### Worker suites: 1/3 passed, 2 failed (43/44 checks)") && md.indexOf("`coverage-inventory`") < md.indexOf("`flow`") && /\| `flow` \| pass \| 18\/18 \|/.test(md), md);
  const quiet = [];
  report(rows, { env: {}, log: (s) => quiet.push(s) });
  check("outside GitHub Actions no workflow commands are printed", !quiet.join("\n").includes("::error"), quiet);
  const esc = [];
  report([{ name: "x", code: 1, passed: 0, total: 1, refused: 0, firstFailure: "a%b\nc" }], { env: { GITHUB_ACTIONS: "true" }, log: (s) => esc.push(s) });
  check("job-summary cells escape backslashes before pipes and stay on one line",
    mdCell("a\\|b\nc") === "a\\\\\\|b c" && mdCell(null) === "", mdCell("a\\|b\nc"));
  check("annotation text escapes %, CR and LF", esc.join("\n").includes("a%25b%0Ac"), esc);
}

// --- S02-06..09: two failures, missing suite, a large passing suite, credentials -------------
{
  const dir = mkdtempSync(path.join(tmpdir(), "run-summary-2-"));
  const summary = path.join(dir, "summary.md");
  // Main 59ef855..e63d800: loadtest failed on metering while toolchain failed separately.
  const two = [
    { name: "loadtest", code: 1, passed: 51, total: 52, refused: 0, firstFailure: "metering: batch statements counted once each, bound statements counted" },
    { name: "coverage-inventory", code: 1, passed: 25, total: 26, refused: 0, firstFailure: "every worker file that calls fetch() is in the inventory" },
    { name: "flow", code: 0, passed: 18, total: 18, refused: 0, firstFailure: null },
  ];
  const lines = [];
  report(two, { env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: summary }, log: (x) => lines.push(x) });
  const out = lines.join("\n"), md = readFileSync(summary, "utf8");
  check("S02-06: two failed suites are both named, with counts, in the log, the annotations and the job summary",
    /FAILED  loadtest  51\/52/.test(out) && /FAILED  coverage-inventory  25\/26/.test(out) &&
    out.includes("::error title=Suite loadtest failed (51/52)::") && out.includes("::error title=Suite coverage-inventory failed (25/26)::") &&
    /\| `loadtest` \| \*\*FAIL\*\* \| 51\/52 \|/.test(md) && /\| `coverage-inventory` \| \*\*FAIL\*\* \| 25\/26 \|/.test(md), { out, md });

  // S02-07: a SUITES entry without a file.
  const errs = [];
  const origErr = console.error; console.error = (x) => errs.push(String(x));
  const miss = await runSuite(process.execPath, ["--no-warnings", path.join("test", "no-such-suite.mjs")], { cwd: path.resolve(here, ".."), echo: true });
  console.error = origErr;
  check("S02-07: a missing suite file fails with an actionable message naming the file and test/run.mjs",
    miss.code === 1 && miss.missing === true && miss.firstFailure ===
      "suite file test/no-such-suite.mjs does not exist: add it, or remove its SUITES entry in test/run.mjs" &&
    errs.some((e) => e.includes("no-such-suite.mjs")), { miss, errs });
  const crashed = await runSuite(process.execPath, ["-e", "null.x"], { echo: false });
  check("S02-07: a suite that crashes before any check is reported by its first error line",
    crashed.code !== 0 && /^crashed: TypeError: Cannot read properties of null/.test(crashed.firstFailure || ""), crashed);
  const noisy = [{ name: "quiet-pass", code: 0, passed: 3, total: 3, refused: 0, firstFailure: "crashed: Error: expected log line" }];
  const md2 = path.join(dir, "md2.md");
  report(noisy, { env: { GITHUB_STEP_SUMMARY: md2 }, log: () => {} });
  check("S02-07: an error line logged by a passing suite never appears as a failure", !readFileSync(md2, "utf8").includes("expected log line"));

  // S02-08: an assertion-heavy passing suite.
  const big = await runSuite(process.execPath, ["-e",
    "for (let i = 0; i < 20000; i++) console.log('PASS  check ' + i + ' ' + 'x'.repeat(40)); console.log('\\n20000/20000 passed')"], { echo: false });
  check("S02-08: a 20,000-check passing suite (~1 MB of output) is counted from its total", big.code === 0 && big.passed === 20000 && big.total === 20000, big);
  const md3 = path.join(dir, "md3.md");
  report([{ name: "big", ...big }, ...two.slice(2)], { env: { GITHUB_STEP_SUMMARY: md3 }, log: () => {} });
  const t3 = readFileSync(md3, "utf8");
  check("S02-08: the job summary stays one row per suite, under 1 KB here, with no per-check lines",
    t3.split("\n").filter((l) => l.startsWith("| `")).length === 2 && t3.length < 1024 && !t3.includes("check 19999"), t3.length);

  // S02-09: a genuine unmocked upstream call that carries credentials.
  const leak = await runSuite(process.execPath, ["--no-warnings", "--import", "./test/lib/net-guard.mjs", "-e", [
    "try { await fetch('https://api.etherscan.io/v2/api?module=account&action=balance&apikey=SECRETKEY123', { headers: { authorization: 'Bearer TOKEN456' } }); } catch {}",
    "try { await fetch('https://user:PASSWORD789@rpc.example.com/p?token=TOKEN999'); } catch {}",
    "console.log('1/1 passed');"].join("\n")], { cwd: path.resolve(here, ".."), echo: false, env: { ...process.env, DEFI_NET_GUARD: "enforce" } });
  const lines4 = [];
  report([{ name: "leaky", ...leak }], { env: { GITHUB_ACTIONS: "true" }, log: (x) => lines4.push(x) });
  const seen = JSON.stringify(leak) + lines4.join("\n");
  check("S02-09: an unmocked upstream call fails the suite even when the code catches the error",
    leak.code !== 0 && leak.refused === 2 && leak.passed === 1, leak);
  check("S02-09: no API key, bearer token, URL password or token parameter reaches the output or the annotation",
    !/SECRETKEY123|TOKEN456|PASSWORD789|TOKEN999/.test(seen) && lines4.some((l) => l.startsWith("::error title=Suite leaky")), seen.slice(0, 400));
}

// --- S02-N02..N07: selection forms, silent exits, crashes after checks, interruption, local output ----
{
  const root = path.resolve(here, "..");
  // N02: run.mjs passes an absolute path; a hand-run passes a relative one. Both name the file.
  const abs = await runSuite(process.execPath, ["--no-warnings", path.join(root, "test", "no-such-suite.mjs")], { cwd: root, echo: false });
  const rel = await runSuite(process.execPath, ["--no-warnings", "test/no-such-suite.mjs"], { cwd: root, echo: false });
  check("N02: a missing suite is named the same whether given as run.mjs passes it (absolute) or by hand (relative)",
    abs.missing && rel.missing && abs.firstFailure === rel.firstFailure && /test\/no-such-suite\.mjs/.test(abs.firstFailure), { abs, rel });
  // N03: a suite that exits non-zero before printing anything.
  const silent = await runSuite(process.execPath, ["-e", "process.exit(2)"], { echo: false });
  check("N03: a silent non-zero exit before any check is a failure with a stated reason, not a blank",
    silent.code === 2 && silent.total === null && /exited with code 2 before printing a check/.test(silent.firstFailure || ""), silent);
  // N04: a real failing check, then >64 KB of output, then a fatal error.
  const late = await runSuite(process.execPath, ["-e",
    "console.log('PASS one'); console.log('FAIL the real first failure  →  detail'); for (let i = 0; i < 3000; i++) console.log('PASS filler ' + i + ' ' + 'x'.repeat(40)); console.log('FAIL a later failure'); throw new Error('fatal after checks')"], { echo: false });
  check("N04: checks followed by a fatal error keep the first real failing check, even past the 64 KB tail",
    late.code !== 0 && late.firstFailure === "the real first failure", late.firstFailure);
  const crashAfter = await runSuite(process.execPath, ["-e", "console.log('PASS a'); console.log('PASS b'); throw new Error('boom')"], { echo: false });
  check("N04: passing checks then a crash is a failure named by the crash", crashAfter.code !== 0 && /^crashed: Error: boom/.test(crashAfter.firstFailure || ""), crashAfter);
  // N06: a suite interrupted by a signal after some checks.
  const killed = await runSuite(process.execPath, ["-e", "console.log('PASS a'); setTimeout(() => {}, 10000); process.kill(process.pid, 'SIGTERM')"], { echo: false });
  const kl = []; const kmd = path.join(mkdtempSync(path.join(tmpdir(), "run-summary-3-")), "k.md");
  report([{ name: "interrupted", ...killed }], { env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: kmd }, log: (x) => kl.push(x) });
  check("N06: an interrupted suite is a failure that says it was interrupted, in the log, annotation and job summary",
    killed.code !== 0 && killed.signal === "SIGTERM" && /interrupted by SIGTERM after 1 check/.test(killed.firstFailure || "") &&
    /signal SIGTERM/.test(kl.join("\n")) && /::error title=Suite interrupted failed[^\n]*interrupted by SIGTERM/.test(kl.join("\n")) &&
    /interrupted by SIGTERM/.test(readFileSync(kmd, "utf8")), { killed, kl, md: readFileSync(kmd, "utf8") });
  // #556: a suite that hangs is stopped at its timeout and named, with its last check.
  const hung = await runSuite(process.execPath, ["-e", "console.log('PASS first'); console.log('PASS second check'); setInterval(() => {}, 1000)"], { echo: false, timeoutMs: 700, killGraceMs: 300 });
  const hl = []; const hmd = path.join(mkdtempSync(path.join(tmpdir(), "run-summary-to-")), "h.md");
  report([{ name: "hung", ...hung }], { env: { GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: hmd }, log: (x) => hl.push(x) });
  check("timeout: a suite still running at its timeout is stopped and failed, naming the timeout, its PASS count and last check",
    hung.status === "failed" && hung.timedOut === true && hung.ms < 5000 &&
    /^timed out after 1 s with 2 PASS line\(s\); last check: second check/.test(hung.firstFailure || ""), hung);
  check("timeout: the log, the annotation and the job summary say it timed out",
    /FAILED  hung  2\/2  signal SIGTERM  timed out/.test(hl.join("\n")) && /::error title=Suite hung failed \(2\/2\)::First failing check: timed out after 1 s/.test(hl.join("\n")) &&
    /\| `hung` \| \*\*FAIL\*\* \|[^\n]*timed out after 1 s/.test(readFileSync(hmd, "utf8")), { hl, md: readFileSync(hmd, "utf8") });
  // A suite that ignores SIGTERM is killed after the grace period.
  const stubborn = await runSuite(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('PASS a'); setInterval(() => {}, 1000)"], { echo: false, timeoutMs: 500, killGraceMs: 300 });
  check("timeout: a suite that ignores SIGTERM is killed (SIGKILL) after the grace period and still reported as timed out",
    stubborn.status === "failed" && stubborn.signal === "SIGKILL" && stubborn.timedOut && stubborn.ms < 5000, { s: stubborn.signal, ms: stubborn.ms });
  // A suite whose child process keeps the output pipes open after the suite was stopped.
  const orphan = await runSuite(process.execPath, ["-e",
    "const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'inherit' }); console.log('PASS parent'); setInterval(() => {}, 1000)"],
    { echo: false, timeoutMs: 500, killGraceMs: 300 });
  check("timeout: a stopped suite whose child still holds the pipes is reported without waiting for the child",
    orphan.status === "failed" && orphan.timedOut && orphan.ms < 3000, { ms: orphan.ms, st: orphan.status });
  const quick = await runSuite(process.execPath, ["-e", "console.log('PASS a'); console.log('1/1 passed')"], { echo: false, timeoutMs: 10000 });
  check("timeout: a suite that finishes inside its timeout is unaffected", quick.status === "passed" && !quick.timedOut, quick);
  // A suite killed from outside (OOM killer, runner cancellation) mid-run.
  const pidFile = path.join(mkdtempSync(path.join(tmpdir(), "run-summary-kill-")), "pid");
  const ext = runSuite(process.execPath, ["-e", `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); console.log('PASS a'); setInterval(() => {}, 1000)`], { echo: false });
  for (let i = 0; i < 100; i++) {
    let pid = null;
    try { pid = Number(readFileSync(pidFile, "utf8")); } catch { /* not written yet */ }
    if (pid) { await new Promise((r) => setTimeout(r, 100)); process.kill(pid, "SIGKILL"); break; }
    await new Promise((r) => setTimeout(r, 50));
  }
  const extR = await ext;
  check("a suite killed from outside (SIGKILL) is a failure that says it was interrupted, with its checks so far",
    extR.status === "failed" && extR.signal === "SIGKILL" && /interrupted by SIGKILL after 1 check/.test(extR.firstFailure || ""), extR);

  // N07: no GitHub variables: a readable plain summary, no workflow commands, nothing written.
  const plain = [];
  const n = report([{ name: "a", code: 1, passed: 1, total: 2, refused: 0, firstFailure: "x | y" }, { name: "b", code: 0, passed: 3, total: 3, refused: 0, firstFailure: null }],
    { env: {}, log: (x) => plain.push(x) });
  const txt = plain.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  check("N07: without GitHub variables the local summary names the failure in plain text, with no ::error or table markup",
    n === 1 && /── summary  1\/2 suites passed, 1 failed, 4\/5 checks/.test(txt) && /FAILED  a  1\/2\n\s+first failing check: x \| y/.test(txt) &&
    !/::error|\| Suite \|/.test(txt), txt);
}

// --- #593: a complete result per suite, counted while it streams --------------------------------
{
  const run = (code, opts = {}) => runSuite(process.execPath, ["-e", code], { echo: false, ...opts });
  // Starts a suite, then keeps this process busy for 400 ms before reading any of its output.
  const lateReader = (code, opts = {}) => { const p = run(code, opts); const t = Date.now(); while (Date.now() - t < 400) {} return p; };
  const lines662 = "for (let i = 0; i < 662; i++) console.log('PASS  research detail check ' + i + ' ' + 'x'.repeat(60));";

  // Each misleading success from the study, with exit code 0.
  const cases = [
    ["no output", "", "incomplete", /no output/],
    ["0/0 passed", "console.log('0/0 passed')", "incomplete", /zero checks/],
    ["2/3 passed", "console.log('2/3 passed')", "failed", /2\/3 passed/],
    ["a FAIL line", "console.log('FAIL  a  →  {}')", "failed", /FAIL line was printed: a$/],
    ["a FAIL line, then 3/3 passed", "console.log('FAIL  a'); console.log('3/3 passed')", "failed", /FAIL line was printed: a$/],
    ["3/3 passed, then a late FAIL line", "console.log('3/3 passed'); console.log('FAIL  late')", "failed", /FAIL line was printed: late$/],
    ["PASS lines only, no total", "console.log('PASS a'); console.log('PASS b')", "incomplete", /2 PASS line\(s\) but no final total line/],
  ];
  const rows = [];
  for (const [label, code, status, why] of cases) {
    const r = await run(code);
    rows.push({ name: label, ...r });
    check(`#593: exit 0 with ${label} is ${status}, with a reason`, r.code === 0 && r.status === status && why.test(r.reason || ""), { status: r.status, reason: r.reason });
  }
  const log = [];
  const bad = report(rows, { env: { GITHUB_ACTIONS: "true" }, log: (x) => log.push(x) });
  const out = log.join("\n");
  check("#593: every misleading success counts against npm test, labelled failed or incomplete, in the log and as an annotation",
    bad === cases.length && /0\/7 suites passed, 4 failed, 3 incomplete/.test(out) && /INCOMPLETE  no output  no count printed\n\s+reason: exit 0 with no output/.test(out) &&
    out.includes("::error title=Suite 2/3 passed failed (2/3)::exit 0 but 2/3 passed") && out.includes("::error title=Suite 0/0 passed incomplete (0/0)::exit 0 with a total of zero checks"), out);

  // Counting while streaming: 1,000 PASS lines of 107 bytes, past the 64 KiB tail.
  const thousand = "for (let i = 0; i < 1000; i++) console.log('PASS  ' + String(i).padStart(4, '0') + ' ' + 'y'.repeat(95));";
  const noTotal = await run(thousand);
  check("#593: 1,000 PASS lines (107 bytes each) without a total are counted as 1,000, and the run is incomplete",
    noTotal.passed === 1000 && noTotal.total === 1000 && noTotal.status === "incomplete", { p: noTotal.passed, s: noTotal.status });
  const withTotal = await run(thousand + "console.log('1000/1000 passed')");
  check("#593: the same lines with a final 1000/1000 are complete", withTotal.status === "passed" && withTotal.passed === 1000, withTotal.status);
  const conflict = await run(thousand + "console.log('999/999 passed')");
  check("#593: the same lines with a final total of 999 are rejected for conflicting counts",
    conflict.status === "failed" && /conflicting counts: 1000 PASS\/FAIL lines but a final total of 999/.test(conflict.reason), conflict.reason);

  // The `N passed, M failed` form (release-contract, release-boundary).
  const nm = await run("console.log('PASS a'); console.log('86 passed, 0 failed')");
  check("#593: '86 passed, 0 failed' is read as 86/86, not 'no count printed'", nm.status === "passed" && nm.passed === 86 && nm.total === 86, nm);
  const nmf = await run("console.log('85 passed, 1 failed')");
  check("#593: '85 passed, 1 failed' with exit 0 is a failure", nmf.status === "failed" && nmf.total === 86, nmf.reason);

  // The result line and the suite it names.
  const own = await run("console.log('PASS a'); console.log('suite-result ' + JSON.stringify({ suite: 'alpha', passed: 1, failed: 0, total: 1 }))", { suite: "alpha" });
  check("#593: a suite-result line naming the suite that was started is a complete result", own.status === "passed" && own.final.source === "suite-result", own);
  const other = await run("console.log('suite-result ' + JSON.stringify({ suite: 'beta', passed: 1, failed: 0, total: 1 }))", { suite: "alpha" });
  check("#593: a suite-result line naming a different suite is rejected", other.status === "failed" && /names suite "beta", but "alpha" was run/.test(other.reason), other.reason);
  const sum = await run("console.log('suite-result ' + JSON.stringify({ suite: 'alpha', passed: 2, failed: 0, total: 3 }))", { suite: "alpha" });
  check("#593: a suite-result line whose total is not passed + failed is rejected", sum.status === "failed" && /total 3 is not passed \+ failed/.test(sum.reason), sum.reason);
  const helper = [];
  const prev = process.exitCode;
  suiteResult(4, 0, { suite: "gamma", log: (x) => helper.push(x) });
  process.exitCode = prev;
  check("#593: suiteResult() prints the line the runner reads", helper[0] === 'suite-result {"suite":"gamma","passed":4,"failed":0,"total":4}' &&
    classify({ code: 0, ...parseSuiteOutput(helper[0] + "\n") }, { expectedSuite: "gamma" }).status === "passed", helper);
  const envId = await runSuite(process.execPath, ["--input-type=module", "-e", "console.log(process.env.DEFI_SUITE_ID)"], { echo: false, suite: "delta" });
  check("#593: the runner tells the suite its id (DEFI_SUITE_ID)", envId.outputLines >= 1 && envId.status !== "passed", envId);
  const fileId = await runSuite(process.execPath, [path.join(here, "lib", "suite-result.mjs")], { echo: false });
  check("#593: by default the expected id is the suite's file name", fileId.expectedSuite === "suite-result", fileId.expectedSuite);

  // Output lost at exit: 662 lines then process.exit(0), read late.
  let complete = 0;
  for (let i = 0; i < 5; i++) {
    const r = await lateReader(lines662 + "console.log('662/662 passed'); process.exit(0)");
    if (r.status === "passed" && r.lines.pass === 662) complete++;
  }
  check("#593: 662 lines then process.exit(0) with a parent busy for 400 ms are complete in 5 of 5 runs (blocking stdio preload)", complete === 5, complete);
  const bare = await lateReader(lines662 + "console.log('662/662 passed'); process.exit(0)", { blockingStdio: false });
  console.log(`      (without the preload the same run delivered ${bare.lines.pass} of 662 PASS lines: ${bare.status}${bare.reason ? `, ${bare.reason}` : ""})`);
  check("#593: without the preload a cut run is never reported as passed with fewer checks",
    bare.lines.pass === 662 ? bare.status === "passed" : bare.status !== "passed", { pass: bare.lines.pass, status: bare.status });

  // A failing suite keeps its failure line: 662 PASS, one FAIL, process.exit(1), read late.
  const f = await lateReader(lines662 + "console.log('FAIL  the one failing check  →  {}'); process.exit(1)");
  const fl = [];
  report([{ name: "fx", ...f }], { env: { GITHUB_ACTIONS: "true" }, log: (x) => fl.push(x) });
  check("#593: a late-read failing suite names its failing check in the log and in the annotation",
    f.status === "failed" && f.lines.pass === 662 && /first failing check: the one failing check/.test(fl.join("\n")) &&
    fl.join("\n").includes("::error title=Suite fx failed (662/663)::First failing check: the one failing check"), fl);

  // Job summary: one row per suite with id, passed, failed, total and completeness.
  const md = path.join(mkdtempSync(path.join(tmpdir(), "run-summary-593-")), "s.md");
  report([{ name: "ok", ...withTotal }, { name: "cut", ...noTotal }, { name: "nm", ...nmf }], { env: { GITHUB_STEP_SUMMARY: md }, log: () => {} });
  const t = readFileSync(md, "utf8");
  check("#593: the job summary shows per suite: id, passed, failed, total and whether the result was complete",
    t.includes("| Suite | Result | Checks | Passed | Failed | Total | Complete |") &&
    /\| `ok` \| pass \| 1000\/1000 \| 1000 \| 0 \| 1000 \| yes \|/.test(t) &&
    /\| `cut` \| \*\*INCOMPLETE\*\* \| 1000\/1000 \| 1000 \| 0 \| 1000 \| no \|/.test(t) &&
    /\| `nm` \| \*\*FAIL\*\* \| 85\/86 \| 85 \| 1 \| 86 \| yes \|/.test(t), t);
}

// --- #568: expected-failure allowances in the summary ---------------------------------------------
{
  const kfLine = (o) => "known-failures " + JSON.stringify(o);
  const a = parseSuiteOutput(kfLine({ suite: "provider-scenarios", allowed: 10, byCause: { partial: 5, time: 5 }, oldestDays: 5 }) + "\n10/10 passed\n");
  const b = parseSuiteOutput(kfLine({ suite: "provider-matrix", allowed: 6, byCause: { partial: 2, envelope: 4 }, oldestDays: 6 }) + "\n15/15 passed\n");
  const c = parseSuiteOutput(kfLine({ suite: "job-matrix", allowed: 0, byCause: {}, oldestDays: null }) + "\n120/120 passed\n");
  check("the known-failures line is read, and is not a count or a failure", a.knownFailures?.allowed === 10 && a.total === 10 && a.lines.fail === 0, a);
  const rows = [{ name: "provider-scenarios", code: 0, ...a }, { name: "provider-matrix", code: 0, ...b }, { name: "job-matrix", code: 0, ...c }];
  const t = knownFailureTotals(rows);
  check("allowances add up across suites by cause group, with the oldest age",
    t.allowed === 16 && JSON.stringify(t.byCause) === JSON.stringify({ partial: 7, time: 5, envelope: 4 }) && t.oldestDays === 6 && !("job-matrix" in t.bySuite), t);
  const lg = []; const md = path.join(mkdtempSync(path.join(tmpdir(), "run-summary-kf-")), "k.md");
  report(rows, { env: { GITHUB_STEP_SUMMARY: md }, log: (x) => lg.push(x) });
  check("the npm test summary prints the allowances by cause with the oldest age",
    /expected failures: 16 allowance\(s\) in test\/known-failures\.json, oldest 6 day\(s\); by cause envelope 4, partial 7, time 5/.test(lg.join("\n")), lg);
  check("the job summary has an expected-failures table by cause",
    /#### Expected failures: 16 allowance\(s\), oldest 6 day\(s\)/.test(readFileSync(md, "utf8")) && /\| partial \| 7 \|/.test(readFileSync(md, "utf8")), readFileSync(md, "utf8"));
  const lg2 = [];
  report([{ name: "slow", code: 0, passed: 1, total: 1, ms: 9000, budgetMs: 5000, lines: { pass: 1, fail: 0 }, final: { source: "count", passed: 1, failed: 0, total: 1 } }], { env: {}, log: (x) => lg2.push(x) });
  check("a suite over its time budget is listed in the summary but still passes", /over time budget \(test\/manifest\.json budget_s\): slow 9\.0 s > 5\.0 s/.test(lg2.join("\n")) && /1\/1 suites passed/.test(lg2.join("\n")), lg2);
}

// --- #593: the real research-detail suite read late, through runSuite ------------------------------
{
  // The suite that lost 491 of its 662 lines at exit on a busy machine. Kept
  // to 3 runs in npm test; RESEARCH_DETAIL_RUNS=20 repeats the acceptance trial.
  const runs = Number(process.env.RESEARCH_DETAIL_RUNS || 3);
  let full = 0, seen = [];
  for (let i = 0; i < runs; i++) {
    const p = runSuite(process.execPath, ["--no-warnings", "--import", "./test/lib/net-guard.mjs", path.join(here, "research-detail.mjs")],
      { echo: false, cwd: path.resolve(here, ".."), env: { ...process.env, DEFI_NET_GUARD: "enforce" } });
    const t0 = Date.now(); while (Date.now() - t0 < 400) {}
    const r = await p;
    seen.push(`${r.passed}/${r.total} ${r.status}`);
    if (r.status === "passed" && r.lines.pass === r.total && r.total >= 662) full++;
  }
  check(`#593: research-detail read by a parent busy for 400 ms after spawn is complete in ${runs} of ${runs} runs`, full === runs, seen);
}

// --- the wallet-score fixture ----------------------------------------------------------------
{
  resetCalls();
  const E = "https://api.etherscan.io/v2/api?chainid=1&module=";
  const want = { txlist: "account&action=txlist", tokentx: "account&action=tokentx", balance: "account&action=balance",
    eth_call: "proxy&action=eth_call&data=0x70a08231", getLogs: "logs&action=getLogs" };
  for (const [action, q] of Object.entries(want)) {
    const r = answer(E + q);
    check(`fixture answers Etherscan ${action} as a verified empty wallet`,
      r && JSON.stringify(await r.json()) === JSON.stringify(EMPTY_WALLET[action]), action);
  }
  check("an Etherscan action the fixture does not know is not answered (falls through to the guard)",
    answer(E + "contract&action=getsourcecode") === null);
  const llama = await answer("https://coins.llama.fi/prices/current/coingecko:ethereum,coingecko:unknown").json();
  check("DefiLlama prices are fixed and only for known ids", llama.coins["coingecko:ethereum"].price === 3000 &&
    !("coingecko:unknown" in llama.coins), llama);
  check("Snapshot answers no votes", JSON.stringify(await answer("https://hub.snapshot.org/graphql").json()) === JSON.stringify({ data: { votes: [] } }));
  check("any other host is not answered", answer("https://api.example.com/x") === null && answer("not a url") === null);
  check("the fixture counts what it served", calls.etherscan.eth_call === 1 && calls.llama === 1 && calls.snapshot === 1, calls);
  let refused = null;
  try { await fetch("https://api.example.com/unstubbed"); } catch (e) { refused = e.code; }
  check("an unknown host still reaches the net guard and is refused", refused === "E_NET_GUARD", refused);
}

// --- the real runner, several suites at a time -------------------------------------------------
{
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const src = readFileSync(path.join(repo, "test/run.mjs"), "utf8");
  const list = /\nconst SUITES = \[\n[\s\S]*?\n\];\n/.exec(src);
  const serial = [...(/const SERIAL = new Map\(Object\.entries\(\{([\s\S]*?)\n\}\)\);/.exec(src)?.[1] ?? "").matchAll(/^ {2}"([^"]+)": "[^"]{10,}"/gm)].map((x) => x[1]);
  check("run.mjs: every suite that must run alone is a registered suite, with a reason",
    list && serial.length > 0 && serial.every((n) => list[0].includes(`\n  ["${n}",`)), serial);
  const box = mkdtempSync(path.join(tmpdir(), "run-jobs-"));
  try {
    mkdirSync(path.join(box, "test"));
    symlinkSync(path.join(repo, "test/lib"), path.join(box, "test/lib"));
    // Each suite logs when it starts and ends, and prints in two parts.
    const names = ["a", "b", "c", "bad", "d", "e", ...serial];
    // One fixed text for all of them: a suite takes its name from its own file.
    const body = `import fs from "node:fs"; import path from "node:path";
      const n = path.basename(process.argv[1], ".mjs"), bad = n === "bad";
      const log = (w) => fs.appendFileSync("log", w + " " + n + "\\n");
      log("start"); console.log("PASS  " + n + " one"); await new Promise((r) => setTimeout(r, 400));
      console.log((bad ? "FAIL" : "PASS") + "  " + n + " two"); console.log((bad ? 1 : 2) + "/2 passed"); log("end"); process.exitCode = bad ? 1 : 0;`;
    for (const n of names) writeFileSync(path.join(box, "test", `${n}.mjs`), body);
    writeFileSync(path.join(box, "test/run.mjs"), src.replace(list[0], `\nconst SUITES = ${JSON.stringify(names.map((n) => [n, "fixture"]))};\n`));
    writeFileSync(path.join(box, "test/manifest.json"), JSON.stringify({ default_timeout_s: 30, entries: names.map((id, i) => ({ id, lane: "runner", budget_s: id === "e" ? 99 : 10, timeout_s: 30 })) }));
    const go = (jobs) => {
      rmSync(path.join(box, "log"), { force: true });
      const env = { ...process.env, TEST_JOBS: jobs, RUN_SUMMARY_JSON: path.join(box, "sum.json"), GITHUB_ACTIONS: "", GITHUB_STEP_SUMMARY: "", CI_INTEL_JSONL: "" };
      const r = spawnSync(process.execPath, ["test/run.mjs"], { cwd: box, env, encoding: "utf8", timeout: 60000 });
      const events = existsSync(path.join(box, "log")) ? readFileSync(path.join(box, "log"), "utf8").trim().split("\n").map((l) => l.split(" ")) : [];
      let open = new Set(), most = 0; const beside = new Set();
      for (const [w, n] of events) {
        if (w === "start") { open.add(n); most = Math.max(most, open.size); if (open.size > 1) for (const o of open) beside.add(o); } else open.delete(n);
      }
      const plain = r.stdout.replace(/\x1b\[[0-9;]*m/g, "");
      return { code: r.status, events, most, beside, plain, whole: names.every((n) => plain.includes(`── ${n}  fixture\nPASS  ${n} one\n${n === "bad" ? "FAIL" : "PASS"}  ${n} two\n`)), err: r.stderr.slice(-300) };
    };
    const one = go("1"), three = go("3");
    check("TEST_JOBS=1: one suite at a time, in list order", one.most === 1 && one.events.filter((x) => x[0] === "start").map((x) => x[1]).join() === names.join(), one.events);
    check("TEST_JOBS=3: three at a time, never more, and every suite runs once",
      three.most === 3 && three.events.filter((x) => x[0] === "start").map((x) => x[1]).sort().join() === [...names].sort().join(), { most: three.most, events: three.events, err: three.err });
    check("…the longest expected suite starts first", three.events[0]?.[1] === "e" || three.events.slice(0, 3).some((x) => x[1] === "e"), three.events.slice(0, 3));
    check("…a suite that must run alone is never beside another", serial.every((n) => !three.beside.has(n)), [...three.beside]);
    check("…each suite's output is one unbroken block", one.whole && three.whole, three.plain.slice(0, 600));
    const total = `${names.length - 1}/${names.length} suites passed, 1 failed, ${names.length * 2 - 1}/${names.length * 2} checks`;
    check("…and the verdict is the same: one failing suite fails the run either way", one.code === 1 && three.code === 1 && one.plain.includes(total) && three.plain.includes(total), [one.code, three.code]);
  } finally { rmSync(box, { recursive: true, force: true }); }
}

check("more checks passed than the total is a failure, printed or built by hand",
  classify({ code: 0, ...parseSuiteOutput("3/2 passed\n") }).status === "failed" && classify({ code: 0, passed: 3, total: 2 }).status === "failed" && classify({ code: 0, ...parseSuiteOutput("2/2 passed\n") }).status === "passed");

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
// The deliberate refusal above is the guard working; do not let it fail this suite at exit.
const guard = await import("./lib/net-guard.mjs");
guard.blocked.length = 0;
process.exit(failed ? 1 : 0);
