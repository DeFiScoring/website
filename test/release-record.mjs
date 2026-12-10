// Upload and verification as separate outcomes, one release record per run (#132).
//
// Fixtures drive every end state through scripts/release-record.mjs and pin
// the deploy workflow's shape: verify cannot publish, upload is main-only,
// and a verify re-run is told apart from a fresh upload.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  parseWranglerOutput, parseUploadLog, uploadSummary, endState, buildRecord, summaryMarkdown,
  readArtifacts, consecutiveUnverified, END_STATES, migrationsSince,
} from "../scripts/release-record.mjs";
import { runSmoke, smokeRecord } from "../scripts/smoke.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const SHA = "0123456789abcdef0123456789abcdef01234567";
const PREV = "fedcba9876543210fedcba9876543210fedcba98";
const VID = "9387077e-4093-436c-8fc9-535904364882";

// ---- wrangler output ----
// Session line + deploy line exactly as wrangler 4.172.1 writes them (a
// dry-run writes version_id null; a real deploy writes the id and targets).
const NDJSON = [
  JSON.stringify({ type: "wrangler-session", version: 1, wrangler_version: "4.172.1", command_line_args: ["deploy"], timestamp: "2026-12-09T22:19:22.639Z" }),
  JSON.stringify({ type: "deploy", version: 1, worker_name: "defiscoring", worker_tag: null, version_id: VID,
    targets: ["defiscoring.com/*", "www.defiscoring.com/*"], bundle_size: { raw_bytes: 500391, gzip_bytes: 124600 } }),
  "not json",
].join("\n");
let w = parseWranglerOutput(NDJSON);
check("wrangler output: CLI, version id, targets and bundle size", w.cli === "4.172.1" && w.version_id === VID &&
  w.targets.length === 2 && w.bundle.gzip_bytes === 124600, w);
check("wrangler output: a dry-run line has no version id", parseWranglerOutput(NDJSON.replace(`"${VID}"`, "null")).version_id === null);
check("wrangler output: missing file → all null", JSON.stringify(parseWranglerOutput("")) === JSON.stringify({ cli: null, version_id: null, targets: null, bundle: null }));

const LOG = "✨ Read 2349 files from the assets directory /x/_site\n🌀 Starting asset upload...\n✨ Success! Uploaded 12 files (2337 already uploaded) (1.2 sec)\nCurrent Version ID: " + VID + "\n";
const l = parseUploadLog(LOG);
check("upload log: asset counts and version id", l.assets_read === 2349 && l.assets_uploaded === 12 && l.assets_already === 2337 && l.version_id === VID, l);

const up = uploadSummary({ commit: SHA, outcome: "success", attempt: 1, wranglerOutput: NDJSON, log: LOG, at: "2026-12-09T22:00:00Z" });
check("upload record: commit, outcome, attempt, version id, CLI, Node, assets",
  up.commit === SHA && up.outcome === "success" && up.attempt === 1 && up.version_id === VID && up.cli === "4.172.1" && up.node && up.assets.uploaded === 12, up);
const upFailed = uploadSummary({ commit: SHA, outcome: "failure", attempt: 1, wranglerOutput: "", log: "✘ [ERROR] Missing entry-point" });
check("upload record: a failed upload has no version id", upFailed.version_id === null && upFailed.outcome === "failure", upFailed);

// ---- smoke JSON ----
const passOut = { ok: true, results: [{ name: "worker-health", what: "", ok: true, detail: "ok:true" }, { name: "site-release", what: "", ok: true, detail: "match" }] };
const failOut = { ok: false, results: [{ name: "worker-health", what: "", ok: true, detail: "ok:true" },
  { name: "site-release", what: "", ok: false, detail: `release.json reports "${PREV}", expected ${SHA}` }] };
let sj = smokeRecord(passOut, { base: "https://defiscoring.com", sha: SHA, at: "t" });
check("smoke JSON (pass): shape", sj.schema === 1 && sj.ok === true && sj.sha === SHA && sj.unreachable === false &&
  sj.results.every((r) => r.kind === "pass" && typeof r.detail === "string"), sj);
