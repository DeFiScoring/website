// Release ledger, rollback target and publisher identification (#133, slice 2).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildLedger, identifyPublisher, readRecords, summaryMarkdown } from "../scripts/release-ledger.mjs";
import { buildRecord } from "../scripts/release-record.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const A = "a".repeat(40), B = "b".repeat(40), C = "c".repeat(40), D = "d".repeat(40), X = "e".repeat(40);
// An artifact digest as the build job reports it: 64 hex characters.
const digestOf = (commit) => commit.slice(0, 1).repeat(64);
// Records in the shape scripts/release-record.mjs (#132) writes. `at` is when
// the record was written; `uploaded` and `uploadAttempt` are the upload
// receipt's (the same moment and attempt unless a later attempt wrote the record).
const rec = (commit, end_state, { id, attempt = 1, at, uploaded = at, uploadAttempt = attempt, checked = at, expected = commit,
                                  vid = `${commit.slice(0, 8)}-0000-0000-0000-000000000000`, digest = digestOf(commit), verifyOnly = false, failing = [] } = {}) => ({
  schema: 1, commit, end_state, generated_at: at,
  run: { id: String(id), attempt, event: verifyOnly ? "workflow_dispatch" : "push", verify_only: verifyOnly },
  candidate: { artifact_id: verifyOnly ? null : `70${id}`, artifact_digest: verifyOnly ? null : digest },
  upload: verifyOnly ? { outcome: "not-run (verify-only dispatch)" } : { outcome: end_state === "not-published" ? "failure" : "success", attempt: uploadAttempt, version_id: end_state === "not-published" ? null : vid, finished_at: uploaded,
    // Receipts written since #553 name the artifact they uploaded.
    artifact_digest: end_state === "not-published" ? null : digest },
  verify: { attempt, expected_release: end_state === "not-published" ? null : expected, checked_at: end_state === "not-published" ? null : checked, failing_checks: failing },
});
const records = [
  rec(A, "published-verified", { id: 1, at: "2026-12-01T10:00:00Z" }),
  rec(B, "published-unverified", { id: 2, at: "2026-12-02T10:00:00Z", failing: ["site-release"] }),
  rec(C, "not-published", { id: 3, at: "2026-12-03T10:00:00Z" }),
  rec(D, "published-unverified", { id: 4, at: "2026-12-04T10:00:00Z", failing: ["site-release"] }),
];

let L = buildLedger(records);
check("ledger: every published-* run, oldest first; not-published runs excluded",
  JSON.stringify(L.entries.map((e) => e.commit)) === JSON.stringify([A, B, D]), L.entries.map((e) => e.commit));
check("ledger: entry fields (commit, version id, publisher, end state, verified-at)",
  L.entries[0].version_id && L.entries[0].publisher === "github-actions" && L.entries[0].verified_at && L.entries[1].verified_at === null, L.entries);
check("rollback target: last published-verified entry, not the latest", L.rollback_target.commit === A, L.rollback_target);
check("current Actions release: newest published entry", L.current.commit === D);

// A later attempt of run 4 (verify re-run) replaces its earlier record. The
// upload is still attempt 1's, so the entry keeps its publication time.
L = buildLedger([...records, rec(D, "verify-rerun-passed", { id: 4, attempt: 2, at: "2026-12-04T10:30:00Z", uploaded: "2026-12-04T10:00:00Z", uploadAttempt: 1 })]);
check("a verify re-run of the same run replaces it, and becomes the rollback target",
  L.entries.length === 3 && L.current.end_state === "verify-rerun-passed" && L.rollback_target.commit === D &&
  L.current.published_at === "2026-12-04T10:00:00Z" && L.current.verified_at === "2026-12-04T10:30:00Z", L);

// A verify-only dispatch publishes nothing: it updates the commit's entry.
L = buildLedger([...records, rec(B, "verify-rerun-passed", { id: 5, at: "2026-12-05T10:00:00Z", verifyOnly: true })]);
check("a verify-only dispatch adds no entry; it marks that commit's latest entry verified",
  L.entries.length === 3 && L.entries[1].end_state === "verify-rerun-passed" && L.entries[1].verified_at === "2026-12-05T10:00:00Z", L.entries);
check("…and the rollback target follows (B is now the last verified)", L.rollback_target.commit === B, L.rollback_target);

check("empty or foreign JSON is ignored", buildLedger([null, {}, { schema: 2, commit: A, end_state: "published-verified" }]).entries.length === 0);

