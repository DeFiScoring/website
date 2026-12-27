/* Comparative evaluation, promotion and rollback (INT-072, #1140).
 *   node --import ./test/lib/net-guard.mjs test/intel-promotion.mjs
 * Offline; synthetic generations and evidence only. Nothing is deployed.
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeLesson, build } from "../tools/intel/experience/consolidate.mjs";
import {
  BLOCKERS, CANDIDATE_KINDS, MAX_EVIDENCE_AGE_DAYS, BASELINE, decide, newLog, promote, rollback, reconcile, current, verifyLog, head,
  eligibility, entryEligible, digestOf, canonicalJson,
} from "../tools/intel/experience/promotion.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 700)));
}
const clone = (o) => JSON.parse(JSON.stringify(o));
const NOW = "2026-12-20T12:00:00Z";
const P = (s) => ({ sources: s, recorded_by: "synthetic-recorder", recorded_at: "2026-12-19T12:00:00Z" });
const S = (paths) => ({ paths, valid_from: "2026-12-01T00:00:00Z" });
const lesson = (n) => makeLesson({ kind: "guidance", claim: { subject: "subject-" + n, polarity: "do", statement: "Synthetic lesson " + n + "." }, scope: S(["worker/lib/x" + n + ".js"]), provenance: P(["src-" + n]) });
const LS = [1, 2, 3, 4].map(lesson);
const admit = (l) => ({ contract: "intel.admission-state.v1", kind: "lesson", id: l.id, digest: l.digest, state: "admitted", reviewer: "synthetic-reviewer", submitter: "synthetic-submitter" });
const gens = [];
{ // g1: L1; g2: L1,L2; g3: L1,L2,L3  (each built on its parent)
  let parent = null;
  for (let i = 1; i <= 3; i++) {
    const r = build({ lessons: LS.slice(0, i), admissions: LS.map(admit), rights: () => "granted", parent, built_at: `2026-12-19T1${i}:00:00Z`, built_by: "synthetic-builder" });
    gens.push(r.generation); parent = r.generation;
  }
}
const cand = (g) => ({ kind: "experience_generation", generation: g });
const ev = (kind, o) => { const e = { produced_at: "2026-12-20T00:00:00Z", ...o }; e.digest = digestOf(e); return e; };
function evidenceFor(g, baseDigest, o = {}) {
  return {
    comparison: ev("comparison", { schema: "intel.longitudinal-report/1", candidate_digest: g.digest, baseline_digest: baseDigest, verdict: "improved", source_kinds: ["measured", "measured"], evaluator: "synthetic-evaluator", ...(o.comparison || {}) }),
    qualification: ev("q", { candidate_digest: g.digest, contract_status: "qualified", gates: [{ id: "patch_verification", mandatory: true, status: "passed" }, { id: "regression_rate", mandatory: true, status: "passed" }], ...(o.qualification || {}) }),
    negative_tests: ev("n", { candidate_digest: g.digest, details: [{ id: "NT-RET-01", mandatory: true, status: "passed" }, { id: "NT-EVAL-03", mandatory: true, status: "passed" }], ...(o.negative_tests || {}) }),
    regression_fixtures: ev("f", { candidate_digest: g.digest, results: [{ slug: "alert-state-threshold-shadowed", verdict: "reproduced" }, { slug: "quota-concurrent-overadmission", verdict: "open" }], ...(o.regression_fixtures || {}) }),
  };
}
function approvalFor(d, o = {}) { return { decision_digest: d.decision_digest, approver: "synthetic-owner", role: "owner", approved_at: "2026-12-20T06:00:00Z", expires_at: "2026-12-27T00:00:00Z", ...o }; }
/** decide twice: first to learn the decision digest, then with an approval bound to it. */
/** decide() inputs with an approval bound to their decision digest. */
function approved(args, approvalOverrides = {}) { return { ...args, approval: approvalFor(decide({ ...args, approval: null }), approvalOverrides) }; }
function decideApproved(args, approvalOverrides = {}) { return decide(approved(args, approvalOverrides)); }
const codes = (d) => d.blockers.map((b) => b.code);

