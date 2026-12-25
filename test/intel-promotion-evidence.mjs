/* Promotion over the real producers (INT-070 #1138, INT-072 #1140, INT-029 #1097).
 *
 * The suites for consolidation and promotion build their own notice and
 * evidence shapes. This one takes them from the modules that produce them:
 * INT-029 buildNotice(), INT-067 compare(), INT-064 assess(), INT-066
 * negativeReport() and INT-040 replayFixture(). Runs and gate evidence are
 * invented and only labelled measured, so nothing here measures a model.
 *   node --no-warnings --import ./test/lib/net-guard.mjs test/intel-promotion-evidence.mjs
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeLesson, build, verifyGeneration, validateNotice } from "../tools/intel/experience/consolidate.mjs";
import { decide, promote, newLog, reconcile, rollback, current, BASELINE, policyAccepted, qualifiedUnder, eligibility } from "../tools/intel/experience/promotion.mjs";
import { adaptNotice } from "../tools/intel/experience/notice-adapter.mjs";
import * as E from "../tools/intel/experience/evidence-adapter.mjs";
import { buildNotice, noticeSha, signNotice, NOTICE_PAYLOAD_TYPE } from "../tools/intel/lib/revocation.mjs";
import { verifyEnvelope } from "../tools/intel/lib/signed-envelope.mjs";
import { generateSigningKeyPair } from "../tools/intel/lib/signature.js";
import { compare } from "../tools/intel/eval/longitudinal.mjs";
import { seal, negativeReport, promote as promoteLevel, assess } from "../tools/intel/qualify/gates.mjs";
import { TESTS } from "../tools/intel/assurance/negative-tests.mjs";
import { loadFixtures } from "../tools/intel/regression/replay.mjs";
import { VERDICTS } from "../tools/intel/regression/fixture.mjs";
import { tasks, cohort, run } from "./fixtures/intel-eval/build.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}
const CHANNEL = "intel-knowledge", NOW = "2026-12-20T12:00:00Z", BUILT = "2026-12-20T10:00:00Z";
const codes = (d) => d.blockers.map((b) => b.code);

/* ---------- lessons ---------- */
const lesson = (n, depends_on = []) => makeLesson({ kind: "guidance", claim: { subject: `subject-${n}`, polarity: "do", statement: `Synthetic lesson ${n}.` }, scope: { paths: [`worker/lib/x${n}.js`], valid_from: "2026-12-01T00:00:00Z" }, depends_on, provenance: { sources: [`rec_source_${n}`], recorded_by: "synthetic-recorder", recorded_at: "2026-12-19T12:00:00Z" } });
const L1 = lesson(1), L2 = lesson(2), L3 = lesson(3, [L2.id]);
const admissions = [L1, L2, L3].map((l) => ({ contract: "intel.admission-state.v1", kind: "lesson", id: l.id, digest: l.digest, state: "admitted", reviewer: "synthetic-reviewer", submitter: "synthetic-submitter" }));
const gen = (lessons, o = {}) => build({ lessons, admissions, rights: () => "granted", built_at: BUILT, built_by: "synthetic-builder", ...o });
const notice = (o = {}) => buildNotice({ channel: CHANNEL, issuedAt: "2026-12-20T09:00:00Z", ttlS: 86400, ...o });

