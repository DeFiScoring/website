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
  readArtifacts, consecutiveUnverified, END_STATES, migrationsSince, uploadStage, STATE_CHECK,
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
const upSkipped = uploadSummary({ commit: SHA, outcome: "skipped", attempt: 1, wranglerOutput: "", log: "" });
const upStale = uploadSummary({ commit: SHA, outcome: "skipped", attempt: 1, superseded: PREV, wranglerOutput: "", log: "" });
check("upload record: a stale run records the newer main head", upStale.superseded_by === PREV && upStale.version_id === null, upStale);
// Stage-aware upload-job summary: never the old unconditional "nothing was published".
check("upload stage: success has nothing to report", uploadStage(up) === null);
check("upload stage: deploy step skipped → publication never started", /Publication never started/.test(uploadStage(upSkipped)));
check("upload stage: deploy step failed without a version id → outcome uncertain, links the read-only state check",
  /outcome uncertain/.test(uploadStage(upFailed)) && uploadStage(upFailed).includes(STATE_CHECK.dashboard) && !/nothing was published/i.test(uploadStage(upFailed)), uploadStage(upFailed));
check("upload stage: deploy step failed after a version id → names the version as possibly live",
  uploadStage({ ...up, outcome: "failure" }).includes(VID) && /may be live/.test(uploadStage({ ...up, outcome: "failure" })));
check("upload stage: superseded says production is unchanged by this run", /superseded by `fedcba987654`/.test(uploadStage(upStale)));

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
  ["preflight / asset verification failed, wrangler deploy step skipped → not-published (publication never started)",
    { ...base, upload: "failure", verify: "skipped", uploadRecord: upSkipped, smoke: null }, "not-published"],
  ["build job failed, upload job skipped → not-published", { ...base, upload: "skipped", verify: "skipped", uploadRecord: null, smoke: null }, "not-published"],
  ["wrangler deploy step ran and failed with no version id → outcome-uncertain (never 'nothing was published')",
    { ...base, upload: "failure", verify: "skipped", uploadRecord: upFailed, smoke: null }, "outcome-uncertain"],
  ["wrangler deploy step cancelled with no version id → outcome-uncertain",
    { ...base, upload: "cancelled", verify: "skipped", uploadRecord: { ...upFailed, outcome: "cancelled" }, smoke: null }, "outcome-uncertain"],
  ["stale run (commit is no longer main's head): upload skipped → superseded",
    { ...base, upload: "success", verify: "skipped", uploadRecord: upStale, smoke: null }, "superseded"],
  ["upload ok, verify ok → published-verified", base, "published-verified"],
  ["upload ok, verify failed → published-unverified", { ...base, verify: "failure", smoke: smokeRecord(failOut, { base: "b", sha: SHA }) }, "published-unverified"],
  ["upload ok, verify did not run → published-unverified", { ...base, verify: "skipped", smoke: null }, "published-unverified"],
  ["a later upload-job step failed after wrangler returned a version id → published-unverified",
    { ...base, upload: "failure", verify: "skipped", smoke: null }, "published-unverified"],
  ["upload job cancelled before it wrote any record → outcome-uncertain",
    { ...base, upload: "cancelled", verify: "skipped", uploadRecord: null, smoke: null }, "outcome-uncertain"],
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
check("end states are the six documented ones", JSON.stringify(END_STATES) === JSON.stringify(["not-published", "outcome-uncertain", "superseded", "published-verified", "published-unverified", "verify-rerun-passed"]));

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
const recNone = buildRecord({ commit: SHA, test: "success", upload: "failure", verify: "skipped", uploadRecord: upSkipped });
md = summaryMarkdown(recNone);
check("summary: not-published says publication never started and production still serves the previous release",
  /not-published — publication never started/.test(md) && /still serves the previous release/.test(md), md);
