/**
 * Native crypto asset class model, first slice (#187).
 *
 * Pure validator: no I/O. A native asset is rated on its network and market,
 * not on the absence of contract-level signals designed for tokens. Five factor
 * groups, each mapped to a #177 common key:
 *   consensus_finality → class-specific (settlement assurance)
 *   concentration      → concentration (operators/pools and client implementations)
 *   liveness           → operational_dependencies (halts and degraded periods)
 *   custody            → governance (protocol-level freeze or admin capability)
 *   market_liquidity   → liquidity (exit cost at every ladder size, venue concentration, drawdown)
 *
 * Rules held here (fixture-proven in test/class-native.mjs):
 *  - Unknown data is `insufficient`, never a favourable default. A custody
 *    "no freeze, no admin" is recorded as observed with a source and date, never assumed.
 *  - A factor computed from external data where the card plans first-party node
 *    data is `later_first_party`: assessed, at one step lower confidence.
 *  - Two concentration sources disagreeing beyond the limit is `conflicting`.
 *  - No halt in the window is a dated `observed_none`, never "safe". A gap in our own
 *    observation is `observation_dropout`, never a halt, and lowers confidence (S05-042).
 *  - The mechanism must be one with a finality rule here (PoS, PoW); any other is excluded (S05-041).
 *  - Market liquidity is reported at every ladder size; capitalization is shown and never read.
 *  - Wrapped, bridged and staked forms are routed to #191; an L2 gas token's
 *    security derives from another network and is excluded here.
 *  - Any unset threshold abstains with `class_model_not_ready`.
 *  - Point in time and redelivery (#621): a fact dated after the evaluation time is
 *    read as absent; an identical concentration observation counts once; halt and
 *    degraded periods of one kind are merged, so a redelivered incident counts once.
 */
import { incompleteRecords, listOf, hasDate, nonNegative, share, closedInterval, usableStep } from './class-records.js';
import { topNSum } from './concentration.js';

export const FACTOR_GROUPS = Object.freeze(['consensus_finality', 'concentration', 'liveness', 'custody', 'market_liquidity']);
export const FACTOR_STATES = Object.freeze(['assessed', 'observed_none', 'later_first_party', 'insufficient', 'stale', 'conflicting']);
export const COMMON_KEY_OF = Object.freeze({
  consensus_finality: 'class_specific', concentration: 'concentration', liveness: 'operational_dependencies', custody: 'governance', market_liquidity: 'liquidity',
});
/** Factors whose planned source is first-party node data; external data until then is later_first_party. */
/** Consensus mechanisms this model has a finality rule for (S05-041). Any other is excluded, never scored as one of these. */
export const MECHANISMS = Object.freeze(['pos', 'pow']);
/** Liveness reason codes: a network fact versus our own observation gap (S05-042). */
export const LIVENESS_REASONS = Object.freeze(['network_halt', 'network_degraded', 'observation_dropout']);
export const FIRST_PARTY_PLANNED = Object.freeze(['concentration', 'liveness']);
const ROUTED = { wrapped: 'routed_to_derivative_model', bridged: 'routed_to_derivative_model', staked_derivative: 'routed_to_derivative_model' };