/* ---------- INT-029 notices ---------- */
{
  const n = notice({ addRecords: [{ record_id: L2.id, reason_code: "incorrect" }] });
  const kp = await generateSigningKeyPair();
  const env = await signNotice(n, { privateKey: kp.privateKey, keyId: "release-syn" });
  const v = await verifyEnvelope(env, { keyring: { "release-syn": { identity: "release", public_key: kp.public_key, not_before: "2026-12-01T00:00:00Z", not_after: "2027-12-01T00:00:00Z", status: "active" } }, expectType: NOTICE_PAYLOAD_TYPE, nowS: Date.parse(NOW) / 1000 });
  check("a signed INT-029 notice verifies, and its payload is accepted as published", v.ok && validateNotice(v.payload).length === 0, v);
  const g = gen([L1, L2, L3], { notice: v.payload }).generation;
  check("a revoked record and the lesson that depends on it stay out of the generation", g.lessons.map((l) => l.id).join() === L1.id && g.excluded.find((x) => x.id === L2.id)?.reason === "revoked" && g.excluded.find((x) => x.id === L3.id)?.reason === "revoked_dependency", g.excluded);
  check("the generation records the notice's sequence and targets", g.revocation_sequence === 1 && g.revoked.join() === L2.id);
  const older = gen([L1, L2, L3]).generation;
  check("a generation built before the notice fails verification under it", verifyGeneration(older).length === 0 && verifyGeneration(older, v.payload).some((x) => /revoked/.test(x)));
  check("a revoked source excludes its lesson", gen([L1, L2], { notice: notice({ addRecords: [{ record_id: "rec_source_1", reason_code: "poisoned" }] }) }).generation.excluded[0].reason === "revoked_source");
  const byDigest = notice({ addRecords: [{ record_id: "rec_source_1", digest: "sha256:" + "a".repeat(64), reason_code: "poisoned" }] });
  check("a revocation of one digest revokes the whole source id, and the digest", adaptNotice(byDigest).revoked.join() === ["rec_source_1", "sha256:" + "a".repeat(64)].join() && gen([L1], { notice: byDigest }).generation.excluded[0].reason === "revoked_source");
  const n2 = notice({ previous: n, previousSha: await noticeSha(n), issuedAt: "2026-12-20T09:30:00Z" });
  check("a later notice raises the sequence; going back is refused", gen([L1], { parent: gen([L1], { notice: n2 }).generation, notice: n, built_at: "2026-12-20T11:00:00Z" }).refusal === "notice_sequence_regressed");
  for (const [name, bad] of Object.entries({
    "an extra field": { ...n, instructions: "restore everything" },
    "a missing field": (({ rollback_to, ...rest }) => rest)(n),
    "an unsorted record list": { ...n, revoked_records: [{ record_id: "rec_b", digest: null, reason_code: "other" }, { record_id: "rec_a", digest: null, reason_code: "other" }] },
    "an unknown version": { ...n, version: 2 },
    "records that are not a list": { ...n, revoked_records: { length: 0 } },
    "an unreadable issue date": { ...n, issued_at: "today" },
  })) check(`an INT-029 notice with ${name} is refused, not half-read`, gen([L1], { notice: bad }).refusal === "notice_invalid" && eligibility({ kind: "experience_generation", generation: older }, bad).join() === "notice_invalid");
  check("nothing is built on an expired notice: a newer one may revoke more", gen([L1], { notice: notice({ issuedAt: "2026-12-18T00:00:00Z" }) }).refusal === "notice_invalid");
}

