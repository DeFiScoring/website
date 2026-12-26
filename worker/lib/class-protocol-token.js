/**
 * Protocol-token class model, first slice (#188).
 *
 * Pure validator: no I/O. A token and its protocol are different subjects with
 * different ids. Five factor groups, each mapped to a #177 common key:
 *   supply_unlocks      → class-specific (dilution and mint authority)
 *   governance_controls → governance
 *   treasury            → class-specific (issuer balance-sheet resilience)
 *   exploit_history     → operational_dependencies (incident record of the protocol relied on)
 *   realizable_liquidity→ liquidity
 *
 * Rules held here (fixture-proven in test/class-protocol-token.mjs):
 *  - Unknown unlock, control, treasury or incident data is `insufficient`,
 *    never a neutral or favourable default.
 *  - "Observed none" (no unlocks scheduled, verified; contracts verified
 *    immutable; no incident recorded) is its own factor state and is always
 *    dated. "No incident recorded" is never "safe".
 *  - Control facts need a source and an as-of.
 *  - Liquidity is read from the #177 `liquidityAtLadder` output. Market
 *    capitalization is carried for display and never read: a deep cap with
 *    thin depth is severe on liquidity.
 *  - Circulating-supply disagreement between sources is `conflicting` and is
 *    routed to #111 divergence handling.
 *  - Any unset threshold abstains with `class_model_not_ready`.
 *  - Point in time and redelivery (#621): every fact dated after the evaluation
 *    cutoff is read as absent (S05-045 extended from supply to controls, treasury,
 *    incident review, incident items and liquidity); circulating readings tied on
 *    the latest date resolve to the smallest (most dilutive), never by input order;
 *    an identical incident record counts once.
 */

import { CONTROL_FACETS } from './common-dimensions.js';
import { incompleteRecords, listOf, hasDate, nonNegative, share as isShare, usableStep } from './class-records.js';

export const FACTOR_GROUPS = Object.freeze(['supply_unlocks', 'governance_controls', 'treasury', 'exploit_history', 'realizable_liquidity']);
export const FACTOR_STATES = Object.freeze(['assessed', 'observed_none', 'insufficient', 'stale', 'conflicting']);
export const COMMON_KEY_OF = Object.freeze({
  supply_unlocks: 'class_specific', governance_controls: 'governance', treasury: 'class_specific',
  exploit_history: 'operational_dependencies', realizable_liquidity: 'liquidity',
});
const EXCLUDED_DESIGNS = { rebasing: 'design_outside_model', reflexive: 'design_outside_model' };
const ROUTED = { wrapped: 'routed_to_derivative_model', bridged: 'routed_to_derivative_model', stablecoin: 'routed_to_stablecoin_model' };

