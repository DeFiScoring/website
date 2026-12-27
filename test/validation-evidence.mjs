// Validation evidence (#571): the record, the verifier's refusals and the
// workflow wiring that makes the Worker and Pages builds check it. Offline.
// Standalone: node test/validation-evidence.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { SCHEMA, buildEvidence, canonical, digestOf, sha256, verifyEvidence, browserScripts, mergeShards } from "../scripts/validation-evidence.mjs";
import { summaryRecord } from "./lib/run-summary.mjs";
import { stepRuns } from "./lib/workflow-step.mjs";
import { runnerSuites } from "../scripts/test-manifest.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts/validation-evidence.mjs");
let passed = 0, failed = 0;
function check(name, ok, detail) {
  if (ok) { passed++; console.log("PASS  " + name); }
  else { failed++; console.log("FAIL  " + name + (detail === undefined ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600))); }
}
const codes = (ps) => ps.map((p) => p.code).sort();
const clone = (o) => JSON.parse(JSON.stringify(o));
const SHA = "a".repeat(40), OTHER = "b".repeat(40), LOCK = sha256("lockfile"), LOCK2 = sha256("another lockfile");
const SUITES = ["flow", "dryrun-unit", "site-build"];
const BROWSER = ["test/onboarding-a11y.cjs", "test/states-a11y.cjs", "rehearsal:test/onboarding-a11y.cjs"];

// ── run-summary totals ───────────────────────────────────────────────────────
const rows = [
  { name: "flow", code: 0, passed: 18, total: 18, lines: { pass: 18, fail: 0 }, final: { source: "count", passed: 18, failed: 0, total: 18 } },
  { name: "dryrun-unit", code: 0, passed: 5, total: 5, lines: { pass: 5, fail: 0 }, final: { source: "count", passed: 5, failed: 0, total: 5 } },
  { name: "site-build", code: 0, passed: 40, total: 40, lines: { pass: 40, fail: 0 }, final: { source: "count", passed: 40, failed: 0, total: 40 } },
];
const SUMMARY = summaryRecord(rows);
check("run summary: totals and per-suite rows", SUMMARY.suites === 3 && SUMMARY.suites_passed === 3 && SUMMARY.checks_passed === 63 && SUMMARY.checks_total === 63 &&
  SUMMARY.failed_suites.length === 0 && SUMMARY.rows.map((r) => r.name).join() === SUITES.join(), SUMMARY);
const badRows = clone(rows); badRows[1] = { name: "dryrun-unit", code: 1, passed: 4, total: 5, firstFailure: "x" };
badRows[2] = { name: "site-build", code: 0, passed: null, total: null, lines: { pass: 0, fail: 0 }, final: null, outputLines: 0 };
const BAD_SUMMARY = summaryRecord(badRows);
check("run summary: a failed and an incomplete suite are named", BAD_SUMMARY.failed_suites.join() === "dryrun-unit" && BAD_SUMMARY.incomplete_suites.join() === "site-build", BAD_SUMMARY);

// ── Record ───────────────────────────────────────────────────────────────────
const base = (o = {}) => buildEvidence({
  commit: SHA, lockSha256: LOCK,
  runtime: { node: "v22.23.5", platform: "linux", arch: "x64", runner_os: "Linux", runner_arch: "X64", image_os: "ubuntu24", image_version: "20261210.1" },
  run: { repository: "o/r", workflow: "Deploy to Cloudflare", job: "test", event: "push", event_sha: SHA, head_sha: null, base_sha: null, run_id: "900", run_attempt: "2" },
  summary: SUMMARY,
  prerequisites: { install: "success", suite: "success", toolchain: "success" },
  browser: BROWSER.map((id) => ({ id, result: "success" })),
  createdAt: "2026-12-15T10:00:00Z", ...o,
});
const EV = base();
const EXPECT = { sha: SHA, lockSha256: LOCK, digest: EV.digest, runId: "900", attempt: "2", suites: SUITES, requirePrereq: ["install", "suite", "toolchain"], requireBrowser: BROWSER };
check("record: schema, full SHA, lockfile digest, runtime identity, run and attempt, assertion totals",
  EV.schema === SCHEMA && /^[0-9a-f]{40}$/.test(EV.commit) && EV.lockfile.sha256 === LOCK && EV.runtime.node && EV.runtime.image_os &&
  EV.run.run_id === "900" && EV.run.run_attempt === "2" && EV.assertions.checks_total === 63 && EV.assertions.suite_names.length === 3, EV);
check("record: the digest is sha256 of the canonical body, independent of key order",
  EV.digest === digestOf(EV) && digestOf(Object.fromEntries(Object.entries(EV).reverse())) === EV.digest && canonical({ b: 1, a: [2, { d: 1, c: 2 }] }) === '{"a":[2,{"c":2,"d":1}],"b":1}');

