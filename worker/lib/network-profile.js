/**
 * Network risk profile (#514): research draft, pure functions only.
 *
 * Card: docs/models/cards/research/network-profile.md (network-profile-risk@0.1.0-draft).
 *
 *  - A network profile is a set of dated, sourced dimension facts. It is never a
 *    score, band or rank: this module has no function that produces one, and the
 *    overall rating abstains with `class_model_not_ready` (every threshold is null).
 *  - One reporting frame (five dimensions); the factors inside it are mechanism-specific.
 *    APPLICABILITY says which factor applies to proof-of-work, proof-of-stake and
 *    networks that settle to another network; a factor that does not apply is
 *    `not_applicable` with a reason, never a favourable value.
 *  - A missing factor is `insufficient` with a null value. Dated facts that disagree
 *    (for example two challenge-window lengths) are `conflicting`, never averaged or
 *    resolved toward the shorter or longer one.
 *  - Inheritance: a network that settles to a parent inherits the parent's settlement
 *    state. The child's settlement dimension is never better than the parent's; a
 *    parent that is withheld or missing makes it `insufficient`. A deployment's
 *    `operational_dependencies` reads its network and every ancestor, weakest wins,
 *    with cycle and depth protection.
 *  - `network` is not a subject type here: adding one is a #156 subject-contract change
 *    that lands through #200 (worker/lib/subject.js is untouched).
 */

export const NETWORK_PROFILE_VERSION = 'network-profile-risk@0.1.0-draft';
export const NETWORK_MECHANISMS = Object.freeze(['pow', 'pos', 'settles_to_parent']);
export const FRAME = Object.freeze(['consensus_security', 'decentralisation_control', 'settlement_finality', 'operational_resilience', 'economic_sustainability']);
export const SETTLEMENT_DIMENSION = 'settlement_finality';
export const FACTOR_STATES = Object.freeze(['assessed', 'not_applicable', 'insufficient', 'stale', 'conflicting', 'later_first_party']);
export const PROFILE_STATES = Object.freeze(['dimensions_only', 'withheld']);
/** Weakest last. A dimension takes the weakest state of its applicable factors; not_applicable is skipped. */
export const STATE_WEAKNESS = Object.freeze(['assessed', 'later_first_party', 'stale', 'conflicting', 'insufficient']);
export const MAX_SETTLEMENT_DEPTH = 4;

const ALL = NETWORK_MECHANISMS;
const BASE = ['pow', 'pos'];
const SETTLES = ['settles_to_parent'];
const f = (key, dimension, applies, question, unit, availability) => Object.freeze({ key, dimension, applies: Object.freeze(applies), question, unit, availability });

/** Factor registry. Availability: M2-external (public external sources) or later-first-party (needs our own observation). */
export const FACTORS = Object.freeze([
  f('hash_attack_cost', 'consensus_security', ['pow'], 'What would it cost to command a majority of hash power for an hour?', 'currency per hour, with the price source', 'M2-external'),
  f('stake_at_risk', 'consensus_security', ['pos'], 'How much stake would an attacker need, and how much of it is slashable?', 'native units and share of stake', 'M2-external'),
  f('inherited_consensus', 'consensus_security', SETTLES, 'Which parent network settles this network, and what is that parent\'s consensus state?', 'parent network id', 'M2-external'),
  f('block_producer_concentration', 'decentralisation_control', BASE, 'What share do the largest operators or pools control (#513 entity level)?', 'share (fraction) with level and unattributed share', 'M2-external'),
  f('client_concentration', 'decentralisation_control', BASE, 'What share runs the largest client implementation?', 'share (fraction)', 'M2-external'),
  f('sequencer_operators', 'decentralisation_control', SETTLES, 'Who orders transactions, and how many independent operators can?', 'count of operators, with identities', 'M2-external'),
  f('upgrade_control', 'decentralisation_control', ALL, 'Who can change the protocol or its contracts, and with what delay?', 'holder type and delay in seconds', 'M2-external'),
  f('finality', 'settlement_finality', BASE, 'Is finality probabilistic or deterministic, and how long does it take?', 'type and seconds', 'M2-external'),
  f('proof_system', 'settlement_finality', SETTLES, 'Which proof system secures state updates (fraud, validity, none) and how mature is it?', 'proof type and deployment stage', 'M2-external'),
  f('challenge_window', 'settlement_finality', SETTLES, 'How long is the challenge or proof window before a withdrawal settles on the parent?', 'seconds', 'M2-external'),
  f('data_availability', 'settlement_finality', SETTLES, 'Where is transaction data published (parent, committee, other)?', 'location class', 'M2-external'),
  f('forced_exit', 'settlement_finality', SETTLES, 'Can a user force inclusion and exit without the operator, and after what delay?', 'yes/no and seconds', 'M2-external'),
  f('parent_settlement', 'settlement_finality', SETTLES, 'What is the settlement state of the parent this network settles to?', 'inherited dimension state', 'M2-external'),
  f('recorded_halts', 'operational_resilience', ALL, 'How many hours of halt or degraded block production were recorded in the window?', 'hours in window', 'later-first-party'),
  f('security_budget', 'economic_sustainability', BASE, 'What does the network pay for security (issuance plus fees) per period?', 'native units per day', 'M2-external'),
  f('operator_economics', 'economic_sustainability', SETTLES, 'Do fees cover the cost of posting data and proofs to the parent?', 'ratio over window', 'M2-external'),
]);

