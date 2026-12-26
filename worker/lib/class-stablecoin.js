/* Stablecoin class model, first version (#189). Pure functions, no I/O.
 *
 * Three peer groups, each with its own card, exclusions and calibration:
 * fiat_backed, crypto_collateralized, algorithmic. No cross-group overall
 * rank exists; a cross-group view shows dimensions side by side, group named.
 *
 * Every threshold is a parameter. Published values are null until baseline
 * measurement (#118/#247), so a published version abstains with
 * class_model_not_ready; tests pass explicit fixture parameters.
 *
 * Prices are always observations with an as-of in the subject's registered
 * reference currency (#110). Nothing here assumes face value.
 */

import { finite, incompleteRecords, listOf, hasDate, openInterval } from './class-records.js';

export const PEER_GROUPS = Object.freeze(['fiat_backed', 'crypto_collateralized', 'algorithmic']);
export const PEG_STATES = Object.freeze(['within_tolerance', 'deviating', 'depegged_in_window', 'insufficient_venues', 'stale', 'conflicting', 'reference_mismatch']);
export const SUBJECT_STATES = Object.freeze(['rated_within_group', 'dimensions_only', 'withheld', 'excluded', 'group_unassigned']);
export const DIMENSIONS = Object.freeze({
  fiat_backed: { required: ['peg_stress', 'reserve_evidence', 'redemption'], optional: ['freeze_controls'] },
  crypto_collateralized: { required: ['peg_stress', 'collateral', 'redemption'], optional: ['freeze_controls', 'oracle_dependence'] },
  algorithmic: { required: ['peg_stress', 'redemption'], optional: ['oracle_dependence', 'freeze_controls'] },
});
const GROUP_OF_MODEL = { offchain_fiat: 'fiat_backed', onchain_crypto: 'crypto_collateralized', endogenous: 'algorithmic' };

const ms = (t) => Date.parse(t);
const clamp = (x) => Math.max(0, Math.min(100, Math.round(x)));

/**
 * Peer group from classification labels (#110). A hybrid is assigned only by
 * a published rule naming its group; otherwise it is withheld.
 */
export function assignGroup(labels, published_hybrid_rules = {}) {
  if (!labels || !labels.reserve_model) return { group: null, state: 'group_unassigned', reason: 'no_reserve_model_label' };
  if (labels.reserve_model === 'hybrid') {
    const g = published_hybrid_rules[labels.hybrid_rule_id];
    return PEER_GROUPS.includes(g) ? { group: g, state: 'assigned', rule: labels.hybrid_rule_id }
      : { group: null, state: 'group_unassigned', reason: 'hybrid_without_published_rule' };
  }
  const g = GROUP_OF_MODEL[labels.reserve_model];
  return g ? { group: g, state: 'assigned' } : { group: null, state: 'group_unassigned', reason: `unknown_reserve_model:${labels.reserve_model}` };
}

function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  const n = s.length;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/**
 * Peg features over a window. `points`: [{ t, venue, price, quote }], quoted
 * in `reference_currency` (from the registry, never assumed USD). At each
 * timestamp the cross-venue median is compared with `reference_value`; the
 * value holds until the next timestamp (the last until window end).
 *
 * Returns { state, max_deviation, seconds_beyond_tolerance, seconds_unobserved,
 * gaps, recovery_seconds, episodes, venues, as_of }. Time beyond tolerance counts
 * only observed time (each point covers at most max_age_seconds); the rest is a gap. Times are exact sums of step intervals.
 */
