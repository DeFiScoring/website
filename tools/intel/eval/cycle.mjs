// The improvement cycle, checked end to end (INT-067 #1135, INT-068 #1136).
//
// The cycle's parts exist as separate tools. This one checks that the pieces
// somebody presents belong together and support the claim "this correction
// closed that gap":
//
//   gap          the gap is in a digest-checked INT-068 result, its citation is
//                true, and it was derived from a report made of real runs
//   evaluation   the version with the gap was measured AGAIN, after discovery.
//                The run that revealed the gap was picked because it was bad, so
//                comparing with it would show progress by chance alone. No
//                held-out task of the skill was removed or changed since.
//   correction   an INT-063 verification passed in the real sandbox, for the
//                patch the candidate version was built from, and the author of
//                the patch neither verified it nor evaluated the result
//   measurement  the comparison is recomputed here from the runs. The skill
//                improved, the held-out set and every other skill did not
//                regress, every skill measured at discovery is measured again,
//                and both runs are measured
//   closure      the INT-068 criterion is applied to the new report
//   promotion    INT-064 assess() and promote() are run here on the evidence
//
// It stops at the first stage that does not hold. Everything that can be
// recomputed is recomputed; no caller's verdict is taken. Three facts come
// from host functions, which this module cannot check: whether something was
// revoked, what a version was built from, and what a source resolves to.
//
// The record it returns is a candidate. It admits no knowledge and moves no
// subject to a level. Pure: no I/O, no clock, no network. Status: provisional.
import { createHash } from "node:crypto";
import installedContract from "../contracts/qualification.v1.json" with { type: "json" };
import { utcMs } from "../lib/utc-time.mjs";
import { VERIFICATION_SCHEMA, sealVerification } from "../github/submit.mjs";
import { assess, promote } from "../qualify/gates.mjs";
import { SCHEMA as GAPS_SCHEMA, checkCitations, discover, measuredSkill } from "./gaps.mjs";
import { cohortDiff, compare, reproduce } from "./longitudinal.mjs";
import { sameActor as same } from "../lib/identity.mjs";

export const CONTRACT_ID = "intel.improvement-cycle.v1";
export const SCHEMA = "intel.improvement-cycle/1";
export const STATUS = "provisional";
export const STAGES = Object.freeze(["gap", "evaluation", "correction", "measurement", "closure", "promotion"]);
export const GAP_KINDS = Object.freeze(["regressed_skill", "failing_skill"]);
export const OUTCOMES = Object.freeze(["refused", "gap_open", "gap_closed", "promotion_rehearsal", "promotion_eligible"]);
export const CODES = Object.freeze([
  "malformed", "revoked", "revocation_unknown",
  "gaps_malformed", "gaps_digest_mismatch", "gap_not_found", "gap_kind_not_measurable", "citation_false", "gap_not_reproduced", "report_not_reproduced",
  "baseline_wrong_version", "baseline_is_discovery_run", "baseline_before_discovery", "heldout_tasks_changed",
  "correction_not_verified", "correction_digest_mismatch", "verifier_not_independent", "build_unknown", "build_mismatch", "evaluator_is_author",
  "comparison_refused", "not_an_improvement_run", "not_qualifying", "skill_not_improved", "heldout_regressed", "heldout_incomplete", "other_skill_regressed", "other_skill_unmeasured",
  "gap_still_open",
]);

const sha = (s) => createHash("sha256").update(s).digest("hex");
const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const digestOk = (o) => { const { digest, ...rest } = o; return sha(canon(rest)) === digest; };
const HEX64 = /^[0-9a-f]{64}$/;
class Stop extends Error { constructor(code, detail = null) { super(code); this.code = code; this.detail = detail; } }
const need = (ok, code, detail) => { if (!ok) throw new Stop(code, detail); };

/**
 * Checks one cycle. Input:
 *   gaps          the INT-068 result; gap_id: the gap that was worked on
 *   gap_inputs    { registry, reports, knowledge } that result was derived from
 *   discovery     { baseline, candidate } runs behind the report the gap cites
 *   baseline      a new run of the version with the gap, after discovery
 *   candidate     a run of the corrected version
 *   verification  the INT-063 receipt
 *   qualification { contract, evidence, datasets, operators, current, target } or null
 *   cohorts       Map: cohort digest → cohort
 *   now           ISO time
 *   revoked(digest) → boolean; resolveBuild(subject) → { base_version,
 *   patch_digest } | null; resolveSource: as for discover()
 * Never throws on bad input. Returns the sealed record.
 */