/* ---------- contract and docs ---------- */
{
  const c = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/promotion.v1.json"), "utf8"));
  check("contract enums equal the module's", canonicalJson(c.blockers) === canonicalJson(BLOCKERS) && canonicalJson(c.candidate_kinds) === canonicalJson(CANDIDATE_KINDS) && c.max_evidence_age_days === MAX_EVIDENCE_AGE_DAYS, c);
  check("consumed interfaces record landing status", c.consumes.length >= 6 && c.consumes.every((x) => x.status === "landed"));
  const doc = fs.readFileSync(path.join(root, "docs/intel/promotion.md"), "utf8");
  check("docs name every blocker", BLOCKERS.every((b) => doc.includes("`" + b + "`")));
}

/* ---------- a clean candidate ---------- */
const args1 = { candidate: cand(gens[0]), baseline: BASELINE, evidence: evidenceFor(gens[0], BASELINE.digest), notice: null, now: NOW, requester: "synthetic-requester" };
const d1 = decideApproved(args1);
{
  check("control: a clean candidate with independent approval qualifies for rehearsal", d1.decision === "promote" && d1.effective === false && codes(d1).join() === "contract_provisional", d1);
  check("evidence cannot activate promotion while the shipped qualification contract is provisional",
    promote(newLog("effective"), approved(args1), NOW).refusal === "decision_not_effective");
  const prov = decideApproved({ ...args1, evidence: evidenceFor(gens[0], BASELINE.digest, { qualification: { contract_status: "provisional" } }) });
  check("a provisional INT-064 contract allows a rehearsal at most (promote, not effective)", prov.decision === "promote" && prov.effective === false && codes(prov).join() === "contract_provisional", prov);
  const provArgs = approved({ ...args1, evidence: evidenceFor(gens[0], BASELINE.digest, { qualification: { contract_status: "provisional" } }) });
  check("an effective log refuses a rehearsal decision", promote(newLog("effective"), provArgs, NOW).refusal === "decision_not_effective");
  const reh = promote(newLog("rehearsal"), provArgs, NOW);
  check("a rehearsal log records it, marked not effective", reh.ok === true && reh.log.entries[0].effective === false && reh.log.entries[0].mode === "rehearsal");
  const forged = clone(reh.log); forged.mode = "effective";
  check("relabelling a rehearsal log as effective is detected (mode is in every entry's hash)", verifyLog(forged).length > 0, verifyLog(forged));
  const forged2 = clone(reh.log); forged2.mode = "effective"; forged2.entries.forEach((e) => { e.mode = "effective"; });
  check("re-labelling every entry too still breaks the hash", verifyLog(forged2).some((x) => /hash/.test(x)));
  const rehEff = promote(newLog("rehearsal"), approved(args1), NOW).log; rehEff.mode = "effective";
  check("relabelling a rehearsal log with qualifying evidence is still detected (entry mode)", verifyLog(rehEff).some((x) => /mode/.test(x)), verifyLog(rehEff));
  check("decide() is deterministic", JSON.stringify(decideApproved(args1)) === JSON.stringify(d1));
}