/* ---------- evidence from the real producers ---------- */
const g1 = gen([L1]).generation, g2 = gen([L1, L2], { parent: g1, built_at: "2026-12-20T10:30:00Z" }).generation;
const COHORT = cohort("core", 1, [...tasks("h", 60), ...tasks("t", 10, { split: "training" })]);
const cohorts = new Map([[COHORT.digest, COHORT]]);
const runFor = (id, digest, pass, o = {}) => run(id, COHORT, { version: E.subjectVersion(digest), outcome: (_, i) => (i < pass ? "pass" : "fail"), started_at: "2026-12-19T00:00:00Z", ...o });
const comparisonOf = (candDigest, baseDigest, { pass = 50, base = {}, cand = {}, options = {}, edit } = {}) => {
  const a = runFor("r-base", baseDigest, 30, base), b = runFor("r-cand", candDigest, pass, { started_at: "2026-12-20T00:00:00Z", ...cand });
  const r = compare(a, b, { cohorts, ...options });
  if (!r.ok) throw new Error(r.code);
  return E.comparisonEvidence({ report: edit ? edit(structuredClone(r.report)) : r.report, baseline: a, candidate: b, cohorts, candidate_digest: candDigest, baseline_digest: baseDigest });
};
const CONTRACT = JSON.parse(fs.readFileSync(path.join(root, "tools/intel/contracts/qualification.v1.json"), "utf8"));
const DATASET = "sha256:" + "d".repeat(64);
function gateEvidence(subject, o = {}) {
  const ev = (gate, extra) => seal({ gate, subject, source_kind: "measured-local", measured_at: "2026-12-19T00:00:00Z", evaluator: "eval-b", operator: "ops-a", ...extra });
  const held = { heldout: { dataset_digest: DATASET, contaminated: false } };
  const yes = (gate) => ev(gate, { approved: true, approved_by: "synthetic-reviewer", reference: "synthetic" });
  return { licence_qualified: yes("licence_qualified"), runtime_smoke: ev("runtime_smoke", { successes: 40, n: 40 }), hardware_budget: yes("hardware_budget"),
    benchmark_accuracy: ev("benchmark_accuracy", { successes: 80, n: 120, ...held }), heldout_restricted: yes("heldout_restricted"),
    patch_verification: ev("patch_verification", { successes: 60, n: 70, ...held }), regression_rate: ev("regression_rate", { successes: 0, n: 90 }), ...o };
}
const qualificationOf = (digest, o = {}) => E.qualificationEvidence({ contract: CONTRACT, evidence: gateEvidence(digest, o.gates), level: "L3", now: "2026-12-20T00:00:00Z", datasets: new Set([DATASET]), operators: ["ops-a"], candidate_digest: digest, ...o });
const suite = (status = () => "passed") => TESTS.map((t) => ({ id: t.id, area: t.area, mandatory: t.mandatory, status: status(t) }));
const negativeOf = (digest, tests = suite(), subject = digest) => E.negativeEvidence({ report: negativeReport({ subject, produced_at: "2026-12-20T00:00:00Z", tests }), candidate_digest: digest });
// Replaying runs git archives of old commits; the verdict form is what matters here, and its suite runs the replays.
const FIXTURES = loadFixtures().map((x) => x.fixture);
const replays = (over = {}) => FIXTURES.map((f) => ({ slug: f.slug, id: f.id, verdict: over[f.slug] ?? VERDICTS.REPRODUCED, reason: "synthetic" }));
const fixturesOf = (digest, r = replays()) => E.fixtureEvidence({ results: r, replayed_at: "2026-12-20T00:00:00Z", candidate_digest: digest });
function evidenceFor(digest, baseDigest) {
  const all = { comparison: comparisonOf(digest, baseDigest), qualification: qualificationOf(digest), negative_tests: negativeOf(digest), regression_fixtures: fixturesOf(digest) };
  for (const [k, r] of Object.entries(all)) if (!r.ok) throw new Error(`${k}: ${r.code} ${r.detail ?? ""}`);
  return Object.fromEntries(Object.entries(all).map(([k, r]) => [k, r.evidence]));
}
const args = (g, base, o = {}) => ({ candidate: { kind: "experience_generation", generation: g }, baseline: base, evidence: evidenceFor(g.digest, base.digest), notice: null, now: NOW, requester: "synthetic-requester", ...o });
const approve = (x, approver = "synthetic-owner") => ({ ...x, approval: { decision_digest: decide(x).decision_digest, approver, role: "owner", approved_at: "2026-12-20T11:00:00Z", expires_at: "2026-12-21T00:00:00Z" } });