const DAY = 86400000;
const HOUR = 3600000;
const ms = (t) => Date.parse(t);
const fin = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp = (x) => Math.max(0, Math.min(100, Math.round(x)));
const dated = (f) => f && f.source && f.as_of && !Number.isNaN(ms(f.as_of));
const LEVELS = ['Low confidence', 'Medium confidence', 'High confidence'];
// Key-order-free spelling of a record, so an identical redelivery is recognised (#621).
const stable = (v) => (v && typeof v === 'object' ? (Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`) : JSON.stringify(v ?? null));
const once = (xs) => { const seen = new Set(); return xs.filter((x) => { const k = stable(x); if (seen.has(k)) return false; seen.add(k); return true; }); };

/** Paths of thresholds left unset. */
export function unsetThresholds(P) {
  const need = [
    ['window', 'days'],
    ['consensus', 'full_severity_finality_seconds'], ['consensus', 'deep_reorg_blocks'], ['consensus', 'reorg_severity'], ['consensus', 'finality_failure_severity'], ['consensus', 'max_age_days'],
    ['concentration', 'top_n'], ['concentration', 'full_severity_top_share'], ['concentration', 'client_share_limit'], ['concentration', 'client_severity'], ['concentration', 'max_source_disagreement'], ['concentration', 'max_age_days'],
    ['liveness', 'full_severity_halt_hours'], ['liveness', 'degraded_weight'], ['liveness', 'none_recorded_severity'], ['liveness', 'review_max_age_days'],
    ['custody', 'freeze_severity'], ['custody', 'admin_severity'], ['custody', 'none_observed_severity'], ['custody', 'max_age_days'],
    ['liquidity', 'reference_notional'], ['liquidity', 'full_severity_bps'], ['liquidity', 'venue_share_limit'], ['liquidity', 'venue_severity'], ['liquidity', 'full_severity_drawdown'], ['liquidity', 'max_age_days'],
  ];
  return need.filter(([a, b]) => !fin(P?.[a]?.[b])).map((x) => x.join('.'));
}

function exclusion(d) {
  if (!d.subject_id || !d.network?.id) return { reason: 'identity_unresolved', reason_code: 'subject_excluded' };
  if (d.identity?.contract_address) return { reason: 'token_claiming_native', reason_code: 'subject_excluded' };
  const form = d.labels?.form;
  if (ROUTED[form]) return { reason: ROUTED[form], reason_code: 'subject_model_mismatch' };
  if (form === 'l2_gas') return { reason: 'security_derived_from_other_network', reason_code: 'subject_excluded' };
  if (form !== 'native') return { reason: 'not_a_native_asset', reason_code: 'subject_model_mismatch' };
  if (d.network.public_data === false) return { reason: 'insufficient_public_data', reason_code: 'subject_excluded' };
  if (!MECHANISMS.includes(d.network.mechanism)) return { reason: 'consensus_mechanism_outside_model', reason_code: 'subject_excluded' };
  return null;
}

/** Combined share of the top n operators (pools, validators or entities). */
export function topShare(shares, n) {
  return topNSum(shares, n); // shared library (#513): the same filter, sort and sum
}

/**
 * Halt and degraded hours inside the window, clipped to it. Intervals of one kind are
 * merged first, so a redelivered or overlapping report of the same period counts once (#621).
 * Time both halted and degraded counts as halted only (owner decision 2026-12-23, #187).
 */
export function outageHours(incidents, { from, to }) {
  const hours = (kinds) => unobservedHours((incidents || []).filter((i) => i && kinds.includes(i.kind)), { from, to });
  const halt_hours = hours(['halt']);
  // Degraded only = time under either kind, less the halted time. Rounded to the millisecond so the subtraction leaves no residue.
  const degraded_hours = Math.round((hours(['halt', 'degraded']) - halt_hours) * HOUR) / HOUR;
  return { halt_hours, degraded_hours };
}

/**
 * Hours of the window our own observation did not cover, from `observation_gaps`
 * ({start, end}), clipped to the window and merged so an overlap is counted once.
 */
export function unobservedHours(gaps, { from, to }) {
  const iv = (gaps || []).map((g) => [Math.max(ms(g.start), from), Math.min(ms(g.end), to)]).filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
  let total = 0, cur = null;
  for (const [s, e] of iv) {
    if (cur && s <= cur[1]) cur[1] = Math.max(cur[1], e);
    else { if (cur) total += cur[1] - cur[0]; cur = [s, e]; }
  }
  if (cur) total += cur[1] - cur[0];
  return total / HOUR;
}

/**
 * Evaluate one native-asset dossier into decide() dimensions (#178).
 * Returns { subject_id, network_id, subject_state, reason?, reason_code?, dimensions, factors, confidence_level, notes, ladder, display }.
 */
export function evaluateNative(d, P, { as_of }) {
  const base = { subject_id: d.subject_id ?? null, network_id: d.network?.id ?? null };
  const ex = exclusion(d);
  if (ex) return { ...base, subject_state: 'excluded', ...ex, dimensions: [], factors: {}, notes: [] };
  const unset = unsetThresholds(P);
  if (unset.length) return { ...base, subject_state: 'withheld', reason: 'class_model_not_ready', reason_code: 'class_model_not_ready', unset, dimensions: [], factors: {}, notes: [] };

  const t = ms(as_of);
  const from = t - P.window.days * DAY;
  const age = (f) => (t - ms(f.as_of)) / DAY;
  // Point in time (#621): a fact dated after the evaluation time is not known yet and is read as absent.
  const known = (f) => dated(f) && ms(f.as_of) <= t;
  const after = (f) => dated(f) && ms(f.as_of) > t;
  const notes = [];
  let lower = 0;
  const dims = [];
  const factors = {};
  const push = (key, state, severity, extra = {}) => {
    factors[key] = { state, ...extra };
    const dstate = state === 'observed_none' || state === 'later_first_party' ? 'assessed' : state;
    if (state === 'later_first_party') { lower = Math.max(lower, 1); notes.push(`${key}_from_external_data`); }
    dims.push({ key, state: dstate, as_of: extra.as_of || as_of, ...(dstate === 'assessed' ? { severity: clamp(severity) } : {}), ...(state === 'conflicting' ? { conflict: true } : {}) });
  };
  const assessedOrLater = (key, src) => (FIRST_PARTY_PLANNED.includes(key) && src?.first_party !== true ? 'later_first_party' : 'assessed');

  // 1. Consensus and finality.
  const C = d.consensus;
  const inWindow = (t0) => ms(t0) >= from && ms(t0) <= t;
  if (!known(C) || !['probabilistic', 'deterministic'].includes(C.finality) || !nonNegative(C.time_to_finality_seconds) || !Array.isArray(C.reorgs) || !Array.isArray(C.finality_failures)) {
    push('consensus_finality', 'insufficient', null, { reason: after(C) ? 'fact_after_evaluation_time' : 'consensus_profile_unknown' });
  } else if (incompleteRecords(C.reorgs, (r) => hasDate(r.date) && (!inWindow(r.date) || nonNegative(r.depth_blocks))) || incompleteRecords(C.finality_failures, (x) => hasDate(x.date))) {
    // A reorg or failure that cannot be placed or sized is not "no deep reorg".
    push('consensus_finality', 'insufficient', null, { reason: 'consensus_record_incomplete' });
  } else if (age(C) > P.consensus.max_age_days) push('consensus_finality', 'stale', null, { reason: 'consensus_profile_stale', as_of: C.as_of });
  else {
    const inWin = (x) => x.date && ms(x.date) >= from && ms(x.date) <= t;
    const deep = C.reorgs.filter((r) => inWin(r) && r.depth_blocks >= P.consensus.deep_reorg_blocks);
    const failures = C.finality_failures.filter(inWin);
    const sev = Math.max(C.time_to_finality_seconds / P.consensus.full_severity_finality_seconds * 100,
      deep.length ? P.consensus.reorg_severity : 0, failures.length ? P.consensus.finality_failure_severity : 0);
    push('consensus_finality', 'assessed', sev, { network_id: d.network.id, mechanism: d.network.mechanism, finality: C.finality, time_to_finality_seconds: C.time_to_finality_seconds, deep_reorgs_in_window: deep.length, finality_failures_in_window: failures.length, as_of: C.as_of, source: C.source });
  }

  // 2. Operator/pool and client concentration. Two sources must agree.
  const K = d.concentration || {};
  // Identical redeliveries collapse; observations dated after the evaluation time are invisible (#621).
  const obs = once(listOf(K.observations).filter((o) => known(o) && Array.isArray(o.operator_shares) && o.operator_shares.length));
  const cl = known(K.clients) ? K.clients : null;
  if (!obs.length || !cl || !Array.isArray(cl.shares) || !cl.shares.length) push('concentration', 'insufficient', null, { reason: !obs.length ? 'operator_distribution_unavailable' : 'client_distribution_unavailable' });
  // An observation that was supplied but cannot be read may disagree with the others; one dated later is simply not known yet.
  else if (listOf(K.observations).some((o) => !after(o) && !(known(o) && Array.isArray(o.operator_shares) && o.operator_shares.length))) push('concentration', 'insufficient', null, { reason: 'operator_observation_unreadable' });
  else if (obs.some((o) => !o.operator_shares.every(share))) push('concentration', 'insufficient', null, { reason: 'operator_distribution_incomplete' });
  else if (incompleteRecords(cl.shares, (s) => share(s.share))) push('concentration', 'insufficient', null, { reason: 'client_distribution_incomplete' });
  else if (obs.some((o) => age(o) > P.concentration.max_age_days) || age(cl) > P.concentration.max_age_days) push('concentration', 'stale', null, { reason: 'concentration_stale', as_of: [...obs, cl].map((o) => o.as_of).sort()[0] });
  else {
    const tops = obs.map((o) => ({ source: o.source, top: topShare(o.operator_shares, P.concentration.top_n) }));
    const hi = Math.max(...tops.map((x) => x.top)), lo = Math.min(...tops.map((x) => x.top));
    if (tops.length > 1 && hi - lo > P.concentration.max_source_disagreement) push('concentration', 'conflicting', null, { reason: 'operator_share_sources_disagree', tops });
    else {
      if (tops.length < 2) { lower = Math.max(lower, 1); notes.push('single_concentration_source'); }
      const top = tops.sort((a, b) => b.top - a.top)[0].top; // most concentrated reading, never the favourable one
      const maxClient = Math.max(...cl.shares.map((s) => s.share));
      const sev = Math.max(top / P.concentration.full_severity_top_share * 100, maxClient > P.concentration.client_share_limit ? P.concentration.client_severity : 0);
      const src = obs.every((o) => o.first_party === true) && cl.first_party === true ? { first_party: true } : {};
      // S05-043: every measurement is published with its own source and date; the factor date is the oldest input.
      const measurements = obs.map((o) => ({ source: o.source, as_of: o.as_of, basis: o.basis ?? null, operators: o.operator_shares.length,
        top_share: Math.round(topShare(o.operator_shares, P.concentration.top_n) * 1e6) / 1e6 }))
        .sort((a, b) => String(a.source).localeCompare(String(b.source)) || String(a.as_of).localeCompare(String(b.as_of)) || a.top_share - b.top_share);
      const clients = { source: cl.source, as_of: cl.as_of, implementations: cl.shares.length, max_share: maxClient };
      push('concentration', assessedOrLater('concentration', src), sev, { basis: obs[0].basis ?? null, top_n: P.concentration.top_n, top_share: Math.round(top * 1e6) / 1e6, max_client_share: maxClient,
        measurements, clients, as_of: [...obs, cl].map((o) => o.as_of).sort()[0], source: [...new Set(obs.map((o) => o.source))].sort().join(',') });
    }
  }

  // 3. Liveness: halts and degraded periods in the window. None recorded is dated.
  const L = d.liveness;
  if (!L || !L.source || !L.reviewed_as_of || Number.isNaN(ms(L.reviewed_as_of)) || !Array.isArray(L.incidents)) push('liveness', 'insufficient', null, { reason: 'liveness_review_missing' });
  else if (ms(L.reviewed_as_of) > t) push('liveness', 'insufficient', null, { reason: 'fact_after_evaluation_time' });
  else if ((t - ms(L.reviewed_as_of)) / DAY > P.liveness.review_max_age_days) push('liveness', 'stale', null, { reason: 'liveness_review_stale', as_of: L.reviewed_as_of });
  // A halt with no start, end or known kind has an unknown length, never zero hours.
  else if (incompleteRecords(L.incidents, (i) => ['halt', 'degraded'].includes(i.kind) && closedInterval(i))
    || (L.observation_gaps != null && incompleteRecords(L.observation_gaps, closedInterval) !== 0)) push('liveness', 'insufficient', null, { reason: 'liveness_record_incomplete' });
  else {
    // S05-042: a halt is a fact about the network; a gap in our own observation is not, and never reads as one.
    const h = outageHours(L.incidents, { from, to: t });
    const windowHours = (t - from) / HOUR;
    const unobserved = Math.round(unobservedHours(L.observation_gaps, { from, to: t }) * 1e6) / 1e6;
    const reason_codes = [...(h.halt_hours ? ['network_halt'] : []), ...(h.degraded_hours ? ['network_degraded'] : []), ...(unobserved ? ['observation_dropout'] : [])];
    if (unobserved) { lower = Math.max(lower, 1); notes.push('liveness_observation_dropout'); }
    if (unobserved >= windowHours) push('liveness', 'insufficient', null, { reason: 'liveness_unobserved', reason_codes, unobserved_hours: unobserved });
    else if (!h.halt_hours && !h.degraded_hours) {
      const observed = unobserved ? ` in the ${Math.round((windowHours - unobserved) * 100) / 100} observed hours (${unobserved} hours unobserved)` : '';
      push('liveness', 'observed_none', P.liveness.none_recorded_severity, { statement: `No halt or degraded period recorded${observed} in the ${P.window.days}-day window to ${as_of.slice(0, 10)}.`,
        reason_codes, unobserved_hours: unobserved, as_of: L.reviewed_as_of, source: L.source });
      if (L.first_party !== true) { lower = Math.max(lower, 1); notes.push('liveness_from_external_data'); }
    } else {
      push('liveness', assessedOrLater('liveness', L), (h.halt_hours + h.degraded_hours * P.liveness.degraded_weight) / P.liveness.full_severity_halt_hours * 100,
        { ...h, reason_codes, unobserved_hours: unobserved, as_of: L.reviewed_as_of, source: L.source });
    }
  }

  // 4. Custody: protocol-level freeze or admin capability, observed with a source, never assumed.
  const K2 = d.custody;
  if (!known(K2) || typeof K2.protocol_freeze !== 'boolean' || typeof K2.admin_capability !== 'boolean') push('custody', 'insufficient', null, { reason: after(K2) ? 'fact_after_evaluation_time' : 'custody_capabilities_not_observed' });
  else if (age(K2) > P.custody.max_age_days) push('custody', 'stale', null, { reason: 'custody_stale', as_of: K2.as_of });
  else if (!K2.protocol_freeze && !K2.admin_capability) push('custody', 'observed_none', P.custody.none_observed_severity, { statement: `No protocol-level freeze or admin capability observed as of ${K2.as_of.slice(0, 10)}.`, as_of: K2.as_of, source: K2.source });
  else push('custody', 'assessed', Math.max(K2.protocol_freeze ? P.custody.freeze_severity : 0, K2.admin_capability ? P.custody.admin_severity : 0), { protocol_freeze: K2.protocol_freeze, admin_capability: K2.admin_capability, as_of: K2.as_of, source: K2.source });

  // 5. Market liquidity at every ladder size. Capitalization is never read.
  const M = d.liquidity;
  let ladder = null;
  if (!known(M) || M.state !== 'assessed' || !Array.isArray(M.steps) || !M.steps.length || M.steps.some((s) => !s) || !nonNegative(M.max_drawdown)) push('market_liquidity', 'insufficient', null, { reason: after(M) ? 'fact_after_evaluation_time' : 'depth_not_measured' });
  else if (age(M) > P.liquidity.max_age_days) push('market_liquidity', 'stale', null, { reason: 'depth_stale', as_of: M.as_of });
  else {
    ladder = M.steps.map((s) => ({ notional: fin(s.notional) ? s.notional : null, state: s.state, best_cost_bps: s.state === 'assessed' && fin(s.best_cost_bps) ? s.best_cost_bps : null, venues_quoting: fin(s.venues_quoting) ? s.venues_quoting : null }));
    const ref = M.steps.find((s) => s.notional === P.liquidity.reference_notional);
    if (!ref) push('market_liquidity', 'insufficient', null, { reason: 'reference_size_not_on_ladder', ladder });
    else if (!usableStep(ref)) push('market_liquidity', 'insufficient', null, { reason: 'reference_step_unreadable', ladder });
    else {
      const costSev = ref.state === 'insufficient_depth' ? 100 : ref.best_cost_bps / P.liquidity.full_severity_bps * 100;
      const venueSev = fin(M.top_venue_share) && M.top_venue_share > P.liquidity.venue_share_limit ? P.liquidity.venue_severity : 0;
      // An unknown venue share adds no severity, so it must lower confidence and be named (never read as a spread market).
      if (!fin(M.top_venue_share)) { lower = Math.max(lower, 1); notes.push('venue_share_unknown'); }
      push('market_liquidity', 'assessed', Math.max(costSev, venueSev, M.max_drawdown / P.liquidity.full_severity_drawdown * 100),
        { reference_notional: ref.notional, reference_state: ref.state, top_venue_share: fin(M.top_venue_share) ? M.top_venue_share : null, max_drawdown: M.max_drawdown, ladder, as_of: M.as_of, source: M.source });
    }
  }

  return {
    ...base, subject_state: 'assessable', dimensions: dims, factors, notes: [...new Set(notes)], ladder,
    confidence_level: LEVELS[Math.max(0, 2 - lower)], display: { market_cap_usd: fin(d.market_cap_usd) ? d.market_cap_usd : null },
  };
}

/** decide() input for an assessable subject; null otherwise. */
export function toDecideInput(ev, { as_of, gate_passed, model_state, coverage, sources, history_days }) {
  if (ev.subject_state !== 'assessable') return null;
  return {
    now: as_of, subject: { type: 'asset', class: 'native_crypto', excluded_by: null },
    model: { subject_types: ['asset'], classes: ['native_crypto'], gate_passed, state: model_state },
    override: null, coverage, sources, history_days, dimensions: ev.dimensions,
  };
}

/**
 * One row per submitted native subject: rated, or not rated with its reason. Nothing is silently omitted.
 * decideOf(ev) → decide() result or null.
 */
export function cohortStatus(evaluations, decideOf) {
  return evaluations.map((ev) => {
    const dec = decideOf(ev);
    if (dec?.state === 'rated') return { subject_id: ev.subject_id, state: 'rated', band: dec.overall.band, confidence_level: ev.confidence_level };
    const reason = dec ? dec.reasons[0] : ev.reason_code || ev.reason;
    return { subject_id: ev.subject_id, state: ev.subject_state === 'excluded' ? 'excluded' : 'withheld', reason: reason || 'unexplained', detail: ev.reason ?? null };
  });
}