/* ---------- regression or revoked evidence blocks promotion ---------- */
{
  const blocked = (name, args, code, ov) => { const d = decideApproved(args, ov); check(name + " → " + code, d.decision === "blocked" && d.effective === false && codes(d).includes(code), codes(d)); };
  const E = (o) => ({ ...args1, evidence: evidenceFor(gens[0], BASELINE.digest, o) });
  blocked("a regressed comparison", E({ comparison: { verdict: "regressed" } }), "comparison_regressed");
  for (const v of ["no_significant_change", "insufficient_data", "drift_detected", "stable"]) blocked(`comparison verdict ${v}`, E({ comparison: { verdict: v } }), "comparison_not_improved");
  blocked("a synthetic or mock comparison", E({ comparison: { source_kinds: ["measured", "synthetic"] } }), "comparison_not_measured");
  blocked("a mandatory INT-064 gate failed", E({ qualification: { gates: [{ id: "regression_rate", mandatory: true, status: "failed" }] } }), "gate_failed");
  blocked("a mandatory INT-064 gate not run", E({ qualification: { gates: [{ id: "regression_rate", mandatory: true, status: "not_run" }] } }), "gate_not_run");
  blocked("a mandatory INT-066 negative test failed", E({ negative_tests: { details: [{ id: "NT-SUB-01", mandatory: true, status: "failed" }] } }), "negative_test_failed");
  blocked("a mandatory INT-066 negative test not run", E({ negative_tests: { details: [{ id: "NT-SUB-01", mandatory: true, status: "not_run" }] } }), "negative_test_not_run");
  blocked("an empty negative-test suite", E({ negative_tests: { details: [] } }), "negative_test_not_run");
  blocked("an INT-040 fixture regressed at head", E({ regression_fixtures: { results: [{ slug: "x", verdict: "regressed_at_head" }] } }), "fixture_not_passing");
  blocked("an INT-040 fixture with an unverified fix", E({ regression_fixtures: { results: [{ slug: "x", verdict: "fix_not_verified" }] } }), "fixture_not_passing");
  blocked("no fixtures at all", E({ regression_fixtures: { results: [] } }), "fixture_not_passing");
  const evs = evidenceFor(gens[0], BASELINE.digest);
  const notice = { schema: "intel.revocation-notice.v1", sequence: 1, issued_at: NOW, revoked: [evs.comparison.digest] };
  blocked("revoked comparison evidence", { ...args1, evidence: evs, notice }, "evidence_revoked");
  blocked("revoked negative-test evidence", { ...args1, evidence: evs, notice: { ...notice, revoked: [evs.negative_tests.digest] } }, "evidence_revoked");
  blocked("a candidate containing a revoked lesson", { ...args1, notice: { ...notice, revoked: [LS[0].id] } }, "candidate_contains_revoked");
  blocked("a candidate built from a revoked source", { ...args1, notice: { ...notice, revoked: ["src-1"] } }, "candidate_contains_revoked");
  blocked("a generation revoked by its own digest", { ...args1, notice: { ...notice, revoked: [gens[0].digest] } }, "candidate_contains_revoked");
  blocked("a qualification containing only optional gates", E({ qualification: { gates: [{ id: "optional", mandatory: false, status: "passed" }] } }), "gate_not_run");
  blocked("a negative-test suite containing only optional checks", E({ negative_tests: { details: [{ id: "optional", mandatory: false, status: "passed" }] } }), "negative_test_not_run");
  let malformedEvidence;
  try { malformedEvidence = decideApproved({ ...args1, evidence: null }); } catch { malformedEvidence = { blockers: [] }; }
  check("a malformed evidence envelope reports a blocker", codes(malformedEvidence).includes("evidence_invalid"));
  const tampered = clone(evs); tampered.comparison.verdict = "improved"; tampered.qualification.gates = [];
  blocked("evidence edited after digesting", { ...args1, evidence: tampered }, "evidence_invalid");
  blocked("missing evidence", { ...args1, evidence: { ...evs, regression_fixtures: undefined } }, "evidence_missing");
  blocked("stale evidence (older than 90 days)", { ...args1, now: "2027-04-01T00:00:00Z" }, "evidence_stale");
  blocked("evidence dated in the future", E({ comparison: { produced_at: "2026-12-21T00:00:00Z" } }), "evidence_stale");
  blocked("an unparseable clock", { ...args1, now: "now" }, "evidence_stale");
  blocked("a comparison for another candidate", { ...args1, evidence: evidenceFor(gens[1], BASELINE.digest) }, "evidence_for_other_candidate");
  blocked("a comparison against another baseline", { ...args1, evidence: evidenceFor(gens[0], "sha256:" + "9".repeat(64)) }, "evidence_for_other_candidate");
  blocked("gate evidence for another candidate", E({ negative_tests: { candidate_digest: gens[1].digest } }), "evidence_for_other_candidate");
  const badGen = clone(gens[0]); badGen.built_by = "tampered";
  blocked("a tampered generation", { ...args1, candidate: cand(badGen) }, "candidate_invalid");
  blocked("an unknown candidate kind", { ...args1, candidate: { kind: "prompt", x: 1 } }, "candidate_invalid");
  blocked("a qualification with no gates at all", E({ qualification: { gates: [] } }), "gate_not_run");
  blocked("a malformed notice (revoked as a string) fails closed", { ...args1, notice: { schema: "intel.revocation-notice.v1", sequence: 1, issued_at: NOW, revoked: LS[0].id } }, "notice_invalid");
  blocked("a notice without a revoked list fails closed", { ...args1, notice: { schema: "intel.revocation-notice.v1", sequence: 1, issued_at: NOW } }, "notice_invalid");
  blocked("gates given as an object", E({ qualification: { gates: { a: 1 } } }), "evidence_invalid");
  blocked("a null gate", E({ qualification: { gates: [null] } }), "evidence_invalid");
  blocked("fixture results given as an object", E({ regression_fixtures: { results: { a: 1 } } }), "evidence_invalid");
  const g0 = clone(gens[0]); g0.lessons = [{}];
  blocked("a generation holding a malformed lesson", { ...args1, candidate: cand(g0) }, "candidate_invalid");
}