export function checkCycle(input) {
  const stages = [];
  const facts = {};
  let promotion = null, outcome = "refused";
  try {
    need(isObj(input) && typeof input.revoked === "function" && typeof input.resolveBuild === "function"
      && input.cohorts instanceof Map && Number.isFinite(utcMs(input.now)), "malformed");
    for (const [stage, run] of [["gap", gapStage], ["evaluation", evaluationStage], ["correction", correctionStage], ["measurement", measurementStage]]) {
      stage_(stages, stage, () => run(input, facts));
    }
    outcome = "gap_open";
    stage_(stages, "closure", () => closureStage(input, facts));
    outcome = "gap_closed";
    promotion = promotionStage(input, facts);
    stages.push({ stage: "promotion", status: promotion.ok ? "passed" : "refused", code: promotion.ok ? null : promotion.reason, detail: null });
    // The caller supplies the contract. Only the installed one decides; any other is a rehearsal.
    if (promotion.ok) outcome = canon(input.qualification.contract) === canon(installedContract) ? "promotion_eligible" : "promotion_rehearsal";
  } catch (e) {
    if (!stages.some((s) => s.status === "refused")) stages.push({ stage: STAGES[stages.length], status: "refused", code: e instanceof Stop ? e.code : "malformed", detail: e instanceof Stop ? e.detail : null });
  }
  for (const s of STAGES.slice(stages.length)) stages.push({ stage: s, status: "not_reached", code: null, detail: null });
  const body = { schema: SCHEMA, contract: CONTRACT_ID, status: STATUS, admission: "candidate", now: typeof input?.now === "string" ? input.now : null,
    outcome, stages, evidence: facts.evidence ?? {}, measured: facts.measured ?? null, promotion };
  return { ...body, digest: sha(canon(body)) };
}

function stage_(stages, stage, run) {
  try { run(); stages.push({ stage, status: "passed", code: null, detail: null }); } catch (e) {
    stages.push({ stage, status: "refused", code: e instanceof Stop ? e.code : "malformed", detail: e instanceof Stop ? e.detail : null });
    throw e;
  }
}

/** Records a digest as evidence and refuses it when it is, or may be, revoked. */
function use(input, facts, name, digest) {
  need(typeof digest === "string" && HEX64.test(digest), "malformed", name);
  let answer;
  try { answer = input.revoked(digest); } catch { answer = undefined; }
  need(answer === true || answer === false, "revocation_unknown", name);
  need(answer === false, "revoked", name);
  facts.evidence = { ...facts.evidence, [name]: digest };
}

function gapStage(input, facts) {
  const { gaps, gap_id, gap_inputs, discovery, cohorts, resolveSource = null } = input;
  need(isObj(gaps) && gaps.schema === GAPS_SCHEMA && Array.isArray(gaps.gaps) && isObj(gap_inputs) && isObj(discovery), "gaps_malformed");
  need(digestOk(gaps), "gaps_digest_mismatch");
  const found = gaps.gaps.filter((g) => g?.id === gap_id);
  need(found.length === 1, "gap_not_found");
  const gap = found[0];
  need(GAP_KINDS.includes(gap.kind), "gap_kind_not_measurable", gap.kind);
  need(checkCitations(gaps, { ...gap_inputs, resolveSource }).ok, "citation_false");
  // A true citation does not show that discover() would report it, or its priority.
  const { target, min_n, max_age_days } = gaps.options;
  const again = discover({ ...gap_inputs, now: gaps.now, target, min_n, max_age_days, resolveSource });
  need(again.ok && again.result.digest === gaps.digest, "gap_not_reproduced");
  const report = gap_inputs.reports.find((r) => r?.digest === gap.evidence[0].digest);
  const rep = reproduce(report, discovery.baseline, discovery.candidate, { cohorts });
  need(rep.ok, "report_not_reproduced", rep.code);
  use(input, facts, "gaps", gaps.digest);
  use(input, facts, "discovery_report", report.digest);
  Object.assign(facts, { gap, report });
}

function evaluationStage(input, facts) {
  const { baseline, candidate, cohorts, gaps } = input;
  const { report, gap } = facts;
  need(isObj(baseline?.subject) && isObj(candidate?.subject), "malformed");
  need(baseline.subject.kind === report.subject.kind && baseline.subject.id === report.subject.id
    && baseline.subject.version === report.subject.candidate_version, "baseline_wrong_version");
  need(baseline.digest !== report.candidate.digest && baseline.run !== report.candidate.run, "baseline_is_discovery_run");
  need(utcMs(baseline.started_at) >= utcMs(gaps.now), "baseline_before_discovery");
  const seen = cohorts.get(report.candidate.cohort.digest);
  for (const r of [baseline, candidate]) {
    const c = cohorts.get(r.cohort?.digest);
    need(seen && c, "comparison_refused", "run_cohort_mismatch");
    const d = cohortDiff(seen, c), was = new Map(seen.tasks.map((t) => [t.task, t]));
    const lost = [...d.removed, ...d.changed].filter((t) => was.get(t).skill === gap.skill && was.get(t).split === "heldout");
    need(!lost.length, "heldout_tasks_changed", lost.length);
  }
}

