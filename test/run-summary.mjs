// The runner's own guarantees (CI audit follow-up):
//   - every suite runs under the enforcing net guard (NET_GUARD_WARN empty);
//   - a failed suite is named with its counts and first failing check, in the
//     log, as a GitHub annotation and in the job summary;
//   - a suite that crashes before printing a count is still reported failed;
//   - the wallet-score fixture answers every upstream read the scan makes and
//     lets nothing else through.
// Standalone: node --no-warnings --import ./test/lib/net-guard.mjs test/run-summary.mjs
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Installed here too, before the upstream fixture wraps fetch, so a bare run sends nothing either.
import "./lib/net-guard.mjs";
import { parseSuiteOutput, runSuite, report, mdCell } from "./lib/run-summary.mjs";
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
    md.includes("### Worker suites: 1/3 passed (43/44 checks)") && md.indexOf("`coverage-inventory`") < md.indexOf("`flow`") && /\| `flow` \| pass \| 18\/18 \|/.test(md), md);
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
  // N07: no GitHub variables: a readable plain summary, no workflow commands, nothing written.
  const plain = [];
  const n = report([{ name: "a", code: 1, passed: 1, total: 2, refused: 0, firstFailure: "x | y" }, { name: "b", code: 0, passed: 3, total: 3, refused: 0, firstFailure: null }],
    { env: {}, log: (x) => plain.push(x) });
  const txt = plain.join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  check("N07: without GitHub variables the local summary names the failure in plain text, with no ::error or table markup",
    n === 1 && /── summary  1\/2 suites passed, 4\/5 checks/.test(txt) && /FAILED  a  1\/2\n\s+first failing check: x \| y/.test(txt) &&
    !/::error|\| Suite \|/.test(txt), txt);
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

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
// The deliberate refusal above is the guard working; do not let it fail this suite at exit.
const guard = await import("./lib/net-guard.mjs");
guard.blocked.length = 0;
process.exit(failed ? 1 : 0);