sj = smokeRecord(failOut, { base: "https://defiscoring.com", sha: SHA });
check("smoke JSON (single-check failure): the failing check is an assertion, host reachable",
  sj.ok === false && sj.unreachable === false && sj.results.find((r) => r.name === "site-release").kind === "assertion", sj);
// Unreachable host, through the real runSmoke code path.
const down = await runSmoke({ base: "https://unreachable.invalid", sha: SHA, retries: 0, retryDelayMs: 0, settle: 0, settleDelayMs: 0,
  fetchImpl: async () => { throw new Error("getaddrinfo ENOTFOUND"); } });
const sjDown = smokeRecord(down, { base: "https://unreachable.invalid", sha: SHA });
check("smoke JSON (unreachable host): every check `unreachable` (or skipped behind one), flagged as no answer rather than a wrong release",
  sjDown.ok === false && sjDown.unreachable === true && sjDown.results.every((r) => r.kind === "unreachable" || r.kind === "skipped"), sjDown.results);

// ---- end states ----
const base = { test: "success", upload: "success", verify: "success", uploadRecord: { ...up }, smoke: smokeRecord(passOut, { base: "b", sha: SHA }) };
const cases = [
  ["tests failed → not-published", { ...base, test: "failure", upload: "skipped", verify: "skipped", uploadRecord: null, smoke: null }, "not-published"],
  ["preflight/upload failed, no version id → not-published", { ...base, upload: "failure", verify: "skipped", uploadRecord: upFailed, smoke: null }, "not-published"],
  ["upload ok, verify ok → published-verified", base, "published-verified"],
  ["upload ok, verify failed → published-unverified", { ...base, verify: "failure", smoke: smokeRecord(failOut, { base: "b", sha: SHA }) }, "published-unverified"],
  ["upload ok, verify did not run → published-unverified", { ...base, verify: "skipped", smoke: null }, "published-unverified"],
  ["a later upload-job step failed after wrangler returned a version id → published-unverified",
    { ...base, upload: "failure", verify: "skipped", smoke: null }, "published-unverified"],
  ["upload cancelled with no version id → published-unverified (publication unknown)",
    { ...base, upload: "cancelled", verify: "skipped", uploadRecord: null, smoke: null }, "published-unverified"],
  ["only verify re-run (attempt 2 > upload attempt 1) and passed → verify-rerun-passed", { ...base, verifyAttempt: 2 }, "verify-rerun-passed"],
  ["whole workflow re-run (upload attempt 2, verify attempt 2) → published-verified",
    { ...base, verifyAttempt: 2, uploadRecord: { ...up, attempt: 2 } }, "published-verified"],
  ["verify-only dispatch passed → verify-rerun-passed", { ...base, verifyOnly: true, upload: "skipped", uploadRecord: null }, "verify-rerun-passed"],
  ["verify-only dispatch failed → published-unverified", { ...base, verifyOnly: true, upload: "skipped", verify: "failure", uploadRecord: null }, "published-unverified"],
  ["verify job green but smoke JSON says not ok → published-unverified", { ...base, smoke: smokeRecord(failOut, { base: "b", sha: SHA }) }, "published-unverified"],
];
for (const [name, input, want] of cases) {
  const got = endState(input);
  check(`end state: ${name}`, got === want, { got, want });
}
check("end states are the four documented ones", JSON.stringify(END_STATES) === JSON.stringify(["not-published", "published-verified", "published-unverified", "verify-rerun-passed"]));

// ---- record + summary ----
const recBad = buildRecord({ commit: SHA, runId: "1", runAttempt: 1, event: "push", test: "success", upload: "success", verify: "failure",
  uploadRecord: up, smoke: smokeRecord(failOut, { base: "https://defiscoring.com", sha: SHA }), lastVerified: PREV, at: "2026-12-09T22:05:00Z" });
check("record: fields the #132 scope lists", recBad.schema === 1 && recBad.commit === SHA && recBad.upload.outcome === "success" &&
  recBad.upload.version_id === VID && recBad.verify.outcome === "failure" && recBad.verify.checks.length === 2 &&
  recBad.verify.checked_at && recBad.upload.finished_at && recBad.generated_at, recBad);
