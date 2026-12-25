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
  publicationOrder, verification, unrecordedRerun,
  rollbackPlan, rollbackExcluded, ledgerEntry, priorEntry, compatibilityDateOf,
  pagesUploadSummary, pagesVerifySummary, buildPagesRecord, parsePagesDeploy, pagesSummaryMarkdown,
} from "../scripts/release-record.mjs";
import { buildLedger, rollbackTargetOf } from "../scripts/release-ledger.mjs";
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
const DIGEST = "5".repeat(64);
const upBound = uploadSummary({ commit: SHA, outcome: "success", attempt: 1, runId: "42", artifactId: "7001", artifactDigest: DIGEST, wranglerOutput: NDJSON, log: LOG, at: "2026-12-09T22:00:00Z" });
check("upload record: bound to its run and to the artifact it uploaded (#553)",
  upBound.run_id === "42" && upBound.artifact_id === "7001" && upBound.artifact_digest === DIGEST && up.run_id === null && up.artifact_digest === null, upBound);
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
// The upload finished at 22:00; the smoke checks ran a minute later.
const CHECKED = "2026-12-09T22:01:00Z";
const pass = (sha = SHA, at = CHECKED) => smokeRecord(passOut, { base: "b", sha, at });
const fail = (sha = SHA, at = CHECKED) => smokeRecord(failOut, { base: "b", sha, at });
const base = { commit: SHA, test: "success", upload: "success", verify: "success", uploadRecord: { ...up }, smoke: pass() };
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
  ["upload ok, verify failed → published-unverified", { ...base, verify: "failure", smoke: fail() }, "published-unverified"],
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
  ["verify job green but smoke JSON says not ok → published-unverified", { ...base, smoke: fail() }, "published-unverified"],
  // #553: a published or verified state needs the receipt that proves it.
  ["upload job green but no upload receipt → outcome-uncertain, even with a passing smoke record",
    { ...base, uploadRecord: null }, "outcome-uncertain"],
  ["upload job failed and left no receipt → outcome-uncertain, not not-published",
    { ...base, upload: "failure", verify: "skipped", uploadRecord: null, smoke: null }, "outcome-uncertain"],
  ["upload job never started (skipped) and no receipt → still not-published",
    { ...base, upload: "skipped", verify: "skipped", uploadRecord: null, smoke: null }, "not-published"],
  ["verify job green but no smoke record → published-unverified", { ...base, smoke: null }, "published-unverified"],
  ["verify-only dispatch green but no smoke record → published-unverified",
    { ...base, verifyOnly: true, upload: "skipped", uploadRecord: null, smoke: null }, "published-unverified"],
  // #553: the smoke record must be about this upload.
  ["smoke checked before the upload finished → published-unverified",
    { ...base, smoke: pass(SHA, "2026-12-09T21:59:59Z") }, "published-unverified"],
  ["smoke checked at the instant the upload finished counts (same time, other precision) → published-verified",
    { ...base, smoke: pass(SHA, "2026-12-09T22:00:00.000Z") }, "published-verified"],
  ["full re-run uploaded again (attempt 2) and only attempt 1's smoke record is on file → published-unverified",
    { ...base, uploadRecord: { ...up, attempt: 2, finished_at: "2026-12-09T23:00:00Z" }, smoke: pass(), verifyAttempt: 1 }, "published-unverified"],
  ["smoke record from an older attempt than the upload, even with a later time → published-unverified",
    { ...base, uploadRecord: { ...up, attempt: 2 }, verifyAttempt: 1 }, "published-unverified"],
  ["smoke record for another commit → published-unverified", { ...base, smoke: pass(PREV) }, "published-unverified"],
  ["smoke record that names no commit → published-unverified", { ...base, smoke: pass(null) }, "published-unverified"],
  ["verify-only dispatch whose smoke record is for another commit → published-unverified",
    { ...base, verifyOnly: true, upload: "skipped", uploadRecord: null, smoke: pass(PREV) }, "published-unverified"],
  ["no commit to compare the smoke record with → published-unverified", { ...base, commit: null }, "published-unverified"],
  ["smoke record with no check time → published-unverified", { ...base, smoke: { ...pass(), checked_at: undefined } }, "published-unverified"],
  ["verify-only dispatch whose smoke record has no check time → published-unverified",
    { ...base, verifyOnly: true, upload: "skipped", uploadRecord: null, smoke: { ...pass(), checked_at: undefined } }, "published-unverified"],
  ["verify-only dispatch whose verify job was skipped is not verified by a passing smoke record on file → published-unverified",
    { ...base, verifyOnly: true, upload: "skipped", verify: "skipped", uploadRecord: null }, "published-unverified"],
  // #553: a later attempt that uploads nothing keeps what the run did.
  ["full re-run superseded before the upload; attempt 1 uploaded and verified → published-verified (unchanged)",
    { ...base, candidateSuperseded: PREV, upload: "skipped", verify: "skipped" }, "published-verified"],
  ["…attempt 1 uploaded and its verification failed → published-unverified (unchanged)",
    { ...base, candidateSuperseded: PREV, upload: "skipped", verify: "skipped", smoke: fail() }, "published-unverified"],
  ["…attempt 1 verified on a verify re-run (attempt 2) → verify-rerun-passed (unchanged)",
    { ...base, candidateSuperseded: PREV, upload: "skipped", verify: "skipped", verifyAttempt: 2 }, "verify-rerun-passed"],
  ["…attempt 1's deploy step failed with no version id → outcome-uncertain stays, not superseded",
    { ...base, candidateSuperseded: PREV, upload: "skipped", verify: "skipped", uploadRecord: upFailed, smoke: null }, "outcome-uncertain"],
  ["superseded before the upload with no receipt of any attempt → superseded",
    { ...base, candidateSuperseded: PREV, upload: "skipped", verify: "skipped", uploadRecord: null, smoke: null }, "superseded"],
  ["a verify job that failed in this attempt is not rescued by an older passing smoke record → published-unverified",
    { ...base, verify: "failure" }, "published-unverified"],
  // #553: the missing-receipt rule also holds from the second attempt on. The
  // verify job only starts after a green upload job, so a failed or cancelled
  // upload job next to a smoke record ran again after that smoke record.
  ["attempt 1 uploaded and verified; a later attempt's upload job failed and left no receipt → outcome-uncertain, not published-verified",
    { ...base, upload: "failure", verify: "skipped", latestReceiptAttempt: 1 }, "outcome-uncertain"],
  ["…same with the upload job cancelled → outcome-uncertain", { ...base, upload: "cancelled", verify: "skipped", latestReceiptAttempt: 1 }, "outcome-uncertain"],
  ["…same without the reader's receipt count (the receipt's own attempt is enough) → outcome-uncertain", { ...base, upload: "cancelled", verify: "skipped" }, "outcome-uncertain"],
  ["…same when attempt 1's verification had failed → outcome-uncertain, not published-unverified with attempt 1's version",
    { ...base, upload: "failure", verify: "skipped", smoke: fail(), latestReceiptAttempt: 1 }, "outcome-uncertain"],
  ["…same after a verify re-run (smoke of attempt 2, receipt of attempt 1, upload job then cancelled) → outcome-uncertain",
    { ...base, upload: "cancelled", verify: "skipped", verifyAttempt: 2, latestReceiptAttempt: 1 }, "outcome-uncertain"],
  ["…but a later attempt whose receipt shows the deploy step did not run keeps attempt 1's upload and verification → published-verified",
    { ...base, upload: "failure", verify: "skipped", latestReceiptAttempt: 2 }, "published-verified"],
  ["…and a later attempt that left a receipt with a version id is that upload, unverified → published-unverified",
    { ...base, upload: "failure", verify: "skipped", uploadRecord: { ...up, attempt: 2, finished_at: "2026-12-09T23:00:00Z" }, latestReceiptAttempt: 2 }, "published-unverified"],
];
for (const [name, input, want] of cases) {
  const got = endState(input);
  check(`end state: ${name}`, got === want, { got, want });
}
check("end states are the six documented ones", JSON.stringify(END_STATES) === JSON.stringify(["not-published", "outcome-uncertain", "superseded", "published-verified", "published-unverified", "verify-rerun-passed"]));