const recUnsure = buildRecord({ commit: SHA, test: "success", build: "success", upload: "failure", verify: "skipped", uploadRecord: upFailed, lastVerified: PREV });
md = summaryMarkdown(recUnsure);
check("summary: outcome-uncertain does not claim nothing was published, links the read-only check, names the rollback target",
  recUnsure.end_state === "outcome-uncertain" && !/nothing was (published|uploaded)/i.test(md) && md.includes(STATE_CHECK.dashboard) &&
  md.includes(PREV.slice(0, 12)) && recUnsure.rollback_target === PREV && recUnsure.state_check, md);
const recStale = buildRecord({ commit: SHA, test: "success", build: "success", upload: "success", verify: "skipped", uploadRecord: upStale, lastVerified: PREV });
md = summaryMarkdown(recStale);
check("summary: superseded says why the upload was skipped and that rollback is a separate path",
  recStale.end_state === "superseded" && /not the head of main/.test(md) && /rollback/.test(md) && recStale.rollback_target === null, md);
check("record: the build job result is recorded", recUnsure.jobs.build === "success" && /test \/ build \/ candidate \/ upload \/ verify/.test(md));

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

// ---- deploy audit: production controls, one build path, pinning ----
const build = job("build");
check("deploy.yml: one production concurrency group for every run that can publish; read-only runs get their own",
  /group: \$\{\{ \(github\.ref == 'refs\/heads\/main' && !inputs\.verify_only\) && 'deploy-production' \|\| format\('deploy-readonly-\{0\}', github\.run_id\) \}\}/.test(wf));
check("deploy.yml: upload runs in the production environment", /environment:\s*\n\s+name: production/.test(upload));
check("deploy.yml: build needs test, upload needs build (the test gate stays blocking)",
  /needs: test\b/.test(build) && /needs: build\b/.test(job("candidate")) && /needs: \[build, candidate\]/.test(upload));
check("deploy.yml: build is credential-free and runs the PR dry-run gate on the deploy candidate",
  !/secrets\./.test(build) && /CLOUDFLARE_API_TOKEN: ''/.test(build) && /scripts\/check-dryrun\.mjs --run/.test(build) &&
  /release-assets\.mjs manifest/.test(build) && /printf '\{"sha":"%s"\}\\n' "\$GITHUB_SHA" > release\.json/.test(build));