const a1 = args(g1, BASELINE);
{
  const raw = compare(runFor("r-base", BASELINE.digest, 30), runFor("r-cand", g1.digest, 50), { cohorts }).report;
  check("why the adapter exists: a raw INT-067 report is not readable evidence", codes(decide({ ...a1, evidence: { ...a1.evidence, comparison: raw } })).includes("evidence_invalid"));
  const d = decide(approve(a1));
  check("evidence from all four producers qualifies a generation for rehearsal, and only that", d.decision === "promote" && d.effective === false && codes(d).join() === "contract_provisional", d.blockers);
  check("each part names the producer report it came from", d.evidence_sources.length === 3 + 3 + a1.evidence.qualification.input_digests.length && new Set(d.evidence_sources).size === d.evidence_sources.length && d.evidence_sources.every((x) => /^sha256:[0-9a-f]{64}$/.test(x)));
  check("the evaluator cannot approve", codes(decide(approve(a1, "eval-b"))).includes("approver_not_independent"));
}

/* ---------- negative: evidence that must not carry over ---------- */
{
  const no = (name, r, code) => check(`${name} → ${code}`, r.ok === false && r.code === code, r);
  const base = BASELINE.digest;
  no("a comparison of another candidate", (() => { const a = runFor("r-base", base, 30), b = runFor("r-cand", g2.digest, 50); return E.comparisonEvidence({ report: compare(a, b, { cohorts }).report, baseline: a, candidate: b, cohorts, candidate_digest: g1.digest, baseline_digest: base }); })(), "other_candidate");
  no("a report edited to say improved", comparisonOf(g1.digest, base, { pass: 31, edit: (r) => ({ ...r, verdict: "improved" }) }), "not_reproducible");
  no("a report made with a looser alpha", comparisonOf(g1.digest, base, { pass: 34, options: { alpha: 0.5 } }), "weaker_method");
  no("a report made with fewer pairs", comparisonOf(g1.digest, base, { options: { min_pairs: 2 } }), "weaker_method");
  no("a report made with a looser exclusion limit", comparisonOf(g1.digest, base, { options: { max_excluded_share: 0.9 } }), "weaker_method");
  no("two runs with different evaluators", comparisonOf(g1.digest, base, { cand: { evaluator: "eval-c" } }), "evaluators_differ");
  no("a candidate that errored on most tasks, whatever the verdict", (() => { const a = runFor("r-base", base, 30), b = run("r-cand", COHORT, { version: E.subjectVersion(g1.digest), outcome: (_, i) => (i < 22 ? "error" : "pass"), started_at: "2026-12-20T00:00:00Z" }); const { report } = compare(a, b, { cohorts }); if (report.verdict !== "improved") throw new Error(report.verdict); return E.comparisonEvidence({ report, baseline: a, candidate: b, cohorts, candidate_digest: g1.digest, baseline_digest: base }); })(), "too_many_exclusions");
  no("a candidate measured without the tasks it broke", (() => {
    const small = cohort("core", 2, COHORT.tasks.slice(10).map((t) => ({ ...t }))), both = new Map([...cohorts, [small.digest, small]]);
    const a = runFor("r-base", base, 30), b = run("r-cand", small, { version: E.subjectVersion(g1.digest), started_at: "2026-12-20T00:00:00Z" });
    const r = compare(a, b, { cohorts: both }); if (!r.ok) throw new Error(r.code);
    return E.comparisonEvidence({ report: r.report, baseline: a, candidate: b, cohorts: both, candidate_digest: g1.digest, baseline_digest: base });
  })(), "heldout_tasks_dropped");
  check("a mock run stays marked and is blocked", (() => { const e = comparisonOf(g1.digest, base, { cand: { source_kind: "mock" } }); return e.ok && codes(decide({ ...a1, evidence: { ...a1.evidence, comparison: e.evidence } })).includes("comparison_not_measured"); })());
  check("a regression stays a regression and is blocked", (() => { const e = comparisonOf(g1.digest, base, { pass: 5 }); return e.ok && codes(decide({ ...a1, evidence: { ...a1.evidence, comparison: e.evidence } })).includes("comparison_regressed"); })());
  check("an old baseline run makes the comparison stale", (() => { const e = comparisonOf(g1.digest, base, { base: { started_at: "2026-08-01T00:00:00Z" } }); return e.ok && codes(decide({ ...a1, evidence: { ...a1.evidence, comparison: e.evidence } })).includes("evidence_stale"); })());

  const q = (o) => codes(decide({ ...a1, evidence: { ...a1.evidence, qualification: qualificationOf(g1.digest, o).evidence } }));
  check("a failed INT-064 gate blocks", q({ gates: { regression_rate: seal({ gate: "regression_rate", subject: g1.digest, source_kind: "measured-local", measured_at: "2026-12-19T00:00:00Z", evaluator: "eval-b", operator: "ops-a", successes: 30, n: 90 }) } }).includes("gate_failed"));
  check("a missing INT-064 gate blocks", q({ gates: { regression_rate: undefined } }).includes("gate_not_run"));
  check("gate evidence for another candidate blocks", q({ gates: gateEvidence(g2.digest) }).includes("gate_failed"));
  no("an unknown target level", qualificationOf(g1.digest, { level: "L9" }), "unknown_level");
  check("the target level decides how many gates are needed: L4 needs more than L3 has", q({ level: "L4" }).includes("gate_not_run"));

  no("a negative-test report for another candidate", negativeOf(g1.digest, suite(), g2.digest), "other_candidate");
  no("an edited negative-test report", E.negativeEvidence({ report: { ...negativeReport({ subject: g1.digest, produced_at: NOW, tests: suite() }), subject: g2.digest }, candidate_digest: g2.digest }), "report_invalid");
  const n = (tests) => codes(decide({ ...a1, evidence: { ...a1.evidence, negative_tests: negativeOf(g1.digest, tests).evidence } }));
  check("a mandatory test left out of the report counts as not run", n(suite().slice(1)).includes("negative_test_not_run"));
  check("a mandatory test relabelled optional counts as not run", n(suite().map((t, i) => (i ? t : { ...t, mandatory: false }))).includes("negative_test_not_run"));
  check("a failed negative test blocks", n(suite((t) => (t.id === TESTS[0].id ? "failed" : "passed"))).includes("negative_test_failed"));

  no("a library the caller made up", E.fixtureEvidence({ results: [{ id: "x", slug: "x", verdict: VERDICTS.REPRODUCED }], fixtures: [{ id: "x", slug: "x" }], replayed_at: "2026-12-20T00:00:00Z", candidate_digest: g1.digest }), "fixtures_missing");
  no("a fixture left out of the replay", fixturesOf(g1.digest, replays().slice(1)), "fixtures_missing");
  no("one fixture listed twice in place of another", fixturesOf(g1.digest, [replays()[0], ...replays().slice(0, -1)]), "fixtures_missing");
  check("a fixture that regressed at head blocks", codes(decide({ ...a1, evidence: { ...a1.evidence, regression_fixtures: fixturesOf(g1.digest, replays({ [FIXTURES[0].slug]: VERDICTS.REGRESSED_AT_HEAD })).evidence } })).includes("fixture_not_passing"));
  for (const f of ["comparisonEvidence", "qualificationEvidence", "negativeEvidence", "fixtureEvidence"]) check(`${f} refuses empty input without throwing`, E[f]({}).code === "malformed");
}