// ---- #553: order by publication, verify by evidence about the upload ----
{
  const T = (h, m = 0) => `2026-12-01T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`;
  const VA = "aaaaaaaa-0000-4000-8000-000000000000", VB = "bbbbbbbb-0000-4000-8000-000000000000";
  const DA = digestOf(A), DB = digestOf(B);
  const smoke = (sha, at, ok = true) => ({ ok, base: "https://release.example.test", sha, checked_at: at, results: [{ name: "site-release", ok }] });
  const receipt = (commit, at, vid, { attempt = 1, runId, digest = digestOf(commit), outcome = "success" } = {}) =>
    ({ commit, outcome, attempt, finished_at: at, version_id: vid, run_id: runId ?? null, artifact_id: runId ? `70${runId}` : null, artifact_digest: digest, superseded_by: null });
  // A run as the deploy workflow records it: upload at `up`, smoke a minute
  // later, record written at `gen` by run attempt `runAttempt`.
  const run = (commit, runId, { up, vid, gen, runAttempt = 1, verify = "success", ok = true, digest = digestOf(commit) }) => buildRecord({
    commit, runId, runAttempt, event: "push", test: "success", build: "success", candidate: "success", artifactId: `70${runId}`, artifactDigest: digest,
    upload: "success", verify, uploadRecord: receipt(commit, up, vid, { runId }), smoke: smoke(commit, up.replace(":00Z", ":30Z"), ok), verifyAttempt: 1, at: gen });
  const order = (l) => l.entries.map((e) => `${e.commit[0]}@${e.published_at}`).join(" ");

  // A published 10:00, B published 11:00.
  const a1 = run(A, "101", { up: T(10), vid: VA, gen: T(10, 2) });
  const b1 = run(B, "102", { up: T(11), vid: VB, gen: T(11, 2) });
  L = buildLedger([b1, a1]);
  check("#553 baseline: A then B, both verified → current and rollback target are B",
    order(L) === `a@${T(10)} b@${T(11)}` && L.current.commit === B && L.rollback_target.commit === B, order(L));

  // A's record job is re-run at noon: a later attempt, the same receipts, a new generated_at.
  const a2 = run(A, "101", { up: T(10), vid: VA, gen: T(12), runAttempt: 2 });
  check("#553 fixture: the regenerated record really is the later one", a2.generated_at > b1.generated_at && a2.run.attempt === 2 && a2.upload.finished_at === T(10));
  for (const [name, set] of [["both records of the run", [a1, b1, a2]], ["only the regenerated one, as the collector sees it", [b1, a2]]]) {
    L = buildLedger(set);
    check(`#553 regenerated record of A (${name}): A keeps its 10:00 place; current and rollback target stay B`,
      order(L) === `a@${T(10)} b@${T(11)}` && L.current.commit === B && L.rollback_target.commit === B,
      { order: order(L), current: L.current?.commit[0], rollback: L.rollback_target?.commit[0] });
  }
  // Same, with B live and unverified.
  const b1u = run(B, "102", { up: T(11), vid: VB, gen: T(11, 2), verify: "failure", ok: false });
  L = buildLedger([a2, b1u]);
  check("#553 B published-unverified, A regenerated: current is still B, rollback target is A",
    L.current.commit === B && L.current.end_state === "published-unverified" && L.rollback_target.commit === A && L.rollback_target.version_id === VA,
    { current: L.current, rollback: L.rollback_target?.commit[0] });

  // "Re-run all jobs" on A after B became main's head: attempt 2 is superseded
  // and uploads nothing, but attempt 1's receipts are still downloaded.
  const aRerun = buildRecord({ commit: A, runId: "101", runAttempt: 2, event: "push", test: "success", build: "success", candidate: "success", candidateSuperseded: B,
    artifactId: "70999", artifactDigest: "9".repeat(64), upload: "skipped", verify: "skipped",
    uploadRecord: receipt(A, T(10), VA, { runId: "101" }), smoke: smoke(A, T(10, 1)), verifyAttempt: 1, at: T(12) });
  L = buildLedger([b1, aRerun]);
  check("#553 re-run all of a superseded run: A's entry keeps its 10:00 place and its original end state; B stays current",
    aRerun.end_state === "published-verified" && order(L) === `a@${T(10)} b@${T(11)}` && L.entries[0].end_state === "published-verified" &&
    L.current.commit === B && L.rollback_target.commit === B, { state: aRerun.end_state, order: order(L), current: L.current?.commit[0] });
  check("#553 …and the entry names the artifact the upload published, not the one the re-run rebuilt",
    L.entries[0].artifact_digest === DA && L.entries[0].artifact_id === "70101" && L.entries[0].run_attempt === 1 && L.entries[0].record_attempt === 2, L.entries[0]);
  L = buildLedger([b1u, aRerun]);
  check("#553 …with B unverified, A is still the rollback target after the re-run", L.current.commit === B && L.rollback_target.commit === A, L.rollback_target);

  // Missing receipts.
  const noReceipt = buildRecord({ commit: B, runId: "103", runAttempt: 1, test: "success", artifactDigest: DB, upload: "success", verify: "success", uploadRecord: null, smoke: null, at: T(13) });
  L = buildLedger([a1, noReceipt]);
  check("#553 upload job green with no receipt: listed as outcome-uncertain and current, never the rollback target",
    L.current.commit === B && L.current.end_state === "outcome-uncertain" && L.current.version_id === null && L.current.rollback_eligible === false && L.rollback_target.commit === A,
    { current: L.current, rollback: L.rollback_target?.commit[0] });
  const noSmoke = buildRecord({ commit: B, runId: "103", runAttempt: 1, test: "success", artifactDigest: DB, upload: "success", verify: "success",
    uploadRecord: receipt(B, T(13), VB, { runId: "103" }), smoke: null, at: T(13, 2) });
  L = buildLedger([a1, noSmoke]);
  check("#553 verify job green with no smoke record: listed as published-unverified, never the rollback target",
    L.current.commit === B && L.current.end_state === "published-unverified" && L.current.verified_at === null && L.rollback_target.commit === A, L.current);
  // Records written before #553 could call such a run verified; the ledger checks the evidence itself.
  const claims = (over) => { const r = rec(B, "published-verified", { id: 104, at: T(13) }); return { ...r, ...over(r) }; };
  const excluded = (r) => { const l = buildLedger([a1, r]); return l.rollback_target?.commit === A && l.current.commit === B && l.current.rollback_eligible === false ? l.current.rollback_excluded : `TARGET ${l.rollback_target?.commit[0]}`; };
  check("#553 a record that calls itself verified with no smoke record is listed, not a rollback target",
    excluded(claims((r) => ({ verify: { ...r.verify, expected_release: null, checked_at: null } }))) === "no smoke record");
  check("#553 …with a smoke check older than its upload", /older than the upload/.test(excluded(claims((r) => ({ verify: { ...r.verify, checked_at: T(12, 59) } })))));
  check("#553 …with a smoke record of an older attempt than the upload", /older than upload attempt 2/.test(excluded(claims((r) => ({ upload: { ...r.upload, attempt: 2 } })))));
  check("#553 …with a smoke record for another commit", /not this commit/.test(excluded(claims((r) => ({ verify: { ...r.verify, expected_release: A } })))));
  check("#553 …with no upload time on record", /no finish time/.test(excluded(claims((r) => ({ upload: { ...r.upload, finished_at: undefined } })))));
  check("#553 …with no Worker version id", excluded(claims((r) => ({ upload: { ...r.upload, version_id: null } }))) === "no Worker version id on record");
  check("#553 …with no artifact digest", excluded(claims((r) => ({ candidate: { artifact_id: null, artifact_digest: null }, upload: { ...r.upload, artifact_digest: null } }))) === "no artifact digest on record");
  // A receipt written before #553 names no artifact; the record's candidate digest stands in only when
  // the record was written by the attempt that uploaded. A later attempt (re-run all) rebuilt the
  // candidate, so its digest is not what was uploaded (gap C probe 9).
  const legacy = (attempt) => claims((r) => ({ run: { ...r.run, attempt }, candidate: { artifact_id: "rebuilt", artifact_digest: "f".repeat(64) },
    upload: { ...r.upload, artifact_digest: undefined, artifact_id: undefined, attempt: 1 } }));
  check("#553 a legacy receipt with no digest, record written by a later attempt: excluded, the rebuilt digest is not the uploaded one",
    excluded(legacy(2)) === "artifact digest not bound to the uploading attempt" && buildLedger([a1, legacy(2)]).current.artifact_digest === null, buildLedger([a1, legacy(2)]).current);
  check("#553 control: the same legacy receipt with the record written by the uploading attempt uses the candidate digest",
    buildLedger([a1, legacy(1)]).rollback_target.commit === B && buildLedger([a1, legacy(1)]).current.artifact_digest === "f".repeat(64));
  check("#553 control: the same record with its evidence intact is the rollback target", buildLedger([a1, claims(() => ({}))]).rollback_target.commit === B);

  // Unknown upload outcomes.
  const uncertain = buildRecord({ commit: B, runId: "105", runAttempt: 1, test: "success", artifactDigest: DB, upload: "failure", verify: "skipped",
    uploadRecord: receipt(B, T(11), null, { runId: "105", outcome: "failure" }), at: T(11, 2) });
  L = buildLedger([a2, uncertain]);
  check("#553 an outcome-uncertain B stays current and uncertain after A's record is replayed",
    uncertain.end_state === "outcome-uncertain" && L.current.commit === B && L.current.end_state === "outcome-uncertain" && L.rollback_target.commit === A, { current: L.current, order: order(L) });
  // No receipt at all: no publication time, so the entry is placed by run id — and its own replay does not move it either.
  const c1 = run(C, "106", { up: T(14), vid: "cccccccc-0000-4000-8000-000000000000", gen: T(14, 2) });
  const lost = (gen, runAttempt = 1) => buildRecord({ commit: B, runId: "105", runAttempt, test: "success", upload: "failure", verify: "skipped", uploadRecord: null, at: gen });
  L = buildLedger([c1, lost(T(11, 2)), a1]);
  check("#553 an upload job that failed with no receipt is outcome-uncertain, placed by run id between A and C",
    L.entries.map((e) => e.commit[0]).join("") === "abc" && L.entries[1].end_state === "outcome-uncertain" && L.entries[1].published_at === null && L.entries[1].order_basis === "run-id", L.entries);
  L = buildLedger([c1, lost(T(18), 2), a1]);
  check("#553 …and regenerating its own record later does not make it the current release",
    L.entries.map((e) => e.commit[0]).join("") === "abc" && L.current.commit === C && L.rollback_target.commit === C, L.entries.map((e) => e.commit[0]));
  L = buildLedger([a1, lost(T(11, 2))]);
  check("#553 …while it is the newest run it is the current release, uncertain, with A the rollback target",
    L.current.commit === B && L.current.end_state === "outcome-uncertain" && L.rollback_target.commit === A, L.current);
  check("#553 summary: an entry with no receipt shows its publication time as unknown",
    summaryMarkdown(L, null).includes("| outcome-uncertain | unknown (no receipt) | — | no: not verified (outcome-uncertain) |"), summaryMarkdown(L, null));

  // Rollback rehearsal: A (verification failed), then B (unverified); the owner
  // rolls back to A in Cloudflare and dispatches verify_only for A at 12:05.
  const a1u = run(A, "101", { up: T(10), vid: VA, gen: T(10, 2), verify: "failure", ok: false });
  const verifyOnly = (commit, runId, checked, gen = checked) => buildRecord({ commit, runId, runAttempt: 1, event: "workflow_dispatch", test: "success",
    upload: "skipped", verify: "success", verifyOnly: true, smoke: smoke(commit, checked), at: gen });
  L = buildLedger([a1u, b1u]);
  check("#553 rehearsal, before: nothing verified, no rollback target", L.rollback_target === null && L.current.commit === B);
  L = buildLedger([verifyOnly(A, "107", T(12, 5)), a1u, b1u]);
  check("#553 rehearsal: a verify_only record for A after the rollback marks A's entry verified without reordering",
    order(L) === `a@${T(10)} b@${T(11)}` && L.entries[0].end_state === "verify-rerun-passed" && L.entries[0].verified_at === T(12, 5) &&
    L.current.commit === B && L.rollback_target.commit === A && L.rollback_target.version_id === VA, { order: order(L), a: L.entries[0] });
  // A verify_only check of B made before B was uploaded says nothing about that upload, however late its record was written.
  const before = JSON.stringify(buildLedger([a1, b1u]));
  check("#553 a verify_only record dated before the entry's published_at changes nothing",
    JSON.stringify(buildLedger([a1, b1u, verifyOnly(B, "108", T(10, 30), T(15))])) === before, buildLedger([a1, b1u, verifyOnly(B, "108", T(10, 30), T(15))]).entries[1]);
  check("#553 control: the same verify_only record dated after B's upload does verify B",
    buildLedger([a1, b1u, verifyOnly(B, "108", T(11, 30))]).rollback_target.commit === B);
  check("#553 a verify_only record whose smoke names another commit changes nothing",
    JSON.stringify(buildLedger([a1, b1u, { ...verifyOnly(B, "108", T(11, 30)), verify: { ...verifyOnly(B, "108", T(11, 30)).verify, expected_release: A } }])) === before);
  // Expectation change (S02, #584 open decision): B's own check at 11:00:30 failed after this
  // 11:00 pass, so B's latest check failed and B is no longer offered as the rollback target.
  L = buildLedger([a1, b1u, verifyOnly(B, "108", T(11))]);
  check("#553 a verify_only check made at the instant the upload finished counts",
    L.entries[1].end_state === "verify-rerun-passed" && L.entries[1].verified_at === T(11) && b1u.upload.finished_at === T(11)
    && /latest check failed/.test(L.entries[1].rollback_excluded) && L.rollback_target.commit === A, L.entries[1]);
  // A verify_only dispatch that failed verifies nothing, whatever its smoke
  // record names: end states, verified-at, order, current and rollback target
  // stay as they were. Since #584 the entry does carry the check (below).
  const failedOnly = (commit, runId, checked, extra = {}) => buildRecord({ commit, runId, runAttempt: 1, event: "workflow_dispatch", test: "success",
    upload: "skipped", verify: "failure", verifyOnly: true, smoke: { ...smoke(commit, checked, false), ...extra }, at: checked });
  const failedCheck = failedOnly(B, "108", T(11, 30));
  const sansCheck = (l) => JSON.stringify(l, (k, v) => (k === "last_verify" ? undefined : v));
  check("#553 a verify_only record whose check failed verifies nothing and moves nothing",
    failedCheck.end_state === "published-unverified" && failedCheck.verify.expected_release === B &&
    sansCheck(buildLedger([a1, b1u, failedCheck])) === sansCheck(buildLedger([a1, b1u])) && sansCheck(buildLedger([a1, b1u])) !== before,
    buildLedger([a1, b1u, failedCheck]).entries[1]);

  // ---- #584: each entry carries the latest check of its upload ----
  const lv = (e) => e.last_verify && `${e.last_verify.ok ? "pass" : e.last_verify.unreachable ? "no-answer" : "fail"}@${e.last_verify.checked_at} run ${e.last_verify.run_id}${e.last_verify.verify_only ? " verify_only" : ""}`;
  L = buildLedger([a1, b1u]);
  check("#584 an entry's own smoke check is its last_verify: passed for a verified run, failed with the failing checks for an unverified one",
    lv(L.entries[0]) === `pass@${T(10).replace(":00Z", ":30Z")} run 101` && L.entries[0].last_verify.failing_checks.length === 0 &&
    lv(L.entries[1]) === `fail@${T(11).replace(":00Z", ":30Z")} run 102` && L.entries[1].last_verify.failing_checks.join() === "site-release", L.entries.map((e) => e.last_verify));
  // B is verified; a verify_only dispatch for B then fails.
  const verifiedB = JSON.stringify(buildLedger([a1, b1]));
  L = buildLedger([failedOnly(B, "108", T(11, 30)), a1, b1]);
  check("#584 a failed verify_only check of a verified entry becomes its last_verify",
    lv(L.current) === `fail@${T(11, 30)} run 108 verify_only` && L.current.last_verify.failing_checks.join() === "site-release", L.current);
  // Expectation change (S02): the #584 question "does a failed re-check remove rollback eligibility"
  // is open; the safe answer is yes. End state, verified-at and order are unchanged.
  const sansEligibility = (l) => JSON.stringify(l, (k, v) => (["last_verify", "rollback_eligible", "rollback_excluded", "rollback_target"].includes(k) ? undefined : v));
  check("#584 …and changes nothing else: end state, verified-at and order are as before; the entry is no longer a rollback target",
    L.current.end_state === "published-verified" && L.current.verified_at === b1.verify.checked_at && L.current.rollback_eligible === false &&
    L.current.rollback_excluded === `latest check failed (${T(11, 30)}, run 108)` && L.rollback_target.commit === A &&
    sansEligibility(L) === sansEligibility(JSON.parse(verifiedB)) && JSON.stringify(L) !== verifiedB, L.current);
  check("#584 summary: a verified entry whose latest check failed says so next to its verified-at",
    summaryMarkdown(L, null).includes(`| published-verified | ${T(11)} | ${b1.verify.checked_at}; latest check failed ${T(11, 30)} (run 108) | no: latest check failed (${T(11, 30)}, run 108) |`) &&
    !summaryMarkdown(buildLedger([a1, b1]), null).includes("latest check"), summaryMarkdown(L, null));
  L = buildLedger([a1, b1, failedOnly(B, "108", T(11, 30), { unreachable: true })]);
  check("#584 a verify_only check that got no answer is carried as unreachable, not as a failed assertion",
    lv(L.current) === `no-answer@${T(11, 30)} run 108 verify_only` && L.current.end_state === "published-verified" && /latest check got no answer/.test(summaryMarkdown(L, null)), L.current);
  // The latest check speaks, whatever order the records are read in.
  L = buildLedger([verifyOnly(B, "110", T(12)), failedOnly(B, "108", T(11, 30)), b1, a1]);
  check("#584 a passing verify_only check after a failed one is the last_verify",
    lv(L.current) === `pass@${T(12)} run 110 verify_only` && L.current.end_state === "verify-rerun-passed" && L.current.verified_at === T(12), L.current);
  L = buildLedger([failedOnly(B, "110", T(12)), verifyOnly(B, "108", T(11, 30)), b1u, a1]);
  check("#584 a failed verify_only check after a passing one is the last_verify; the entry stays verify-rerun-passed",
    lv(L.current) === `fail@${T(12)} run 110 verify_only` && L.current.end_state === "verify-rerun-passed" && L.current.verified_at === T(11, 30)
    && L.current.rollback_eligible === false && L.rollback_target.commit === A, L.current);
  // The same binding as a passing check (#553): the commit, and the upload that had finished.
  check("#584 a failed verify_only check dated before the upload is not about it",
    JSON.stringify(buildLedger([a1, b1, failedOnly(B, "108", T(10, 30))])) === verifiedB);
  check("#584 a failed verify_only record whose smoke names another commit marks nothing",
    JSON.stringify(buildLedger([a1, b1, { ...failedCheck, verify: { ...failedCheck.verify, expected_release: A } }])) === verifiedB);
  // Expectation change (S02, gap B item 4): a verify_only run that left no smoke record (timeout,
  // cancel, crash) used to mark nothing, so the release stayed verified by its latest check. It
  // checked nothing, which is not a pass: it is now carried as last_verify { ok: false, no_result }
  // at the time its record was written, and the entry stops being a rollback target.
  const voNoSmoke = buildRecord({ commit: B, runId: "108", runAttempt: 1, event: "workflow_dispatch", test: "success", upload: "skipped", verify: "failure", verifyOnly: true, smoke: null, at: T(11, 30) });
  L = buildLedger([a1, b1, voNoSmoke]);
  check("#584 a failed verify_only record with no smoke record is a latest check with no result: not a pass",
    L.current.last_verify?.ok === false && L.current.last_verify.no_result === true && L.current.last_verify.checked_at === T(11, 30) && L.current.last_verify.run_id === "108"
    && L.current.end_state === "published-verified" && L.current.verified_at === b1.verify.checked_at && L.current.rollback_eligible === false && L.rollback_target.commit === A
    && sansEligibility(L) === sansEligibility(JSON.parse(verifiedB)), L.current);
  check("#584 …the summary says the latest check left no result",
    summaryMarkdown(L, null).includes(`latest check left no result ${T(11, 30)} (run 108)`), summaryMarkdown(L, null));
  check("#584 …one written before the upload finished is not about it",
    JSON.stringify(buildLedger([a1, b1, { ...voNoSmoke, generated_at: T(10, 30) }])) === verifiedB);
  check("#584 …a passing check made after it is the latest word again",
    buildLedger([a1, b1, voNoSmoke, verifyOnly(B, "111", T(12))]).rollback_target.commit === B);
  check("#584 …a passing verify_only run of a release is not a no-result check, even with no check time",
    JSON.stringify(buildLedger([a1, b1, { ...verifyOnly(B, "111", T(12)), verify: { ...verifyOnly(B, "111", T(12)).verify, checked_at: null } }])) === verifiedB);
  const a1Again = run(A, "109", { up: T(14), vid: "aaaaaaaa-2222-4000-8000-000000000000", gen: T(14, 2) });
  L = buildLedger([a1, b1, a1Again, failedOnly(A, "107", T(12, 5))]);
  check("#584 a failed verify_only check marks the upload that had finished when it ran, not a later upload of the same commit",
    lv(L.entries[0]) === `fail@${T(12, 5)} run 107 verify_only` && lv(L.entries[2]) === `pass@${T(14).replace(":00Z", ":30Z")} run 109` && L.current === L.entries[2], L.entries.map(lv));
  // Re-running the run's own verify job later than a failed verify_only check: the later check stands.
  const b1Rerun = buildRecord({ commit: B, runId: "102", runAttempt: 2, event: "push", test: "success", build: "success", candidate: "success", artifactId: "70102", artifactDigest: DB,
    upload: "success", verify: "success", uploadRecord: receipt(B, T(11), VB, { runId: "102" }), smoke: smoke(B, T(12)), verifyAttempt: 2, at: T(12, 1) });
  L = buildLedger([a1, b1u, failedOnly(B, "108", T(11, 30)), b1Rerun]);
  check("#584 a failed verify_only check older than the run's own later passing check does not replace it",
    b1Rerun.end_state === "verify-rerun-passed" && L.current.end_state === "verify-rerun-passed" && lv(L.current) === `pass@${T(12)} run 102`, L.current);
  // #553 lets a passing verify_only check made after the upload mark the entry even when the run's own
  // check came later and failed; the later failed check is still the entry's last_verify.
  L = buildLedger([a1, b1u, verifyOnly(B, "108", T(11))]);
  check("#584 a passing verify_only check older than the run's own failed check does not replace that check as last_verify",
    L.current.end_state === "verify-rerun-passed" && lv(L.current) === `fail@${T(11).replace(":00Z", ":30Z")} run 102`, L.current);
  // An upload with no receipt: a failed check after its record was written is carried, and settles nothing.
  L = buildLedger([a1, lost(T(11, 2)), failedOnly(B, "112", T(12))]);
  check("#584 a failed verify_only check of a no-receipt entry leaves it outcome-uncertain and is carried",
    L.current.end_state === "outcome-uncertain" && lv(L.current) === `fail@${T(12)} run 112 verify_only` && buildLedger([a1, lost(T(11, 2))]).current.last_verify === null && L.rollback_target.commit === A, L.current);
  // The publisher answer carries the serving run's end state and its latest check.
  L = buildLedger([a1, b1, failedOnly(B, "108", T(11, 30))]);
  const served = identifyPublisher(L, { state: "match", worker: { sha: B }, site: { sha: B } });
  check("#584 publisher: the serving run's end state and latest check are passed on",
    served.publisher === "github-actions" && served.run_id === "102" && served.end_state === "published-verified" && served.verification_gap === null &&
    served.last_verify === L.current.last_verify && served.last_verify.ok === false, served);
  const olderSmoke = claims((r) => ({ verify: { ...r.verify, checked_at: T(12, 59) } }));
  L = buildLedger([a1, olderSmoke]);
  const servedStale = identifyPublisher(L, { state: "match", worker: { sha: B }, site: { sha: B } });
  check("#584 publisher: …and so is the reason its verification does not count for its upload; such an entry has no last_verify",
    servedStale.end_state === "published-verified" && /older than the upload/.test(servedStale.verification_gap) && servedStale.last_verify === null && L.current.last_verify === null, servedStale);
  // ---- #585 decision A: the version id production names is matched first ----
  {
    const LA = buildLedger([a1, b1]);
    const vB = LA.entries.find((e) => e.commit === B)?.version_id, vA = LA.entries.find((e) => e.commit === A)?.version_id;
    const by = (v) => identifyPublisher(LA, { state: "match", worker: { sha: B, ...(v ? { version_id: v } : {}) }, site: { sha: B } });
    check("#585 A publisher: no version id named → version_match null, matched by commit as before", by(null).version_match === null && by(null).served_version_id === null && by(null).run_id === "102");
    check("#585 A publisher: the recorded version of the served commit → matched, and that entry is the serving run", !!vB && by(vB).version_match === "matched" && by(vB).run_id === "102" && by(vB).served_version_id === vB);
    check("#585 A publisher: a version recorded for another commit → other-commit", !!vA && by(vA).version_match === "other-commit");
    check("#585 A publisher: a version no record names → unrecorded, the publisher still Actions by commit", by("99999999-0000-4000-8000-000000000000").version_match === "unrecorded" && by("99999999-0000-4000-8000-000000000000").publisher === "github-actions");
  }
  // ---- #585: the host behind verified_at, and what the publisher answer names ----
  {
    const HOST = "https://release.example.test", ELSEWHERE = "https://staging.example.test";
    const onHost = (r, base) => ({ ...r, verify: { ...r.verify, base } });
    L = buildLedger([a1, b1u]);
    check("#585 verified_base is the host of the check behind verified_at; an unverified entry has neither",
      a1.verify.base === HOST && L.entries[0].verified_base === HOST && L.entries[0].verified_at === a1.verify.checked_at && L.entries[1].verified_base === null && L.entries[1].verified_at === null, L.entries);
    L = buildLedger([a1, onHost(b1, ELSEWHERE)]);
    check("#585 a run verified against another host carries that host, and one whose record names none carries none",
      L.current.end_state === "published-verified" && L.current.verified_base === ELSEWHERE && buildLedger([a1, onHost(b1, undefined)]).current.verified_base === null, L.current);
    L = buildLedger([a1, onHost(b1, ELSEWHERE), verifyOnly(B, "108", T(11, 30))]);
    check("#585 a passing verify_only check replaces verified_at and verified_base together",
      L.current.end_state === "verify-rerun-passed" && L.current.verified_at === T(11, 30) && L.current.verified_base === HOST, L.current);
    L = buildLedger([a1, b1, failedOnly(B, "108", T(11, 30), { base: ELSEWHERE })]);
    check("#585 a failed verify_only check replaces neither",
      L.current.verified_at === b1.verify.checked_at && L.current.verified_base === HOST && L.current.last_verify.ok === false, L.current);
    L = buildLedger([a1, b1]);
    const servedB = identifyPublisher(L, { state: "match", worker: { sha: B }, site: { sha: B } });
    check("#585 publisher: the serving entry's version id, publication time and verified host are passed on",
      servedB.run_id === "102" && servedB.version_id === VB && servedB.published_at === T(11) && servedB.verified_base === HOST, servedB);
    // Two uploads of A (10:00 and 14:00): the commit names the later one, and nothing read from production says which serves.
    L = buildLedger([a1, b1, a1Again]);
    const servedA = identifyPublisher(L, { state: "behind", worker: { sha: A }, site: { sha: A } });
    check("#585 publisher: with two versions of the served commit on record, the answer is the newest entry for that commit",
      L.entries.filter((e) => e.commit === A).length === 2 && servedA.run_id === "109" && servedA.version_id === a1Again.upload.version_id && servedA.published_at === T(14), servedA);
  }
  // Records are applied in the order of their checks, whatever order they are read in.
  L = buildLedger([verifyOnly(A, "110", T(13)), verifyOnly(A, "107", T(12, 5)), a1u, b1u]);
  check("#553 two verify_only records for one upload, read newest first: the entry shows the later check",
    L.entries[0].end_state === "verify-rerun-passed" && L.entries[0].verified_at === T(13), L.entries[0]);
  // A record that calls itself verified on a smoke check older than its upload
  // is no rollback target, until a verify_only check made after the upload.
  const staleClaim = { ...rec(B, "published-verified", { id: 104, at: T(13) }) };
  staleClaim.verify = { ...staleClaim.verify, checked_at: T(12, 59) };
  L = buildLedger([a1, staleClaim, verifyOnly(B, "111", T(14))]);
  check("#553 a later verify_only check clears the verification gap of an entry verified on stale evidence",
    buildLedger([a1, staleClaim]).rollback_target.commit === A && L.current.commit === B && L.current.verification_gap === null &&
    L.current.rollback_eligible === true && L.current.verified_at === T(14) && L.rollback_target === L.current, L.current);
  // An upload with no receipt has no finish time. It had finished when its
  // record was written, so a check made after that settles the entry: it no
  // longer reads as uncertain, and still names no version to roll back to.
  L = buildLedger([a1, lost(T(11, 2)), verifyOnly(B, "112", T(12))]);
  check("#553 a verify_only check after a no-receipt record was written settles that entry; it is still not a rollback target",
    L.entries.length === 2 && L.current.commit === B && L.current.end_state === "verify-rerun-passed" && L.current.verified_at === T(12) && L.current.published_at === null &&
    L.current.rollback_eligible === false && L.current.rollback_excluded === "no Worker version id on record" && L.rollback_target.commit === A, L.current);
  const lostBefore = JSON.stringify(buildLedger([a1, lost(T(11, 2))]));
  check("#553 …a check made before that record was written leaves it uncertain (its run id being higher does not count)",
    JSON.stringify(buildLedger([a1, lost(T(11, 2)), verifyOnly(B, "112", T(11, 1), T(15))])) === lostBefore);
  check("#553 …and so does any check when the record carries no time at all",
    buildLedger([a1, { ...lost(T(11, 2)), generated_at: undefined }, verifyOnly(B, "112", T(12))]).current.end_state === "outcome-uncertain");
  // The upload job ran again in attempt 2 at 13:00, after a verify_only check
  // at 12:00, and left no receipt: that check is older than the uncertain upload.
  const lostRerun = buildRecord({ commit: B, runId: "102", runAttempt: 2, test: "success", artifactDigest: DB, upload: "cancelled", verify: "skipped",
    uploadRecord: receipt(B, T(11), VB, { runId: "102" }), smoke: smoke(B, T(11, 1)), verifyAttempt: 1, latestReceiptAttempt: 1, at: T(13) });
  L = buildLedger([a1, b1, lostRerun, verifyOnly(B, "112", T(12))]);
  check("#553 a later attempt's upload job that left no receipt makes the run's entry uncertain, and an earlier verify_only check does not settle it",
    lostRerun.end_state === "outcome-uncertain" && L.entries.length === 2 && L.current.commit === B && L.current.end_state === "outcome-uncertain" &&
    L.current.version_id === null && L.current.rollback_eligible === false && L.rollback_target.commit === A, L.current);
  check("#553 …a verify_only check after it does", buildLedger([a1, lostRerun, verifyOnly(B, "113", T(13, 30))]).current.end_state === "verify-rerun-passed");
  // The same commit published twice: a check between the two uploads belongs to the first.
  const aAgain = run(A, "109", { up: T(14), vid: "aaaaaaaa-2222-4000-8000-000000000000", gen: T(14, 2), verify: "failure", ok: false });
  L = buildLedger([a1u, b1u, aAgain, verifyOnly(A, "107", T(12, 5))]);
  check("#553 a verify_only check marks the upload that had finished when it ran, not a later upload of the same commit",
    L.entries[0].end_state === "verify-rerun-passed" && L.entries[2].end_state === "published-unverified" && L.current === L.entries[2] && L.rollback_target === L.entries[0], L.entries.map((e) => e.end_state));
  L = buildLedger([a1u, b1u, aAgain, verifyOnly(A, "114", T(15))]);
  check("#553 …and a check after both uploads marks the later one, whose version id is the rollback target",
    L.entries[0].end_state === "published-unverified" && L.entries[2].end_state === "verify-rerun-passed" && L.entries[2].verified_at === T(15) &&
    L.rollback_target === L.entries[2] && L.rollback_target.version_id === "aaaaaaaa-2222-4000-8000-000000000000", L.entries.map((e) => `${e.version_id} ${e.end_state}`));

  // Every entry carries what identifies the release.
  L = buildLedger([a1, b1u]);
  const e0 = L.entries[0];
  check("#553 each entry shows run id, attempt, artifact id and digest, commit and Worker version id",
    L.entries.every((e) => e.run_id && e.run_attempt === 1 && e.record_attempt === 1 && e.artifact_id === `70${e.run_id}` && /^[0-9a-f]{64}$/.test(e.artifact_digest) && e.commit && e.version_id) &&
    e0.run_id === "101" && e0.artifact_id === "70101" && e0.artifact_digest === DA && e0.version_id === VA && e0.order_basis === "upload-receipt", L.entries);
  check("#553 each entry says whether it can be a rollback target, and why not",
    e0.rollback_eligible === true && e0.rollback_excluded === null && L.entries[1].rollback_eligible === false && L.entries[1].rollback_excluded === "not verified (published-unverified)", L.entries);
  const table = summaryMarkdown(L, null);
  check("#553 summary: the table shows run and attempt, artifact digest and rollback eligibility per entry",
    /\| Commit \| Version \| Run \/ attempt \| Artifact \|/.test(table) && table.includes("| 101 / 1 |") && table.includes(DA.slice(0, 19)) &&
    /\| yes \|/.test(table) && /\| no: not verified \(published-unverified\) \|/.test(table), table);
}