// ---- record + summary ----
const recBad = buildRecord({ commit: SHA, runId: "1", runAttempt: 1, event: "push", test: "success", upload: "success", verify: "failure",
  uploadRecord: up, smoke: smokeRecord(failOut, { base: "https://defiscoring.com", sha: SHA, at: CHECKED }), lastVerified: PREV, at: "2026-12-09T22:05:00Z" });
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
  smoke: pass(), lastVerified: PREV });
check("record: a verified release has no rollback target", recOk.end_state === "published-verified" && recOk.rollback_target === null, recOk);
check("record: says an upload receipt was read, and that the verification counts", recOk.upload.receipt === true && recOk.verify.not_counted === null, recOk);
// #553: the record states why a green job does not give a published or verified state.
const recNoReceipt = buildRecord({ commit: SHA, runId: "7", runAttempt: 1, test: "success", upload: "success", verify: "success", uploadRecord: null, smoke: null, lastVerified: PREV });
md = summaryMarkdown(recNoReceipt);
check("record: upload job green with no receipt → outcome-uncertain, no version id, rollback target named",
  recNoReceipt.end_state === "outcome-uncertain" && recNoReceipt.upload.receipt === false && !recNoReceipt.upload.version_id && recNoReceipt.rollback_target === PREV, recNoReceipt);
check("record: a passing smoke record with no upload receipt is not counted, and the record says so",
  /no upload receipt/.test(buildRecord({ commit: SHA, test: "success", upload: "success", verify: "success", uploadRecord: null, smoke: pass() }).verify.not_counted) &&
  verification({ commit: SHA, verify: "success", uploadRecord: null, smoke: pass() }).verified === false);
check("summary: a missing upload receipt is named as such, not as a failed wrangler step",
  /left no upload receipt/.test(md) && !/wrangler deploy step .* ran and ended/.test(md) && md.includes(STATE_CHECK.dashboard), md);