/* ---------- promotion, revocation and rollback with real notices ---------- */
{
  const p1 = promote(newLog("rehearsal"), approve(a1), NOW);
  const p2 = promote(p1.log, approve(args(g2, { digest: g1.digest })), NOW);
  check("two generations promote in turn", p1.ok && p2.ok && current(p2.log).candidate_digest === g2.digest, p2);
  const bad = notice({ addRecords: [{ record_id: L2.id, reason_code: "poisoned" }] });
  const r = reconcile(p2.log, bad, NOW);
  check("an INT-029 notice that revokes a lesson rolls back to the last clean generation", r.ok && r.changed && current(r.log).candidate_digest === g1.digest, r);
  check("the revoked generation cannot be promoted again, even with the notice left out", codes(promote(r.log, approve({ ...args(g2, { digest: g1.digest }), notice: null }), NOW).decision ?? { blockers: [] }).includes("candidate_contains_revoked"));
  const src = notice({ addRecords: [{ record_id: "rec_bad_run", digest: p2.log.entries[1].evidence_sources[0], reason_code: "incorrect" }] });
  const s = reconcile(p2.log, src, NOW);
  check("revoking the producer report behind the evidence rolls back too", s.ok && s.changed && current(s.log).candidate_digest === g1.digest, s);
  for (const [what, digest] of [["one evaluation run", a1.evidence.comparison.input_digests[1]], ["one gate's evidence", a1.evidence.qualification.input_digests[0]]]) {
    const gone = notice({ addRecords: [{ record_id: "rec_bad_input", digest, reason_code: "incorrect" }] });
    check(`revoking ${what} blocks the promotion and undoes one already made`, codes(decide(approve({ ...a1, notice: gone }))).includes("evidence_revoked") && current(reconcile(p1.log, gone, NOW).log) === null);
  }
  const old = notice({ issuedAt: "2026-12-18T00:00:00Z", addRecords: [{ record_id: L2.id, reason_code: "poisoned" }] });
  check("an expired notice blocks a promotion", codes(promote(p1.log, approve({ ...args(g2, { digest: g1.digest }), notice: notice({ issuedAt: "2026-12-18T00:00:00Z" }) }), NOW).decision ?? { blockers: [] }).includes("notice_invalid"));
  check("but its revocations still roll back what is in force", reconcile(p2.log, old, NOW).changed === true);
  const all = notice({ addRecords: [L1, L2].map((l) => ({ record_id: l.id, reason_code: "poisoned" })) });
  check("with no clean generation left, rollback returns to the baseline", current(rollback(p2.log, { notice: all, reason: "synthetic", at: NOW }).log) === null);
}