export function pegFeatures(points, { reference_currency, reference_value = 1, tolerance, window, min_venues, max_venue_spread, max_age_seconds, as_of }) {
  for (const k of ['tolerance', 'min_venues', 'max_venue_spread', 'max_age_seconds']) {
    if (!Number.isFinite(arguments[1][k])) return { state: 'parameters_unset', missing: k };
  }
  if (!reference_currency) return { state: 'reference_mismatch', reason: 'no_registered_reference' };
  if (!finite(reference_value) || reference_value <= 0) return { state: 'reference_mismatch', reason: 'reference_value_invalid' };
  // A point without a readable time or a positive price observes nothing. It is counted, so the caller can lower confidence.
  const given = listOf(points);
  points = given.filter((p) => p && hasDate(p.t) && finite(p.price) && p.price > 0);
  const unreadable = given.length - points.length;
  const inWin = points.filter((p) => ms(p.t) >= ms(window.start) && ms(p.t) <= ms(window.end));
  const wrong = inWin.filter((p) => p.quote !== reference_currency);
  if (wrong.length) return { state: 'reference_mismatch', reason: `quoted_in_${wrong[0].quote}_not_${reference_currency}` };
  // One price per (timestamp, venue) (#621): an identical redelivery collapses; two
  // different prices from the same venue at the same time cannot both be the observation,
  // so that timestamp counts as conflicting rather than letting the duplicate weight the median.
  // Grouped by the instant a timestamp names, not its spelling: "…00Z" and "…00.000Z" are one
  // observation time. The published timestamp is the smallest spelling seen, so output does not
  // depend on input order.
  const byT = new Map(), spelling = new Map();
  for (const p of inWin) {
    const k = ms(p.t);
    if (!byT.has(k)) byT.set(k, new Map());
    if (!spelling.has(k) || p.t < spelling.get(k)) spelling.set(k, p.t);
    const vs = byT.get(k);
    if (!vs.has(p.venue)) vs.set(p.venue, new Set());
    vs.get(p.venue).add(p.price);
  }
  const ts = [...byT.keys()].sort((a, b) => a - b);
  const venues = [...new Set(inWin.map((p) => p.venue))].sort();
  const usable = [];
  let conflicted = 0;
  for (const k of ts) {
    const vs = byT.get(k), t = spelling.get(k);
    if ([...vs.values()].some((set) => set.size > 1)) { conflicted++; continue; }
    if (vs.size < min_venues) continue;
    const prices = [...vs.values()].map((set) => [...set][0]);
    // Rounded like the deviation below: 1.1 - 1.0 is 0.10000000000000009 in binary floats, which
    // would make a spread exactly at the limit conflicting.
    if (Number(((Math.max(...prices) - Math.min(...prices)) / reference_value).toFixed(10)) > max_venue_spread) { conflicted++; continue; }
    // Rounded to 10 decimals (as max_deviation is published), so a price exactly at tolerance is
    // within tolerance on both sides of the peg: |0.995 - 1| is 0.0050000000000000044 in binary floats.
    const dev = Number(Math.abs(median(prices) / reference_value - 1).toFixed(10));
    if (!finite(dev)) { conflicted++; continue; } // prices this far from the reference cannot be expressed in it
    usable.push({ t, dev });
  }
  // The observation window is part of every peg figure: a deviation only means something over a stated window.
  const win = { start: window.start, end: window.end };
  const base = { venues, window: win, as_of: ts.length ? spelling.get(ts[ts.length - 1]) : null, ...(unreadable ? { unreadable_points: unreadable } : {}) };
  // Prices that exist but have all aged out of the window are stale, not missing venues (#621):
  // the stale reason must persist as the clock moves on with no new data.
  const earlier = inWin.length ? [] : points.filter((p) => p && !Number.isNaN(ms(p.t)) && ms(p.t) < ms(window.start)).map((p) => p.t).sort((a, b) => ms(a) - ms(b));
  if (as_of && earlier.length) {
    return { venues, window: win, as_of: earlier[earlier.length - 1], state: 'stale', max_deviation: null, seconds_beyond_tolerance: null, recovery_seconds: null, episodes: [] };
  }
  if (!usable.length) return { ...base, state: conflicted ? 'conflicting' : 'insufficient_venues', max_deviation: null, seconds_beyond_tolerance: null, recovery_seconds: null, episodes: [] };
  if (as_of && ms(as_of) - ms(usable[usable.length - 1].t) > max_age_seconds * 1000) {
    return { ...base, state: 'stale', max_deviation: null, seconds_beyond_tolerance: null, recovery_seconds: null, episodes: [] };
  }
  // An observation vouches for at most max_age_seconds after it. Time past that,
  // before the next usable observation, is an explicit gap: neither below peg nor recovered.
  let max_deviation = 0, beyond = 0, unobserved = 0;
  const episodes = [], gaps = [];
  let open = null;
  if (ms(usable[0].t) > ms(window.start)) {
    const g = (ms(usable[0].t) - ms(window.start)) / 1000;
    gaps.push({ start: window.start, end: usable[0].t, seconds: g });
    unobserved += g;
  }
  for (let i = 0; i < usable.length; i++) {
    const { t, dev } = usable[i];
    const until = i + 1 < usable.length ? ms(usable[i + 1].t) : ms(window.end);
    const covered = Math.min(until, ms(t) + max_age_seconds * 1000);
    max_deviation = Math.max(max_deviation, dev);
    if (dev > tolerance) {
      beyond += (covered - ms(t)) / 1000;
      if (!open) open = { start: t, end: null, unobserved_seconds: 0 };
    } else if (open) {
      open.end = t; open.recovery_seconds = (ms(t) - ms(open.start)) / 1000;
      // With a gap inside the episode the recovery time is only an upper bound.
      if (open.unobserved_seconds > 0) open.recovery_bound = 'upper';
      episodes.push(open); open = null;
    }
    // The gap after observation i belongs to the episode open once i is read: an episode that
    // starts at i includes it, and one that recovers at i does not (#189).
    if (until > covered) {
      const g = (until - covered) / 1000;
      gaps.push({ start: new Date(covered).toISOString(), end: new Date(until).toISOString(), seconds: g });
      unobserved += g;
      if (open) open.unobserved_seconds += g;
    }
  }
  if (open) episodes.push({ ...open, recovery_seconds: null });
  const unrecovered = episodes.some((e) => e.end === null);
  const recovered = episodes.filter((e) => e.recovery_seconds != null).map((e) => e.recovery_seconds);
  return {
    ...base,
    state: unrecovered ? 'depegged_in_window' : episodes.length ? 'deviating' : 'within_tolerance',
    max_deviation: Number(max_deviation.toFixed(10)), seconds_beyond_tolerance: beyond, seconds_unobserved: unobserved, gaps,
    recovery_seconds: recovered.length ? Math.max(...recovered) : null, episodes,
  };
}

