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

export const RATING_STABILITY_VERSION = '0.2.0';
export const KNOWN_621 = Object.freeze(['sc.redemption.future_invisible', 'sc.freeze.future_invisible', 'sc.prices.redelivery', 'sc.collateral.order',
  'rwa.evidence.order', 'rwa.review.future_invisible', 'rwa.evidence.redelivery', 'cd.observation.future_invisible', 'cd.topn.address_case']);

export const MAX_SENSITIVITY_POINTS = 200;

/**
 * What kind of cut-off a threshold is. hard_contractual: a rule outside the
 * model (a liquidation line, a mandate limit). evidence_age: evidence past its
 * published maximum age is not used. inferred_band: chosen by the model.
 */
export const THRESHOLD_KINDS = Object.freeze(['hard_contractual', 'evidence_age', 'inferred_band']);

/**
 * The registration states its data cutoff and, per threshold, a sensitivity
 * range { low, high, step } around the threshold (#824 residual). A positive
 * epsilon, a registered family and a cutoff no later than the registration
 * are required.
 */
export function registerStudy({ families, baseline_model, thresholds, discontinuities = [], registered_at, data_cutoff }) {
  for (const t of thresholds) if (!THRESHOLD_KINDS.includes(t.kind)) throw new RangeError(`threshold ${t.id}: kind must be one of ${THRESHOLD_KINDS.join(', ')}`);
  for (const d of discontinuities) if (!thresholds.some((t) => t.id === d.threshold) || typeof d.rationale !== 'string' || !d.rationale.trim()) throw new RangeError(`discontinuity ${d.threshold}: needs a registered threshold and a rationale`);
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

/** Exact decimal text of a probe value. Q prints 29.99 as "2999/100", which a model would read as not a number. */
export function decimalText(v) {
  const x = Q.of(v), t = x.toFixed(24).replace(/\.?0+$/, '');
  if (Q.of(t).cmp(x) !== 0) throw new RangeError(`${x} has no exact decimal form`);
  return t;
}

/** A copy of `base` with the value at a dotted path (array indexes allowed) replaced. */
export function setPath(base, field, value) {
  const keys = String(field).split('.'), out = Array.isArray(base) ? [...base] : { ...base };
  let o = out;
  keys.slice(0, -1).forEach((k) => {
    if (o[k] === null || typeof o[k] !== 'object') throw new RangeError(`no field ${field}`);
    o[k] = Array.isArray(o[k]) ? [...o[k]] : { ...o[k] }; o = o[k];
  });
  o[keys.at(-1)] = value;
  return out;
}

/**
 * model(inputs) → { score, review_action, abstain, rank_key }
 * thresholds: [{ id, kind, field, value, epsilon, as }]
 * Probes below / at / above each threshold, holding everything else fixed.
 * `field` may be a dotted path; `convert[t.as]` turns the exact decimal string
 * into the model's own input type. A sweep passes only if neither step (below
 * to exact, exact to above) moves the score past the family tolerance, the
 * review action or availability, or the discontinuity is registered. A model
 * with no score at a probe reports null there, never a zero difference.
 */
export function thresholdSweep(model, base, reg, { peers = [], convert = {} } = {}) {
  const out = [];
  for (const t of reg.thresholds) {
    const probe = (v) => {
      if (t.as && !convert[t.as]) throw new RangeError(`threshold ${t.id}: no converter ${t.as}`);
      const input = setPath(base, t.field, t.as ? convert[t.as](v) : v);
      const r = model(input);
      const rank = r.abstain || r.score == null ? null : 1 + peers.filter((p) => model(p).score > r.score).length;
      return { value: String(v), ...r, rank };
    };
    const v = Q.of(t.value), e = Q.of(t.epsilon);
    const below = probe(decimalText(v.sub(e))), at = probe(decimalText(v)), above = probe(decimalText(v.add(e)));
    const step = (a, b) => ({ score: a.score == null || b.score == null ? null : b.score - a.score, review_action: a.review_action !== b.review_action, abstention: a.abstain !== b.abstain });
    const steps = { below_to_at: step(below, at), at_to_above: step(at, above) };
    const registered = reg.discontinuities.find((d) => d.threshold === t.id);
    const fam = reg.families[t.family] ?? { tolerance: 0 };
    const breaks = (s) => s.review_action || s.abstention || (s.score !== null && Math.abs(s.score) > fam.tolerance);
    const discontinuous = breaks(steps.below_to_at) || breaks(steps.at_to_above);
    const sensitivity = [];
    if (t.range) for (let x = Q.of(t.range.low); x.cmp(Q.of(t.range.high)) <= 0; x = x.add(Q.of(t.range.step))) {
      const r = probe(decimalText(x));
      sensitivity.push({ value: r.value, score: r.score, review_action: r.review_action, abstain: r.abstain });
    }
    const scores = sensitivity.map((r) => r.score).filter((s) => s != null);
    out.push({ threshold: t.id, kind: t.kind, data_cutoff: reg.data_cutoff ?? null, below, at, above,
      sensitivity_range: t.range ?? null,
      sensitivity: { points: sensitivity.length, score_min: scores.length ? Math.min(...scores) : null, score_max: scores.length ? Math.max(...scores) : null,
        review_actions: [...new Set(sensitivity.map((r) => r.review_action))], rows: sensitivity },
      steps, changes: { score: step(below, above).score, rank: above.rank == null || below.rank == null ? null : above.rank - below.rank, review_action: below.review_action !== above.review_action, abstention: below.abstain !== above.abstain },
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

/** The hash of a held-out set, taken before any correction is proposed. */
export const freezeHeldout = (heldout) => sha256(heldout);

/**
 * Compare sensitivity on frozen held-out cases before and after a proposed
 * correction. The decision (accept / revise / withhold) is an independent
 * reviewer's; this returns the evidence and leaves the decision blocked.
 * `frozen_hash` is the hash recorded at the freeze: a set edited since then is
 * refused, so cases cannot be chosen after seeing the correction.
 */
export function correctionComparison(heldout, before, after, { frozen_hash } = {}) {
  if (frozen_hash !== freezeHeldout(heldout)) throw new RangeError('the held-out cases differ from the frozen set, or no frozen hash was given');
  const rows = heldout.map((c) => {
    const b = before(c.input), a = after(c.input);
    return { id: c.id, before: b.review_action, after: a.review_action, availability_changed: b.abstain !== a.abstain,
      changed: b.review_action !== a.review_action || b.abstain !== a.abstain, score_delta: a.score == null || b.score == null ? null : a.score - b.score };
  });
  return { frozen_hash, rows, changed: rows.filter((r) => r.changed).length,
    decision: { state: 'blocked_for_independent_reviewer', options: ['accept', 'revise', 'withhold'] } };
}