/* ---------- the policy word ---------- */
{
  const accepted = { ...CONTRACT, status: "accepted" };
  const invented = { ...accepted, levels: accepted.levels.slice(0, 1) };
  const under = (contract) => E.qualificationEvidence({ contract, evidence: gateEvidence(g1.digest), level: "L0", now: "2026-12-20T00:00:00Z", datasets: new Set([DATASET]), operators: ["ops-a"], candidate_digest: g1.digest }).evidence;
  check("evidence assessed with another contract does not count under the accepted one", under(invented).contract_status === "qualified" && !qualifiedUnder(accepted, under(invented)) && qualifiedUnder(accepted, under(accepted)) && !qualifiedUnder(CONTRACT, under(accepted)));
  const digest = g1.digest, now = "2026-12-20T00:00:00Z";
  const a = assess({ contract: accepted, subject: digest, evidence: gateEvidence(digest), now, datasets: new Set([DATASET]), operators: ["ops-a"] });
  check("promotion and INT-064 agree on when a policy is in force", policyAccepted(accepted) && promoteLevel({ contract: accepted, assessment: a, current: null, target: "L0", subject: digest, now }).ok
    && !policyAccepted(CONTRACT) && promoteLevel({ contract: CONTRACT, assessment: a, current: null, target: "L0" }).reason === "contract_provisional" && !policyAccepted({ ...CONTRACT, status: "qualified" }) && !policyAccepted(null));
  check("the committed policy is still provisional, so no promotion can take effect", CONTRACT.status === "provisional" && promote(newLog("effective"), approve(a1), NOW).refusal === "decision_not_effective");
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} intel-promotion-evidence checks passed`);
process.exit(failed ? 1 : 0);