// ---- who is serving ----
L = buildLedger(records);
const att = (state, w, s) => ({ state, worker: w ? { sha: w } : { unknown: "release null" }, site: s ? { sha: s } : { unknown: "HTML fallback" } });
let who = identifyPublisher(L, att("match", D, D));
check("publisher: production on the latest Actions release", who.publisher === "github-actions" && /latest Actions release/.test(who.reason), who);
who = identifyPublisher(L, att("behind", A, A));
check("publisher: an older Actions release is named, with the latest for comparison", who.publisher === "github-actions" && who.run_id === "1" && who.reason.includes(D.slice(0, 12)), who);
who = identifyPublisher(L, att("ahead/unknown-commit", X, X));
check("publisher: a commit never published by the workflow is unidentified", who.publisher === "unidentified" && who.reason.includes(X.slice(0, 12)), who);
who = identifyPublisher(L, att("unknown-release", null, null));
check("publisher: no stamp and no release → unidentified (outside the deploy workflow)", who.publisher === "unidentified", who);
who = identifyPublisher(L, att("unknown-release", D, null));
check("publisher: a missing static stamp is not filled in from the Worker's (#133, #346)",
  who.publisher === "unidentified" && /site reports no commit/.test(who.reason) && who.components.worker.published_by_actions, who);