check("summary: …and the heading does not call a green upload job a failed upload",
  /^## .*outcome-uncertain — what the upload did is not on record/.test(md.split("\n")[0]) && !/failed part-way/.test(md) && (md.match(/^## /gm) || []).length === 1, md.split("\n")[0]);
const recStaleSmoke = buildRecord({ commit: SHA, runId: "8", runAttempt: 2, test: "success", upload: "success", verify: "success",
  uploadRecord: { ...up, attempt: 2, finished_at: "2026-12-09T23:00:00Z" }, smoke: pass(), verifyAttempt: 1, lastVerified: PREV });
md = summaryMarkdown(recStaleSmoke);
check("record: a smoke record older than the upload does not verify it, and the record says why",
  recStaleSmoke.end_state === "published-unverified" && /older than the upload/.test(recStaleSmoke.verify.not_counted) && recStaleSmoke.rollback_target === PREV, recStaleSmoke.verify);
check("summary: a verification that does not count is explained, not reported as 'verification success'",
  /does not count for this upload: .*older than the upload/.test(md) && !/is live; verification success\./.test(md), md);
check("record: a smoke record for another commit is named in the record",
  /not this commit/.test(buildRecord({ commit: SHA, test: "success", upload: "success", verify: "success", uploadRecord: up, smoke: pass(PREV) }).verify.not_counted));
check("verification: a green verify job with no smoke record is a named gap; a failed smoke run is not a gap",
  /left no smoke record/.test(verification({ commit: SHA, verify: "success", uploadRecord: up, smoke: null }).gap) &&
  verification({ commit: SHA, verify: "failure", uploadRecord: up, smoke: fail() }).gap === null &&
  verification({ commit: SHA, verify: "success", uploadRecord: up, smoke: pass() }).verified === true);
// A full re-run of an old run after main moved on: attempt 2 is superseded and
// uploads nothing, but attempt 1's receipts are still downloaded.
const recRerun = buildRecord({ commit: SHA, runId: "9", runAttempt: 2, test: "success", build: "success", candidate: "success", candidateSuperseded: PREV,
  upload: "skipped", verify: "skipped", uploadRecord: up, smoke: pass(), verifyAttempt: 1, lastVerified: PREV });
md = summaryMarkdown(recRerun);
check("record: a superseded full re-run keeps the run's original end state and upload",
  recRerun.end_state === "published-verified" && recRerun.upload.version_id === VID && recRerun.upload.finished_at === "2026-12-09T22:00:00Z" && recRerun.rollback_target === null, recRerun);
check("summary: …and says the upload is the earlier attempt's", /upload on record is attempt 1's; attempt 2 of this run uploaded nothing/.test(md), md);
// The upload job ran again in attempt 2 (still main's head), ended failed or
// cancelled and left no receipt: attempt 1's receipt and smoke record are not
// about what that job did.
for (const result of ["failure", "cancelled"]) {
  const recLost = buildRecord({ commit: SHA, runId: "9", runAttempt: 2, test: "success", build: "success", candidate: "success",
    upload: result, verify: "skipped", uploadRecord: up, smoke: pass(), verifyAttempt: 1, latestReceiptAttempt: 1, lastVerified: PREV });
  md = summaryMarkdown(recLost);
  check(`record: attempt 2's upload job ${result} with no receipt of its own → outcome-uncertain, attempt 1's version only as the earlier receipt`,
    recLost.end_state === "outcome-uncertain" && recLost.upload.receipt === false && !recLost.upload.version_id && !recLost.upload.finished_at &&
    recLost.upload.earlier_receipt?.attempt === 1 && recLost.upload.earlier_receipt.version_id === VID && recLost.upload.latest_receipt_attempt === 1 &&
    /ran again after this smoke record/.test(recLost.verify.not_counted) && recLost.rollback_target === PREV && recLost.state_check, recLost);
  check(`summary: …says which receipt is on file and does not claim attempt 2 uploaded nothing (${result})`,
    /what the upload did is not on record/.test(md.split("\n")[0]) && md.includes(`ended \`${result}\` in a later attempt than the receipt on file (attempt 1: deploy step \`success\`, version \`${VID}\`)`) &&
    !/uploaded nothing/.test(md) && !/\| Worker version id \| `/.test(md) && md.includes(STATE_CHECK.dashboard), md);
}
check("unrecordedRerun: needs a smoke record, a receipt no newer than it, and a failed or cancelled upload job; never a verify-only dispatch",
  unrecordedRerun({ upload: "failure", uploadRecord: up, smoke: pass() }) === true &&
  unrecordedRerun({ upload: "failure", uploadRecord: up, smoke: null }) === false &&
  unrecordedRerun({ upload: "success", uploadRecord: up, smoke: pass() }) === false &&
  unrecordedRerun({ upload: "skipped", uploadRecord: up, smoke: pass() }) === false &&
  unrecordedRerun({ upload: "failure", uploadRecord: up, smoke: pass(), latestReceiptAttempt: 2 }) === false &&
  unrecordedRerun({ upload: "failure", uploadRecord: up, smoke: pass(), verifyOnly: true }) === false);
// Without a smoke record a failed upload job that ran again cannot be told
// from one whose result is carried over: the receipt stays, unverified, and
// the summary does not claim the later attempt uploaded nothing.
const recCarried = buildRecord({ commit: SHA, runId: "9", runAttempt: 2, test: "success", upload: "failure", verify: "skipped", uploadRecord: up, smoke: null, latestReceiptAttempt: 1, lastVerified: PREV });
md = summaryMarkdown(recCarried);
check("summary: a failed upload job with only an earlier attempt's receipt is not said to have uploaded nothing",
  recCarried.end_state === "published-unverified" && recCarried.upload.version_id === VID && /upload on record is attempt 1's\. .*no receipt of attempt 2: if that job ran again, what it did is not on record/.test(md) && !/uploaded nothing/.test(md), md);
const recStopped = buildRecord({ commit: SHA, runId: "9", runAttempt: 2, test: "success", upload: "failure", verify: "skipped", uploadRecord: up, smoke: pass(), verifyAttempt: 1, latestReceiptAttempt: 2 });
check("summary: …but with a receipt of attempt 2 that shows the deploy step did not run, it is",
  recStopped.end_state === "published-verified" && /attempt 2 of this run uploaded nothing/.test(summaryMarkdown(recStopped)), summaryMarkdown(recStopped));
const recNone = buildRecord({ commit: SHA, test: "success", upload: "failure", verify: "skipped", uploadRecord: upSkipped });
md = summaryMarkdown(recNone);
check("summary: not-published says publication never started and production still serves the previous release",
  /not-published — publication never started/.test(md) && /still serves the previous release/.test(md), md);
const recUnsure = buildRecord({ commit: SHA, test: "success", build: "success", upload: "failure", verify: "skipped", uploadRecord: upFailed, lastVerified: PREV });
md = summaryMarkdown(recUnsure);
check("summary: a wrangler step that failed with a receipt keeps the 'failed part-way' heading", /outcome-uncertain — the upload failed part-way/.test(md.split("\n")[0]), md.split("\n")[0]);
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
      smoke: pass(v3), lastVerified: v1, migrations: m }));
    check("summary: pending migrations named with how to apply them, and that D1 was not checked",
      /Migrations since last verified \| `0002_jobs\.sql`: apply with `npm run migrate:remote`.*not checked against D1/.test(withMig), withMig);
    check("summary: unknown migration state is stated as unknown", /Migrations since last verified \| unknown/.test(summaryMarkdown(recOk)));
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
}
check("deploy.yml: the record job has full history (migrations since the last verified release)",
  /release-record:[\s\S]*?fetch-depth: 0/.test(fs.readFileSync(path.join(root, ".github/workflows/deploy.yml"), "utf8")));

// ---- consecutive unverified (hand-off to #84) ----
// Counted in publication order (#553): `generated_at` is when the record was
// written, and a re-run of the record job writes it again.
const r = (end_state, published, { id = null, generated = published, verifyOnly = false } = {}) => ({
  end_state, generated_at: generated, run: { id, attempt: 1, verify_only: verifyOnly },
  upload: verifyOnly ? { outcome: "not-run (verify-only dispatch)" } : { finished_at: published }, verify: { checked_at: published },
});
const T = (h) => `2026-12-01T${String(h).padStart(2, "0")}:00:00Z`;
check("consecutive published-unverified counted back to the last verified one, whatever the input order",
  consecutiveUnverified([r("published-unverified", T(13)), r("published-verified", T(10)), r("not-published", T(12)), r("published-unverified", T(11))]) === 2);
check("a verify re-run that passed resets the count", consecutiveUnverified([r("verify-rerun-passed", T(11)), r("published-unverified", T(10))]) === 0);
check("a verify-only dispatch that passed counts at the time it checked", consecutiveUnverified([r("published-unverified", T(10)), r("verify-rerun-passed", T(11), { verifyOnly: true })]) === 0);
check("a regenerated record of an older verified release does not hide newer unverified ones (#553)",
  consecutiveUnverified([r("published-verified", T(10), { generated: T(14) }), r("published-unverified", T(11)), r("published-unverified", T(12))]) === 2);
check("…nor does a regenerated record of an older unverified release add to a verified latest",
  consecutiveUnverified([r("published-unverified", T(10), { generated: T(14) }), r("published-verified", T(11))]) === 0);

// ---- publication order ----
{
  const order = (items) => publicationOrder(items).map((x) => x.name).join(",");
  const item = (name, published, id, extra = {}) => ({ name, run: { id, attempt: 1 }, upload: published ? { finished_at: published } : {}, generated_at: T(20), ...extra });
  check("publication order: by upload finish time, not input order, record time or run id",
    order([item("c", T(12), 1, { generated_at: T(9) }), item("a", T(10), 3, { generated_at: T(23) }), item("b", T(11), 2)]) === "a,b,c");
  check("publication order: equal times fall back to run id, then attempt",
    order([item("b", T(10), "12"), item("a", T(10), "9"), item("c", T(10), "12", { run: { id: "12", attempt: 2 } })]) === "a,b,c");
  check("publication order: no receipt → placed by run id, after every earlier run",
    order([item("u", null, 102), item("a", T(10), 101), item("b", T(11), 103)]) === "a,u,b" &&
    order([item("u", null, 104), item("a", T(10), 101), item("b", T(11), 103)]) === "a,b,u" &&
    order([item("u", null, 100), item("a", T(10), 101)]) === "u,a");
  check("publication order: neither a time nor a run id → last, never by record time",
    order([item("x", null, null, { generated_at: T(1) }), item("a", T(10), 101)]) === "a,x");
  check("publication order: a date that does not parse is no publication time", order([item("u", "soon", 100), item("a", T(10), 101)]) === "u,a");
}

// ---- artifacts of several attempts ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "release-"));
try {
  fs.writeFileSync(path.join(tmp, "upload-1.json"), JSON.stringify(up));
  fs.writeFileSync(path.join(tmp, "verify-1.json"), JSON.stringify(fail()));
  fs.writeFileSync(path.join(tmp, "verify-2.json"), JSON.stringify(pass(SHA, "2026-12-09T22:30:00Z")));
  const a = readArtifacts(tmp);
  check("artifacts: latest verify attempt wins, upload attempt kept",
    a.verifyAttempt === 2 && a.smoke.ok === true && a.uploadRecord.attempt === 1 && a.uploadRecord.version_id === VID, a);
  check("artifacts: verify re-run of a failed verification → verify-rerun-passed",
    endState({ commit: SHA, test: "success", upload: "success", verify: "success", ...a }) === "verify-rerun-passed");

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
  const q2 = spawnSync(process.execPath, [path.join(root, "scripts/release-record.mjs"), "upload", "--commit", SHA, "--outcome", "success",
    "--attempt", "1", "--run-id", "42", "--artifact-id", "7001", "--artifact-digest", DIGEST, "--wrangler-output", ndj, "--log", path.join(tmp, "missing.log"), "--out", path.join(tmp, "u2.json")],
    { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" } });
  const u2 = fs.existsSync(path.join(tmp, "u2.json")) ? JSON.parse(fs.readFileSync(path.join(tmp, "u2.json"), "utf8")) : null;
  check("CLI upload: the receipt names its run and the artifact digest (#553)",
    q2.status === 0 && u2?.run_id === "42" && u2.artifact_id === "7001" && u2.artifact_digest === DIGEST, { status: q2.status, err: q2.stderr, u2 });

  // #553: a later attempt that uploaded nothing does not replace the receipt
  // of the upload the run made.
  const multi = fs.mkdtempSync(path.join(os.tmpdir(), "release-multi-"));
  try {
    fs.writeFileSync(path.join(multi, "upload-1.json"), JSON.stringify(upBound));
    fs.writeFileSync(path.join(multi, "verify-1.json"), JSON.stringify(pass()));
    fs.writeFileSync(path.join(multi, "upload-2.json"), JSON.stringify({ ...upStale, attempt: 2, run_id: "42", finished_at: "2026-12-10T09:00:00Z" }));
    let m = readArtifacts(multi, { runId: "42" });
    check("artifacts: attempt 2 superseded at the last guard keeps attempt 1's upload receipt",
      m.uploadRecord.attempt === 1 && m.uploadRecord.version_id === VID && m.uploadRecord.finished_at === "2026-12-09T22:00:00Z", m.uploadRecord);
    check("…so the run stays published-verified instead of turning superseded",
      endState({ commit: SHA, test: "success", upload: "success", verify: "skipped", ...m }) === "published-verified",
      endState({ commit: SHA, test: "success", upload: "success", verify: "skipped", ...m }));
    fs.writeFileSync(path.join(multi, "upload-2.json"), JSON.stringify({ ...upSkipped, attempt: 2, run_id: "42" }));
    m = readArtifacts(multi, { runId: "42" });
    check("artifacts: attempt 2 stopped before wrangler keeps attempt 1's upload receipt", m.uploadRecord.attempt === 1 && m.uploadRecord.version_id === VID, m.uploadRecord);
    check("…and, its receipt being on file (deploy step skipped), the failed upload job leaves the run published-verified",
      m.latestReceiptAttempt === 2 && endState({ commit: SHA, test: "success", upload: "failure", verify: "skipped", ...m }) === "published-verified", m);
    fs.writeFileSync(path.join(multi, "upload-2.json"), JSON.stringify({ ...upBound, attempt: 2, version_id: "22222222-2222-4222-8222-222222222222", finished_at: "2026-12-10T09:00:00Z" }));
    m = readArtifacts(multi, { runId: "42" });
    check("artifacts: attempt 2 that uploaded again is the upload on record, and attempt 1's smoke record no longer verifies it",
      m.uploadRecord.attempt === 2 && m.verifyAttempt === 1 && endState({ commit: SHA, test: "success", upload: "success", verify: "skipped", ...m }) === "published-unverified", m);
    check("artifacts: a receipt written for another run is not this run's evidence",
      readArtifacts(multi, { runId: "43" }).uploadRecord === null && readArtifacts(multi).uploadRecord.attempt === 2);
    fs.rmSync(path.join(multi, "upload-2.json"));
    const out2 = path.join(multi, "release-record.json");
    // Only attempt 1's receipt and smoke record are left. An upload job that
    // ran again in attempt 2 and ended failed or cancelled wrote neither.
    m = readArtifacts(multi, { runId: "42" });
    check("artifacts: the newest attempt that left a receipt is reported", m.latestReceiptAttempt === 1 && m.uploadRecord.attempt === 1 && m.verifyAttempt === 1, m);
    check("artifacts: attempt 2's upload job failed or cancelled with no upload-2.json → outcome-uncertain, not attempt 1's published-verified",
      endState({ commit: SHA, test: "success", upload: "failure", verify: "skipped", ...m }) === "outcome-uncertain" &&
      endState({ commit: SHA, test: "success", upload: "cancelled", verify: "skipped", ...m }) === "outcome-uncertain" &&
      endState({ commit: SHA, test: "success", upload: "skipped", verify: "skipped", ...m }) === "published-verified");
    const fin = (runId, { attempt = "1", upload: uploadResult = "success", verify: verifyResult = "success" } = {}) => spawnSync(process.execPath, [path.join(root, "scripts/release-record.mjs"), "finalize", "--dir", multi, "--commit", SHA,
      "--event", "push", "--run-id", runId, "--run-attempt", attempt, "--test", "success", "--upload", uploadResult, "--verify", verifyResult, "--out", out2],
      { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
    for (const result of ["failure", "cancelled"]) {
      const g = fin("42", { attempt: "2", upload: result, verify: "skipped" }); const rec3 = JSON.parse(fs.readFileSync(out2, "utf8"));
      check(`CLI finalize: attempt 2, upload job ${result}, no receipt of attempt 2 → outcome-uncertain with no version id of its own`,
        g.status === 0 && rec3.end_state === "outcome-uncertain" && rec3.upload.receipt === false && !rec3.upload.version_id &&
        rec3.upload.earlier_receipt.version_id === VID && /^## .*what the upload did is not on record/.test(g.stdout), { status: g.status, err: g.stderr, rec3 });
    }
    let f = fin("42"); let rec2 = JSON.parse(fs.readFileSync(out2, "utf8"));
    check("CLI finalize: pairs the receipt of its own run", f.status === 0 && rec2.end_state === "published-verified" && rec2.upload.run_id === "42" && rec2.upload.artifact_digest === DIGEST, rec2);
    f = fin("43"); rec2 = JSON.parse(fs.readFileSync(out2, "utf8"));
    check("CLI finalize: refuses to pair another run's receipt → outcome-uncertain, no version id", f.status === 0 && rec2.end_state === "outcome-uncertain" && rec2.upload.receipt === false && !rec2.upload.version_id, rec2);
  } finally {
    fs.rmSync(multi, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- #553: the per-run rollback plan agrees with the ledger ----
{
  const PV = "1111aaaa-0000-4000-8000-000000000000", PD = "a".repeat(64);
  const priorUp = uploadSummary({ commit: PREV, outcome: "success", attempt: 1, runId: "40", artifactId: "6001", artifactDigest: PD, wranglerOutput: "", log: `Current Version ID: ${PV}`, at: "2026-12-08T10:00:00Z" });
  const priorRec = (over = {}) => buildRecord({ commit: PREV, runId: "40", runAttempt: 1, event: "push", test: "success", build: "success", candidate: "success",
    artifactId: "6001", artifactDigest: PD, upload: "success", verify: "success", uploadRecord: priorUp, smoke: pass(PREV, "2026-12-08T10:01:00Z"), at: "2026-12-08T10:02:00Z", ...over });
  const verifiedPrior = priorRec();
  const plan = (prior) => rollbackPlan({ state: "published-unverified", lastVerified: PREV, prior, priorRunId: "40" });
  let pl = plan(verifiedPrior);
  check("#553 rollback plan: a verified prior record with a version id and an artifact digest names version, digest, run and attempt",
    verifiedPrior.end_state === "published-verified" && pl.target_version_id === PV && pl.target_artifact_digest === PD && pl.target_run_id === "40" && pl.target_run_attempt === 1
    && pl.target_excluded === null && pl.steps[0].includes(PV), pl);
  const unverifiedPrior = priorRec({ verify: "failure", smoke: fail(PREV, "2026-12-08T10:01:00Z") });
  pl = plan(unverifiedPrior);
  check("#553 rollback plan: a prior record that is published-unverified names no version (gap C probe 10)",
    unverifiedPrior.end_state === "published-unverified" && pl.target_version_id === null && pl.target_artifact_digest === null
    && pl.target_excluded === "not verified (published-unverified)" && /not a confirmed rollback target/.test(pl.steps[0]), pl);
  pl = plan(priorRec({ artifactDigest: null, uploadRecord: { ...priorUp, artifact_digest: null } }));
  check("#553 rollback plan: a verified prior with no artifact digest names no version", pl.target_version_id === null && pl.target_excluded === "no artifact digest on record", pl);
  pl = plan(priorRec({ uploadRecord: { ...priorUp, version_id: null }, upload: "success" }));
  check("#553 rollback plan: a prior with no Worker version id names none", pl.target_version_id === null && /version id|not verified/.test(pl.target_excluded), pl);
  pl = plan({ ...verifiedPrior, commit: SHA });
  check("#553 rollback plan: evidence for another commit than the named one does not count", pl.target_version_id === null && /names 0123456789ab, not fedcba987654/.test(pl.target_excluded), pl);
  pl = plan({ schema: 1, component: "worker", rollback_target: null });
  check("#553 rollback plan: the ledger naming no target is said as such", pl.target_version_id === null && pl.target_excluded === "the ledger names no rollback target", pl);
  pl = plan(null);
  check("#553 rollback plan: with no evidence fetched, the version id is unknown (unchanged)", pl.target_version_id === null && pl.target_excluded === null && /Find the version/.test(pl.steps[0]) && pl.target_run_id === "40", pl);
  check("#553 rollback plan: a verify-only record is never evidence of a release", priorEntry({ ...verifiedPrior, run: { ...verifiedPrior.run, verify_only: true } }) === null);
  // The ledger's target, as `release-ledger.mjs rollback-target` prints it, is what the plan names.
  const later = priorRec({ runId: "41", uploadRecord: { ...priorUp, run_id: "41", finished_at: "2026-12-08T12:00:00Z" }, smoke: pass(PREV, "2026-12-08T12:01:00Z"), at: "2026-12-08T12:02:00Z" });
  const failedRecheck = buildRecord({ commit: PREV, runId: "45", runAttempt: 1, event: "workflow_dispatch", test: "success", upload: "skipped", verify: "failure", verifyOnly: true,
    smoke: fail(PREV, "2026-12-08T13:00:00Z"), at: "2026-12-08T13:01:00Z" });
  const target = rollbackTargetOf([verifiedPrior, later, failedRecheck], { excludeRun: "42" });
  pl = plan(target);
  check("#553 rollback plan and ledger agree: the upload whose latest re-check failed is passed over, and both name the earlier verified upload",
    target.rollback_target?.run_id === "40" && target.passed_over.length === 1 && target.passed_over[0].run_id === "41" && /latest check failed/.test(target.passed_over[0].reason)
    && pl.target_run_id === "40" && pl.target_version_id === PV && pl.target_artifact_digest === PD, { target, pl });
  pl = plan(rollbackTargetOf([later, failedRecheck], { excludeRun: "42" }));
  check("#553 …and with no other verified upload, neither names a version", pl.target_version_id === null && pl.target_excluded === "the ledger names no rollback target", pl);
  const t2 = rollbackTargetOf([verifiedPrior, later], { excludeRun: "42" });
  pl = plan(t2);
  check("#553 …and with the re-check gone, both name run 41's upload: same commit, version, digest and attempt",
    t2.rollback_target.run_id === "41" && pl.target_run_id === "41" && pl.target_version_id === t2.rollback_target.version_id && pl.target_artifact_digest === PD && pl.target_run_attempt === 1, { t2, pl });
  check("#553 the asking run's own records are left out of the target", rollbackTargetOf([verifiedPrior, later], { excludeRun: "41" }).rollback_target.run_id === "40");
  const recWithPlan = buildRecord({ commit: SHA, runId: "42", runAttempt: 1, test: "success", upload: "success", verify: "failure", uploadRecord: upBound, smoke: fail(),
    lastVerified: PREV, lastVerifiedRecord: t2, lastVerifiedRun: "41" });
  check("#553 the record's rollback plan carries target_artifact_digest and target_run_attempt, and the summary names the version",
    recWithPlan.rollback.target_artifact_digest === PD && recWithPlan.rollback.target_run_attempt === 1 && summaryMarkdown(recWithPlan).includes(PV), recWithPlan.rollback);
  // The CLIs end to end: the ledger prints the target, finalize reads it.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "release-target-"));
  try {
    fs.mkdirSync(path.join(dir, "records"));
    fs.writeFileSync(path.join(dir, "records", "40.json"), JSON.stringify(verifiedPrior));
    fs.writeFileSync(path.join(dir, "records", "41.json"), JSON.stringify(later));
    const ghOut = path.join(dir, "gh-out"), tgt = path.join(dir, "target.json");
    const c = spawnSync(process.execPath, [path.join(root, "scripts/release-ledger.mjs"), "rollback-target", "--dir", path.join(dir, "records"), "--exclude-run", "42", "--out", tgt, "--github-output", ghOut], { encoding: "utf8" });
    const printed = (() => { try { return JSON.parse(c.stdout); } catch { return null; } })();
    check("CLI rollback-target: prints the ledger's target as JSON, writes it, and sets sha/run outputs",
      c.status === 0 && printed?.rollback_target?.run_id === "41" && JSON.parse(fs.readFileSync(tgt, "utf8")).rollback_target.commit === PREV
      && fs.readFileSync(ghOut, "utf8") === `sha=${PREV}\nrun=41\n`, { status: c.status, err: c.stderr });
    fs.mkdirSync(path.join(dir, "arts"));
    fs.writeFileSync(path.join(dir, "arts", "upload-1.json"), JSON.stringify(upBound));
    fs.writeFileSync(path.join(dir, "arts", "verify-1.json"), JSON.stringify(fail()));
    const out = path.join(dir, "release-record.json");
    const f = spawnSync(process.execPath, [path.join(root, "scripts/release-record.mjs"), "finalize", "--dir", path.join(dir, "arts"), "--commit", SHA, "--run-id", "42", "--run-attempt", "1",
      "--test", "success", "--upload", "success", "--verify", "failure", "--last-verified", PREV, "--last-verified-run", "41", "--last-verified-record", tgt, "--out", out],
      { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
    const rec = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
    check("CLI finalize with --last-verified-record <rollback-target output>: the plan names the ledger's version and digest",
      f.status === 0 && rec?.rollback?.target_version_id === PV && rec.rollback.target_artifact_digest === PD && rec.rollback.target_run_id === "41", { status: f.status, err: f.stderr, rb: rec?.rollback });
    const bad = spawnSync(process.execPath, [path.join(root, "scripts/release-ledger.mjs"), "rollback-target"], { encoding: "utf8" });
    check("CLI rollback-target: no --dir is a usage error (exit 2)", bad.status === 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// ---- #81/#132: the receipt carries what the upload verified ----
{
  const SITE = "c".repeat(64), BUNDLE = "d".repeat(64);
  const u = uploadSummary({ commit: SHA, outcome: "success", attempt: 1, runId: "42", artifactDigest: DIGEST, siteSha256: SITE, bundleSha256: `sha256:${BUNDLE}`,
    compatibilityDate: "2025-04-01", validationEvidence: "validate-run-9/1", wranglerOutput: NDJSON, log: LOG, at: "2026-12-09T22:00:00Z" });
  check("#81 receipt: site and bundle digests, compatibility date and validation evidence id",
    u.site_sha256 === SITE && u.bundle_sha256 === BUNDLE && u.compatibility_date === "2025-04-01" && u.validation_evidence === "validate-run-9/1", u);
  const junk = uploadSummary({ commit: SHA, outcome: "success", siteSha256: "not-a-digest", bundleSha256: "", compatibilityDate: "April", wranglerOutput: NDJSON, log: LOG });
  check("#81 receipt: a value of the wrong shape is recorded as null, never guessed", junk.site_sha256 === null && junk.bundle_sha256 === null && junk.compatibility_date === null && junk.validation_evidence === null, junk);
  check("#81 receipts written before #81 still read: the fields are null in the ledger entry",
    ledgerEntry(buildRecord({ commit: SHA, runId: "42", runAttempt: 1, test: "success", upload: "success", verify: "success", uploadRecord: upBound, smoke: pass() })).site_sha256 === null);
  const rec = buildRecord({ commit: SHA, runId: "42", runAttempt: 1, test: "success", upload: "success", verify: "success", uploadRecord: u, smoke: pass() });
  const e = buildLedger([rec]).current;
  check("#81 the record and the ledger entry carry them, as a Worker entry",
    rec.upload.site_sha256 === SITE && e.component === "worker" && e.site_sha256 === SITE && e.bundle_sha256 === BUNDLE && e.compatibility_date === "2025-04-01" && e.validation_evidence === "validate-run-9/1", e);
  check("#81 compatibility date read from a wrangler config (JSONC)", compatibilityDateOf('{\n  // c\n  "name": "x",\n  "compatibility_date": "2025-04-01",\n}') === "2025-04-01" && compatibilityDateOf("{}") === null);
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "release-81-"));
  try {
    const cfg = path.join(tmp2, "wrangler.release.jsonc"); fs.writeFileSync(cfg, '{ "compatibility_date": "2025-04-01" }');
    const q = spawnSync(process.execPath, [path.join(root, "scripts/release-record.mjs"), "upload", "--commit", SHA, "--outcome", "success", "--attempt", "1", "--run-id", "42",
      "--artifact-digest", DIGEST, "--site-sha256", SITE, "--bundle-sha256", BUNDLE, "--wrangler-config", cfg, "--validation-evidence", "ev-1",
      "--wrangler-output", path.join(tmp2, "none"), "--log", path.join(tmp2, "none"), "--out", path.join(tmp2, "u.json")], { encoding: "utf8", env: { ...process.env, GITHUB_OUTPUT: "", GITHUB_STEP_SUMMARY: "" } });
    const got = fs.existsSync(path.join(tmp2, "u.json")) ? JSON.parse(fs.readFileSync(path.join(tmp2, "u.json"), "utf8")) : null;
    check("CLI upload: --site-sha256, --bundle-sha256, --wrangler-config and --validation-evidence reach the receipt",
      q.status === 0 && got?.site_sha256 === SITE && got.bundle_sha256 === BUNDLE && got.compatibility_date === "2025-04-01" && got.validation_evidence === "ev-1", { status: q.status, err: q.stderr, got });
  } finally { fs.rmSync(tmp2, { recursive: true, force: true }); }
}

// ---- #81/#132: a Pages release record, a separate identity ----
{
  const REV = "2".repeat(40), DIG = "e".repeat(64), DEP = "3f0c7e1a-0000-4000-8000-000000000000", URL = "https://3f0c7e1a.defiscoring.pages.dev";
  const detailed = (id = DEP, commit = REV) => JSON.stringify({ type: "pages-deploy-detailed", version: 1, pages_project: "defiscoring", deployment_id: id, url: URL,
    alias: "https://defiscoring.pages.dev", environment: "production", production_branch: "main", deployment_trigger: { metadata: { commit_hash: commit } } });
  const ndj = [JSON.stringify({ type: "wrangler-session", wrangler_version: "4.172.1" }), detailed()].join("\n");
  const pu = (over = {}) => ({ ...pagesUploadSummary({ revision: REV, digest: DIG, outcome: "success", attempt: 1, runId: "77", wranglerOutput: ndj, at: "2026-12-10T10:00:00Z" }), ...over });
  const pv = (over = {}, checks = { "immutable-url": "success", "production-alias": "success" }) =>
    ({ ...pagesVerifySummary({ revision: REV, deploymentId: DEP, url: URL, checks, attempt: 1, at: "2026-12-10T10:03:00Z" }), ...over });
  const prec = (over = {}) => buildPagesRecord({ commit: REV, runId: "77", runAttempt: 1, event: "push", build: "success", upload: "success", verify: "success", digest: DIG,
    uploadRecord: pu(), smoke: pv(), at: "2026-12-10T10:04:00Z", ...over });
  check("Pages receipt: deployment id, immutable url, environment and deployed commit from wrangler's output; digest and run bound",
    pu().component === "pages" && pu().deployment_id === DEP && pu().url === URL && pu().environment === "production" && pu().deployed_commit === REV && pu().digest === DIG && pu().run_id === "77"
    && parsePagesDeploy("x\n" + detailed("other")).deployment_id === "other" && parsePagesDeploy("") === null, pu());
  check("Pages verify record: a pass needs every check to have succeeded, and at least one", pv().ok === true && pv({}, {}).ok === false && pv({}, { "immutable-url": "success", "production-alias": "failure" }).ok === false);
  let pr = prec();
  check("Pages record: uploaded and verified → published-verified, with the same end-state vocabulary as the Worker", pr.end_state === "published-verified" && END_STATES.includes(pr.end_state) && pr.component === "pages", pr);
  pr = prec({ verify: "failure", smoke: pv({}, { "immutable-url": "success", "production-alias": "failure" }) });
  check("Pages record: verification failed → published-unverified, naming the failing check", pr.end_state === "published-unverified" && pr.verify.failing_checks.join() === "production-alias", pr.verify);
  pr = prec({ smoke: pv({ deployment_id: "another-deployment" }) });
  check("Pages record: a passing check of another deployment of the same revision verifies nothing", pr.end_state === "published-unverified" && /another-deployment, not 3f0c7e1a/.test(pr.verify.not_counted), pr.verify);
  pr = prec({ smoke: pv({ checked_at: "2026-12-10T09:59:00Z" }) });
  check("Pages record: a check older than the upload verifies nothing", pr.end_state === "published-unverified" && /older than the upload/.test(pr.verify.not_counted), pr.verify);
  pr = prec({ upload: "failure", verify: "skipped", smoke: null, uploadRecord: pu({ outcome: "skipped", deployment_id: null, url: null }) });
  check("Pages record: a pre-upload check failed (upload step skipped) → not-published", pr.end_state === "not-published", pr);
  pr = prec({ upload: "failure", verify: "skipped", smoke: null, uploadRecord: pu({ outcome: "failure", deployment_id: null, url: null }) });
  check("Pages record: the upload step failed with no deployment id → outcome-uncertain", pr.end_state === "outcome-uncertain", pr);
  pr = prec({ upload: "success", verify: "skipped", smoke: null, uploadRecord: null });
  check("Pages record: an upload job that left no receipt → outcome-uncertain", pr.end_state === "outcome-uncertain" && pr.upload.receipt === false, pr);
  {
    const NEWER = "b".repeat(40);
    let sp = prec({ upload: "skipped", verify: "skipped", smoke: null, uploadRecord: null, superseded: NEWER });
    check("Pages record: superseded before the upload (current job) → superseded, not not-published, naming the newer head",
      sp.end_state === "superseded" && sp.candidate.superseded_by === NEWER, sp);
    sp = prec({ upload: "success", verify: "skipped", smoke: null, uploadRecord: pu({ outcome: "skipped", deployment_id: null, url: null }), superseded: NEWER });
    check("Pages record: superseded by the late check inside the production job (no deployment) → superseded", sp.end_state === "superseded", sp);
    sp = prec({ superseded: NEWER });
    check("Pages record: a deployment that went out is never relabelled superseded", sp.end_state === "published-verified", sp);
    sp = prec({ upload: "skipped", verify: "skipped", smoke: null, uploadRecord: null, superseded: "not-a-sha" });
    check("Pages record: a superseded value that is not a 40-hex sha is ignored", sp.end_state !== "superseded" && sp.candidate.superseded_by === null, sp);
  }
  check("Pages summary names the deployment and the end state", /published-verified/.test(pagesSummaryMarkdown(prec())) && pagesSummaryMarkdown(prec()).includes(DEP));
  // Separate Worker and Pages identities in one ledger.
  const wrec = buildRecord({ commit: SHA, runId: "42", runAttempt: 1, test: "success", upload: "success", verify: "success", uploadRecord: upBound, smoke: pass() });
  const L = buildLedger([prec(), wrec, prec({ runId: "78", uploadRecord: pu({ run_id: "78", finished_at: "2026-12-10T11:00:00Z", deployment_id: "newer" }), verify: "failure",
    smoke: pv({ deployment_id: "newer", checked_at: "2026-12-10T11:03:00Z" }, { "immutable-url": "failure" }), at: "2026-12-10T11:04:00Z" })]);
  check("ledger: Worker and Pages entries are separate; each has its own current release and rollback target",
    L.entries.length === 1 && L.current.commit === SHA && L.rollback_target.commit === SHA && L.pages.entries.length === 2 && L.pages.current.deployment_id === "newer"
    && L.pages.rollback_target.deployment_id === DEP && L.pages.rollback_target.artifact_digest === DIG && L.pages.rollback_target.component === "pages" && !("version_id" in L.pages.rollback_target), L.pages);
  check("ledger: a Pages entry with no deployment id is not a rollback target",
    rollbackExcluded({ ...L.pages.rollback_target, deployment_id: null }) === "no Pages deployment id on record");
  {
    // A record that calls itself verified on a check of another deployment of
    // the same revision (one written before the record-level check, or edited):
    // the ledger checks the deployment id again and keeps it from being a target.
    const forged = { ...prec(), end_state: "published-verified", verify: { ...prec().verify, deployment_id: "another-deployment" } };
    const e = ledgerEntry(forged);
    check("ledger: a 'verified' Pages record whose check names another deployment has a verification gap and is no rollback target",
      /another-deployment, not 3f0c7e1a/.test(e.verification_gap ?? "") && e.last_verify === null && rollbackExcluded(e) != null
      && rollbackTargetOf([forged], { component: "pages" }).rollback_target == null, { e, why: rollbackExcluded(e) });
  }
  check("rollback-target --component pages names the Pages target", rollbackTargetOf([prec(), wrec], { component: "pages" }).rollback_target.deployment_id === DEP);
  // The CLIs as pages.yml calls them.
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "pages-record-"));
  try {
    const cli = (...a) => spawnSync(process.execPath, [path.join(root, "scripts/release-record.mjs"), ...a], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "", GITHUB_OUTPUT: "" } });
    fs.writeFileSync(path.join(d, "w.ndjson"), ndj);
    const a = cli("pages-upload", "--revision", REV, "--digest", DIG, "--outcome", "success", "--attempt", "1", "--run-id", "77", "--wrangler-output", path.join(d, "w.ndjson"), "--out", path.join(d, "pages-upload-1.json"));
    const b = cli("pages-verify", "--revision", REV, "--deployment-id", DEP, "--url", URL, "--check", "immutable-url=success", "--check", "production-alias=success", "--attempt", "1", "--out", path.join(d, "pages-verify-1.json"));
    const c = cli("pages-finalize", "--dir", d, "--revision", REV, "--digest", DIG, "--build", "success", "--upload", "success", "--verify", "success", "--run-id", "77", "--run-attempt", "1", "--out", path.join(d, "pages-release-record.json"));
    const out = fs.existsSync(path.join(d, "pages-release-record.json")) ? JSON.parse(fs.readFileSync(path.join(d, "pages-release-record.json"), "utf8")) : null;
    check("CLI pages-upload → pages-verify → pages-finalize writes a verified Pages record bound to the deployment",
      a.status === 0 && b.status === 0 && c.status === 0 && out?.end_state === "published-verified" && out.upload.deployment_id === DEP && out.verify.deployment_id === DEP
      && buildLedger([out]).pages.rollback_target?.deployment_id === DEP, { a: a.stderr, b: b.stderr, c: c.stderr, out });
    // A build that failed or was cancelled: still a record the ledger can read.
    const o = path.join(d, "failed-build.json"), empty = path.join(d, "none"); fs.mkdirSync(empty);
    const f = cli("pages-finalize", "--dir", empty, "--revision", REV, "--digest", "", "--build", "failure", "--upload", "skipped", "--verify", "skipped", "--run-id", "77", "--run-attempt", "1", "--superseded", "", "--out", o);
    const fr = fs.existsSync(o) ? JSON.parse(fs.readFileSync(o, "utf8")) : null;
    check("CLI pages-finalize after a failed build records the commit as not-published", f.status === 0 && fr?.commit === REV && fr.end_state === "not-published", { f: f.stderr, fr });
    const o2 = path.join(d, "no-commit.json"), n = cli("pages-finalize", "--dir", empty, "--revision", "", "--build", "failure", "--upload", "skipped", "--verify", "skipped", "--run-id", "77", "--out", o2);
    check("CLI pages-finalize without a commit is refused and writes nothing", n.status === 2 && /needs --revision/.test(n.stderr) && !fs.existsSync(o2), n.stderr);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

// ---- consecutive unverified: verify-only checks (decision recorded, #84) ----
// A failed verify_only check of the live release is one more unverified
// result, a passing one resets the count, and one that left no smoke record
// counts as failed: the count never hides a failed or missing check. Whether
// #84 should count only unverified publications is the owner's call.
check("consecutive unverified: failed verify_only checks of the live release count (decision recorded)",
  consecutiveUnverified([r("published-verified", T(10)), r("published-unverified", T(11), { verifyOnly: true }), r("published-unverified", T(12), { verifyOnly: true })]) === 2);
check("consecutive unverified: a verify_only run that left no smoke record counts as unverified",
  consecutiveUnverified([r("published-verified", T(10)), { ...r("published-unverified", T(11), { verifyOnly: true }), verify: { checked_at: null } }]) === 1);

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
{
  const step = (upload.match(/- name: Record upload result\n([\s\S]*?)(?=\n      - |$)/) || [])[1] || "";
  check("deploy.yml: the upload receipt names its run and the artifact it uploaded (#553)",
    /--run-id "\$GITHUB_RUN_ID"/.test(step) && /--artifact-id "\$\{\{ needs\.build\.outputs\.artifact_id \}\}"/.test(step) &&
    /--artifact-digest "\$\{\{ needs\.build\.outputs\.artifact_digest \}\}"/.test(step), step);
}
check("deploy.yml: release-record runs always and publishes the record artifact",
  /if: \$\{\{ always\(\) \}\}/.test(record) && /name: release-record\b/.test(record) && /release-record\.mjs finalize/.test(record));
check("deploy.yml: a started run is never cancelled (pending runs only are superseded)", /cancel-in-progress: false/.test(wf));
check("deploy.yml: workflow_dispatch offers verify_only and commit", /verify_only:[\s\S]*type: boolean/.test(wf) && /\n      commit:/.test(wf));

// ---- deploy audit: production controls, one build path, pinning ----
const build = job("build");
check("deploy.yml: one production concurrency group for every run that can publish; read-only runs get their own",
  /group: \$\{\{ \(github\.ref == 'refs\/heads\/main' && !inputs\.verify_only\) && 'deploy-production' \|\| format\('deploy-readonly-\{0\}', github\.run_id\) \}\}/.test(wf));
check("deploy.yml: upload runs in the production environment", /environment:\s*\n\s+name: production/.test(upload));
check("deploy.yml: build needs test and browser, upload needs build (both gates stay blocking)",
  /needs: \[test, browser\]/.test(build) && /needs: build\b/.test(job("candidate")) && /needs: \[build, candidate\]/.test(upload));
check("deploy.yml: build is credential-free and runs the PR dry-run gate on the deploy candidate",
  !/secrets\./.test(build) && /CLOUDFLARE_API_TOKEN: ''/.test(build) && /scripts\/check-dryrun\.mjs --run/.test(build) &&
  /release-assets\.mjs manifest --sha "\$GITHUB_SHA"/.test(build));
// The stamp is the Node build's own release.json (worker target, from
// GITHUB_SHA); release-assets manifest refuses any other commit (#79).
check("deploy.yml: the build stamps release.json itself (no separate printf), and wrangler builds the worker target with check-publish",
  !/printf[^\n]*release\.json/.test(build) &&
    /"command": "node scripts\/build-site\.mjs --target worker --out _site && node scripts\/release-assets\.mjs check-publish --site _site"/.test(fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8")));
check("deploy.yml: the job holding the token runs no build tool (no Ruby, Bundler or Jekyll) and deploys the build-free config",
  !/setup-ruby|bundle exec|jekyll build/.test(upload.replace(/^\s*#.*$/gm, "")) && /wrangler deploy --config wrangler\.release\.jsonc/.test(upload));
check("deploy.yml: upload verifies the candidate's _site and bundle against build before deploying",
  upload.indexOf("release-assets.mjs verify") > -1 && upload.indexOf("release-assets.mjs verify") < upload.indexOf("npx --no-install wrangler deploy"));
check("deploy.yml: the stale-run guard sits right before the deploy step, which is skipped when superseded",
  upload.indexOf("commits/main") > upload.indexOf("release-assets.mjs verify") && upload.indexOf("commits/main") < upload.indexOf("npx --no-install wrangler deploy") &&
  /id: upload\n\s+if: steps\.current\.outputs\.superseded == ''/.test(upload));
check("deploy.yml: verify does not run for a superseded upload", /needs\.upload\.outputs\.superseded == ''/.test(verify));
check("deploy.yml: no unconditional 'nothing was published' claim", !/nothing was published/i.test(wf));
// Expectation change (#553, S03): the rollback target is the ledger's, not the
// newest run whose upload and verify jobs both succeeded.
check("deploy.yml: the rollback target is the release ledger's, from the deploy runs' own records, leaving this run out",
  /release-evidence\.mjs collect --repo "\$GITHUB_REPOSITORY" --workflow deploy\.yml --branch main/.test(record)
  && /release-ledger\.mjs rollback-target --dir "\$RUNNER_TEMP\/records" --exclude-run "\$GITHUB_RUN_ID"/.test(record)
  && /--github-output "\$GITHUB_OUTPUT"/.test(record) && !/\.conclusion == "success"/.test(record));
const uses = [...wf.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1]);
// The one exception is a workflow file of this commit, which has no ref to pin.
check("deploy.yml: every action is pinned to a full commit SHA", uses.length > 1 && uses.filter((u) => u !== "./.github/workflows/tests.yml").every((u) => /@[0-9a-f]{40}$/.test(u)), uses);
const checkouts = wf.split(/\n\s+- uses: /).filter((s) => s.startsWith("actions/checkout@"));
check("deploy.yml: every checkout drops the Git credential (persist-credentials: false)",
  checkouts.length >= 5 && checkouts.every((c) => /persist-credentials: false/.test(c.split(/\n\s+- /)[0])), checkouts.length);
check("deploy.yml: workflow token stays contents: read", /^permissions:\n  contents: read\n/m.test(wf) && !/contents: write/.test(wf));
check("deploy.yml: no Ruby, Bundler or Jekyll anywhere (retired, #79)", !/setup-ruby|ruby-version|bundle exec|jekyll build/.test(wf.replace(/^\s*#.*$/gm, "")));
check("deploy.yml: the build job runs every PR gate on the candidate — dry-run, its negative fixtures and the browser checks",
  /check-dryrun\.mjs --run/.test(build) && /test\/dryrun\.mjs --live/.test(build) && /scripts\/browser-install\.sh chromium/.test(build) && /test\/onboarding-a11y\.cjs/.test(build));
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
check("deploy.yml: the schema gate reads the reviewed evidence manifest with --require, never a database credential (#550)",
  /release-schema-gate\.mjs --manifest release\/d1-evidence\.json --require/.test(candidate) && !/D1_SCHEMA_READY_THROUGH/.test(candidate) && !/d1 (execute|migrations)/.test(wf));
check("deploy.yml: the maximum evidence age is the owner's 7 days unless a variable overrides it (#550, owner 2026-12-24)",
  (wf.match(/D1_EVIDENCE_MAX_AGE_HOURS: \$\{\{ vars\.D1_EVIDENCE_MAX_AGE_HOURS \|\| '168' \}\}/g) || []).length === 2);
check("deploy.yml: upload re-checks the same evidence after approval, before anything is uploaded (#550)",
  /--expect-sha256 "\$EXPECT"/.test(upload) && /EXPECT: \$\{\{ needs\.candidate\.outputs\.evidence_sha256 \}\}/.test(upload)
  && upload.indexOf("--expect-sha256") < upload.indexOf("release-record.mjs upload"));
check("deploy.yml: the release record carries the evidence hash and capture time (#550)",
  /--schema-evidence "\$RUNNER_TEMP\/schema-evidence\.json"/.test(wf) && /evidence_taken_at/.test(wf));
check("deploy.yml: upload downloads the candidate by immutable artifact id, failing on a digest mismatch",
  /artifact-ids: \$\{\{ needs\.build\.outputs\.artifact_id \}\}/.test(upload) && /digest-mismatch: error/.test(upload) && /artifact_id: \$\{\{ steps\.candidate-artifact\.outputs\.artifact-id \}\}/.test(build));
check("deploy.yml: only the browser INSTALL is retried, never the browser check",
  // #579: the shared scripts/browser-install.sh retries the install only.
  /run: scripts\/browser-install\.sh chromium\n/.test(build) && /node scripts\/browser-revision\.mjs chromium/.test(build) &&
  !/continue-on-error/.test(build) && /- name: Onboarding and drawer accessibility \(browser\)\n\s+run: node test\/onboarding-a11y\.cjs\n/.test(build));
check("deploy.yml: the record carries candidate, schema and artifact evidence",
  /--candidate "\$\{\{ needs\.candidate\.result \}\}"/.test(record) && /--schema/.test(record) && /--artifact-id/.test(record) && /needs: \[test, browser, build, candidate, upload, verify\]/.test(wf) &&
  // A failed browser job is recorded as a failed test gate, not as "skipped".
  record.includes(`--test "\${{ needs.test.result == 'success' && needs.browser.result || needs.test.result }}"`));
check("deploy.yml: the release contract fixtures are part of the blocking test job", /node test\/worker-release-contract\.mjs/.test(test));
check("deploy.yml: the record job passes the ledger's rollback target to finalize as the rollback evidence",
  /--out "\$RUNNER_TEMP\/prior-record\.json"/.test(record) && /--last-verified-record "\$RUNNER_TEMP\/prior-record\.json"/.test(record)
  && /--last-verified "\$\{\{ steps\.last\.outputs\.sha \}\}"/.test(record));
check("deploy.yml: the upload receipt carries the site and bundle digests and the compatibility date (#81)",
  /--site-sha256 "\$\{\{ needs\.build\.outputs\.site_sha256 \}\}" --bundle-sha256 "\$\{\{ needs\.build\.outputs\.bundle_sha256 \}\}"/.test(upload)
  && /--wrangler-config wrangler\.release\.jsonc/.test(upload));

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