// ── Verifier ─────────────────────────────────────────────────────────────────
const v = (ev, ex = {}) => codes(verifyEvidence(ev, { ...EXPECT, ...ex }));
check("verify: complete evidence for this commit, lockfile, run and attempt is accepted", v(EV).length === 0, verifyEvidence(EV, EXPECT));

// Negative: a browser script missing, named.
{
  const ev = base({ browser: BROWSER.slice(0, 2).map((id) => ({ id, result: "success" })) });
  const ps = verifyEvidence(ev, { ...EXPECT, digest: ev.digest });
  check("verify: evidence missing one browser script is refused and the script is named",
    codes(ps).join() === "browser-missing" && ps[0].detail === "rehearsal:test/onboarding-a11y.cjs", ps);
  const fail = base({ browser: BROWSER.map((id, i) => ({ id, result: i === 1 ? "failure" : "success" })) });
  check("verify: a browser script that did not pass is refused, named", v(fail, { digest: fail.digest }).join() === "browser-not-success", verifyEvidence(fail, { ...EXPECT, digest: fail.digest }));
  const unk = base({ browser: BROWSER.map((id, i) => ({ id, result: i === 0 ? "unknown" : "success" })) });
  check("verify: a browser result that could not be inferred (continue-on-error) is refused", v(unk, { digest: unk.digest }).join() === "browser-not-success");
}
// Negative: a prerequisite failed, was cancelled or was skipped.
for (const result of ["failure", "cancelled", "skipped"]) {
  const ev = base({ prerequisites: { install: "success", suite: result, toolchain: "success" } });
  const ps = verifyEvidence(ev, { ...EXPECT, digest: ev.digest });
  check(`verify: evidence in which a prerequisite was ${result} is refused`, codes(ps).join() === "prerequisite-not-success" && ps[0].detail.name === "suite" && ps[0].detail.result === result, ps);
}
{
  const ev = base({ prerequisites: { install: "success", suite: "success" } });
  check("verify: a required prerequisite absent from the record is refused", v(ev, { digest: ev.digest }).join() === "prerequisite-not-success");
}
// Negative: a different SHA, an older attempt, a different lockfile.
check("verify: evidence for a different SHA is refused", v(EV, { sha: OTHER }).join() === "sha-mismatch");
check("verify: evidence from an older attempt is refused", v(EV, { attempt: "3" }).join() === "attempt-older");
check("verify: evidence from a newer attempt than the accepted test job is refused", v(EV, { attempt: "1" }).join() === "attempt-newer");
check("verify: evidence for a different lockfile hash is refused", v(EV, { lockSha256: LOCK2 }).join() === "lockfile-mismatch");
check("verify: evidence from another run is refused", v(EV, { runId: "901" }).join() === "run-mismatch");
check("verify: an abbreviated expected SHA is refused (full SHA only)", v(EV, { sha: SHA.slice(0, 12) }).join() === "sha-not-full");
{
  const ev = base({ commit: SHA.slice(0, 7) });
  check("verify: a record naming an abbreviated SHA is refused", v(ev, { digest: ev.digest }).includes("sha-not-full"));
}
// Immutability: a record changed after it was written, or not the one the job recorded.
{
  const t = clone(EV); t.assertions.checks_passed = 63; t.commit = OTHER;
  check("verify: a record edited after writing (digest no longer matches) is refused", v(t, { sha: OTHER }).includes("digest-mismatch"));
  const t2 = clone(EV); t2.prerequisites.suite = "failure"; t2.digest = digestOf(t2);
  check("verify: a re-digested record that is not the one the job output names is refused", v(t2).includes("digest-not-expected"));
}
// Assertions.
{
  const f = base({ summary: BAD_SUMMARY });
  check("verify: failed and incomplete suites are refused", (() => { const c = v(f, { digest: f.digest }); return c.includes("assertions-failed") && c.includes("assertions-incomplete"); })(), v(f, { digest: f.digest }));
  const z = base({ summary: { ...SUMMARY, checks_passed: 0, checks_total: 0 } });
  check("verify: zero checks is refused", v(z, { digest: z.digest }).includes("assertions-zero"));
  const short = base({ summary: summaryRecord(rows.slice(0, 2)) });
  const ps = verifyEvidence(short, { ...EXPECT, digest: short.digest });
  check("verify: a run missing a runner suite is refused, naming it", codes(ps).join() === "suites-mismatch" && ps[0].detail.missing.join() === "site-build", ps);
  const none = base({ summary: null });
  check("verify: evidence without assertion totals is refused", v(none, { digest: none.digest }).join() === "assertions-missing");
}
check("verify: not a record at all", codes(verifyEvidence(null, EXPECT)).join() === "bad-schema");
check("verify: another schema is refused", v({ ...EV, schema: "x/1", digest: digestOf({ ...EV, schema: "x/1" }) }, { digest: undefined }).includes("bad-schema"));