/** Reserve evidence age against two limits (confidence, abstention). Limits unset → parameters_unset. */
export function reserveEvidence(attestations, { as_of, confidence_age_days, abstain_age_days }) {
  if (!Number.isFinite(confidence_age_days) || !Number.isFinite(abstain_age_days)) return { state: 'parameters_unset' };
  // An attestation counts only with a source (#189): an unsourced one is not evidence, whatever its date.
  const dated = (attestations || []).filter((a) => a.source && a.date && !Number.isNaN(ms(a.date)) && ms(a.date) <= ms(as_of));
  if (!dated.length) return { state: 'insufficient', reason: 'no_dated_reserve_evidence' };
  // Ties are broken by source, so input order never decides. Reports on the latest date that state a different
  // type, period or scope are a conflict, not a pick (the rule class-rwa.js has for same-day findings).
  const top = Math.max(...dated.map((a) => ms(a.date)));
  const sameDay = dated.filter((a) => ms(a.date) === top).sort((a, b) => (String(a.source) < String(b.source) ? -1 : 1));
  const latest = sameDay[0];
  const conflict = new Set(sameDay.map((a) => JSON.stringify([a.type ?? null, a.period_end ?? null, a.scope ?? null]))).size > 1;
  const age_days = (ms(as_of) - ms(latest.date)) / 86400000;
  // Reporting period and scope are named, or listed as missing; never assumed to cover all reserves.
  const period_end = latest.period_end ?? null, scope = latest.scope ?? null;
  if (conflict && age_days <= abstain_age_days) {
    return { state: 'conflicting', reason: 'same_date_reports_differ', age_days, sources: [...new Set(sameDay.map((a) => a.source))], as_of: latest.date };
  }
  return { state: age_days > abstain_age_days ? 'stale' : 'assessed', age_days, latest, confidence_lowered: age_days > confidence_age_days,
    period_end, scope, missing: [...(period_end ? [] : ['period_end']), ...(scope ? [] : ['scope'])], source: latest.source, as_of: latest.date };
}