/** mechanism → factor key → 'applies' | 'not_applicable'. */
export const APPLICABILITY = Object.freeze(Object.fromEntries(NETWORK_MECHANISMS.map((m) => [m,
  Object.freeze(Object.fromEntries(FACTORS.map((x) => [x.key, x.applies.includes(m) ? 'applies' : 'not_applicable'])))])));

/** Draft parameters: every threshold null until baseline measurement (#118) and the #186 gate. */
export const DRAFT_PARAMS = Object.freeze({
  version: NETWORK_PROFILE_VERSION,
  staleness: Object.freeze({ max_age_days: null }),
  sequencer: Object.freeze({ min_operators: null }),
  settlement: Object.freeze({ min_challenge_window_seconds: null, min_forced_exit_delay_seconds: null }),
  upgrade: Object.freeze({ min_delay_seconds: null }),
  halts: Object.freeze({ max_halt_hours: null }),
});

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
const fin = (x) => typeof x === 'number' && Number.isFinite(x);
const ms = (t) => (typeof t === 'string' && t ? Date.parse(t) : NaN);
const DAY = 86400e3;
const canon = (v) => JSON.stringify(isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v);

/** Paths of thresholds left unset. */
export function unsetThresholds(P = DRAFT_PARAMS) {
  const out = [];
  for (const [g, o] of Object.entries(DRAFT_PARAMS)) if (isObj(o)) for (const k of Object.keys(o)) if (!fin(P?.[g]?.[k])) out.push(`${g}.${k}`);
  return out;
}

/** The overall rating of a network: always withheld in this version. */
export function overallRating(P = DRAFT_PARAMS) {
  const unset = unsetThresholds(P);
  return { state: 'withheld', reason_code: 'class_model_not_ready', unset_thresholds: unset, version: NETWORK_PROFILE_VERSION };
}

/**
 * One factor from dated, sourced observations [{ value, source, as_of }].
 * Undated or unsourced observations are not used. No usable observation → insufficient.
 * More than one distinct value at the latest as_of of each source → conflicting.
 */
export function resolveFact(observations, { as_of = null, max_age_days = null, later_first_party = false } = {}) {
  const usable = (observations || []).filter((o) => o && o.source && !Number.isNaN(ms(o.as_of)) && o.value !== undefined && o.value !== null
    && (as_of === null || ms(o.as_of) <= ms(as_of)));
  if (!usable.length) return { state: 'insufficient', value: null, reason: 'no_dated_sourced_observation' };
  // Each source's latest observation counts once.
  const latest = new Map();
  for (const o of usable) { const cur = latest.get(o.source); if (!cur || ms(o.as_of) > ms(cur.as_of)) latest.set(o.source, o); }
  const obs = [...latest.values()].sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0));
  const values = [...new Set(obs.map((o) => canon(o.value)))].sort();
  const sources = obs.map((o) => ({ source: o.source, as_of: o.as_of, value: o.value }));
  const oldest = obs.map((o) => o.as_of).sort((a, b) => ms(a) - ms(b))[0];
  if (values.length > 1) return { state: 'conflicting', value: null, reason: 'sources_disagree', sources };
  if (fin(max_age_days) && as_of !== null && (ms(as_of) - ms(oldest)) / DAY > max_age_days) return { state: 'stale', value: obs[0].value, as_of: oldest, sources };
  return { state: later_first_party ? 'later_first_party' : 'assessed', value: obs[0].value, as_of: oldest, sources };
}

/** Single-sequencer flag: true for exactly one operator, false for two or more, null (insufficient) when unknown. */
export function singleSequencerFlag(fact) {
  if (!fact || !['assessed', 'later_first_party', 'stale'].includes(fact.state)) return { flag: null, state: fact?.state ?? 'insufficient' };
  const ops = fact.value?.operators;
  if (!Array.isArray(ops) || !ops.length) return { flag: null, state: 'insufficient' };
  return { flag: new Set(ops).size === 1, operators: new Set(ops).size, state: fact.state };
}

const weakest = (states) => states.reduce((w, s) => (STATE_WEAKNESS.indexOf(s) > STATE_WEAKNESS.indexOf(w) ? s : w), 'assessed');