/* ---------- independent approval ---------- */
{
  const blocked = (name, d, code) => check(name + " → " + code, d.decision === "blocked" && codes(d).includes(code), codes(d));
  blocked("no approval", decide({ ...args1, approval: null }), "approval_missing");
  blocked("approval by the builder", decideApproved(args1, { approver: "Synthetic-Builder " }), "approver_not_independent");
  blocked("approval by the evaluator", decideApproved(args1, { approver: "synthetic-evaluator" }), "approver_not_independent");
  blocked("approval by the requester", decideApproved(args1, { approver: "synthetic-requester" }), "approver_not_independent");
  blocked("approval with an empty approver", decideApproved(args1, { approver: " " }), "approver_not_independent");
  blocked("approval when the requester is unknown (it could be the approver)", decideApproved({ ...args1, requester: null }, { approver: "synthetic-requester" }), "approver_not_independent");
  blocked("approval when the evaluator is unknown", decideApproved({ ...args1, evidence: evidenceFor(gens[0], BASELINE.digest, { comparison: { evaluator: undefined } }) }), "approver_not_independent");
  blocked("approval by a non-owner role", decideApproved(args1, { role: "reviewer" }), "approval_for_other_decision");
  blocked("approval for another decision (different evidence)", decide({ ...args1, approval: approvalFor(decide({ ...args1, evidence: evidenceFor(gens[0], BASELINE.digest, { comparison: { evaluator: "other" } }) })) }), "approval_for_other_decision");
  blocked("expired approval", decideApproved(args1, { expires_at: "2026-12-20T00:00:00Z" }), "approval_expired");
  blocked("approval dated after now", decideApproved(args1, { approved_at: "2026-12-21T00:00:00Z" }), "approval_expired");
  const n = { schema: "intel.revocation-notice.v1", sequence: 2, issued_at: NOW, revoked: [] };
  check("a newer notice sequence changes the decision digest, so an earlier approval no longer applies",
    codes(decide({ ...args1, notice: n, approval: approvalFor(d1) })).includes("approval_for_other_decision"));
  const first = decideApproved({ ...args1, notice: n });
  const changed = { ...n, revoked: [LS[3].id] };
  check("changing revocation targets at the same sequence invalidates an earlier approval",
    codes(decide({ ...args1, notice: changed, approval: approvalFor(first) })).includes("approval_for_other_decision"));
}