// ── Browser lists from the workflows ─────────────────────────────────────────
const wf = (f) => load(fs.readFileSync(path.join(ROOT, ".github/workflows", f), "utf8"));
const TESTS = wf("tests.yml"), DEPLOY = wf("deploy.yml"), PAGES = wf("pages.yml");
const SHARDS = ["browser-1", "browser-2", "browser-3"];
const prList = browserScripts(TESTS, SHARDS);
check("browser list: the browser jobs' scripts are read from tests.yml (67 or more)", prList.length >= 67 && ["test/onboarding-a11y.cjs", "rehearsal:test/onboarding-a11y.cjs", "test/pro-shell.cjs", "rehearsal:test/portfolios-browser.mjs", "test/acceptance/account-pages.mjs"].every((id) => prList.some((b) => b.id === id)), prList.map((b) => b.id));
check("browser list: no step in a browser job has continue-on-error", SHARDS.every((j) => TESTS.jobs[j].steps.every((st) => st["continue-on-error"] === undefined) && TESTS.jobs[j]["continue-on-error"] === undefined));
check("browser list: every script runs in exactly one job", new Set(prList.map((b) => b.id)).size === prList.length, prList.map((b) => b.id).filter((x, i, a) => a.indexOf(x) !== i));
{
  // A step with a condition is not in the evidence, so only these may have one.
  const cond = (t) => SHARDS.flatMap((j) => t.jobs[j].steps).filter((st) => st.if !== undefined && /node (test|scripts)\//.test(st.run || "")).map((st) => st.run.match(/node ((?:test|scripts)\/[\w./-]+)/g).join());
  const want = ["node scripts/validation-evidence.mjs", "node scripts/validation-evidence.mjs", "node scripts/validation-evidence.mjs",
    "node test/intel-financial-invariants.mjs", "node test/intel-regression-fixtures.mjs", "node test/intel-repair-replay.mjs", "node test/intel-stress-benchmarks.mjs"].join();
  check("browser list: only the four Intel replays, which test no page, may be left out of a deploy", cond(TESTS).sort().join() === want, cond(TESTS));
  const t = structuredClone(TESTS); t.jobs["browser-2"].steps.find((st) => /perf-baseline/.test(st.run || "")).if = "inputs.scope != 'site'";
  check("browser list: a page check given a condition is noticed", cond(t).sort().join() !== want);
}
{
  const fake = { jobs: { j: { steps: [{ run: "node test/a-a11y.cjs" }, { run: "node test/b-a11y.cjs", "continue-on-error": true }, { run: "npm ci" }, { run: 'SITE_DIR="$X" node test/a-a11y.cjs' },
    { run: 'FLAG_SITE="$X/y" node test/c.cjs --views v.json' }, { run: "node test/skipped.mjs", if: "false" }, { run: "printf x\nSITE_DIR=_site node test/d.mjs" }] }, k: { steps: [{ run: "node test/e.mjs" }] } } };
  const got = browserScripts(fake, "j,k");
  check("browser list: rehearsal runs count separately, any prefix and argument is read, a conditional step is left out, continue-on-error is flagged",
    got.map((b) => b.id).join() === "test/a-a11y.cjs,test/b-a11y.cjs,rehearsal:test/a-a11y.cjs,test/c.cjs --views v.json,test/d.mjs,test/e.mjs" && got[1].continue_on_error === true && got[5].job === "k", got);
  let threw = false; try { browserScripts(fake, "j,gone"); } catch { threw = true; }
  check("browser list: a job that does not exist is an error, not an empty list", threw);
}
// ── One record out of the browser jobs' records (#1729) ──────────────────────
{
  const SITE = "sha256:" + "5".repeat(64);
  const scripts = [{ id: "test/a.cjs", job: "b1" }, { id: "test/b.cjs", job: "b1" }, { id: "test/c.cjs", job: "b2" }];
  const rec = (job, o = {}) => base({ summary: null, prerequisites: { job: "success" }, site: { artifact_digest: SITE }, run: { ...EV.run, job, run_attempt: "1" }, browser: scripts.filter((x) => x.job === job).map((x) => ({ id: x.id, result: "success" })), ...o });
  const expect = { sha: SHA, lockSha256: LOCK, runId: "900", maxAttempt: "2", siteDigest: SITE };
  const go = (b1, b2, ex = {}) => mergeShards({ shards: [["b1", b1], ["b2", b2]].map(([job, evidence]) => ({ job, digest: evidence?.digest, evidence })), scripts, expect: { ...expect, ...ex } });
  const good = go(rec("b1"), rec("b2", { run: { ...EV.run, job: "b2", run_attempt: "2" } }));
  check("merge: two complete records become one list; a job from an earlier attempt of the run counts", good.problems.length === 0 && good.browser.map((b) => `${b.job}:${b.id}`).join() === "b1:test/a.cjs,b1:test/b.cjs,b2:test/c.cjs" && good.prerequisites.b1 === "success" && good.shards.map((x) => x.attempt).join() === "1,2", good);
  const full = base({ summary: null, prerequisites: good.prerequisites, browser: good.browser, shards: good.shards, site: { artifact_digest: SITE } });
  check("merge: the merged record passes the deploy's check, and fails it when one job's scripts are gone",
    verifyEvidence(full, { sha: SHA, lockSha256: LOCK, digest: full.digest, requirePrereq: ["b1", "b2"], requireBrowser: scripts.map((x) => x.id) }).length === 0 &&
    codes(verifyEvidence(base({ prerequisites: { b1: "success" }, browser: good.browser.slice(0, 2) }), { sha: SHA, lockSha256: LOCK, requirePrereq: ["b1", "b2"], requireBrowser: scripts.map((x) => x.id) })).join() === "browser-missing,prerequisite-not-success");
  const cases = {
    "a job without a record": [go(rec("b1"), null), "shard-missing"],
    "a script the workflow lists and the job did not run": [go(rec("b1", { browser: [{ id: "test/a.cjs", result: "success" }] }), rec("b2")), "browser-missing"],
    "a failed job": [go(rec("b1"), rec("b2", { prerequisites: { job: "failure" } })), "prerequisite-not-success"],
    "a failed script": [go(rec("b1"), rec("b2", { browser: [{ id: "test/c.cjs", result: "failure" }] })), "browser-not-success"],
    "another commit": [go(rec("b1"), rec("b2", { commit: OTHER })), "sha-mismatch"],
    "another lockfile": [go(rec("b1"), rec("b2", { lockSha256: LOCK2 })), "lockfile-mismatch"],
    "another run": [go(rec("b1"), rec("b2", { run: { ...EV.run, job: "b2", run_id: "901", run_attempt: "1" } })), "run-mismatch"],
    "a later attempt than the merging job": [go(rec("b1"), rec("b2", { run: { ...EV.run, job: "b2", run_attempt: "3" } })), "attempt-newer"],
    "another built site": [go(rec("b1"), rec("b2", { site: { artifact_digest: "sha256:" + "6".repeat(64) } })), "site-mismatch"],
    "no built site named": [go(rec("b1"), rec("b2", { site: null })), "site-mismatch"],
    "a lost site digest": [go(rec("b1"), rec("b2"), { siteDigest: "" }), "site-mismatch"],
    "the record of another job": [go(rec("b1"), rec("b1")), "shard-unknown"],
    "a script that ran in two jobs": [go(rec("b1"), rec("b2", { browser: [{ id: "test/c.cjs", result: "success" }, { id: "test/a.cjs", result: "success" }] })), "script-twice"],
    "a changed record": [go(rec("b1"), { ...rec("b2"), commit: SHA, prerequisites: { job: "success", x: "success" } }), "digest-mismatch"],
    "a job the workflow does not have": [mergeShards({ shards: [{ job: "b9", digest: "x", evidence: rec("b9") }], scripts, expect }), "shard-unknown"],
    "no job at all": [mergeShards({ shards: [], scripts, expect }), "shard-missing"],
  };
  for (const [name, [m, code]] of Object.entries(cases)) check(`merge: ${name} is refused (${code})`, m.problems.some((q) => q.code === code), m.problems);
}
// The deploy runs the pull-request browser jobs itself, and `build` refuses to
// start without their evidence. Each edit below must be noticed.
{
  const RUN = { "github.event_name": "push", "inputs.scope": "site", "needs.scope.result": "skipped", "needs.scope.outputs.browser": "" };
  const lookup = (k) => RUN[k];
  // A browser job tests the uploaded site, by id and with its digest checked, and builds no _site/ itself.
  const shardOk = (t, k) => {
    const j = t.jobs[k], st = j.steps, get = st.findIndex((x) => x.with?.["artifact-ids"] === "${{ needs.site-build.outputs.site_artifact_id }}" && x.with["digest-mismatch"] === "error");
    const tar = st.findIndex((x) => /tar -xf "\$RUNNER_TEMP\/built-site\/site\.tar"/.test(x.run || "")), first = st.findIndex((x) => /node test\//.test(x.run || ""));
    return get >= 0 && tar > get && first > tar && !st.some((x) => /check-dryrun/.test(x.run || "")) && st.every((x) => !/build-site\.mjs/.test(x.run || "") || /SITE_OUT=|--out /.test(x.run)) &&
      st.some((x) => /mjs write/.test(x.run || "") && x.run.includes(`--browser-job ${k} `) && x.run.includes(`/${k}.json`) && x.env.SITE_DIGEST === "${{ needs.site-build.outputs.site_artifact_digest }}") &&
      ["success", "failure", "cancelled", "skipped"].every((r) => stepRuns(j.if, { lookup: (x) => (x === "needs.site-build.result" ? r : RUN[x]), failed: true }) === (r === "success"));
  };
  const covered = (d, t) => {
    const j = d.jobs.browser || {}, b = d.jobs.build, at = b.steps.findIndex((st) => /--require-browser-from \.github\/workflows\/tests\.yml:browser-1,browser-2,browser-3(\s|$)/.test(st.run || ""));
    const ver = b.steps[at], stamp = b.steps.findIndex((st) => /check-dryrun\.mjs --run/.test(st.run || ""));   // builds and stamps (#79)
    const dl = b.steps.findIndex((st) => (st.with?.["artifact-ids"] || "") === "${{ needs.browser.outputs.site_evidence_artifact_id }}" && st.with["digest-mismatch"] === "error");
    const outs = t.on.workflow_call.outputs || {}, site = t.jobs["site-build"], all = t.jobs["browser-evidence"], shards = Object.keys(t.jobs).filter((k) => /^browser-\d+$/.test(k));
    return j.uses === "./.github/workflows/tests.yml" && j.with?.scope === "site" && !j.secrets && j.if === "${{ !inputs.verify_only }}" &&
      [].concat(b.needs).includes("browser") && dl >= 0 && at > dl && at < stamp && !ver.if && !ver["continue-on-error"] &&
      /--sha "\$GITHUB_SHA"/.test(ver.run) && /--lockfile package-lock\.json/.test(ver.run) && /--digest "\$EVIDENCE_DIGEST"/.test(ver.run) && /--run-id "\$GITHUB_RUN_ID"/.test(ver.run) &&
      /--attempt "\$EVIDENCE_ATTEMPT"/.test(ver.run) && /--require-prereq browser-1,browser-2,browser-3(\s|$)/.test(ver.run) && ver.env?.EVIDENCE_DIGEST === "${{ needs.browser.outputs.site_evidence_digest }}" &&
      ["digest", "attempt", "artifact_id"].every((k) => outs[`site_evidence_${k}`]?.value === `\${{ jobs.browser-evidence.outputs.evidence_${k} }}` && all.outputs?.[`evidence_${k}`]) &&
      shards.join() === SHARDS.join() && shards.every((k) => shardOk(t, k)) &&
      all.steps.some((st) => /validation-evidence\.mjs merge/.test(st.run || "") && !st.if && !st["continue-on-error"] && shards.every((k, i) => st.run.includes(`--shard "${k}=$DIGEST_${i + 1}"`) && st.env[`DIGEST_${i + 1}`] === `\${{ needs.${k}.outputs.evidence_digest }}`) && st.env.SITE_DIGEST === "${{ needs.site-build.outputs.site_artifact_digest }}") &&
      ["success", "failure", "cancelled", "skipped"].every((r) => ["site-build", ...shards].every((k) => stepRuns(all.if, { lookup: (x) => (x === `needs.${k}.result` ? r : /^needs\..*\.result$/.test(x) ? "success" : RUN[x]), failed: true }) === (r === "success"))) &&
      // `scope` is skipped in a deploy, and that never leaves the browser job out (#1729).
      stepRuns(site.if, { lookup, failed: true }) === true && stepRuns(t.jobs.scope.if, { lookup }) === false && /tests-site-\{0\}', github\.run_id/.test(t.concurrency.group);
  };
  check(`deploy: all ${prList.length} pull-request browser scripts run on the commit being deployed, and build verifies their evidence first`, covered(DEPLOY, TESTS), DEPLOY.jobs.browser);
  const edit = (f) => { const d = structuredClone(DEPLOY), t = structuredClone(TESTS); f(d, t); return covered(d, t); };
  const verStep = (d) => d.jobs.build.steps.find((st) => /--require-browser-from/.test(st.run || ""));
  check("deploy: removing a browser job, its evidence, the shared build or the deploy's own concurrency group is noticed", [
    (d) => { delete d.jobs.browser; }, (d) => { d.jobs.build.needs = ["test"]; }, (d) => { d.jobs.browser.with.scope = "all"; },
    (d) => { verStep(d)["continue-on-error"] = true; }, (d) => { verStep(d).run = verStep(d).run.replace(/--require-browser-from \S+/, ""); },
    (d, t) => { t.concurrency.group = "tests-${{ github.ref }}"; }, (d, t) => { t.jobs["site-build"].if = "false"; },
    (d, t) => { t.jobs["site-build"].if = "needs.scope.outputs.browser == 'run'"; }, (d, t) => { delete t.jobs["site-build"].if; },
    (d, t) => { delete t.jobs["browser-2"]; }, (d, t) => { t.jobs["browser-4"] = structuredClone(t.jobs["browser-3"]); }, (d, t) => { t.jobs["browser-3"].if = "inputs.scope != 'site'"; },
    (d, t) => { t.jobs["browser-1"].steps.find((x) => /site-build/.test(x.with?.["artifact-ids"] || "")).with["digest-mismatch"] = "warn"; },
    (d, t) => { t.jobs["browser-1"].steps.splice(6, 0, { run: "node scripts/check-dryrun.mjs --run" }); }, (d, t) => { t.jobs["browser-evidence"].if = "always()"; },
    (d, t) => { const st = t.jobs["browser-evidence"].steps.find((x) => /mjs merge/.test(x.run || "")); st.run = st.run.replace(/--shard "browser-2=[^"]*"/, ""); },
  ].every((f) => !edit(f)));
  const CI = wf("ci.yml");
  check("pull requests: ci.yml calls tests.yml with no scope, so the suites and Tests result always run",
    CI.jobs.tests.uses === "./.github/workflows/tests.yml" && CI.jobs.tests.with === undefined && TESTS.on.workflow_call.inputs.scope.default === "all" &&
    TESTS.jobs["worker-tests"].if === "inputs.scope != 'site'" && TESTS.jobs.required.if === "always() && inputs.scope != 'site'", CI.jobs.tests);
}

// ── Workflow wiring ──────────────────────────────────────────────────────────
const stepIndex = (job, pred) => (job.steps || []).findIndex(pred);
const runOf = (st) => String(st?.run || "");
{
  const t = DEPLOY.jobs.test, b = DEPLOY.jobs.build;
  const w = stepIndex(t, (st) => /validation-evidence\.mjs write/.test(runOf(st)));
  check("deploy test: writes evidence with the suite totals and every step outcome, even after a failure",
    w > 0 && /always\(\)/.test(t.steps[w].if) && /--summary-json/.test(runOf(t.steps[w])) &&
    ["install", "suite", "toolchain", "release-record", "release-assets", "release-contract"].every((id) => Object.values(t.steps[w].env || {}).includes(`\${{ steps.${id}.outcome }}`) && runOf(t.steps[w]).includes(`--prereq "${id}=$`)) &&
    !/\$\{\{/.test(runOf(t.steps[w])) &&
    t.steps.find((st) => st.id === "suite")?.env?.RUN_SUMMARY_JSON, t.steps[w]);
  check("deploy test: exports the evidence digest, attempt and artifact id", ["evidence_digest", "evidence_attempt", "evidence_artifact_id"].every((k) => t.outputs?.[k]), t.outputs);
  const dl = stepIndex(b, (st) => /download-artifact/.test(st.uses || "") && /needs\.test\.outputs\.evidence_artifact_id/.test(st.with?.["artifact-ids"] || ""));
  const ver = stepIndex(b, (st) => /validation-evidence\.mjs verify/.test(runOf(st)));
  const build = stepIndex(b, (st) => /check-dryrun\.mjs --run/.test(runOf(st)));
  const stamp = build;   // the site build inside the dry-run writes the stamp (#79)
  check("deploy build: downloads the evidence by id and verifies it before stamping or building anything",
    b.needs === "test" || [].concat(b.needs).includes("test") ? dl >= 0 && ver > dl && ver < stamp && ver < build : false, { dl, ver, stamp, build });
  const vr = runOf(b.steps[ver]);
  check("deploy build: verifies the exact commit, lockfile, recorded digest, run, attempt and runner suites",
    /--sha "\$GITHUB_SHA"/.test(vr) && /--lockfile package-lock\.json/.test(vr) && /--digest "\$EVIDENCE_DIGEST"/.test(vr) && /--run-id "\$GITHUB_RUN_ID"/.test(vr) &&
    /--attempt "\$EVIDENCE_ATTEMPT"/.test(vr) && /--suites-from runner/.test(vr) && b.steps[ver].env?.EVIDENCE_DIGEST === "${{ needs.test.outputs.evidence_digest }}" && !b.steps[ver].if, b.steps[ver]);
  check("deploy upload: the receipt names the validation evidence", /--validation-evidence "sha256:\$\{\{ needs\.build\.outputs\.validation_evidence \}\}"/.test(JSON.stringify(DEPLOY.jobs.upload.steps).replace(/\\"/g, '"')));
}
{
  const b = PAGES.jobs.build;
  const w = stepIndex(b, (st) => /validation-evidence\.mjs write/.test(runOf(st)));
  const ver = stepIndex(b, (st) => /validation-evidence\.mjs verify/.test(runOf(st)));
  const dist = stepIndex(b, (st) => st.name === "Build dist/");
  const suite = stepIndex(b, (st) => st.id === "suite");
  check("pages build: writes evidence after the suites and verifies it against the build revision before dist/ is built",
    suite >= 0 && w > suite && ver > w && ver < dist && /--sha "\$REVISION"/.test(runOf(b.steps[ver])) && b.steps[ver].env?.REVISION === "${{ steps.rev.outputs.revision }}" &&
    /--suites-from runner/.test(runOf(b.steps[ver])) && b.outputs?.validation_evidence, { w, ver, dist, suite });
}
// A pull request that uploads nothing leaves the suites to tests.yml (#571).
// Whatever can be uploaded still needs them here: a push to main, and a PR
// with the preview label, without which job `intent` never says `requested`.
{
  const WHEN = "${{ github.event_name != 'pull_request' || contains(github.event.pull_request.labels.*.name, 'pages-preview') }}";
  const covered = (p) => {
    const steps = p.jobs.build.steps, gated = [(st) => st.id === "suite", (st) => /validation-evidence\.mjs write/.test(runOf(st)), (st) => /validation-evidence\.mjs verify/.test(runOf(st)),
      (st) => /upload-artifact/.test(st.uses || "") && /validation-evidence/.test(st.with?.name || "")].map((f) => steps.filter(f));
    const decide = p.jobs.intent.steps.find((st) => st.id === "decide");
    return gated.every((x) => x.length === 1 && x[0].if === WHEN && !x[0]["continue-on-error"]) &&
      steps.filter((st) => st.if !== undefined).length === 4 &&   // nothing else in the build is conditional
      decide.env.LABELLED === "${{ contains(github.event.pull_request.labels.*.name, 'pages-preview') }}" && /elif \[ "\$LABELLED" != "true" \]; then mode=disabled/.test(decide.run) &&
      p.jobs.preview.if === "needs.intent.outputs.mode == 'requested'" && [].concat(p.jobs.preview.needs).includes("build") &&
      ["rc", "production"].every((j) => /github\.event_name == 'push'/.test(JSON.stringify([p.jobs[j].if, p.jobs.current?.if])));
  };
  check("pages build: the suites and their evidence run for every build that can be uploaded, and only a PR without the preview label leaves them to tests.yml", covered(PAGES), PAGES.jobs.build.steps.map((st) => [st.id ?? st.name, st.if]));
  const edit = (f) => { const p = structuredClone(PAGES); f(p, p.jobs.build.steps); return covered(p); };
  check("pages build: skipping the suites for main, dropping one gate, or a preview without the label is noticed", [
    (p, st) => { st.find((x) => x.id === "suite").if = "github.event_name == 'pull_request'"; }, (p, st) => { st.find((x) => x.id === "suite").if = "false"; },
    (p, st) => { st.find((x) => /mjs verify/.test(x.run || "")).if = "false"; }, (p, st) => { st.find((x) => x.id === "suite")["continue-on-error"] = true; },
    (p) => { p.jobs.intent.steps.find((x) => x.id === "decide").env.LABELLED = "true"; }, (p) => { p.jobs.preview.if = "always()"; },
  ].every((f) => !edit(f)));
  check("pull requests: the suites a Pages build leaves out are in the required run, whenever its install succeeded",
    TESTS.jobs["worker-tests"].steps.some((st) => /^npm test$/m.test(runOf(st)) && st.if === "${{ !cancelled() && steps.install.outcome == 'success' }}" && !st["continue-on-error"]) && wf("ci.yml").jobs.tests.if === undefined);
}
for (const job of ["worker-tests", ...SHARDS]) {
  const j = TESTS.jobs[job];
  const w = stepIndex(j, (st) => /validation-evidence\.mjs write/.test(runOf(st)));
  const up = stepIndex(j, (st) => /upload-artifact/.test(st.uses || "") && /validation-evidence/.test(st.with?.name || ""));
  check(`tests.yml ${job}: writes and uploads evidence whatever the outcome`, w > 0 && up > w && /always\(\)/.test(j.steps[w].if) && /always\(\)/.test(j.steps[up].if), { w, up });
}

// ── CLI on a throwaway repository ────────────────────────────────────────────
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "validation-evidence-"));
try {
  const git = (...a) => execFileSync("git", a, { cwd: tmp, encoding: "utf8" }).trim();
  git("init", "-q"); git("config", "user.email", "t@example.invalid"); git("config", "user.name", "t");
  fs.writeFileSync(path.join(tmp, "package-lock.json"), '{"lockfileVersion":3}\n');
  git("add", "."); git("commit", "-qm", "c");
  const head = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(tmp, "summary.json"), JSON.stringify(SUMMARY));
  fs.writeFileSync(path.join(tmp, "run.mjs"), "const SUITES = [\n" + SUITES.map((s) => `  ["${s}", "d"],`).join("\n") + "\n];\n");
  const env = { PATH: process.env.PATH, GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "1", GITHUB_OUTPUT: path.join(tmp, "out.txt"), ImageOS: "ubuntu24", ImageVersion: "1" };
  const cli = (...a) => spawnSync(process.execPath, [SCRIPT, ...a], { cwd: tmp, env, encoding: "utf8" });
  let r = cli("write", "--out", "ev.json", "--summary-json", "summary.json", "--prereq", "suite=success");
  const ev = JSON.parse(fs.readFileSync(path.join(tmp, "ev.json"), "utf8"));
  const out = fs.readFileSync(path.join(tmp, "out.txt"), "utf8");
  check("CLI write: full HEAD SHA, lockfile digest, image, run and attempt; digest and attempt as step outputs",
    r.status === 0 && ev.commit === head && ev.lockfile.sha256 === sha256(fs.readFileSync(path.join(tmp, "package-lock.json"))) &&
    ev.runtime.image_os === "ubuntu24" && ev.run.run_id === "77" && out.includes(`digest=${ev.digest}`) && out.includes("attempt=1"), { r: r.stderr, ev });
  r = cli("write", "--out", "ev.json", "--summary-json", "summary.json");
  check("CLI write: create-only, an existing record is never overwritten", r.status !== 0 && JSON.parse(fs.readFileSync(path.join(tmp, "ev.json"), "utf8")).digest === ev.digest, r.stderr);
  r = cli("verify", "--evidence", "ev.json", "--sha", head, "--lockfile", "package-lock.json", "--digest", ev.digest, "--run-id", "77", "--attempt", "1", "--suites-from", "run.mjs", "--require-prereq", "suite");
  check("CLI verify: the record it wrote is accepted", r.status === 0 && /accepted/.test(r.stdout), r.stdout + r.stderr);
  r = cli("verify", "--evidence", "ev.json", "--sha", head, "--lockfile", "package-lock.json", "--digest", "", "--run-id", "77", "--attempt", "1");
  check("CLI verify: an empty --digest (a lost job output) → exit 1, not skipped", r.status === 1 && /digest-not-expected/.test(r.stdout), r.stdout);
  fs.writeFileSync(path.join(tmp, "package-lock.json"), '{"lockfileVersion":3,"changed":true}\n');
  r = cli("verify", "--evidence", "ev.json", "--sha", head, "--lockfile", "package-lock.json", "--digest", ev.digest, "--run-id", "77", "--attempt", "1");
  check("CLI verify: a changed lockfile → exit 1, named", r.status === 1 && /::error title=validation evidence lockfile-mismatch::/.test(r.stdout), r.stdout);
  {
    const wfile = path.join(tmp, "w.yml"), dir = path.join(tmp, "shards"), D = "sha256:abc";
    fs.mkdirSync(dir);
    fs.writeFileSync(wfile, "jobs:\n  b1:\n    steps:\n      - run: node test/a.cjs\n  b2:\n    steps:\n      - run: node test/b.mjs\n");
    const digests = ["b1", "b2"].map((j) => { spawnSync(process.execPath, [SCRIPT, "write", "--out", `shards/${j}.json`, "--prereq", "job=success", "--browser-workflow", "w.yml", "--browser-job", j, "--job-status", "success", "--site-digest", D], { cwd: tmp, env: { ...env, GITHUB_JOB: j } }); return JSON.parse(fs.readFileSync(path.join(dir, `${j}.json`), "utf8")).digest; });
    const merge = (out, site, ...sh) => cli("merge", "--out", out, "--dir", "shards", "--workflow", "w.yml", "--site-digest", site, ...sh.flatMap((x) => ["--shard", x]));
    r = merge("all.json", D, `b1=${digests[0]}`, `b2=${digests[1]}`);
    const all = fs.existsSync(path.join(tmp, "all.json")) ? JSON.parse(fs.readFileSync(path.join(tmp, "all.json"), "utf8")) : null;
    const ok = cli("verify", "--evidence", "all.json", "--sha", head, "--lockfile", "package-lock.json", "--digest", all?.digest, "--run-id", "77", "--attempt", "1", "--require-prereq", "b1,b2", "--require-browser-from", "w.yml:b1,b2");
    check("CLI merge: two job records become one that verify accepts", r.status === 0 && ok.status === 0 && all.browser.length === 2 && all.site.artifact_digest === D, r.stdout + r.stderr + ok.stdout);
    const bad = [merge("x.json", D, `b1=${digests[0]}`, "b2="), merge("x.json", "", `b1=${digests[0]}`, `b2=${digests[1]}`), merge("x.json", D)];
    check("CLI merge: a lost digest, a lost site digest or no job → exit 1 and no record", bad.every((x) => x.status === 1) && !fs.existsSync(path.join(tmp, "x.json")), bad.map((x) => x.stdout));
  }
  r = cli("verify", "--evidence", "missing.json", "--sha", head, "--lockfile", "package-lock.json");
  check("CLI verify: no record → exit 1", r.status === 1, r.stdout);
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }

// The runner suite list the deploy verifier compares against is readable.
check("runner: test/run.mjs SUITES is readable for --runner", (runnerSuites(fs.readFileSync(path.join(ROOT, "test/run.mjs"), "utf8")) || []).length > 50);

console.log(`\n${passed}/${passed + failed} passed`);
process.exit(failed ? 1 : 0);