/**
 * Profile of one network: per-factor facts and per-dimension states. No score.
 * network: { id, mechanism, parent?, withheld?, facts: { factor_key: [observations] } }
 */
export function evaluateNetworkProfile(network, { as_of = null, params = DRAFT_PARAMS } = {}) {
  if (!network?.id) return { state: 'withheld', reason: 'identity_unresolved', network_id: null };
  if (!NETWORK_MECHANISMS.includes(network.mechanism)) return { state: 'withheld', reason: 'mechanism_unclassified', network_id: network.id };
  if (network.mechanism === 'settles_to_parent' && !network.parent) return { state: 'withheld', reason: 'parent_not_stated', network_id: network.id };
  if (network.withheld) return { state: 'withheld', reason: network.withheld_reason || 'withheld', network_id: network.id };
  const factors = {};
  for (const x of FACTORS) {
    if (APPLICABILITY[network.mechanism][x.key] === 'not_applicable') { factors[x.key] = { state: 'not_applicable', reason: `not_applicable_to_${network.mechanism}`, value: null }; continue; }
    if (x.key === 'parent_settlement') continue; // filled by inheritSettlement
    factors[x.key] = resolveFact(network.facts?.[x.key], { as_of, max_age_days: params?.staleness?.max_age_days ?? null, later_first_party: x.availability === 'later-first-party' });
  }
  const dimensions = {};
  for (const d of FRAME) {
    const st = FACTORS.filter((x) => x.dimension === d && factors[x.key] && factors[x.key].state !== 'not_applicable').map((x) => factors[x.key].state);
    dimensions[d] = st.length ? weakest(st) : 'not_applicable';
  }
  const flags = network.mechanism === 'settles_to_parent' ? { single_sequencer: singleSequencerFlag(factors.sequencer_operators).flag } : {};
  return { state: 'dimensions_only', network_id: network.id, mechanism: network.mechanism, parent: network.parent ?? null, factors, dimensions, flags, overall: overallRating(params) };
}

/**
 * Inheritance: a child that settles to a parent takes the weaker of its own settlement
 * state and the parent's. Parent withheld or missing → child settlement `insufficient`.
 */
export function inheritSettlement(child, parent) {
  if (!child || child.state !== 'dimensions_only') return child;
  if (child.mechanism !== 'settles_to_parent') return child;
  let inherited;
  if (!parent || parent.state !== 'dimensions_only') inherited = { state: 'insufficient', value: null, reason: parent ? 'parent_profile_withheld' : 'parent_profile_missing', parent: child.parent };
  else if (parent.network_id !== child.parent) inherited = { state: 'insufficient', value: null, reason: 'parent_mismatch', parent: child.parent };
  else inherited = { state: parent.dimensions[SETTLEMENT_DIMENSION] === 'not_applicable' ? 'insufficient' : parent.dimensions[SETTLEMENT_DIMENSION], value: parent.network_id, parent: child.parent };
  const factors = { ...child.factors, parent_settlement: inherited };
  const own = FACTORS.filter((x) => x.dimension === SETTLEMENT_DIMENSION && factors[x.key] && factors[x.key].state !== 'not_applicable').map((x) => factors[x.key].state);
  return { ...child, factors, dimensions: { ...child.dimensions, [SETTLEMENT_DIMENSION]: weakest(own) } };
}

/**
 * A deployment's operational_dependencies reading of its network chain (network, its parent,
 * the parent's parent ...). Weakest settlement state wins; any withheld or missing link,
 * a cycle, or a chain deeper than MAX_SETTLEMENT_DEPTH → insufficient.
 * profiles: { network_id: profile from evaluateNetworkProfile }
 */
export function networkDependency(network_id, profiles, { max_depth = MAX_SETTLEMENT_DEPTH } = {}) {
  const chain = [], seen = new Set();
  let id = network_id, child = null;
  const states = [];
  while (id) {
    if (seen.has(id)) return { state: 'insufficient', reason: 'settlement_cycle', chain: [...chain, id] };
    if (chain.length >= max_depth) return { state: 'insufficient', reason: 'settlement_depth_exceeded', chain };
    seen.add(id); chain.push(id);
    const p = profiles?.[id];
    if (!p || p.state !== 'dimensions_only') return { state: 'insufficient', reason: child ? 'parent_profile_withheld' : 'network_profile_withheld', at: id, chain };
    const resolved = p.mechanism === 'settles_to_parent' ? inheritSettlement(p, profiles?.[p.parent]) : p;
    states.push(resolved.dimensions[SETTLEMENT_DIMENSION]);
    child = p; id = p.mechanism === 'settles_to_parent' ? p.parent : null;
  }
  const s = weakest(states.map((x) => (x === 'not_applicable' ? 'insufficient' : x)));
  return { state: s, chain, settlement_states: states,
    single_sequencer: chain.some((n) => profiles[n]?.flags?.single_sequencer === true) };
}