check("record: published-unverified names the failing check and the rollback target",
  recBad.end_state === "published-unverified" && recBad.verify.failing_checks.join() === "site-release" && recBad.rollback_target === PREV, recBad);
let md = summaryMarkdown(recBad);
check("summary: exactly one end-state heading", (md.match(/^## /gm) || []).length === 1 && /published-unverified/.test(md.split("\n")[0]), md);
check("summary: names the failing check, the last verified commit, and how to retry without re-publishing",
  /`site-release`/.test(md) && md.includes(PREV.slice(0, 12)) && /Re-run \*\*only the `verify` job\*\*/.test(md), md);
const recOk = buildRecord({ ...{ commit: SHA, test: "success", upload: "success", verify: "success" }, uploadRecord: up,
  smoke: smokeRecord(passOut, { base: "b", sha: SHA }), lastVerified: PREV });
check("record: a verified release has no rollback target", recOk.end_state === "published-verified" && recOk.rollback_target === null, recOk);
const recNone = buildRecord({ commit: SHA, test: "success", upload: "failure", verify: "skipped", uploadRecord: upFailed });
md = summaryMarkdown(recNone);
check("summary: not-published says production still serves the previous release", /not-published — production still serves the previous release/.test(md), md);

// ---- migration readiness (#84) ----
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "release-mig-"));
  try {
    const git = (...a) => spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: repo, encoding: "utf8" }).stdout.trim();
    git("init", "-q"); fs.mkdirSync(path.join(repo, "migrations"));
    fs.writeFileSync(path.join(repo, "migrations/0001_init.sql"), "CREATE TABLE a (x);"); git("add", "."); git("commit", "-qm", "1");
    const v1 = git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(repo, "README.md"), "x"); git("add", "."); git("commit", "-qm", "2");
    const v2 = git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(repo, "migrations/0002_jobs.sql"), "CREATE TABLE b (x);");
    fs.writeFileSync(path.join(repo, "migrations/notes.md"), "not a migration"); git("add", "."); git("commit", "-qm", "3");
    const v3 = git("rev-parse", "HEAD");
    const m = migrationsSince(repo, v1, v3);
    check("migrations: files added since the last verified release, non-SQL ignored", m && m.files.join() === "migrations/0002_jobs.sql" && m.since === v1 && m.checked_against_d1 === false, m);
    check("migrations: none between two releases without schema changes", migrationsSince(repo, v1, v2)?.files.length === 0);
    check("migrations: unknown (null), never 'none', without a verified release or with an unknown commit",
      migrationsSince(repo, null, v3) === null && migrationsSince(repo, "f".repeat(40), v3) === null);
    const withMig = summaryMarkdown(buildRecord({ commit: v3, test: "success", upload: "success", verify: "success", uploadRecord: up,
      smoke: smokeRecord(passOut, { base: "b", sha: v3 }), lastVerified: v1, migrations: m }));
    check("summary: pending migrations named with how to apply them, and that D1 was not checked",
      /Migrations since last verified \| `0002_jobs\.sql`: apply with `npm run migrate:remote`.*not checked against D1/.test(withMig), withMig);
    check("summary: unknown migration state is stated as unknown", /Migrations since last verified \| unknown/.test(summaryMarkdown(recOk)));
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
}
check("deploy.yml: the record job has full history (migrations since the last verified release)",
  /release-record:[\s\S]*?fetch-depth: 0/.test(fs.readFileSync(path.join(root, ".github/workflows/deploy.yml"), "utf8")));

// ---- consecutive unverified (hand-off to #84) ----
const r = (end_state, at) => ({ end_state, generated_at: at });
check("consecutive published-unverified counted back to the last verified one",
  consecutiveUnverified([r("published-verified", "1"), r("published-unverified", "2"), r("not-published", "3"), r("published-unverified", "4")]) === 2);
check("a verify re-run that passed resets the count", consecutiveUnverified([r("published-unverified", "1"), r("verify-rerun-passed", "2")]) === 0);