/* ---------- promotion log and rollback ---------- */
let log = newLog("rehearsal");
{
  let base = BASELINE;
  const P = (g, b) => approved({ candidate: cand(g), baseline: b, evidence: evidenceFor(g, b.digest), notice: null, now: NOW, requester: "synthetic-requester" });
  for (const g of gens) {
    const r = promote(log, P(g, base), NOW);
    check(`promote generation ${g.generation}`, r.ok, r); log = r.log; base = { digest: g.digest };
  }
  check("the log verifies and generation 3 is current", verifyLog(log).length === 0 && current(log).candidate_digest === gens[2].digest);
  check("promotion against a baseline that is not current is refused", promote(log, P(gens[1], BASELINE), NOW).refusal === "baseline_not_current");
  check("a blocked decision cannot be recorded", promote(newLog("effective"), approved({ ...args1, evidence: evidenceFor(gens[0], BASELINE.digest, { comparison: { verdict: "regressed" } }) }), NOW).refusal === "decision_blocked");
  const forgedDecision = { decision: "promote", effective: true, candidate_digest: gens[0].digest, baseline_digest: BASELINE.digest, decision_digest: "sha256:" + "0".repeat(64), blockers: [] };
  check("promote() decides itself: a hand-made decision object is not accepted", promote(newLog("effective"), forgedDecision, NOW).ok === false);
  check("ages and expiry are judged at the time of the entry", promote(newLog("rehearsal"), P(gens[0], BASELINE), "2027-06-01T00:00:00Z").refusal === "decided_at_another_time");
  check("a day that does not exist is not a time", promote(newLog("rehearsal"), { ...P(gens[0], BASELINE), now: "2026-11-31T00:00:00Z" }, "2026-11-31T00:00:00Z").refusal === "at_invalid"
    && codes(decideApproved({ ...args1, evidence: evidenceFor(gens[0], BASELINE.digest, { comparison: { produced_at: "2026-11-31T00:00:00Z" } }) })).includes("evidence_stale"));
  check("an approval older than the evidence is refused", codes(decideApproved(args1, { approved_at: "2026-12-19T23:00:00Z" })).includes("approval_before_evidence"));
  for (const approver of ["Synthetic-Evaluator", "synthetic-evaluator ", "synthetic-evaluator@v2", "agent:synthetic-evaluator", "synthetic-evaluator@example.test", "synthetic\u2010evaluator", "\u0455ynthetic-evaluator", { name: "synthetic-owner" }, ["synthetic-owner"], ""]) {
    check(`approver ${JSON.stringify(approver)} is not independent`, codes(decideApproved(args1, { approver })).includes("approver_not_independent"));
  }
  check("promote() refuses a missing or non-ISO time", promote(newLog("effective"), P(gens[0], BASELINE), undefined).refusal === "at_invalid");
  const rt = JSON.parse(JSON.stringify(log));
  check("a log survives a JSON round trip", verifyLog(rt).length === 0);
  const t = clone(log); t.entries[1].label = "edited";
  check("an edited log entry breaks the chain", verifyLog(t).length > 0 && promote(t, P(gens[0], BASELINE), NOW).refusal === "log_invalid");
  const t2 = clone(log); t2.entries.splice(1, 1);
  check("a removed log entry breaks the chain", verifyLog(t2).length > 0);
  // re-sequence and re-hash every entry after a removal: only the prev chain can catch it
  const rehash = (e) => { const { hash, ...rest } = e; return "sha256:" + createHash("sha256").update(canonicalJson(rest)).digest("hex"); };
  const t3 = clone(log); t3.entries.splice(1, 1); t3.entries.forEach((e, i) => { e.seq = i + 1; e.hash = rehash(e); });
  check("a removed entry with re-sequenced, re-hashed successors still breaks the chain", verifyLog(t3).some((x) => /chain/.test(x)), verifyLog(t3));
  const back = clone(log);
  back.entries.forEach((e, i) => { e.notice_sequence = [2, 1, 3][i]; e.prev = i ? back.entries[i - 1].hash : null; e.hash = rehash(e); });
  check("a log whose notice sequence goes back is not valid, even when re-hashed", verifyLog(back).join() === "entry 2: notice sequence", verifyLog(back));
  const h = head(log);
  const cut = clone(log); cut.entries.pop();
  check("trailing truncation passes verifyLog alone (disclosed limit) but fails against a recorded head", verifyLog(cut).length === 0 && verifyLog(cut, h).length > 0 && verifyLog(log, h).length === 0);
  check("promote() refuses a log that does not extend the recorded head", promote(cut, P(gens[2], { digest: gens[1].digest }), NOW, { anchor: h }).refusal === "log_invalid");
  check("malformed entries are reported, not thrown", verifyLog({ ...clone(log), entries: [null] }).length > 0);
  {
    // g1 → g2 → rollback to g1 → g2 promoted again: a rollback must not "return" to g2's older entry
    let l = newLog("rehearsal");
    const LATER = "2026-12-20T18:00:00Z";
    const P2 = (g, b) => promote(l, P(g, b), NOW).log;
    l = P2(gens[0], BASELINE); l = P2(gens[1], { digest: gens[0].digest });
    l = rollback(l, { reason: "manual", at: NOW }).log; const again = P(gens[1], { digest: gens[0].digest });
    check("after a rollback the old approval cannot promote the same decision again", promote(l, again, NOW).refusal === "approval_reused");
    const later = promote(l, { ...again, now: LATER, approval: { ...again.approval, approved_at: "2026-12-20T17:00:00Z" } }, LATER);
    check("a new approval can", later.ok, later); l = later.log;
    const rr = rollback(l, { reason: "manual", at: NOW });
    check("rollback after a re-promotion skips the same candidate's earlier entry", current(l).candidate_digest === gens[1].digest && rr.to === gens[0].digest, rr.to);
    // g1 → g2 → rollback to g1 → g3 (replacing g1): rolling back g3 goes to g1, never to the rolled-away g2
    let m = newLog("rehearsal");
    const P3 = (g, b) => promote(m, P(g, b), NOW).log;
    m = P3(gens[0], BASELINE); m = P3(gens[1], { digest: gens[0].digest });
    m = rollback(m, { reason: "manual", at: NOW }).log; m = P3(gens[2], { digest: gens[0].digest });
    const r5 = rollback(m, { reason: "manual", at: NOW });
    check("rollback follows what was in force: from g3 (which replaced g1) to g1, not the rolled-away g2", current(m).candidate_digest === gens[2].digest && r5.to === gens[0].digest, r5.to);
  }
  check("rollback refuses a malformed notice", rollback(log, { notice: { schema: "intel.revocation-notice.v1", sequence: 1, issued_at: NOW, revoked: LS[2].id }, reason: "x", at: NOW }).refusal === "notice_invalid");

  const N = (revoked, sequence = 1) => ({ schema: "intel.revocation-notice.v1", sequence, issued_at: NOW, revoked });
  const r0 = reconcile(log, N([LS[3].id]), NOW);
  check("reconcile: a revocation that touches nothing in force changes nothing", r0.ok && r0.changed === false);
  check("reconcile retains a notice even when the active candidate stays eligible",
    r0.log.entries.length === log.entries.length + 1 && r0.log.entries.at(-1).notice_sequence === 1);
  check("reconcile verifies the recorded head even when the active candidate stays eligible",
    reconcile({ ...log, entries: log.entries.slice(0, 2) }, N([LS[3].id]), NOW, { anchor: head(log) }).refusal === "log_invalid");
  const r1 = reconcile(log, N([LS[2].id]), NOW);
  check("revoking a lesson only in generation 3 rolls back to generation 2", r1.changed && r1.to === gens[1].digest && current(r1.log).candidate_digest === gens[1].digest, r1);
  const r2 = reconcile(log, N([LS[1].id]), NOW);
  check("revoking a lesson in generations 2 and 3 rolls back to generation 1, skipping 2", r2.to === gens[0].digest && r2.skipped.join() === gens[1].digest, r2);
  const r3 = reconcile(log, N([LS[0].id]), NOW);
  check("revoking a lesson in every generation rolls back to the baseline", r3.to === BASELINE.digest && current(r3.log) === null, r3);
  const g2ev = log.entries[1].evidence_digests.comparison;
  const r4 = reconcile(log, N([LS[2].id, g2ev]), NOW);
  check("revoked evidence of generation 2 makes it ineligible: rollback goes to generation 1", r4.to === gens[0].digest, r4);
  const retained = reconcile(log, N([g2ev]), NOW);
  const subsequent = reconcile(retained.log, N([LS[2].id], 2), NOW);
  check("a later notice retains the earlier evidence revocation during rollback", subsequent.to === gens[0].digest);
  check("a lower sequence cannot supersede notice history",
    reconcile(retained.log, N([], 0), NOW).refusal === "notice_sequence_regressed");
  const reopened = P(gens[2], { digest: gens[1].digest });
  const tryingAgain = promote(r1.log, reopened, NOW);
  check("omitting a notice cannot revive a candidate that was rolled back under it",
    tryingAgain.refusal === "decision_blocked" && codes(tryingAgain.decision).includes("candidate_contains_revoked"));
  check("the rollback is logged with its reason, notice sequence and skipped entries; the log still verifies",
    r2.log.entries.at(-1).action === "rollback" && /no longer eligible/.test(r2.log.entries.at(-1).reason) && r2.log.entries.at(-1).notice_sequence === 1 && verifyLog(r2.log).length === 0);
  check("rolled-back generation 3 is no longer eligible under that notice", !entryEligible(log.entries[2], N([LS[2].id])) && entryEligible(log.entries[0], N([LS[2].id])));
  check("a second rollback from generation 2 goes to generation 1", (() => { const rr = rollback(r1.log, { notice: N([LS[2].id]), reason: "manual", at: NOW }); return rr.ok && rr.to === gens[0].digest; })());
  check("rollback at the baseline is refused", rollback(newLog("effective"), { reason: "x", at: NOW }).refusal === "already_at_baseline");
  const again = decideApproved({ candidate: cand(gens[2]), baseline: { digest: gens[1].digest }, evidence: evidenceFor(gens[2], gens[1].digest), notice: N([LS[2].id]), now: NOW });
  check("the revoked generation cannot be promoted again after rollback", again.decision === "blocked" && codes(again).includes("candidate_contains_revoked"));
  check("eligibility() of an invalid candidate is candidate_invalid", eligibility({ kind: "experience_generation", generation: { lessons: "x" } }).join() === "candidate_invalid");
  const repeat = promote(log, P(gens[1], { digest: gens[2].digest }), NOW).log;
  const newestEvidence = repeat.entries.at(-1).evidence_digests.comparison;
  const dropRepeat = reconcile(repeat, N([newestEvidence]), NOW);
  const restoreEarlier = rollback(dropRepeat.log, { reason: "manual", at: NOW });
  check("rollback restores the specific eligible promotion when a digest appears twice",
    restoreEarlier.to === gens[1].digest && current(restoreEarlier.log).seq === log.entries[1].seq);
}

