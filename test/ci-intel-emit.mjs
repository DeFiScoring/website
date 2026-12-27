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
import { buildRecords, provenanceFromEnv, writeArtifact, emitFromRunner, plainNames, toJsonl, PRODUCER, clip, redactPaths, ASSERTION_BUDGET, BYTE_BUDGET, fitBytes } from "../tools/intel/ci/emit.mjs";
import { compareRecords } from "../tools/intel/ci/compare.mjs";
import UPLOAD from "../tools/intel/contracts/collector-upload.v1.json" with { type: "json" };
import { safeNames, withheldBy, dropCutTail, cutToFit } from "../tools/intel/ci/safe-text.mjs";
import { DETECTORS, classifyRecord } from "../tools/intel/lib/redaction.js";
import { toEnvelope, CI_ALLOW } from "../tools/intel/lib/ci-envelope.js";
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
fs.symlinkSync(path.join(root, "tools/intel/lib"), path.join(box, "tools/intel/lib"));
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
{
  const suite = (name, n, failed = false) => ({ name, code: failed ? 1 : 0, status: failed ? "failed" : "passed", passed: failed ? n - 1 : n, total: n, ms: 1, assertions: Array.from({ length: n }, (_, i) => ({ outcome: failed && i === 0 ? "failed" : "passed", name: `${name} check ${i}` })) });
  const recs = buildRecords({ results: [suite("small", 5), suite("big", 60), suite("mid", 30), suite("red", 80, true)], provenance: prov, startedAt: 0, finishedAt: 1, exitCode: 1 });
  const bytes = Buffer.byteLength(toJsonl(recs)), of = (f, name) => { const t = f.records.find((r) => r.suite === name); return f.records.filter((r) => r.test === t.id && r.schema === "ci-intel/assertion/1").length; };
  const all = fitBytes(recs, bytes), one = fitBytes(recs, bytes - 1), min = fitBytes(recs, 1);
  check("size: records that fit are untouched, to the byte", all.records === recs && all.fits && all.checks === 0);
  check("size: one byte too many leaves out the largest passed suite, whole", one.fits && one.suites === 1 && one.checks === 60 && of(one, "big") === 0 && of(one, "mid") === 30 && Buffer.byteLength(toJsonl(one.records)) <= bytes, one.checks);
  check("size: a suite that failed keeps every record, and every suite keeps its counts", !min.fits && of(min, "red") === 80 && min.records.some((r) => r.schema === "ci-intel/failure/1") && min.records.filter((r) => r.schema === "ci-intel/test/1").map((r) => r.checks_total).join() === "5,60,30,80");
  check("size: what is left is a valid artifact", validateArtifact(toJsonl(one.records)).ok && validateArtifact(toJsonl(min.records)).ok);
  const diff = compareRecords(recs, one.records).assertions;
  check("size: a comparison says so, and calls nothing removed", diff.removed === 0 && diff.not_compared.join() === "big", diff);
  check("size: a suite without check records in both runs is not reported", compareRecords(one.records, one.records).assertions.not_compared.length === 0);
  const said = [], file = path.join(os.tmpdir(), `ci-intel-size-${process.pid}.jsonl`);
  emitFromRunner({ file, results: [suite("big", 60)], startedAt: 0, finishedAt: 1, exitCode: 0, byteBudget: 5000, log: (l) => said.push(l) });
  check("size: the runner's line says how much was left out", /60 passed check\(s\) of the 1 largest suite\(s\) left out/.test(said[0]) && fs.statSync(file).size <= 5000, said); fs.rmSync(file, { force: true });
  check("size: the budget is below what the collector takes", BYTE_BUDGET < UPLOAD.ingest.max_artifact_bytes);
}
check("the default budget leaves room under the schema's record limit", ASSERTION_BUDGET <= LIMITS.records - 10000);