// ---- artifacts of several attempts ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "release-"));
try {
  fs.writeFileSync(path.join(tmp, "upload-1.json"), JSON.stringify(up));
  fs.writeFileSync(path.join(tmp, "verify-1.json"), JSON.stringify(smokeRecord(failOut, { base: "b", sha: SHA })));
  fs.writeFileSync(path.join(tmp, "verify-2.json"), JSON.stringify(smokeRecord(passOut, { base: "b", sha: SHA })));
  const a = readArtifacts(tmp);
  check("artifacts: latest verify attempt wins, upload attempt kept",
    a.verifyAttempt === 2 && a.smoke.ok === true && a.uploadRecord.attempt === 1 && a.uploadRecord.version_id === VID, a);
  check("artifacts: verify re-run of a failed verification → verify-rerun-passed",
    endState({ test: "success", upload: "success", verify: "success", ...a }) === "verify-rerun-passed");

  // The CLI as the workflow calls it.
  const out = path.join(tmp, "release-record.json");
  const p = spawnSync(process.execPath, [path.join(root, "scripts/release-record.mjs"), "finalize", "--dir", tmp, "--commit", SHA,
    "--event", "push", "--run-id", "42", "--run-attempt", "2", "--test", "success", "--upload", "success", "--verify", "success",
    "--last-verified", PREV, "--out", out], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
  const rec = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
  check("CLI finalize: writes release-record.json with the end state", p.status === 0 && rec?.end_state === "verify-rerun-passed" && rec.run.id === "42", { status: p.status, err: p.stderr, rec });
  const ndj = path.join(tmp, "w.ndjson"); fs.writeFileSync(ndj, NDJSON);
  const q = spawnSync(process.execPath, [path.join(root, "scripts/release-record.mjs"), "upload", "--commit", SHA, "--outcome", "success",
    "--attempt", "1", "--wrangler-output", ndj, "--log", path.join(tmp, "missing.log"), "--out", path.join(tmp, "u.json")],
    { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: path.join(tmp, "gh-out") } });
  check("CLI upload: writes the upload record and the version_id job output",
    q.status === 0 && /version_id=9387077e/.test(fs.readFileSync(path.join(tmp, "gh-out"), "utf8")), { status: q.status, err: q.stderr });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- workflow shape ----
const wf = fs.readFileSync(path.join(root, ".github/workflows/deploy.yml"), "utf8");
const job = (name) => {
  const m = wf.match(new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z][\\w-]*:\\n|$)`));
  return m ? m[1] : "";
};
const upload = job("upload"), verify = job("verify"), record = job("release-record"), test = job("test");
check("deploy.yml: separate test, upload, verify and release-record jobs", !!(test && upload && verify && record));
check("deploy.yml: only the upload job references the deploy token",
  /secrets\.CLOUDFLARE_API_TOKEN/.test(upload) && !/secrets\./.test(verify) && !/secrets\./.test(record) && !/secrets\./.test(test));
check("deploy.yml: verify needs upload and runs on a verify-only dispatch without one",
  /needs:\s*upload\b/.test(verify) && /needs\.upload\.result == 'success'/.test(verify) && /inputs\.verify_only/.test(verify));
check("deploy.yml: verify writes the smoke JSON and keeps it as an artifact", /--json "verify-\$GITHUB_RUN_ATTEMPT\.json"/.test(verify) && /upload-artifact/.test(verify));
check("deploy.yml: upload publishes from main only and never on verify_only",
  /github\.ref == 'refs\/heads\/main'/.test(upload) && /!inputs\.verify_only/.test(upload));
check("deploy.yml: upload records its result even when it fails", /Record upload result[\s\S]*?if: always\(\)/.test(upload) && /WRANGLER_OUTPUT_FILE_PATH/.test(upload));
check("deploy.yml: release-record runs always and publishes the record artifact",
  /if: \$\{\{ always\(\) \}\}/.test(record) && /name: release-record\b/.test(record) && /release-record\.mjs finalize/.test(record));
check("deploy.yml: a started run is never cancelled (pending runs only are superseded)", /cancel-in-progress: false/.test(wf));
check("deploy.yml: workflow_dispatch offers verify_only and commit", /verify_only:[\s\S]*type: boolean/.test(wf) && /\n      commit:/.test(wf));

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
