/* Test-runner adapter for CI intelligence records (INT-008, #1076).
 *
 * The real test/run.mjs is copied into a temporary sandbox with its SUITES
 * list replaced by synthetic suites (test/fixtures/ci-intel/suites/): passing,
 * failing, crashing, incomplete, timed out, killed and suite-result. It is run
 * twice, with and without CI_INTEL_JSONL, and the two runs must have the same
 * exit code and the same output apart from the one `ci-intel:` line. The
 * artifact must validate against the INT-007 schemas and say what happened.
 * Adversarial cases: an unwritable path, a run whose provenance cannot be
 * formed, and a check name that would break a line, must not change the
 * runner's exit code.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { validateArtifact, testKey } from "../tools/intel/ci/schema.mjs";
import { buildRecords, provenanceFromEnv, writeArtifact, emitFromRunner, toJsonl, PRODUCER, clip, redactPaths, ASSERTION_BUDGET } from "../tools/intel/ci/emit.mjs";
import { createScanner, ASSERTION_CAP, checkName } from "./lib/run-summary.mjs";
import { LIMITS } from "../tools/intel/ci/schema.mjs";
import { suiteResult } from "./lib/suite-result.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let passed = 0, failed = 0;
function check(name, cond, detail) {
  if (cond) passed++; else failed++;
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 1500)));
}

// ---- sandbox with the real runner
const SUITES = [["s-pass", 30], ["s-fail", 30], ["s-crash", 30], ["s-incomplete", 30], ["s-timeout", 1], ["s-signal", 30], ["s-result", 30]];
const box = fs.mkdtempSync(path.join(os.tmpdir(), "ci-intel-emit-"));
fs.mkdirSync(path.join(box, "test"), { recursive: true });
fs.mkdirSync(path.join(box, "tools/intel"), { recursive: true });
fs.symlinkSync(path.join(root, "test/lib"), path.join(box, "test/lib"));
fs.symlinkSync(path.join(root, "tools/intel/ci"), path.join(box, "tools/intel/ci"));
const runner = fs.readFileSync(path.join(root, "test/run.mjs"), "utf8");
const m = /\nconst SUITES = \[\n[\s\S]*?\n\];\n/.exec(runner);
check("the runner's SUITES list can be located for the sandbox", !!m);
fs.writeFileSync(path.join(box, "test/run.mjs"), runner.replace(m[0], `\nconst SUITES = ${JSON.stringify(SUITES.map(([n]) => [n, `synthetic ${n}`]))};\n`));
fs.writeFileSync(path.join(box, "test/manifest.json"), JSON.stringify({ default_timeout_s: 30, entries: SUITES.map(([id, t]) => ({ id, file: `test/${id}.mjs`, lane: "runner", timeout_s: t, budget_s: t })) }));
for (const [n] of SUITES) fs.copyFileSync(path.join(root, "test/fixtures/ci-intel/suites", `${n}.mjs`), path.join(box, "test", `${n}.mjs`));
const git = (...a) => spawnSync("git", a, { cwd: box, encoding: "utf8" });
git("init", "-q"); git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "fixture");
const localCommit = git("rev-parse", "HEAD").stdout.trim();

const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITHUB_|CI_INTEL_|RUN_SUMMARY_JSON$|DEFI_SUITE_ID$)/.test(k)));
const ACTIONS = {
  GITHUB_ACTIONS: "true", GITHUB_REPOSITORY: "example/ci-fixture", GITHUB_SHA: "0123456789abcdef0123456789abcdef01234567",
  GITHUB_REF: "refs/pull/7/merge", GITHUB_EVENT_NAME: "pull_request", GITHUB_RUN_ID: "424242", GITHUB_RUN_ATTEMPT: "2",
  GITHUB_JOB: "test", GITHUB_WORKFLOW: "Tests",
};
const run = (env) => spawnSync(process.execPath, ["test/run.mjs"], { cwd: box, env: { ...baseEnv, TEST_JOBS: "1", ...env }, encoding: "utf8", timeout: 120000 });   // one at a time: two logs are compared below
const normal = (s) => s.replace(/\d+(\.\d+)?\s*(ms|s)\b/g, "T").replace(/ci-intel-emit-[A-Za-z0-9]+/g, "BOX");

const off = run(ACTIONS);
const artifact = path.join(box, "out", "ci-intel.jsonl");
const artifactBefore = fs.existsSync(artifact);
const on = run({ ...ACTIONS, CI_INTEL_JSONL: artifact });

check("without CI_INTEL_JSONL the runner exits 1 (failing suites) and writes no artifact", off.status === 1 && !artifactBefore && !/^ci-intel:/m.test(off.stderr + off.stdout), { status: off.status, err: off.stderr.slice(-500) });
check("with CI_INTEL_JSONL the exit code is unchanged", on.status === off.status, { on: on.status, off: off.status });
check("stdout is identical with and without the adapter (times masked)", normal(on.stdout) === normal(off.stdout), { on: on.stdout.slice(-400), off: off.stdout.slice(-400) });
const extra = on.stderr.split("\n").filter((l) => !off.stderr.split("\n").includes(l) && l.trim());
check("stderr differs only by one ci-intel line", extra.length === 1 && /^ci-intel: wrote \d+ records to /.test(extra[0]), extra);
const text = fs.existsSync(artifact) ? fs.readFileSync(artifact, "utf8") : "";
const v = validateArtifact(text);
check("the artifact validates against the INT-007 schemas", v.ok, v.errors);
const recs = text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const kind = (k) => recs.filter((r) => r.schema === `ci-intel/${k}/1`);
const prv = kind("provenance")[0] || {};
check("provenance comes from the Actions environment: repository, commit, run, attempt, job, event, untrusted PR", prv.repository === "example/ci-fixture" && prv.commit === ACTIONS.GITHUB_SHA && prv.run_id === "424242" && prv.run_attempt === 2 && prv.job === "test" && prv.event === "pull_request" && prv.source_trust === "untrusted-pull-request" && prv.workflow === "Tests", prv);
check("producer is named and versioned", prv.producer?.name === PRODUCER.name && prv.producer?.version === PRODUCER.version);
check("one run, attempt and job record; job and attempt concluded failure with exit code 1", kind("run").length === 1 && kind("attempt")[0]?.conclusion === "failure" && kind("job")[0]?.exit_code === 1 && kind("attempt")[0]?.attempt === 2);
const T = Object.fromEntries(kind("test").map((t) => [t.suite, t]));
check("one test record per suite, in SUITES order", kind("test").map((t) => t.suite).join() === SUITES.map(([n]) => n).join(), kind("test").map((t) => t.suite));
check("s-pass: passed 3/3 with three assertions, the repeated name as occurrences 1 and 2", T["s-pass"]?.status === "passed" && T["s-pass"].checks_passed === 3 && T["s-pass"].checks_total === 3 && (() => {
  const as = kind("assertion").filter((a) => a.test === T["s-pass"].id);
  return as.length === 3 && as[0].name === "adds two numbers" && as[0].occurrence === 1 && as[1].occurrence === 2 && as[0].key !== as[1].key && as[2].name === "café crème ok" && as.every((a, i) => a.ordinal === i + 1 && a.outcome === "passed");
})(), T["s-pass"]);
const failsOf = (s) => kind("failure").filter((f) => f.test === T[s]?.id);
check("s-fail: failed 1/2, the failing check is an assertion failure without its detail", T["s-fail"]?.status === "failed" && T["s-fail"].checks_passed === 1 && T["s-fail"].exit_code === 1 && failsOf("s-fail").length === 1 && failsOf("s-fail")[0].kind === "assertion" && failsOf("s-fail")[0].message === "rejects an invalid input" && !text.includes('{\\"got\\":1}'), failsOf("s-fail"));
check("s-crash: failed with a crash failure record", T["s-crash"]?.status === "failed" && failsOf("s-crash").map((f) => f.kind).join() === "crash", failsOf("s-crash"));
check("s-incomplete: incomplete, never passed, with an incomplete failure record", T["s-incomplete"]?.status === "incomplete" && failsOf("s-incomplete").map((f) => f.kind).join() === "incomplete", T["s-incomplete"]);
check("s-timeout: failed with a timeout failure record", T["s-timeout"]?.status === "failed" && failsOf("s-timeout").map((f) => f.kind).join() === "timeout", failsOf("s-timeout"));
check("s-signal: failed with a signal failure record naming SIGKILL", T["s-signal"]?.status === "failed" && T["s-signal"].signal === "SIGKILL" && T["s-signal"].exit_code === null && failsOf("s-signal").map((f) => f.kind).join() === "signal", T["s-signal"]);
check("s-result: the suite-result line gives passed 2/2", T["s-result"]?.status === "passed" && T["s-result"].checks_total === 2);
check("test keys are the cross-run identities of repository, path and suite", kind("test").every((t) => t.key === testKey({ repository: "example/ci-fixture", source_path: `test/${t.suite}.mjs`, suite: t.suite })));
check("assertions carry a resolved source-line status (INT-009): the PASS-line literals are not check names, so not_found or ambiguous, never guessed", kind("assertion").every((a) => a.source_line === null && ["not_found", "ambiguous"].includes(a.source_line_status)), kind("assertion").map((a) => a.source_line_status));

// A re-run (attempt 3) keeps keys, changes ids.
const art2 = path.join(box, "out", "attempt3.jsonl");
run({ ...ACTIONS, GITHUB_RUN_ATTEMPT: "3", CI_INTEL_JSONL: art2 });
const r2 = fs.readFileSync(art2, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const k2 = r2.filter((r) => r.schema === "ci-intel/assertion/1");
check("a re-run attempt keeps every assertion key and gives new record ids", k2.length === kind("assertion").length && k2.every((a, i) => a.key === kind("assertion")[i].key && a.id !== kind("assertion")[i].id));

// A push to main is the trusted class; a local run is local.
const mainRun = run({ ...ACTIONS, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main", CI_INTEL_JSONL: path.join(box, "out", "main.jsonl") });
const mainPrv = JSON.parse(fs.readFileSync(path.join(box, "out", "main.jsonl"), "utf8").split("\n")[0]);
check("a push to the default branch is trusted-default-branch", mainRun.status === 1 && mainPrv.source_trust === "trusted-default-branch");
const local = run({ CI_INTEL_JSONL: path.join(box, "out", "local.jsonl") });
const localText = fs.readFileSync(path.join(box, "out", "local.jsonl"), "utf8");
const localPrv = JSON.parse(localText.split("\n")[0]);
check("a local run: commit from git, run id local-<hex>, event and trust local, valid", local.status === 1 && localPrv.commit === localCommit && /^local-[0-9a-f]{16}$/.test(localPrv.run_id) && localPrv.event === "local" && localPrv.source_trust === "local" && validateArtifact(localText).ok, localPrv);

// ---- adversarial: the adapter must never change the exit code
const unwritable = run({ ...ACTIONS, CI_INTEL_JSONL: path.join(box, "test", "s-pass.mjs", "x.jsonl") });
check("an unwritable artifact path: exit code unchanged, one 'not written' line", unwritable.status === off.status && /ci-intel: artifact not written \(write_failed/.test(unwritable.stderr), unwritable.stderr.slice(-300));
const badSha = run({ ...ACTIONS, GITHUB_SHA: "not-a-sha", CI_INTEL_JSONL: path.join(box, "out", "bad.jsonl") });
check("a provenance that does not validate: nothing written, exit code unchanged", badSha.status === off.status && !fs.existsSync(path.join(box, "out", "bad.jsonl")) && /ci-intel: artifact not written \(invalid_format:commit/.test(badSha.stderr), badSha.stderr.slice(-300));
check("no temporary file is left behind", !fs.readdirSync(path.join(box, "out")).some((f) => f.includes(".tmp-")));

// A runner whose suites all pass exits 0 with and without the adapter.
const passBox = path.join(box, "test", "run.mjs");
fs.writeFileSync(passBox, runner.replace(m[0], `\nconst SUITES = [["s-pass","p"],["s-result","r"]];\n`));
const okOff = run(ACTIONS), okOn = run({ ...ACTIONS, CI_INTEL_JSONL: path.join(box, "out", "ok.jsonl") });
const okRecs = fs.readFileSync(path.join(box, "out", "ok.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
check("all suites passing: exit 0 both ways; job success, exit code 0, no failure records", okOff.status === 0 && okOn.status === 0 && okRecs.find((r) => r.schema === "ci-intel/job/1").conclusion === "success" && okRecs.find((r) => r.schema === "ci-intel/job/1").exit_code === 0 && !okRecs.some((r) => r.schema === "ci-intel/failure/1"));

// ---- unit: builder and scanner
const prov = provenanceFromEnv({ ...ACTIONS }, { now: Date.parse("2026-12-19T00:00:00Z") });
const one = (r) => buildRecords({ results: [r], provenance: prov, startedAt: 0, finishedAt: 1000, exitCode: 1 });
const nl = one({ name: "x", code: 1, status: "failed", passed: 0, total: 1, ms: 1, assertions: [{ outcome: "failed", name: "line\nbreak\u0000and\u001bescape" }] });
const nlText = toJsonl(nl);
check("control characters in a check name cannot break the JSONL line", validateArtifact(nlText).ok && nlText.trim().split("\n").length === nl.length);
const lie = one({ name: "x", code: 0, status: "passed", passed: 2, total: 3, ms: 1, assertions: [] });
check("a 'passed' row whose counts do not reconcile is recorded as incomplete, not passed", lie.find((r) => r.schema === "ci-intel/test/1").status === "incomplete" && validateArtifact(toJsonl(lie)).ok);
const empty = one({ name: "x", code: 1, status: "failed", passed: null, total: null, ms: 1, firstFailure: "exited with code 1 before printing a check" });
check("a suite that failed before any check gets one exit_code failure", empty.filter((r) => r.schema === "ci-intel/failure/1").map((f) => f.kind).join() === "exit_code");
const missing = one({ name: "gone", code: 1, status: "failed", missing: true, reason: "suite file test/gone.mjs does not exist", passed: null, total: null });
check("a missing suite file is a failed test with duration 0", (() => { const t = missing.find((r) => r.schema === "ci-intel/test/1"); return t.status === "failed" && t.duration_ms === 0 && validateArtifact(toJsonl(missing)).ok; })());
const longMsg = one({ name: "x", code: 1, status: "failed", passed: 0, total: 1, ms: 1, reason: "r".repeat(5000), assertions: [] });
check("long reasons are clipped to the schema's 500 characters", longMsg.find((r) => r.schema === "ci-intel/test/1").reason.length === 500 && validateArtifact(toJsonl(longMsg)).ok);
check("writeArtifact refuses an invalid record set and writes nothing", (() => { const f = path.join(box, "out", "refused.jsonl"); const w = writeArtifact(f, [{ schema: "ci-intel/run/9" }]); return !w.written && !fs.existsSync(f); })());
check("emitFromRunner never throws, even with results it cannot use", (() => { try { const lines = []; const r = emitFromRunner({ file: path.join(box, "out", "z.jsonl"), results: null, startedAt: 0, exitCode: 1, env: ACTIONS, log: (s) => lines.push(s) }); return !r.written && /not written/.test(lines[0]); } catch { return false; } })());

const sc0 = createScanner(); sc0.feed("PASS  a\nFAIL  b  →  x\n1/2 passed\n"); const e0 = sc0.end();
check("the scanner without collectAssertions returns exactly the fields it returned before", !("assertions" in e0) && !("assertionsDropped" in e0) && e0.passed === 1 && e0.total === 2);
const sc1 = createScanner({ collectAssertions: true }); sc1.feed("PASS  a\nFAIL  b  →  {\"secret\":1}\n1/2 passed\n"); const e1 = sc1.end();
check("with collectAssertions it keeps names and outcomes in order, without FAIL detail", JSON.stringify(e1.assertions) === JSON.stringify([{ outcome: "passed", name: "a" }, { outcome: "failed", name: "b" }]) && e1.passed === e0.passed && e1.total === e0.total);
const sc2 = createScanner({ collectAssertions: true }); sc2.feed(Array.from({ length: ASSERTION_CAP + 5 }, (_, i) => `PASS  c${i}`).join("\n") + "\n"); const e2 = sc2.end();
check("names are capped per suite; the overflow is counted, not silently lost", e2.assertions.length === ASSERTION_CAP && e2.assertionsDropped === 5 && e2.lines.pass === ASSERTION_CAP + 5);

// ---- review findings: one identity per check, no detail, no absolute paths, bounded size
const styles = [
  ["PASS  [3] owner can read", "FAIL  [3] owner can read  → {\"status\":403,\"token\":\"abc\"}"],   // security-authz-identity
  ["PASS  [4] shared read", "FAIL  [4] shared read → {\"x\":1}"],                                         // security-authz-sharing, -control-plane
  ["PASS  usage settles once", "FAIL  usage settles once  {\"got\":1}"],                                  // pro-flows, pro-news, pro-usage
  ["PASS  default style", "FAIL  default style  →  {\"y\":2}"],                                          // the usual "  →  "
  ["PASS  undefined detail", "FAIL  undefined detail  undefined"],
  ["PASS  residual class held", "FAIL  residual class held  — {\"n\":3}"],                              // class-evidence-residual "  — "
];
for (const [p, f] of styles) {
  const a = createScanner({ collectAssertions: true }); a.feed(p + "\n"); const na = a.end().assertions[0].name;
  const b = createScanner({ collectAssertions: true }); b.feed(f + "\n"); const nb = b.end().assertions[0].name;
  check(`a check keeps its name (and so its key) when it fails: ${JSON.stringify(f.slice(6, 40))}`, na === nb && !/[{→]|undefined$/.test(nb), { na, nb });
}
check("a PASS name is kept whole, arrows included", checkName("cli: ready → 0") === "cli: ready → 0" && checkName("keeps 2  spaces 3") === "keeps 2  spaces 3");
for (const [f, want] of [["cli: ready → 0  →  {\"got\":1}", "cli: ready → 0"], ["[4] a → b → {\"x\":1}", "[4] a → b"], ["[3] a → b  → detail", "[3] a → b"], ["plain failure", "plain failure"], ["a → b", "a → b"], ["[7] a → b", "[7] a"]]) { // "[n] " suites always print a detail after the last arrow
  check(`a FAIL name with an arrow of its own keeps it: ${JSON.stringify(f.slice(0, 30))}`, checkName(f, { failed: true }) === want, checkName(f, { failed: true }));
}
{
  // tools/intel/ci/check-name.mjs is a copy (tools/intel may not import outside itself, INT-003).
  // emit.mjs and the runner's scanner must name a check the same way, or keys stop matching.
  const local = (await import("../tools/intel/ci/check-name.mjs")).checkName;
  const src = (f) => fs.readFileSync(path.join(root, f), "utf8").match(/export function checkName[\s\S]*?\n\}\n/)?.[0];
  const samples = ["cli: ready → 0  →  {\"got\":1}", "[4] a → b → {\"x\":1}", "[3] a → b  → detail", "plain failure", "a → b", "[7] a → b", "x  —  y", "n  42", "flag  true", "keeps 2  spaces 3", "  padded  ", "", 7];
  check("emit's checkName copy is the runner's, byte for byte", src("tools/intel/ci/check-name.mjs") && src("tools/intel/ci/check-name.mjs") === src("test/lib/run-summary.mjs"));
  check("emit's checkName copy gives the runner's names, passed and failed", samples.every((t) => local(t) === checkName(t) && local(t, { failed: true }) === checkName(t, { failed: true })));
  check("tools/intel/ci imports nothing outside tools/intel (INT-003 isolation)", fs.readdirSync(path.join(root, "tools/intel/ci")).filter((f) => f.endsWith(".mjs")).every((f) => !/from\s+["']\.\.\/\.\.\/\.\.\//.test(fs.readFileSync(path.join(root, "tools/intel/ci", f), "utf8"))));
}
const leakRecs = one({ name: "x", code: 1, status: "failed", passed: 0, total: 1, ms: 1, reason: "exit 0 but a FAIL line was printed: rejects  →  {\"token\":\"tok3nZZ\"}", assertions: [{ outcome: "failed", name: "rejects" }] });
check("a test reason never carries check detail", !toJsonl(leakRecs).includes("tok3nZZ"), leakRecs.find((r) => r.schema === "ci-intel/test/1").reason);
const paths = clip("crashed: Error: ENOENT open '/home/runner/work/repo/x.json' at file:///tmp/a/b.mjs:3; C:\\Users\\me\\a.js; ~/.npm/_logs/x.log; (/opt/node/lib/x.js)");
check("absolute paths in messages become <path>: POSIX, file: URL, Windows, home", !/home\/runner|\/tmp\/a|Users|\.npm|\/opt\/node/.test(paths) && (paths.match(/<path>/g) || []).length === 5, paths);
check("relative paths and ratios are kept", redactPaths("test/alpha.mjs failed 1/2") === "test/alpha.mjs failed 1/2");
check("URL paths are not filesystem paths and are kept", redactPaths("GET /api/v1/users returned 500") === "GET /api/v1/users returned 500" && redactPaths("see /docs/intel/x.md") === "see /docs/intel/x.md");
check("a failed check's message is its whole name, arrows included", clip("cli: ready → 0", { detail: false }) === "cli: ready → 0" && clip("x  →  {\"a\":1}") === "x");
const big = buildRecords({ results: [{ name: "x", code: 1, status: "failed", passed: 0, total: 10, ms: 1, assertions: Array.from({ length: 10 }, (_, i) => ({ outcome: i % 2 ? "failed" : "passed", name: `c${i}` })) }], provenance: prov, startedAt: 0, finishedAt: 1, exitCode: 1, assertionBudget: 4 });
// Budget 4: c0 passed (1), c1 failed (assertion + failure: 2), c2 passed (1);
// c3 would need 2, so it and every later check are dropped.
const kept = big.filter((r) => r.schema === "ci-intel/assertion/1" || (r.schema === "ci-intel/failure/1" && r.assertion));
check("the record budget counts failure records too, stops at the first check that does not fit, and the artifact still validates",
  big.filter((r) => r.schema === "ci-intel/assertion/1").map((r) => r.name).join() === "c0,c1,c2" && kept.length === 4 && big.dropped === 7 && validateArtifact(toJsonl(big)).ok, { names: big.filter((r) => r.schema === "ci-intel/assertion/1").map((r) => r.name), dropped: big.dropped });
check("the default budget leaves room under the schema's record limit", ASSERTION_BUDGET <= LIMITS.records - 10000);

// ---- workflow: the artifact is uploaded without changing the gate
const wf = fs.readFileSync(path.join(root, ".github/workflows/tests.yml"), "utf8");
const step = /- name: Run test suites\n[\s\S]*?run: npm test\n/.exec(wf)?.[0] || "";
check("tests.yml: the gating step still runs npm test and now sets CI_INTEL_JSONL under runner.temp", /run: npm test/.test(step) && /CI_INTEL_JSONL: \$\{\{ runner\.temp \}\}\/ci-intel\.jsonl/.test(step), step);
const up = /- name: Upload CI intelligence records[\s\S]*?(?=\n      - |\n  [a-z]|$)/.exec(wf)?.[0] || "";
check("tests.yml: the upload step runs always, cannot fail the job, uses a pinned upload-artifact and a short retention",
  /if: \$\{\{ always\(\) && steps\.install\.outcome == 'success' \}\}/.test(up) && /continue-on-error: true/.test(up) && /actions\/upload-artifact@[0-9a-f]{40} # v\d+\.\d+\.\d+/.test(up) && /if-no-files-found: ignore/.test(up) && /retention-days: \d+/.test(up), up);

fs.rmSync(box, { recursive: true, force: true });
suiteResult(passed, failed);