who = identifyPublisher(L, att("unknown-release", null, D));
check("publisher: Worker with release: null is not identified by the site's stamp", who.publisher === "unidentified" && /worker reports no commit/.test(who.reason), who);
who = identifyPublisher(L, att("mixed", D, A));
check("publisher: mixed, both components published by Actions → github-actions, naming the site's run",
  who.publisher === "github-actions" && who.components.site.commit === A && /site is on/.test(who.reason), who);
who = identifyPublisher(L, att("mixed", D, X));
check("publisher: mixed with one component never published by Actions → unidentified, naming it",
  who.publisher === "unidentified" && /site's/.test(who.reason) && who.commit === X, who);
who = identifyPublisher(L, { state: "unreachable", worker: { unreachable: "x" }, site: { unreachable: "x" } });
check("publisher: unreachable is not a publisher finding", who.publisher === "unknown", who);
// A partial attestation (#573): one endpoint stated something, the other gave no answer.
const silentSite = { unreachable: "no answer after 3 attempt(s): connect ETIMEDOUT" };
who = identifyPublisher(L, { state: "unknown-release", partial: true, worker: { unknown: "release null" }, site: silentSite });
check("#573 publisher: release null with an unanswered static endpoint is unidentified for the Worker, and the site is not said to report no commit",
  who.publisher === "unidentified" && who.reason === "the worker reports no commit (unknown-release), so its publisher is unknown; the site gave no answer" && !/production reports no commit/.test(who.reason), who);
who = identifyPublisher(L, { state: "ahead/unknown-commit", partial: true, worker: { sha: X }, site: silentSite });
check("#573 publisher: a Worker commit the workflow never published stays unidentified when the site gave no answer", who.publisher === "unidentified" && who.commit === X && /worker's .* was never published/.test(who.reason), who);
who = identifyPublisher(L, { state: "behind", partial: true, worker: { sha: A }, site: silentSite });
check("#573 publisher: a Worker on an Actions release with an unanswered site is unknown, not github-actions and not unidentified",
  who.publisher === "unknown" && who.commit === A && who.components.worker.published_by_actions === true && who.components.site.commit === null && /^the site gave no answer \(behind/.test(who.reason), who);
who = identifyPublisher(L, { state: "behind", partial: true, worker: { unreachable: "HTTP 502" }, site: { sha: A } });
check("#573 publisher: the same with the Worker unanswered", who.publisher === "unknown" && /^the worker gave no answer/.test(who.reason) && who.components.site.published_by_actions === true, who);
who = identifyPublisher(L, att("match", D.slice(0, 7), D));
check("publisher: short commit ids match", who.publisher === "github-actions", who);

// "Never published" needs the records read (#585). The collector's fetch
// report lists a run for the served commit whose record could not be read:
// the commit is missing from the ledger for that reason, and the publisher is
// unknown. Without such a row, or without the report, it stays unidentified.
{
  const Y = "9".repeat(40);   // like X, a commit no record names
  const fr = (...rows) => ({ schema: 1, listing: "ok", runs: rows.map(([run_id, state, head_sha]) => ({ run_id, state, head_sha, created_at: "2026-12-10T10:00:00Z" })) });
  for (const state of ["mismatched", "rate-limited", "fetch-failed", "permission-denied", "not-found", "unreadable"]) {
    who = identifyPublisher(L, att("ahead/unknown-commit", X, X), fr([9, state, X]));
    check(`#585 publisher: a served commit whose run's record is ${state} is unknown, not "never published"`,
      who.publisher === "unknown" && who.commit === X && who.unread_runs.join() === "9" && !/never published/.test(who.reason)
      && who.reason === `${X.slice(0, 12)} is not in the ledger, and the release record of run 9 (${state}) for that commit could not be read: whether the deploy workflow published it is not known`, who);
  }
  who = identifyPublisher(L, att("ahead/unknown-commit", X, X), fr([8, "rate-limited", X.toUpperCase()], [9, "mismatched", X.slice(0, 12)], [7, "present", X]));
  check("#585 publisher: every unread run for the commit is named, whatever case or length the listing writes the commit in", who.publisher === "unknown" && who.unread_runs.join() === "8,9" && /run 8 \(rate-limited\), run 9 \(mismatched\)/.test(who.reason), who);
  for (const [name, report] of [["no fetch report", null], ["a report with no unread run", fr([9, "present", X])], ["an unread run for another commit", fr([9, "mismatched", A])],
    ["a run for the commit that left no record (absent)", fr([9, "absent", X])], ["a run for the commit whose record expired", fr([9, "expired", X])], ["an unread run that names no commit", fr([9, "fetch-failed", undefined])],
    ["a fetch report whose runs are not a list", { schema: 1, listing: "ok", runs: "none" }], ["a fetch report with no runs (the listing failed)", { schema: 1, listing: "rate-limited", runs: [] }]]) {
    who = identifyPublisher(L, att("ahead/unknown-commit", X, X), report);
    check(`#585 publisher control: with ${name}, a commit the ledger does not hold stays unidentified`, who.publisher === "unidentified" && /was never published by the deploy workflow$/.test(who.reason) && who.unread_runs === undefined, who);
  }
  who = identifyPublisher(L, att("mixed", X, Y), fr([9, "mismatched", X]));
  check("#585 publisher: with the Worker's run unread and the site on a commit never published, the site is still unidentified",
    who.publisher === "unidentified" && who.commit === Y && /^the site's .* was never published/.test(who.reason), who);
  who = identifyPublisher(L, att("mixed", D, X), fr([9, "mismatched", X]));
  check("#585 publisher: one component on an Actions release and the other's run unread is unknown, naming the unread run", who.publisher === "unknown" && who.commit === X && who.unread_runs.join() === "9", who);
  who = identifyPublisher(L, att("match", D, D), fr([9, "mismatched", D]));
  check("#585 publisher control: a commit the ledger holds is github-actions whatever else is unread", who.publisher === "github-actions" && who.unread_runs === undefined, who);
  who = identifyPublisher(L, att("unknown-release", null, X), fr([9, "mismatched", X]));
  check("#585 publisher control: a component that reports no commit is unidentified, also with an unread run for the other's commit", who.publisher === "unidentified" && /worker reports no commit/.test(who.reason), who);
  check("#585 summary: the serving line says unknown and why", /publisher \*\*unknown\*\*: .* could not be read/.test(summaryMarkdown(L, identifyPublisher(L, att("ahead/unknown-commit", X, X), fr([9, "mismatched", X])))));
}

// ---- summary ----
const md = summaryMarkdown(L, identifyPublisher(L, att("ahead/unknown-commit", X, X)));
check("summary: rollback target, latest release and serving publisher", md.includes(A.slice(0, 12)) && md.includes(D.slice(0, 12)) && /publisher \*\*unidentified\*\*/.test(md), md);
check("summary: empty ledger says when records start", /No release records yet/.test(summaryMarkdown(buildLedger([]), null)));

// ---- CLI over a directory of downloaded artifacts ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ledger-"));
try {
  records.forEach((r, i) => { fs.mkdirSync(path.join(tmp, `run-${i}`)); fs.writeFileSync(path.join(tmp, `run-${i}`, "release-record.json"), JSON.stringify(r)); });
  fs.writeFileSync(path.join(tmp, "attestation.json"), JSON.stringify(att("behind", A, A)));
  check("readRecords: nested artifact directories", readRecords(tmp).filter((r) => r.schema === 1 && r.end_state).length === 4);
  const out = path.join(os.tmpdir(), `ledger-out-${process.pid}.json`);
  const p = spawnSync(process.execPath, [path.join(root, "scripts/release-ledger.mjs"), "--dir", tmp, "--attestation", path.join(tmp, "attestation.json"), "--out", out],
    { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
  const j = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null;
  check("CLI: writes the ledger with rollback target and serving publisher",
    p.status === 0 && j?.rollback_target?.commit === A && j?.serving?.publisher === "github-actions", { status: p.status, err: p.stderr, j });
  // #585: the serving commit's run is listed and its record could not be read.
  const cli = (...extra) => {
    const r = spawnSync(process.execPath, [path.join(root, "scripts/release-ledger.mjs"), "--dir", tmp, "--attestation", path.join(tmp, "attestation.json"), "--out", out, ...extra],
      { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
    return { ...r, j: fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : null };
  };
  fs.writeFileSync(path.join(tmp, "attestation.json"), JSON.stringify(att("ahead/unknown-commit", X, X)));
  const frFile = path.join(os.tmpdir(), `ledger-fetch-${process.pid}.json`);
  fs.writeFileSync(frFile, JSON.stringify({ schema: 1, listing: "ok", runs: [{ run_id: 9, run_attempt: 2, head_sha: X, state: "mismatched", created_at: "2026-12-10T10:00:00Z" }] }));
  let c = cli();
  check("CLI: a served commit the ledger does not hold prints the unidentified-publisher error",
    c.status === 0 && c.j?.serving?.publisher === "unidentified" && /^::error::production is served by an unidentified publisher: .* was never published by the deploy workflow$/m.test(c.stdout), { status: c.status, out: c.stdout.slice(-300) });
  c = cli("--fetch-report", frFile);
  check("#585 CLI: with --fetch-report listing that commit's run as unread, the publisher is unknown and no error line says it was never published",
    c.status === 0 && c.j?.serving?.publisher === "unknown" && c.j.serving.unread_runs.join() === "9" && !/::error::/.test(c.stdout) && !/never published/.test(c.stdout)
    && /publisher \*\*unknown\*\*: .*run 9 \(mismatched\)/.test(c.stdout), { status: c.status, out: c.stdout.slice(0, 400), serving: c.j?.serving });
  c = cli("--fetch-report", path.join(tmp, "no-such-file.json"));
  check("#585 CLI: a fetch report that is not there changes nothing", c.status === 0 && c.j?.serving?.publisher === "unidentified", { status: c.status, err: c.stderr });
  fs.rmSync(frFile, { force: true });
  fs.rmSync(out, { force: true });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- workflow ----
const wf = fs.readFileSync(path.join(root, ".github/workflows/attest.yml"), "utf8");
check("attest.yml: builds the ledger from deploy-run release-record artifacts", /release-ledger\.mjs/.test(wf) && /release-record/.test(wf));
check("attest.yml: the fixtures also run when the record script the ledger imports changes (#553)",
  /pull_request:\n\s+paths:\n(?:\s+(?:-|#) .*\n)*?\s+- scripts\/release-record\.mjs\n/.test(wf), wf.slice(0, 1400));
check("attest.yml: the ledger step is given the fetch report the collect step before it wrote (#585)",
  /release-evidence\.mjs collect [^\n]*--report (\S+)\n[\s\S]*?release-ledger\.mjs [^\n]*--fetch-report \1(\s|$)/.test(wf), wf.slice(wf.indexOf("- name: Collect release records"), wf.indexOf("- name: Release evidence")));
// The one secret is the external heartbeat URL (#573), read only by the hourly
// completion step; test/workflow-guards.mjs pins that step. Nothing else.
const secretRefs = [...wf.matchAll(/secrets\.([A-Za-z_]+)/g)].map((m) => m[1]);
check("attest.yml: only the heartbeat secret, once, and only read permissions",
  JSON.stringify(secretRefs) === '["ATTEST_HEARTBEAT_URL"]' && !/: write/.test(wf) && /actions: read/.test(wf), secretRefs);
check("attest.yml: the heartbeat step runs only on the schedule or for the outside scheduler's run on main (#573), after the evidence files and upload succeeded",
  /- name: External attestation heartbeat\n\s+if: \$\{\{ !cancelled\(\) && \(github\.event_name == 'schedule' \|\| \(github\.event_name == 'workflow_dispatch' && inputs\.hourly && github\.ref == 'refs\/heads\/main'\)\) && steps\.evidence-files\.outcome == 'success' && steps\.evidence-upload\.outcome == 'success' \}\}\n/.test(wf));

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