/** Lowest collateral ratio in the window vs the threshold (crypto-collateralized). */
export function collateralFeature(series, { window, threshold }) {
  if (!Number.isFinite(threshold)) return { state: 'parameters_unset' };
  // Time order, not input order (#621): as_of, source and first_breach must not depend on how rows arrived.
  // An unreadable row could be the breach, so the lowest ratio is unknown.
  if (incompleteRecords(listOf(series), (p) => hasDate(p.t) && finite(p.ratio) && p.ratio > 0)) return { state: 'insufficient', reason: 'collateral_record_incomplete' };
  const pts = listOf(series).filter((p) => ms(p.t) >= ms(window.start) && ms(p.t) <= ms(window.end))
    .sort((a, b) => ms(a.t) - ms(b.t) || String(a.source).localeCompare(String(b.source)) || a.ratio - b.ratio);
  if (!pts.length) return { state: 'insufficient' };
  const min = Math.min(...pts.map((p) => p.ratio));
  const breach = pts.find((p) => p.ratio < threshold);
  return { state: 'assessed', min_ratio: min, below_threshold: !!breach, first_breach: breach ? breach.t : null, as_of: pts[pts.length - 1].t, source: pts[pts.length - 1].source };
}

/** Paths of thresholds a peer group's parameters leave unset (null or missing). A draft version abstains on any. */
export function unsetThresholds(P) {
  const need = [['peg', 'window_seconds'], ['peg', 'tolerance'], ['peg', 'min_venues'], ['peg', 'max_venue_spread'], ['peg', 'max_age_seconds'],
    ['peg', 'full_severity_deviation'], ['peg', 'full_severity_seconds'], ['confidence', 'high_min_venues'],
    ['freeze', 'capability_severity'], ['freeze', 'used_severity']];
  if (P.oracle) need.push(['oracle', 'severity_per_dependency']);
  if (P.reserve) need.push(['reserve', 'confidence_age_days'], ['reserve', 'abstain_age_days']);
  if (P.collateral) need.push(['collateral', 'threshold'], ['collateral', 'at_threshold_severity'], ['collateral', 'breach_severity']);
  const out = need.filter(([a, b]) => !Number.isFinite(P[a]?.[b])).map((x) => x.join('.'));
  for (const [a, b] of [['reserve', 'type_severity'], ['redemption', 'access_severity']]) if ((a in P || a === 'redemption') && (P[a]?.[b] == null || typeof P[a][b] !== 'object')) out.push(`${a}.${b}`);
  return out;
}

/**
 * Capability facts must carry source and as-of to be shown, and must be known at
 * evaluation time (#621): a fact dated after `as_of` is invisible, as if absent.
 */
function factOk(f, as_of) { return !!(f && f.source && f.as_of && !Number.isNaN(ms(f.as_of)) && ms(f.as_of) <= ms(as_of)); }

/**
 * Evaluate one stablecoin dossier into #178 decide() dimensions.
 * Returns { group, subject_state, reason?, dimensions, confidence_level, features }.
 */
