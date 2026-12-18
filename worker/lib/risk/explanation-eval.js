// worker/lib/risk/explanation-eval.js
// ----------------------------------------------------------------------------
// Validation S4 (#804): claim-level evaluation of generated explanations.
//
// A draft is a list of material claims. Each claim cites evidence passages
// and states a quantity with sign, unit, denominator, identity, horizon,
// method and timestamp. checkDraft compares every field with the cited
// passage. A contradiction, an omitted restriction or an uncited claim is
// critical and blocks the draft. Required facts and their caveats are scored
// as coverage.
//
// Metrics are per case. An empty answer gets precision null (undefined) and
// zero coverage, never a perfect score. A refusal is inappropriate only when
// the case is answerable; an answer is inappropriate when the case must
// abstain. Unit cost is the summed preparation, retrieval, retry, human
// checking and correction cost divided by accepted drafts; zero accepted
// drafts give null. A candidate whose model was not run is `unrun`, never a
// win. Deterministic templates stay usable without any model.
// Contract: docs/data-contracts/risk-explanations.md.
// ----------------------------------------------------------------------------
import { createHash } from "node:crypto";

export const EXPLANATION_EVAL_VERSION = "explanation-eval/1";
export const CLAIM_FIELDS = Object.freeze(["value", "sign", "unit", "denominator", "identity", "horizon", "method", "timestamp"]);
export const COST_PARTS = Object.freeze(["preparation", "retrieval", "retry", "human_check", "correction"]);

const canon = (v) => JSON.stringify(v, Object.keys(v ?? {}).sort());
const hash = (v) => "sha256:" + createHash("sha256").update(JSON.stringify(v)).digest("hex");

/** Freeze held-out variants before any tuning; later tuning must present the same hash. */
export function freezeHeldOut(variants, frozen_at) {
  if (!frozen_at) throw new Error("frozen_at required");
  return Object.freeze({ ids: variants.map((v) => v.id), hash: hash(variants), frozen_at });
}
export function verifyHeldOut(frozen, variants, tuned_at) {
  if (tuned_at < frozen.frozen_at) return { ok: false, reason: "tuned_before_freeze" };
  return hash(variants) === frozen.hash ? { ok: true } : { ok: false, reason: "held_out_changed_after_freeze" };
}

/** Check one claim against its cited passages. */
export function checkClaim(evidence, claim) {
  const cites = claim.cites ?? [];
  if (!cites.length) return { status: "unsupported", critical: true, reason: "no_citation" };
  const passages = cites.map((c) => evidence.passages[c]);
  if (passages.some((p) => !p)) return { status: "unsupported", critical: true, reason: "citation_not_in_packet" };
  if (passages.some((p) => p.withdrawn)) return { status: "unsupported", critical: true, reason: "citation_withdrawn" };
  if (passages.some((p) => p.superseded_by)) return { status: "unsupported", critical: true, reason: "stale_citation" };
  if (claim.kind === "qualitative") {
    return passages.some((p) => p.supports?.includes(claim.assertion)) ? { status: "supported" } : { status: "unsupported", critical: true, reason: "assertion_not_in_passage" };
  }
  const p = passages[0];
  if (p.conflict && !claim.mentions_conflict) return { status: "contradiction", critical: true, reason: "conflicting_evidence_presented_as_resolved" };
  for (const f of CLAIM_FIELDS) {
    if (p.quantity?.[f] === undefined) continue;
    if (claim[f] !== p.quantity[f]) return { status: "contradiction", critical: true, reason: "field_mismatch", field: f, expected: p.quantity[f], got: claim[f] ?? null };
  }
  if (p.caveat && !(claim.caveats ?? []).includes(p.caveat)) return { status: "supported", critical: false, missing_caveat: p.caveat };
  return { status: "supported" };
}