function correctionStage(input, facts) {
  const { verification: v, candidate, baseline, resolveBuild } = input;
  need(isObj(v) && v.schema === VERIFICATION_SCHEMA && v.verified === true && v.status === "passed" && v.engine === "linux-namespaces"
    && HEX64.test(v.patch_digest) && typeof v.submitter === "string" && typeof v.verifier === "string", "correction_not_verified");
  need(sealVerification(v).digest === v.digest, "correction_digest_mismatch");
  need(!same(v.submitter, v.verifier) && !same(v.submitter, v.suite_author), "verifier_not_independent");
  let build;
  try { build = resolveBuild({ ...candidate.subject }); } catch { build = null; }
  need(isObj(build) && typeof build.base_version === "string" && typeof build.patch_digest === "string", "build_unknown");
  need(build.base_version === baseline.subject.version && build.patch_digest === v.patch_digest, "build_mismatch");
  need(![baseline.evaluator, candidate.evaluator].some((e) => same(e, v.submitter)), "evaluator_is_author");
  use(input, facts, "verification", v.digest);
}

function measurementStage(input, facts) {
  const { baseline, candidate, cohorts } = input;
  const c = compare(baseline, candidate, { cohorts });
  need(c.ok, "comparison_refused", c.code);
  const r = c.report, skill = r.by_skill.skills[facts.gap.skill];
  need(r.kind === "improvement", "not_an_improvement_run");
  need(r.qualifying, "not_qualifying", r.not_qualifying_reasons.join(","));
  facts.measured = { skill: facts.gap.skill, verdict: skill?.verdict ?? "insufficient_data", heldout_verdict: r.verdict,
    before: skill?.baseline ?? null, after: skill?.candidate ?? null, fixed: skill?.fixed ?? 0, broken: skill?.broken ?? 0, p_two_sided: skill?.sign_test.p_two_sided ?? null };
  need(skill?.verdict === "improved", "skill_not_improved", facts.measured.verdict);
  need(r.verdict !== "regressed", "heldout_regressed");
  const worse = Object.keys(r.by_skill.skills).filter((s) => r.by_skill.skills[s].verdict === "regressed").sort();
  need(!worse.length, "other_skill_regressed", worse.join(","));
  // A skill that errors, or whose tasks are gone, does not read as regressed. It
  // was measured when the gap was found, so it has to be measured again.
  const lostTasks = r.splits.heldout.warnings.filter((w) => w !== "passes_lost");
  need(!lostTasks.length, "heldout_incomplete", lostTasks.join(","));
  const { min_n } = input.gaps.options, known = Object.keys(facts.report.heldout_totals.candidate);
  const unmeasured = known.filter((s) => measuredSkill(facts.report, s, min_n) && !measuredSkill(r, s, min_n)).sort();
  need(!unmeasured.length, "other_skill_unmeasured", unmeasured.join(","));
  use(input, facts, "baseline_run", baseline.digest);
  use(input, facts, "candidate_run", candidate.digest);
  use(input, facts, "comparison", r.digest);
  facts.comparison = r;
}

function closureStage(input, facts) {
  const { gaps, gap_inputs, now } = input;
  const { target, min_n, max_age_days } = gaps.options;
  const after = discover({ registry: gap_inputs.registry, reports: [facts.comparison], knowledge: [], now, target, min_n, max_age_days });
  need(after.ok && !after.result.warnings.some((w) => w.code === "report_rejected"), "malformed");
  const open = after.result.gaps.filter((g) => g.skill === facts.gap.skill && g.kind !== "missing_evidence");
  need(!open.length, "gap_still_open", open.map((g) => g.kind).join(","));
}

function promotionStage(input) {
  const q = input.qualification, s = input.candidate.subject;
  const subject = `${s.kind}:${s.id}@${s.version}`;
  if (!isObj(q)) return { ok: false, reason: "no_qualification_evidence", subject, from: null, to: null, assessment: null };
  try {
    const a = assess({ contract: q.contract, subject, evidence: q.evidence, now: input.now, datasets: q.datasets, operators: [...(q.operators ?? []), input.verification.submitter] });
    const p = promote({ contract: q.contract, assessment: a, current: q.current, target: q.target, subject, now: input.now });
    return { ...p, subject, assessment: a.digest };
  } catch { return { ok: false, reason: "qualification_malformed", subject, from: null, to: null, assessment: null }; }
}

/** The machine-readable contract (tools/intel/contracts/improvement-cycle.v1.json). */
export function describe() {
  return {
    $comment: "Generated by tools/intel/eval/cycle.mjs describe(); do not edit by hand. INT-067 (#1135), INT-068 (#1136).",
    id: CONTRACT_ID, status: STATUS, schema: SCHEMA, stages: STAGES, stage_status: ["passed", "refused", "not_reached"],
    gap_kinds: GAP_KINDS, outcomes: OUTCOMES, codes: CODES,
    promotion_codes: "INT-064 promote() reasons, no_qualification_evidence, qualification_malformed",
    recomputed: ["gap result", "discovery report", "comparison", "gap criterion on the new report", "assessment", "promotion"],
    host_functions: { revoked: "(digest) -> boolean; anything else refuses", resolveBuild: "(subject) -> { base_version, patch_digest } | null", resolveSource: "as intel.research-gaps.v1" },
    record: "admission is always `candidate`; the record admits no knowledge and changes no level",
  };
}
if (process.argv[1]?.endsWith("/eval/cycle.mjs") && process.argv[2] === "--write-contract") {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(new URL("../contracts/improvement-cycle.v1.json", import.meta.url), JSON.stringify(describe(), null, 2) + "\n");
}