/* ---------- model adapter candidates (INT-071 descriptors) ---------- */
{
  const ad = { kind: "model_adapter", id: "adapter-synthetic-1", protocol_digest: "sha256:" + "a".repeat(64), trained_from: gens[1].digest, lessons: [LS[0].id, LS[1].id], built_by: "synthetic-trainer" };
  ad.digest = digestOf(ad);
  const c = { kind: "model_adapter", adapter: ad };
  check("an adapter descriptor is an eligible candidate", eligibility(c).length === 0);
  const N = (r) => ({ schema: "intel.revocation-notice.v1", sequence: 1, issued_at: NOW, revoked: r });
  check("an adapter trained from a revoked generation is ineligible", eligibility(c, N([gens[1].digest])).join() === "candidate_contains_revoked");
  check("an adapter trained on a revoked lesson is ineligible", eligibility(c, N([LS[1].id])).join() === "candidate_contains_revoked");
  check("an adapter whose protocol is revoked is ineligible", eligibility(c, N([ad.protocol_digest])).join() === "candidate_contains_revoked");
  const bad = { kind: "model_adapter", adapter: { ...ad, lessons: [] } };
  check("an edited adapter descriptor is invalid", eligibility(bad).join() === "candidate_invalid");
  const d = decideApproved({ candidate: c, baseline: BASELINE, evidence: evidenceFor({ digest: ad.digest }, BASELINE.digest), now: NOW, requester: "r" }, { approver: "synthetic-trainer" });
  check("the adapter's trainer cannot approve its promotion", codes(d).includes("approver_not_independent"));
}

/* ---------- static ---------- */
{
  const src = fs.readFileSync(path.join(root, "tools/intel/experience/promotion.mjs"), "utf8");
  check("module performs no I/O, network, process or deployment access", !/node:(fs|net|http|https|child_process)/.test(src) && !/\bfetch\s*\(/.test(src) && !/wrangler|deploy\(/.test(src));
  let n = 0;
  const g = clone(gens[0]);
  const evil = { kind: "experience_generation" };
  Object.defineProperty(evil, "generation", { enumerable: true, get: () => (n++ === 0 ? g : gens[2]) });
  const d = decide({ ...args1, candidate: evil, approval: approvalFor(d1) });
  check("decide() snapshots its input once (an accessor cannot swap the candidate)", n === 1 && d.candidate_digest === gens[0].digest);
}

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} intel-promotion checks passed`);
process.exit(nfail ? 1 : 0);