check("deploy.yml: the job holding the token runs no build tool (no Ruby, Bundler or Jekyll) and deploys the build-free config",
  !/setup-ruby|bundle exec|jekyll build/.test(upload.replace(/^\s*#.*$/gm, "")) && /wrangler deploy --config wrangler\.release\.jsonc/.test(upload));
check("deploy.yml: upload verifies the candidate's _site and bundle against build before deploying",
  upload.indexOf("release-assets.mjs verify") > -1 && upload.indexOf("release-assets.mjs verify") < upload.indexOf("npx --no-install wrangler deploy"));
check("deploy.yml: the stale-run guard sits right before the deploy step, which is skipped when superseded",
  upload.indexOf("commits/main") > upload.indexOf("release-assets.mjs verify") && upload.indexOf("commits/main") < upload.indexOf("npx --no-install wrangler deploy") &&
  /id: upload\n\s+if: steps\.current\.outputs\.superseded == ''/.test(upload));
check("deploy.yml: verify does not run for a superseded upload", /needs\.upload\.outputs\.superseded == ''/.test(verify));
check("deploy.yml: no unconditional 'nothing was published' claim", !/nothing was published/i.test(wf));
check("deploy.yml: the rollback target requires both upload and verify to have succeeded",
  /\.name == "upload" or \.name == "verify"/.test(record) && /"\$ok" = "2"/.test(record));
const uses = [...wf.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]);
check("deploy.yml: every action is pinned to a full commit SHA", uses.length > 0 && uses.every((u) => /@[0-9a-f]{40}$/.test(u)), uses);
const checkouts = wf.split(/\n\s+- uses: /).filter((s) => s.startsWith("actions/checkout@"));
check("deploy.yml: every checkout drops the Git credential (persist-credentials: false)",
  checkouts.length >= 5 && checkouts.every((c) => /persist-credentials: false/.test(c.split(/\n\s+- /)[0])), checkouts.length);
check("deploy.yml: workflow token stays contents: read", /^permissions:\n  contents: read\n/m.test(wf) && !/contents: write/.test(wf));
check("deploy.yml: Ruby stays pinned to 3.3.14", /ruby-version: '3\.3\.14'/.test(build));
check("deploy.yml: the build job runs every PR gate on the candidate — dry-run, its negative fixtures and the browser checks",
  /check-dryrun\.mjs --run/.test(build) && /test\/dryrun\.mjs --live/.test(build) && /playwright install/.test(build) && /test\/onboarding-a11y\.cjs/.test(build));
check("deploy.yml: the build job proves the checks left the candidate unchanged, after the browser checks",
  build.indexOf("release-assets.mjs verify") > build.indexOf("onboarding-a11y"));
check("deploy.yml: build exports the digests as job outputs and upload verifies the artifact against them",
  /site_sha256: \$\{\{ steps\.manifest\.outputs\.site_sha256 \}\}/.test(build) && /needs\.build\.outputs\.site_sha256/.test(upload) &&
  /needs\.build\.outputs\.bundle_sha256/.test(upload) && /--expect-site "\$EXPECT_SITE" --expect-bundle "\$EXPECT_BUNDLE"/.test(upload));
check("deploy.yml: upload starts with a production ref guard (main, push or dispatch only)",
  /Production ref guard\n\s+if: github\.ref != 'refs\/heads\/main'/.test(upload) && upload.indexOf("Production ref guard") < upload.indexOf("secrets.CLOUDFLARE_API_TOKEN"));
check("deploy.yml: a dispatch's `commit` is honoured only for verify_only, so an upload always verifies its own commit",
  /RELEASE_COMMIT: \$\{\{ \(inputs\.verify_only && inputs\.commit\) \|\| github\.sha \}\}/.test(wf));
const candidate = job("candidate");
check("deploy.yml: the candidate job runs before production with no token and no environment",
  !/secrets\./.test(candidate) && !/environment:/.test(candidate) && /commits\/main/.test(candidate) && /release-schema-gate\.mjs/.test(candidate));
check("deploy.yml: a superseded candidate never enters the production environment",
  /needs\.candidate\.outputs\.superseded == ''/.test(upload.split("\n").find((l) => /^\s+if:/.test(l)) || ""));
check("deploy.yml: the schema gate reads the owner's attestation variable, never a database credential",
  /READY_THROUGH: \$\{\{ vars\.D1_SCHEMA_READY_THROUGH \}\}/.test(candidate) && !/d1 (execute|migrations)/.test(wf));
check("deploy.yml: upload downloads the candidate by immutable artifact id, failing on a digest mismatch",
  /artifact-ids: \$\{\{ needs\.build\.outputs\.artifact_id \}\}/.test(upload) && /digest-mismatch: error/.test(upload) && /artifact_id: \$\{\{ steps\.candidate-artifact\.outputs\.artifact-id \}\}/.test(build));
check("deploy.yml: only the browser INSTALL is retried, never the browser check",
  /for i in 1 2 3; do\n\s+npx playwright install/.test(build) && /- name: Onboarding and drawer accessibility \(browser\)\n\s+run: node test\/onboarding-a11y\.cjs\n/.test(build));
check("deploy.yml: the record carries candidate, schema and artifact evidence",
  /--candidate "\$\{\{ needs\.candidate\.result \}\}"/.test(record) && /--schema/.test(record) && /--artifact-id/.test(record) && /needs: \[test, build, candidate, upload, verify\]/.test(wf));
check("deploy.yml: the release contract fixtures are part of the blocking test job", /node test\/worker-release-contract\.mjs/.test(test));
check("deploy.yml: the record job fetches the last verified run's record for the rollback version id",
  /--last-verified-record/.test(record) && /artifacts\/\$id\/zip/.test(record));

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
