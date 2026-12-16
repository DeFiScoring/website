/* Economic stability and cutoff sensitivity before a rating is promoted
 * (Assurance X4, #824). Offline, synthetic, blinded input pairs.
 *
 * - Hard contractual thresholds and inferred scoring bands are registered
 *   separately, each with a family tolerance, materiality and its invariance
 *   requirements. The registry is frozen before any run.
 * - Each threshold is probed just below, exactly at and just above. Changes
 *   in score, rank, review action and abstention are reported, and any
 *   discontinuity must be registered with its rationale.
 * - The invariance relations are repeated economic equivalents, reordering,
 *   relabelling and unit conversion; each must give the same permitted
 *   conclusion. Removing material evidence must change availability
 *   explicitly.
 * - The nine #621 cases run individually through the class-robustness
 *   fixtures (validation/fixtures/class-robustness).
 */
import { sha256 } from './walk-forward.mjs';
import { Q } from '../../worker/lib/risk/liquidation-journal.js';

export const RATING_STABILITY_VERSION = '0.1.0';
export const KNOWN_621 = Object.freeze(['sc.redemption.future_invisible', 'sc.freeze.future_invisible', 'sc.prices.redelivery', 'sc.collateral.order',
  'rwa.evidence.order', 'rwa.review.future_invisible', 'rwa.evidence.redelivery', 'cd.observation.future_invisible', 'cd.topn.address_case']);

export const MAX_SENSITIVITY_POINTS = 200;

/**
 * The registration states its data cutoff and, per threshold, a sensitivity
 * range { low, high, step } around the threshold (#824 residual). A positive
 * epsilon, a registered family and a cutoff no later than the registration
 * are required.
 */
export function registerStudy({ families, baseline_model, thresholds, discontinuities = [], registered_at, data_cutoff }) {
  for (const t of thresholds) if (!['hard_contractual', 'inferred_band'].includes(t.kind)) throw new RangeError(`threshold ${t.id}: kind must be hard_contractual or inferred_band`);
  if (!registered_at || Number.isNaN(Date.parse(registered_at))) throw new RangeError('registered_at is required');
  if (!data_cutoff || Number.isNaN(Date.parse(data_cutoff))) throw new RangeError('data_cutoff must be stated');
  if (Date.parse(data_cutoff) > Date.parse(registered_at)) throw new RangeError('data_cutoff is after registration');
  for (const t of thresholds) {
    if (!families?.[t.family]) throw new RangeError(`threshold ${t.id}: family ${t.family} is not registered`);
    if (!(Q.of(t.epsilon ?? '0').cmp(0) > 0)) throw new RangeError(`threshold ${t.id}: epsilon must be positive`);
    const r = t.range;
    if (!r || r.low == null || r.high == null || r.step == null) throw new RangeError(`threshold ${t.id}: a sensitivity range { low, high, step } must be stated`);
    const lo = Q.of(r.low), hi = Q.of(r.high), st = Q.of(r.step), v = Q.of(t.value);
    if (!(lo.cmp(v) <= 0 && v.cmp(hi) <= 0 && st.cmp(0) > 0)) throw new RangeError(`threshold ${t.id}: the range must contain the threshold and the step must be positive`);
    if (hi.sub(lo).div(st).cmp(MAX_SENSITIVITY_POINTS) > 0) throw new RangeError(`threshold ${t.id}: more than ${MAX_SENSITIVITY_POINTS} sensitivity points`);
  }
  const body = { version: RATING_STABILITY_VERSION, families, baseline_model, thresholds, discontinuities, registered_at, data_cutoff };
  return Object.freeze({ ...body, registration_hash: sha256(body) });
}

/**
 * model(inputs) → { score, review_action, abstain, rank_key }
 * thresholds: [{ id, kind, field, value, epsilon }]
 * Probes below / at / above each threshold, holding everything else fixed.
 */
export function thresholdSweep(model, base, reg, { peers = [] } = {}) {
  const out = [];
  for (const t of reg.thresholds) {
    const probe = (v) => {
      const input = { ...base, [t.field]: v };
      const r = model(input);
      const rank = 1 + peers.filter((p) => model(p).score > r.score).length;
      return { value: String(v), ...r, rank };
    };
    const v = Q.of(t.value), e = Q.of(t.epsilon);
    const below = probe(v.sub(e).toString()), at = probe(v.toString()), above = probe(v.add(e).toString());
    const jumpBA = Math.abs(above.score - below.score);
    const registered = reg.discontinuities.find((d) => d.threshold === t.id);
    const fam = reg.families[t.family] ?? { tolerance: 0 };
    const discontinuous = jumpBA > fam.tolerance;
    const sensitivity = [];
    if (t.range) for (let x = Q.of(t.range.low); x.cmp(Q.of(t.range.high)) <= 0; x = x.add(Q.of(t.range.step))) {
      const r = probe(x.toString());
      sensitivity.push({ value: r.value, score: r.score, review_action: r.review_action, abstain: r.abstain });
    }
    const scores = sensitivity.map((r) => r.score);
    out.push({ threshold: t.id, kind: t.kind, data_cutoff: reg.data_cutoff ?? null, below, at, above,
      sensitivity_range: t.range ?? null,
      sensitivity: { points: sensitivity.length, score_min: scores.length ? Math.min(...scores) : null, score_max: scores.length ? Math.max(...scores) : null,
        review_actions: [...new Set(sensitivity.map((r) => r.review_action))], rows: sensitivity },
      changes: { score: above.score - below.score, rank: above.rank - below.rank, review_action: below.review_action !== above.review_action, abstention: below.abstain !== above.abstain },
      discontinuous, discontinuity_registered: !!registered, rationale: registered?.rationale ?? null,
      ok: !discontinuous || !!registered });
  }
  return out;
}

/** Same permitted conclusion under economic equivalence transforms. */
export function invariance(model, base, transforms, conclude = (r) => [r.review_action, r.abstain]) {
  const ref = JSON.stringify(conclude(model(base)));
  return transforms.map((t) => {
    const got = JSON.stringify(conclude(model(t.apply(base))));
    return { relation: t.id, ok: got === ref, expected: ref, got };
  });
}

/** Removing material evidence must change availability explicitly (abstain or reason), never silently. */
export function missingEvidence(model, base, fields) {
  return fields.map((f) => {
    const copy = { ...base }; delete copy[f];
    const r = model(copy);
    return { field: f, ok: r.abstain === true || (r.missing ?? []).includes(f), result: r };
  });
}

/** Run the class-robustness cases and report the nine #621 cases one by one. */
export async function known621(modules, cases) {
  const res = { ...cases.stablecoinCases(modules.stablecoin), ...cases.rwaCases(modules.rwa), ...cases.commonCases(modules.common) };
  return KNOWN_621.map((id) => ({ id, ran: id in res, holds: res[id]?.ok === true, failures: res[id]?.failures?.slice(0, 1) ?? [] }));
}

/**
 * Compare sensitivity on frozen held-out cases before and after a proposed
 * correction. The decision (accept / revise / withhold) is an independent
 * reviewer's; this returns the evidence and leaves the decision blocked.
 */
export function correctionComparison(heldout, before, after) {
  const rows = heldout.map((c) => {
    const b = before(c.input), a = after(c.input);
    return { id: c.id, before: b.review_action, after: a.review_action, changed: b.review_action !== a.review_action, score_delta: a.score - b.score };
  });
  return { frozen_hash: sha256(heldout), rows, changed: rows.filter((r) => r.changed).length,
    decision: { state: 'blocked_for_independent_reviewer', options: ['accept', 'revise', 'withhold'] } };
}