const DAY = 86400000;
const ms = (t) => Date.parse(t);
const clamp = (x) => Math.max(0, Math.min(100, Math.round(x)));
const dated = (f) => f && f.source && f.as_of && !Number.isNaN(ms(f.as_of));
const fin = (x) => typeof x === 'number' && Number.isFinite(x);
// Key-order-free spelling of a record, so an identical redelivery is recognised (#621).
const stable = (v) => (v && typeof v === 'object' ? (Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`) : JSON.stringify(v ?? null));

/** Paths of thresholds left unset. */
export function unsetThresholds(P) {
  const need = [
    ['horizon', 'days'], ['supply', 'full_severity_unlock_share'], ['supply', 'observed_none_severity'], ['supply', 'max_source_disagreement'],
    ['controls', 'eoa_upgrade_severity'], ['controls', 'below_timelock_severity'], ['controls', 'timelocked_severity'], ['controls', 'timelock_min_seconds'], ['controls', 'immutable_severity'],
    ['treasury', 'own_token_scale'], ['incidents', 'unremediated_severity'], ['incidents', 'remediated_severity'], ['incidents', 'lookback_days'], ['incidents', 'review_max_age_days'], ['incidents', 'none_recorded_severity'],
    ['liquidity', 'reference_notional'], ['liquidity', 'full_severity_bps'], ['liquidity', 'pol_share_limit'], ['liquidity', 'pol_severity'], ['liquidity', 'high_min_venues'],
  ];
  const out = need.filter(([a, b]) => !fin(P?.[a]?.[b])).map((x) => x.join('.'));
  const mint = P?.supply?.mint_severity;
  if (!mint || ['none', 'capped', 'uncapped'].some((k) => !fin(mint[k]))) out.push('supply.mint_severity');
  return out;
}

function exclusion(d) {
  if (d.identity_verified === false) return { reason: 'identity_not_verified', reason_code: 'subject_excluded' };
  const design = d.labels?.design;
  if (ROUTED[design]) return { reason: ROUTED[design], reason_code: 'subject_model_mismatch' };
  if (EXCLUDED_DESIGNS[design]) return { reason: EXCLUDED_DESIGNS[design], reason_code: 'subject_excluded' };
  if (!d.protocol_id) return { reason: 'issuer_protocol_unresolved', reason_code: 'subject_excluded' };
  if (d.protocol_id === d.subject_id) return { reason: 'subject_ids_not_distinct', reason_code: 'subject_excluded' };
  if (d.supply_verifiable === false) return { reason: 'supply_unverifiable', reason_code: 'subject_excluded' };
  return null;
}

/**
 * Unlock schedule items: a dated tranche `{t, amount}` or a linear stream
 * `{start, end, amount}`. Anything else is malformed and is counted, never dropped.
 */
export function unlockTranches(schedule) {
  const items = [];
  let malformed = 0;
  for (const u of schedule || []) {
    const a = u?.amount;
    if (!fin(a) || a < 0) { malformed++; continue; }
    if (u.t != null && !Number.isNaN(ms(u.t))) items.push({ start: ms(u.t), end: ms(u.t), amount: a });
    else if (u.start != null && u.end != null && ms(u.end) > ms(u.start)) items.push({ start: ms(u.start), end: ms(u.end), amount: a });
    else malformed++;
  }
  return { items, malformed };
}
/** Amount unlocking in (from, to]: a tranche at its instant, a stream pro rata over its span. */
export function unlockedBetween(items, from, to) {
  let s = 0;
  for (const u of items) {
    if (u.start === u.end) { if (u.start > from && u.start <= to) s += u.amount; continue; }
    const lo = Math.max(u.start, from), hi = Math.min(u.end, to);
    if (hi > lo) s += u.amount * (hi - lo) / (u.end - u.start);
  }
  return s;
}

/**
 * Evaluate one protocol-token dossier into decide() dimensions (#178).
 * Returns { subject_id, protocol_subject_id, subject_state, reason?, dimensions, factors, confidence_level, notes, display }.
 */
export function evaluateProtocolToken(d, P, { as_of }) {
  const ids = { subject_id: d.subject_id, protocol_subject_id: d.protocol_id || null };
  const ex = exclusion(d);
  if (ex) return { ...ids, subject_state: 'excluded', ...ex, dimensions: [], factors: {}, notes: [] };
  const unset = unsetThresholds(P);
  if (unset.length) return { ...ids, subject_state: 'withheld', reason: 'class_model_not_ready', unset, dimensions: [], factors: {}, notes: [] };

  const notes = [];
  let lower = 0;
  const horizonEnd = ms(as_of) + P.horizon.days * DAY;
  const dims = [];
  const factors = {};
  const push = (key, state, severity, extra = {}) => {
    factors[key] = { state, ...extra };
    dims.push({ key, state: state === 'observed_none' ? 'assessed' : state, as_of: extra.as_of || as_of, severity: state === 'assessed' || state === 'observed_none' ? clamp(severity) : undefined,
      ...(state === 'conflicting' ? { conflict: true } : {}) });
  };

  // 1. Supply unlocks and mint authority. Circulating supply must agree across sources.
  const sup = d.supply || {};
  // S05-045: nothing learned after the evaluation cutoff is read.
  const cut = ms(as_of);
  const obs = listOf(sup.observations).filter((o) => dated(o) && fin(o.circulating) && o.circulating > 0 && ms(o.as_of) <= cut);
  const un = sup.unlocks;
  const tranches = un?.state === 'scheduled' ? unlockTranches(un.schedule) : { items: [], malformed: 0 };
  if (!obs.length || !un || !dated(un) || !['scheduled', 'none_verified'].includes(un.state) || !sup.mint || !dated(sup.mint)) {
    push('supply_unlocks', 'insufficient', null, { reason: !obs.length ? 'circulating_supply_missing' : !un || !un.state ? 'unlock_schedule_unavailable' : 'mint_authority_unknown' });
  } else if (ms(un.as_of) > cut || ms(sup.mint.as_of) > cut) {
    push('supply_unlocks', 'insufficient', null, { reason: 'unlock_schedule_after_cutoff', as_of: un.as_of });
  } else if (un.state === 'scheduled' && !(Array.isArray(un.schedule) && un.schedule.length)) {
    // "Scheduled" with no schedule is an unknown unlock, not a zero one.
    push('supply_unlocks', 'insufficient', null, { reason: 'unlock_schedule_missing', as_of: un.as_of });
  } else if (tranches.malformed) {
    push('supply_unlocks', 'insufficient', null, { reason: 'unlock_schedule_malformed', malformed_items: tranches.malformed });
  } else {
    const circ = obs.map((o) => o.circulating), lo = Math.min(...circ), hi = Math.max(...circ);
    if (new Set(obs.map((o) => o.source)).size > 1 && (hi - lo) / lo > P.supply.max_source_disagreement) {
      push('supply_unlocks', 'conflicting', null, { reason: 'circulating_supply_disagreement', route: '#111', spread: fin((hi - lo) / lo) ? (hi - lo) / lo : null });
    } else {
      if (new Set(obs.map((o) => o.source)).size < 2) { lower++; notes.push('single_supply_source'); }
      // Latest reading; a tie on the date resolves to the smallest circulating figure (most dilutive), then source (#621).
      const latest = obs.sort((a, b) => ms(b.as_of) - ms(a.as_of) || a.circulating - b.circulating || String(a.source).localeCompare(String(b.source)))[0];
      const circulating = latest.circulating;
      // Supply unlocked after the circulating observation but before the cutoff is in neither figure
      // unless counted here; a stream crossing the cutoff splits at it, pro rata.
      const since = unlockedBetween(tranches.items, ms(latest.as_of), cut);
      const inHorizon = unlockedBetween(tranches.items, cut, horizonEnd);
      const share = (since + inHorizon) / circulating;
      const mintSev = P.supply.mint_severity[sup.mint.authority] ?? 100;
      const state = un.state === 'none_verified' && sup.mint.authority === 'none' ? 'observed_none' : 'assessed';
      push('supply_unlocks', state, state === 'observed_none' ? P.supply.observed_none_severity : Math.max(share / P.supply.full_severity_unlock_share * 100, mintSev),
        { unlock_share_in_horizon: Math.round(inHorizon / circulating * 1e6) / 1e6, unlocked_since_supply_observation_share: Math.round(since / circulating * 1e6) / 1e6,
          supply_observed_at: latest.as_of, mint_authority: sup.mint.authority, as_of: un.as_of, source: un.source });
    }
  }

  // 2. Governance and upgrade controls (#110 facets via the #177 governanceFacets shape).
  const known = (f) => dated(f) && ms(f.as_of) <= cut;
  const c = d.controls;
  if (!c || !known(c) || !['assessed', 'not_applicable'].includes(c.state)) push('governance_controls', 'insufficient', null, { reason: 'controls_unknown_or_unsourced' });
  else if (c.state === 'not_applicable') push('governance_controls', 'observed_none', P.controls.immutable_severity, { reason: 'verified_immutable', as_of: c.as_of, source: c.source });
  // The governanceFacets output always states both; without them, who can upgrade and how fast is unknown.
  else if (!Array.isArray(c.eoa_controlled_facets) || c.eoa_controlled_facets.some((x) => !CONTROL_FACETS.includes(x)) || !nonNegative(c.min_change_delay_seconds)) {
    push('governance_controls', 'insufficient', null, { reason: !nonNegative(c.min_change_delay_seconds) ? 'change_delay_unknown' : 'control_holders_unknown', as_of: c.as_of, source: c.source });
  } else {
    const eoaUpgrade = c.eoa_controlled_facets.includes('upgrade');
    const sev = eoaUpgrade ? P.controls.eoa_upgrade_severity : c.min_change_delay_seconds < P.controls.timelock_min_seconds ? P.controls.below_timelock_severity : P.controls.timelocked_severity;
    push('governance_controls', 'assessed', sev, { eoa_upgrade: eoaUpgrade, min_change_delay_seconds: c.min_change_delay_seconds, as_of: c.as_of, source: c.source });
  }

  // 3. Treasury: undisclosed is missing, not zero.
  const t = d.treasury;
  if (!t || !known(t) || t.disclosed !== true || !fin(t.own_token_share)) push('treasury', 'insufficient', null, { reason: 'treasury_undisclosed' });
  else if (!isShare(t.own_token_share)) push('treasury', 'insufficient', null, { reason: 'own_token_share_invalid', as_of: t.as_of, source: t.source });
  else push('treasury', 'assessed', t.own_token_share * P.treasury.own_token_scale, { own_token_share: t.own_token_share, as_of: t.as_of, source: t.source });

  // 4. Exploit history: a reviewed, dated list. None recorded is dated, never "safe".
  const inc = d.incidents;
  if (!inc || !inc.source || !inc.reviewed_as_of || Number.isNaN(ms(inc.reviewed_as_of))) push('exploit_history', 'insufficient', null, { reason: 'incident_review_missing' });
  else if (ms(inc.reviewed_as_of) > cut) push('exploit_history', 'insufficient', null, { reason: 'incident_review_after_cutoff' });
  else if ((ms(as_of) - ms(inc.reviewed_as_of)) / DAY > P.incidents.review_max_age_days) push('exploit_history', 'stale', null, { reason: 'incident_review_stale', as_of: inc.reviewed_as_of });
  // An incident without a date or source is still a reported incident: it must not turn into "none recorded".
  else if (incompleteRecords(inc.items, (i) => hasDate(i.date) && i.source) !== 0) {
    push('exploit_history', 'insufficient', null, { reason: Array.isArray(inc.items) ? 'incident_record_incomplete' : 'incident_list_missing', as_of: inc.reviewed_as_of });
  } else {
    // An incident dated after the cutoff is not known yet; an identical record delivered twice is one incident.
    const seen = new Set();
    const recent = inc.items.filter((i) => ms(i.date) <= cut && (ms(as_of) - ms(i.date)) / DAY <= P.incidents.lookback_days)
      .filter((i) => { const k = stable(i); if (seen.has(k)) return false; seen.add(k); return true; });
    if (!recent.length) {
      push('exploit_history', 'observed_none', P.incidents.none_recorded_severity, { statement: `No incident recorded as of ${inc.reviewed_as_of.slice(0, 10)}.`, as_of, source: inc.source });
    } else {
      const unrem = recent.some((i) => i.remediated !== true);
      // S05-048: only an item marked confirmed is a confirmed incident. Unlabelled items still count
      // toward severity (conservatively) but are published as unconfirmed and lower confidence.
      const confirmed = recent.filter((i) => i.confirmed === true).length;
      if (confirmed < recent.length) { lower++; notes.push('incident_unconfirmed'); }
      push('exploit_history', 'assessed', unrem ? P.incidents.unremediated_severity : P.incidents.remediated_severity,
        { incidents_in_lookback: recent.length, confirmed_incidents: confirmed, unconfirmed_incidents: recent.length - confirmed, unremediated: unrem, as_of, source: inc.source });
    }
  }

  // 5. Realizable liquidity from the #177 ladder output. Capitalization is never read.
  const L = d.liquidity;
  if (!L || !known(L) || L.state !== 'assessed' || !Array.isArray(L.steps)) push('realizable_liquidity', 'insufficient', null, { reason: 'depth_not_measured' });
  else {
    const step = L.steps.find((s) => s?.notional === P.liquidity.reference_notional);
    if (!step) push('realizable_liquidity', 'insufficient', null, { reason: 'reference_size_not_on_ladder' });
    else if (!usableStep(step)) push('realizable_liquidity', 'insufficient', null, { reason: 'reference_step_unreadable', as_of: L.as_of, source: L.source });
    else {
      const costSev = step.state === 'insufficient_depth' ? 100 : step.best_cost_bps / P.liquidity.full_severity_bps * 100;
      const polSev = fin(L.protocol_owned_share) && L.protocol_owned_share > P.liquidity.pol_share_limit ? P.liquidity.pol_severity : 0;
      // An unknown protocol-owned share adds no severity, so it lowers confidence and is named, never read as zero.
      if (!fin(L.protocol_owned_share)) { lower++; notes.push('protocol_owned_share_unknown'); }
      if ((L.venue_coverage || 0) < P.liquidity.high_min_venues) { lower++; notes.push('few_venues'); }
      push('realizable_liquidity', 'assessed', Math.max(costSev, polSev), { reference_notional: step.notional, reference_state: step.state, as_of: L.as_of, source: L.source });
    }
  }

  const levels = ['Low confidence', 'Medium confidence', 'High confidence'];
  return {
    ...ids, subject_state: 'assessable', dimensions: dims, factors, notes, confidence_level: levels[Math.max(0, 2 - lower)],
    display: { market_cap_usd: fin(d.market_cap_usd) ? d.market_cap_usd : null },
  };
}

/** decide() input for an assessable subject; null otherwise. */
export function toDecideInput(ev, { as_of, gate_passed, model_state, coverage, sources, history_days }) {
  if (ev.subject_state !== 'assessable') return null;
  return {
    now: as_of, subject: { type: 'asset', class: 'protocol_token', excluded_by: null },
    model: { subject_types: ['asset'], classes: ['protocol_token'], gate_passed, state: model_state },
    override: null, coverage, sources, history_days, dimensions: ev.dimensions,
  };
}