// ---- names that look like credentials or customer data never leave the runner (#1083)
{
  // Synthetic canaries, put together here so that no file holds one.
  const X = "Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4zAb3dEf6h", J = (...p) => p.join("");
  const CANARIES = {
    private_key: J("-----BEGIN ", "PRIVATE KEY----- ", X), github_token: J("gh", "p_", X), aws_access_key_id: J("AK", "IA", "ABCDEFGH12345678"),
    gitlab_token: J("gl", "pat-", X.slice(0, 20)), slack_token: J("xo", "xb-", "1234567890-abcdef"), stripe_key: J("sk", "_live_", X.slice(0, 24)), google_api_key: J("AI", "za", X.slice(0, 35)),
    npm_token: J("np", "m_", X.slice(0, 36)), jwt: J("ey", "JhbGciOiJI", ".", "eyJzdWIiOiIx", ".", "c2lnbmF0dXJl"), url_credentials: J("https://user", ":", "hunter22", "@", "host.invalid/x"),
    authorization_header: J("Authorization: ", "Bearer ", X), secret_assignment: J("pass", "word: ", "correct-horse"), email: J("someone", "@", "customer-mail.com"),
    ipv4_public: J("8.8", ".8.8"), high_entropy: X,
  };
  const needed = [...DETECTORS.filter((d) => d.class !== "ci-internal").map((d) => d.id), "high_entropy"];
  check("#1083 there is a canary for every detector that holds or refuses a record", needed.every((id) => CANARIES[id]), needed.filter((id) => !CANARIES[id]));
  const ingest = (recs) => recs.map((r) => classifyRecord(toEnvelope(r), { allow: CI_ALLOW }).disposition);
  const suite = (names, outcome = "failed", reason) => one({ name: "x", code: 1, status: "failed", passed: 0, total: names.length, ms: 1, reason: reason ?? names[0], assertions: names.map((name) => ({ outcome, name })) });
  for (const [id, secret] of Object.entries(CANARIES)) {
    const name = `refuses ${secret} zzresidue`, recs = suite([name]), text = toJsonl(recs);
    const asr = recs.find((r) => r.schema === "ci-intel/assertion/1");
    // Control: without the change the same name is held or refused at ingestion.
    const raw = classifyRecord({ ...toEnvelope(asr), name }, { allow: CI_ALLOW }).disposition;
    check(`#1083 ${id}: no part of the name is in the name, message or reason; the record says so, validates and is accepted`,
      ["quarantine", "refuse"].includes(raw) && !text.includes(secret) && !text.includes("zzresidue") && asr.name === `(name withheld: ${withheldBy(name)}, 1 of 1)` && recs.withheld === 1
        && asr.outcome === "failed" && validateArtifact(text).ok && ingest(recs).every((d) => d === "accept"), { raw, asr, ingest: ingest(recs) });
  }
  const spaced = J("pass", "word: ", '"first-part second-part"');
  check("#1083 the part of a secret that a detector does not match is withheld too", !/first-part|second-part/.test(toJsonl(suite([spaced]))));
  check("#1083 a crash reason that holds a token is withheld, with no failing check to name", !toJsonl(suite([], "failed", `crashed: Error: ${CANARIES.github_token}`)).includes(X.slice(0, 8)));
  // Nothing in the record depends on the secret: two secrets in one place give the same bytes.
  check("#1083 no digest or length of the text is kept: two different secrets give identical records", toJsonl(suite([`a ${CANARIES.github_token}`])) === toJsonl(suite([J("other text gh", "p_", [...X].reverse().join(""))])));
  // A text cut by the runner before the scan.
  const partial = J("gh", "p_", X.slice(0, 12));
  const cutName = "n ".repeat(500).slice(0, 1000 - partial.length) + partial, cutReason = "r ".repeat(100).slice(0, 200 - partial.length) + partial;
  check("#1083 control: half a token is not recognised by the detectors", withheldBy(cutName) === null && withheldBy(cutReason) === null);
  check("#1083 half a token at the runner's cut is dropped, from a name and from a reason", cutName.length === 1000 && cutReason.length === 200 && !toJsonl(suite([cutName], "passed", cutReason)).includes(partial));
  check("#1083 a cut value after ':' is dropped, an uncut text and a cut plain word are kept", !dropCutTail("x ".repeat(95) + "pass: abcd", 200).includes("abcd") && dropCutTail(partial, 200) === partial && dropCutTail("word ".repeat(40) + "end", 200).endsWith("end"));
  // Ordinary names keep their text, addresses included (ingestion redacts those).
  const plain = ["adds two numbers", "cli: ready → 0", "GET /api/v1/users returns 200", `commit ${"0123456789abcdef".repeat(4).slice(0, 40)}`, "0x" + "11".repeat(20), "mail to a@example.com", "127.0.0.1 is local", "token_count is 3"];
  check("#1083 ordinary names are kept exactly", JSON.stringify(safeNames(plain)) === JSON.stringify(plain), safeNames(plain));
  // Identity: a withheld history is cut when the set changes, never joined to another check's.
  const S = [CANARIES.secret_assignment, CANARIES.jwt, "plain"];
  const keys = (names) => suite(names, "passed").filter((r) => r.schema === "ci-intel/assertion/1").map((r) => r.key);
  const three = keys(S), four = keys([CANARIES.npm_token, ...S]);
  check("#1083 withheld checks have distinct keys that repeat between runs", new Set(three).size === 3 && three.join() === keys(S).join());
  check("#1083 when a withheld check is added every withheld key changes and the plain one stays", three.slice(0, 2).every((k) => !four.includes(k)) && four.includes(three[2]));
  // The record still leads a reviewer to the source line, in the public file.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ci-intel-src-")); fs.mkdirSync(path.join(dir, "test"));
  fs.writeFileSync(path.join(dir, "test/x.mjs"), `// one\ncheck(${JSON.stringify(CANARIES.secret_assignment)}, true);\n`);
  const at = buildRecords({ results: [{ name: "x", code: 0, status: "passed", passed: 1, total: 1, ms: 1, assertions: [{ outcome: "passed", name: CANARIES.secret_assignment }] }], provenance: prov, startedAt: 0, finishedAt: 1, exitCode: 0, root: dir }).find((r) => r.schema === "ci-intel/assertion/1");
  fs.rmSync(dir, { recursive: true, force: true });
  check("#1083 a withheld name keeps its source line and outcome", at.source_line === 2 && at.source_line_status === "found" && at.outcome === "passed" && /withheld/.test(at.name), at);
  // The real runner: the console is untouched, the file is clean, one line counts it.
  fs.writeFileSync(path.join(box, "test/s-pass.mjs"), `console.log("PASS  adds"); console.log("PASS  " + ${JSON.stringify(Object.values(CANARIES).slice(0, 3))}.join(" zz ")); console.log("2/2 passed");`);
  const file = path.join(box, "out", "withheld.jsonl"), real = run({ ...ACTIONS, CI_INTEL_JSONL: file }), body = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  check("#1083 the real runner prints the check as before and writes a file without it, saying how many were withheld",
    real.status === 0 && real.stdout.includes(CANARIES.github_token) && validateArtifact(body).ok && !body.includes(X.slice(0, 8)) && /^ci-intel: wrote \d+ records to .* \(1 check name\(s\) withheld\)$/m.test(real.stderr),
    { status: real.status, printed: real.stdout.includes(CANARIES.github_token), valid: validateArtifact(body).errors, clean: !body.includes(X.slice(0, 8)), err: real.stderr.slice(-300) });
  // Defence in depth: ingestion does not rely on this. No waiver covers a name, a message or a reason.
  check("#1083 ingestion has no waiver for names, messages or reasons", !CI_ALLOW.some((r) => ["name", "message", "reason"].includes(r.path)));
}