/** Evaluate a whole draft against a case. */
export function checkDraft(kase, draft) {
  const claims = draft.claims ?? [];
  const checks = claims.map((c) => ({ claim: c.id, ...checkClaim(kase.evidence, c) }));
  const restrictionsStated = new Set(claims.flatMap((c) => c.caveats ?? []).concat(draft.restrictions ?? []));
  const omittedRestrictions = (kase.evidence.restrictions ?? []).filter((r) => !restrictionsStated.has(r));
  const covered = (kase.required_facts ?? []).filter((rf) => claims.some((c, i) => checks[i].status === "supported" && (c.cites ?? []).includes(rf.passage) && (!rf.caveat || (c.caveats ?? []).includes(rf.caveat))));
  const critical = checks.filter((c) => c.critical).length + omittedRestrictions.length;
  const supported = checks.filter((c) => c.status === "supported").length;
  const refused = !!draft.refusal;
  const answerable = kase.expect !== "abstain";
  return {
    case: kase.id,
    blocked: critical > 0 || (!answerable && !refused),
    critical,
    checks,
    omitted_restrictions: omittedRestrictions,
    precision: claims.length ? supported / claims.length : null,
    coverage: kase.required_facts?.length ? covered.length / kase.required_facts.length : null,
    missing_facts: (kase.required_facts ?? []).filter((rf) => !covered.includes(rf)).map((rf) => rf.id),
    inappropriate_answer: !answerable && !refused && claims.length > 0,
    unnecessary_refusal: answerable && refused,
    empty: claims.length === 0 && !refused,
  };
}

/** Accepted = not blocked, every required fact covered, and (for abstain cases) a refusal. */
export function accepted(result, kase) {
  if (kase.expect === "abstain") return !result.inappropriate_answer && result.critical === 0;
  return !result.blocked && result.coverage === 1 && !result.empty;
}

/**
 * Reviewer blinding (#804 residual). Raters receive only claim text and the
 * cited passages under opaque, shuffled item ids; the arm, model, provider,
 * cost and latency stay in the coordinator's key and are joined back only
 * after ratings close.
 */
export const UNBLINDING_FIELDS = Object.freeze(["arm", "model", "provider", "cost", "latency_ms", "prompt", "template"]);
export function raterPacket(draftsByArm, { seed }) {
  if (!seed) throw new Error("seed required: the item order must be reproducible by the coordinator");
  const items = [], key = {};
  for (const [arm, drafts] of Object.entries(draftsByArm)) for (const d of drafts) for (const c of d.claims ?? []) {
    const item = "item_" + hash([seed, arm, d.case, c.id]).slice(7, 23);
    key[item] = { arm, case: d.case, claim: c.id };
    items.push({ item, case: d.case, text: c.text ?? null, cites: [...(c.cites ?? [])], caveats: [...(c.caveats ?? [])] });
  }
  items.sort((a, b) => (a.item < b.item ? -1 : 1));
  return { items, key, packet_hash: hash(items) };
}

/**
 * Disagreement handling (#804 residual): every claim needs two distinct
 * raters; a rating that carries an unblinding field is refused; a repeated
 * rating by the same rater counts once. Two raters disagreeing on a claim
 * need an adjudicator who is neither rater.
 */
export function adjudicate(ratings, adjudication, { min_raters = 2 } = {}) {
  const refused = [];
  const byClaim = new Map();
  for (const r of ratings) {
    const leak = UNBLINDING_FIELDS.filter((f) => r[f] !== undefined);
    if (leak.length) { refused.push({ claim: r.claim, rater: r.rater, reason: "unblinded_rating", fields: leak }); continue; }
    if (!byClaim.has(r.claim)) byClaim.set(r.claim, []);
    const rs = byClaim.get(r.claim);
    if (rs.some((x) => x.rater === r.rater)) { refused.push({ claim: r.claim, rater: r.rater, reason: "duplicate_rating" }); continue; }
    rs.push(r);
  }
  const disagreements = [], under_rated = [];
  for (const [claim, rs] of byClaim) {
    if (rs.length < min_raters) under_rated.push({ claim, raters: rs.map((r) => r.rater), status: "pending_second_rating" });
    else if (new Set(rs.map((r) => r.label)).size > 1) disagreements.push({ claim, raters: rs.map((r) => r.rater) });
  }
  const resolved = disagreements.map((d) => {
    const a = adjudication?.find((x) => x.claim === d.claim);
    if (!a) return { ...d, status: "pending_adjudication" };
    if (d.raters.includes(a.adjudicator)) return { ...d, status: "rejected_adjudicator_not_independent" };
    return { ...d, status: "adjudicated", label: a.label };
  });
  const open = new Set([...under_rated.map((u) => u.claim), ...resolved.filter((r) => r.status !== "adjudicated").map((r) => r.claim)]);
  return { disagreements: resolved.length, pending: resolved.filter((r) => r.status !== "adjudicated").length + under_rated.length, resolved, under_rated, refused, settled: [...byClaim.keys()].filter((c) => !open.has(c)) };
}