export function evaluateStablecoin(d, params, { as_of, hybrid_rules = {} }) {
  if (d.excluded_structure) return { group: null, subject_state: 'excluded', reason: d.excluded_structure, dimensions: [], features: {} };
  if (d.identity_verified === false) return { group: null, subject_state: 'excluded', reason: 'identity_not_verified', dimensions: [], features: {} };
  const g = assignGroup(d.labels, hybrid_rules);
  if (!g.group) return { group: null, subject_state: 'group_unassigned', reason: g.reason, dimensions: [], features: {} };
  const P = params.groups?.[g.group];
  if (!P) return { group: g.group, subject_state: 'withheld', reason: 'class_model_not_ready', dimensions: [], features: {} };
  const unset = [...unsetThresholds(P), ...(g.group !== 'fiat_backed' && !P.oracle ? ['oracle.severity_per_dependency'] : [])];
  if (unset.length) return { group: g.group, subject_state: 'withheld', reason: 'class_model_not_ready', unset, dimensions: [], features: {} };
  const window = { start: new Date(ms(as_of) - P.peg.window_seconds * 1000).toISOString(), end: as_of };
  const peg = pegFeatures(d.prices || [], { reference_currency: d.labels.reference_currency, reference_value: d.labels.reference_value ?? 1,
    tolerance: P.peg.tolerance, window, min_venues: P.peg.min_venues, max_venue_spread: P.peg.max_venue_spread, max_age_seconds: P.peg.max_age_seconds, as_of });
  const dims = [];
  const pegGaps = peg.seconds_unobserved > 0; // unobserved peg time lowers confidence, never severity
  const pegState = { within_tolerance: 'assessed', deviating: 'assessed', depegged_in_window: 'assessed', insufficient_venues: 'insufficient',
    stale: 'stale', conflicting: 'conflicting', reference_mismatch: 'insufficient', parameters_unset: 'insufficient' }[peg.state];
  dims.push({ key: 'peg_stress', state: pegState, as_of: peg.as_of || as_of,
    severity: pegState === 'assessed' ? (peg.state === 'depegged_in_window' ? 100
      : clamp(Math.max(peg.max_deviation / P.peg.full_severity_deviation, peg.seconds_beyond_tolerance / P.peg.full_severity_seconds) * 100)) : undefined });
  const features = { peg };
  let confidenceLowered = false;
  if (g.group === 'fiat_backed') {
    const r = reserveEvidence(listOf(d.attestations).filter(Boolean), { as_of, confidence_age_days: P.reserve.confidence_age_days, abstain_age_days: P.reserve.abstain_age_days });
    features.reserve = r;
    confidenceLowered = confidenceLowered || !!r.confidence_lowered;
    // Evidence age is judged by the reserve limits above, so the dimension is dated at evaluation; the attestation date is in features.reserve.
    dims.push({ key: 'reserve_evidence', state: r.state === 'parameters_unset' ? 'insufficient' : r.state, as_of, evidence_date: r.as_of || null,
      severity: r.state === 'assessed' ? clamp(P.reserve.type_severity[r.latest.type] ?? 100) : undefined });
  }
  if (g.group === 'crypto_collateralized') {
    const c = collateralFeature(d.collateral, { window, threshold: P.collateral.threshold });
    features.collateral = c;
    dims.push({ key: 'collateral', state: c.state === 'parameters_unset' ? 'insufficient' : c.state, as_of: c.as_of || as_of,
      severity: c.state === 'assessed' ? (c.below_threshold ? P.collateral.breach_severity : clamp((P.collateral.threshold / c.min_ratio) * P.collateral.at_threshold_severity)) : undefined });
  }
  // Redemption: who may redeem, suspension history in the window.
  const red = d.redemption;
  if (!factOk(red, as_of)) dims.push({ key: 'redemption', state: 'insufficient', ...(red?.as_of && ms(red.as_of) > ms(as_of) ? { reason: 'fact_after_evaluation_time' } : {}) });
  // No suspension list is an unknown history, not an unbroken one; neither is an entry with no start.
  else if (incompleteRecords(red.suspensions, openInterval) !== 0) {
    dims.push({ key: 'redemption', state: 'insufficient', as_of: red.as_of, reason: Array.isArray(red.suspensions) ? 'suspension_record_incomplete' : 'suspension_history_unrecorded' });
  } else {
    const suspended = red.suspensions.some((s) => ms(s.start) <= ms(window.end) && (!s.end || ms(s.end) >= ms(window.start)));
    features.redemption = { ...red, suspended_in_window: suspended };
    dims.push({ key: 'redemption', state: 'assessed', as_of: red.as_of, severity: suspended ? 100 : clamp(P.redemption.access_severity[red.access] ?? 100) });
  }
  const fr = d.freeze;
  // An absent, unsourced or undated freeze fact is shown as insufficient, never omitted (an omitted capability reads as none).
  if (!factOk(fr, as_of)) dims.push({ key: 'freeze_controls', state: 'insufficient', reason: !fr ? 'freeze_fact_missing' : fr.as_of && ms(fr.as_of) > ms(as_of) ? 'fact_after_evaluation_time' : 'freeze_fact_unsourced_or_undated' });
  // Unknown capability is not "cannot freeze", and unrecorded use is not "never used".
  else if (typeof fr.capability !== 'boolean') dims.push({ key: 'freeze_controls', state: 'insufficient', as_of: fr.as_of, reason: 'freeze_capability_unknown' });
  else if (fr.capability && incompleteRecords(fr.events, (e) => hasDate(e.t)) !== 0) {
    dims.push({ key: 'freeze_controls', state: 'insufficient', as_of: fr.as_of, reason: Array.isArray(fr.events) ? 'freeze_event_incomplete' : 'freeze_events_unrecorded' });
  } else {
    const used = listOf(fr.events).filter((e) => ms(e.t) >= ms(window.start) && ms(e.t) <= ms(window.end));
    features.freeze = { ...fr, events_in_window: used.length };
    dims.push({ key: 'freeze_controls', state: 'assessed', as_of: fr.as_of,
      severity: !fr.capability ? 0 : used.length ? P.freeze.used_severity : P.freeze.capability_severity });
  }
  // As for freeze controls: an absent or unusable fact is shown as insufficient, never left out.
  if (g.group !== 'fiat_backed' && !(factOk(d.oracle, as_of) && Array.isArray(d.oracle.dependencies))) {
    dims.push({ key: 'oracle_dependence', state: 'insufficient', reason: !d.oracle ? 'oracle_fact_missing' : !factOk(d.oracle, as_of) ? 'oracle_fact_unsourced_or_undated' : 'oracle_dependencies_unrecorded' });
  } else if (g.group !== 'fiat_backed') {
    features.oracle = { dependencies: [...d.oracle.dependencies], source: d.oracle.source, as_of: d.oracle.as_of };
    dims.push({ key: 'oracle_dependence', state: 'assessed', as_of: d.oracle.as_of, severity: clamp(P.oracle.severity_per_dependency * d.oracle.dependencies.length) });
  }
  const venues = peg.venues?.length || 0;
  const confidence_level = confidenceLowered || pegGaps || peg.unreadable_points > 0 || venues < P.confidence.high_min_venues ? (venues < P.peg.min_venues ? 'Low confidence' : 'Medium confidence') : 'High confidence';
  return { group: g.group, subject_state: 'assessable', dimensions: dims, confidence_level, features };
}

/** decide() input for an evaluated dossier (#178). */
export function toDecideInput(ev, { as_of, subject_type = 'asset', class_label = 'stablecoin', gate_passed, model_state, coverage, sources, history_days }) {
  return {
    now: as_of, subject: { type: subject_type, class: class_label, excluded_by: ev.subject_state === 'excluded' ? ev.reason : null },
    model: { subject_types: [subject_type], classes: [class_label], gate_passed, state: model_state },
    override: null, coverage, sources, history_days, dimensions: ev.dimensions,
  };
}

/** A cross-group view: dimensions side by side with the group named, never one ranking. */
export function crossGroupView(evaluated) {
  return evaluated.map((e) => ({ subject_id: e.subject_id, group: e.group, dimensions: e.dimensions.map((d) => ({ key: d.key, state: d.state, severity: d.severity ?? null })) }));
}