// ---- text that does not fit, counts that contradict, paths in names, directories that cannot be made
{
  const at = (name, o = {}) => buildRecords({ results: [{ name: "x", code: 0, status: "passed", passed: 1, total: 1, ms: 1, assertions: [{ name, outcome: "passed" }], ...o }], provenance: provenanceFromEnv(ACTIONS, { cwd: box }), startedAt: 0, finishedAt: 1, exitCode: 0, root: box });
  const cut = "word ".repeat(199) + "end A", names = (recs) => recs.filter((r) => r.schema === "ci-intel/assertion/1").map((r) => r.name);
  check("a cut name stays within the schema's 1000 characters", cut.length === 1000 && dropCutTail(cut, 1000).length <= 1000 && dropCutTail(cut, 1000).endsWith(" (cut)") && validateArtifact(toJsonl(at(cut))).ok, validateArtifact(toJsonl(at(cut))).errors);
  check("cutToFit never leaves half a word", cutToFit("one two three", 11, " (x)") === "one two (x)");
  const over = at("a", { passed: 3, total: 2 }), t = over.find((r) => r.schema === "ci-intel/test/1");
  check("counts that contradict each other are left out, and the artifact stays valid", t.checks_passed === null && t.checks_total === null && t.status !== "passed" && validateArtifact(toJsonl(over)).ok, t);
  const [one, two, plain] = plainNames(["reads /home/someone/a.txt", "reads /home/another/a.txt", "GET /api/v1/users"]);
  check("absolute paths leave check names, and two such names stay apart", !/someone|another/.test(one + two) && one !== two && plain === "GET /api/v1/users", [one, two, plain]);
  check("a check name in a record has no control character and no absolute path", names(at("a\u0007b\tc /home/someone/x")).every((n) => !/[\u0000-\u001f]|someone/.test(n)), names(at("a\u0007b\tc /home/someone/x")));
  // The module and the environment are arguments, never part of the code that runs.
  const stuck = spawnSync(process.execPath, ["-e", `const [module, env] = process.argv.slice(1);
    import(module).then((m) => console.log(m.emitFromRunner({ file: "/proc/nope/deep/x.jsonl", results: [], startedAt: 0, exitCode: 0, env: JSON.parse(env), log: () => {} }).errors?.[0]?.code ?? "?"))`,
    new URL("../tools/intel/ci/emit.mjs", import.meta.url).href, JSON.stringify(ACTIONS)], { encoding: "utf8", timeout: 10000 });
  check("a directory that cannot be made is a refusal, not a hang", stuck.status === 0 && /^E|write/.test(stuck.stdout.trim()), stuck);
}

// ---- workflow: the artifact is uploaded without changing the gate
const wf = fs.readFileSync(path.join(root, ".github/workflows/tests.yml"), "utf8");
const step = /- name: Run test suites\n[\s\S]*?run: npm test\n/.exec(wf)?.[0] || "";
check("tests.yml: the gating step still runs npm test and now sets CI_INTEL_JSONL under runner.temp", /run: npm test/.test(step) && /CI_INTEL_JSONL: \$\{\{ runner\.temp \}\}\/ci-intel\.jsonl/.test(step), step);
const up = /- name: Upload CI intelligence records[\s\S]*?(?=\n      - |\n  [a-z]|$)/.exec(wf)?.[0] || "";
check("tests.yml: the upload step runs always, cannot fail the job, uses a pinned upload-artifact and a short retention",
  /if: \$\{\{ always\(\) && steps\.install\.outcome == 'success' \}\}/.test(up) && /continue-on-error: true/.test(up) && /actions\/upload-artifact@[0-9a-f]{40} # v\d+\.\d+\.\d+/.test(up) && /if-no-files-found: ignore/.test(up) && /retention-days: \d+/.test(up), up);

fs.rmSync(box, { recursive: true, force: true });
suiteResult(passed, failed);