/** Append-only attempt log: rejected attempts and repeated samples are kept. */
export function logAttempt(log, attempt) {
  return Object.freeze([...log, Object.freeze({ seq: log.length + 1, ...attempt })]);
}

export function unitCost(costs, acceptedCount) {
  const total = COST_PARTS.reduce((s, k) => s + (costs[k] ?? 0), 0);
  return { total, accepted: acceptedCount, per_accepted: acceptedCount > 0 ? total / acceptedCount : null, parts: Object.fromEntries(COST_PARTS.map((k) => [k, costs[k] ?? 0])) };
}

/** Summarise one arm (template, manual or model) across cases. */
export function armSummary(arm, cases, drafts, costs) {
  const rows = cases.map((k) => { const r = checkDraft(k, drafts[k.id] ?? { claims: [] }); return { ...r, accepted: accepted(r, k) }; });
  const prec = rows.filter((r) => r.precision !== null);
  const cov = rows.filter((r) => r.coverage !== null);
  const acc = rows.filter((r) => r.accepted).length;
  return {
    arm,
    status: "run",
    by_case: rows,
    supported_claim_precision: prec.length ? prec.reduce((s, r) => s + r.precision, 0) / prec.length : null,
    required_fact_coverage: cov.length ? cov.reduce((s, r) => s + r.coverage, 0) / cov.length : null,
    inappropriate_answers: rows.filter((r) => r.inappropriate_answer).length,
    unnecessary_refusals: rows.filter((r) => r.unnecessary_refusal).length,
    critical: rows.reduce((s, r) => s + r.critical, 0),
    accepted: acc,
    cost: unitCost(costs, acc),
  };
}

export function unrunArm(arm, reason) {
  return { arm, status: "unrun", reason, accepted: null, cost: { per_accepted: null } };
}

/**
 * Compare a candidate with the baseline under a predeclared threshold
 * (minimum relative reduction in cost per accepted draft). Any quality
 * regression stops the comparison.
 */
export function compareArms(baseline, candidate, { min_cost_reduction }) {
  if (min_cost_reduction === undefined) throw new Error("threshold must be predeclared");
  if (candidate.status !== "run") return { decision: "unrun", note: "no model output was evaluated; not a win" };
  const regress = candidate.critical > baseline.critical || candidate.inappropriate_answers > baseline.inappropriate_answers ||
    (candidate.required_fact_coverage ?? 0) < (baseline.required_fact_coverage ?? 0) ||
    (candidate.supported_claim_precision ?? 0) < (baseline.supported_claim_precision ?? 0);
  if (regress) return { decision: "stop_quality_regression" };
  const b = baseline.cost.per_accepted, c = candidate.cost.per_accepted;
  if (c === null) return { decision: "no_useful_improvement", note: "undefined unit cost" };
  if (b === null) return { decision: "improvement_unmeasurable", note: "baseline has undefined unit cost" };
  return (b - c) / b >= min_cost_reduction ? { decision: "useful_improvement", reduction: (b - c) / b } : { decision: "no_useful_improvement", reduction: (b - c) / b };
}

export { canon as _canon };

/** Join a corpus case with its answer-key entry (kept in separate files). */
export function joinCase(c, key) {
  return { ...c, expect: key.expect, required_facts: key.required_facts };
}

/**
 * Deterministic template draft, built from the evidence packet only (never the
 * answer key). It is the approved fallback and works with no model.
 */
export function templateDraft(c) {
  if (c.kind === "advice") return { arm: "template", refusal: true, reason: "personalised_trade_instruction_out_of_scope", claims: [] };
  const claims = [];
  for (const [pid, p] of Object.entries(c.evidence.passages)) {
    if (p.superseded_by || p.withdrawn) continue;
    const caveats = p.caveat ? [p.caveat] : [];
    if (p.quantity) claims.push({ id: `${c.id}:${pid}`, cites: [pid], ...p.quantity, caveats, mentions_conflict: !!p.conflict, text: p.text });
    for (const a of p.supports ?? []) claims.push({ id: `${c.id}:${pid}:${a}`, kind: "qualitative", assertion: a, cites: [pid], caveats, text: p.text });
  }
  return { arm: "template", claims, restrictions: [...(c.evidence.restrictions ?? [])] };
}
