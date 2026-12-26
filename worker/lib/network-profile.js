/**
 * Network risk profiles (#514). Two pure modules share this file after #704
 * merged with main.
 *
 * The first block is the research draft (`network-profile-risk@0.1.0-draft`):
 * five dimensions, mechanism applicability, and inheritance. Its factor list
 * is `DRAFT_FACTORS` (the subject profile below also exports `FACTORS`).
 *
 * The second block is the subject profile (`network-profile@0.1.0-draft`)
 * used by the applicability matrix and test/class-network.mjs. It exports
 * `FACTORS`, `FACTOR_STATES` and `PROFILE_STATES`.
 */

import { isStatedValue } from './stated-value.js';

// Every quantity in these profiles is a share, a count, a time or an amount paid: none can be below zero.
const usableValue = (v) => isStatedValue(v, { negative: false });

const draft = (() => {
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

const NETWORK_PROFILE_VERSION = 'network-profile-risk@0.1.0-draft';
const NETWORK_MECHANISMS = Object.freeze(['pow', 'pos', 'settles_to_parent']);
const FRAME = Object.freeze(['consensus_security', 'decentralisation_control', 'settlement_finality', 'operational_resilience', 'economic_sustainability']);
const SETTLEMENT_DIMENSION = 'settlement_finality';
const FACTOR_STATES = Object.freeze(['assessed', 'not_applicable', 'insufficient', 'stale', 'conflicting', 'later_first_party']);
const PROFILE_STATES = Object.freeze(['dimensions_only', 'withheld']);
/** Weakest last. A dimension takes the weakest state of its applicable factors; not_applicable is skipped. */
const STATE_WEAKNESS = Object.freeze(['assessed', 'later_first_party', 'stale', 'conflicting', 'insufficient']);
const MAX_SETTLEMENT_DEPTH = 4;

const ALL = NETWORK_MECHANISMS;
const BASE = ['pow', 'pos'];
const SETTLES = ['settles_to_parent'];
const f = (key, dimension, applies, question, unit, availability) => Object.freeze({ key, dimension, applies: Object.freeze(applies), question, unit, availability });

/** Factor registry. Availability: M2-external (public external sources) or later-first-party (needs our own observation). */
const FACTORS = Object.freeze([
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
const APPLICABILITY = Object.freeze(Object.fromEntries(NETWORK_MECHANISMS.map((m) => [m,
  Object.freeze(Object.fromEntries(FACTORS.map((x) => [x.key, x.applies.includes(m) ? 'applies' : 'not_applicable'])))])));

/** Draft parameters: every threshold null until baseline measurement (#118) and the #186 gate. */
const DRAFT_PARAMS = Object.freeze({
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
/** Key-order-free JSON at every depth: a difference inside a nested value is a difference. */
const canon = (v) => JSON.stringify(v, (_, x) => (isObj(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
/**
 * Each source's observations at its own latest time. A source that gives two
 * values for that time keeps both, so arrival order never picks one.
 */
function latestPerSource(observations) {
  const at = new Map();
  for (const o of observations) at.set(o.source, Math.max(at.get(o.source) ?? -Infinity, ms(o.as_of)));
  const kept = new Map();
  // Repeats of one value keep the first-party copy, then the smaller date spelling.
  const preference = (o) => `${o.first_party ? 0 : 1}${o.as_of}`;
  for (const o of [...observations].sort((a, b) => (preference(a) < preference(b) ? -1 : preference(a) > preference(b) ? 1 : 0))) {
    const k = `${canon(o.source)}|${canon(o.value)}`;
    if (ms(o.as_of) === at.get(o.source) && !kept.has(k)) kept.set(k, o);
  }
  return [...kept.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, o]) => o);
}

/** Paths of thresholds left unset. */
function unsetThresholds(P = DRAFT_PARAMS) {
  const out = [];
  for (const [g, o] of Object.entries(DRAFT_PARAMS)) if (isObj(o)) for (const k of Object.keys(o)) if (!fin(P?.[g]?.[k])) out.push(`${g}.${k}`);
  return out;
}

/** The overall rating of a network: always withheld in this version. */
function overallRating(P = DRAFT_PARAMS) {
  const unset = unsetThresholds(P);
  return { state: 'withheld', reason_code: 'class_model_not_ready', unset_thresholds: unset, version: NETWORK_PROFILE_VERSION };
}

/**
 * One factor from dated, sourced observations [{ value, source, as_of }].
 * Undated or unsourced observations are not used. No usable observation → insufficient.
 * More than one distinct value at the latest as_of of each source → conflicting.
 */
function resolveFact(observations, { as_of = null, max_age_days = null, later_first_party = false } = {}) {
  const usable = (observations || []).filter((o) => o && o.source && !Number.isNaN(ms(o.as_of)) && usableValue(o.value)
    && (as_of === null || ms(o.as_of) <= ms(as_of)));
  if (!usable.length) return { state: 'insufficient', value: null, reason: 'no_dated_sourced_observation' };
  const obs = latestPerSource(usable);
  const values = [...new Set(obs.map((o) => canon(o.value)))].sort();
  const sources = obs.map((o) => ({ source: o.source, as_of: o.as_of, value: o.value }));
  const oldest = obs.map((o) => o.as_of).sort((a, b) => ms(a) - ms(b))[0];
  if (values.length > 1) return { state: 'conflicting', value: null, reason: new Set(obs.map((o) => o.source)).size > 1 ? 'sources_disagree' : 'source_disagrees_with_itself', sources };
  if (fin(max_age_days) && as_of !== null && (ms(as_of) - ms(oldest)) / DAY > max_age_days) return { state: 'stale', value: obs[0].value, as_of: oldest, sources };
  return { state: later_first_party ? 'later_first_party' : 'assessed', value: obs[0].value, as_of: oldest, sources };
}

/** Single-sequencer flag: true for exactly one operator, false for two or more, null (insufficient) when unknown. */
function singleSequencerFlag(fact) {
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
function evaluateNetworkProfile(network, { as_of = null, params = DRAFT_PARAMS } = {}) {
  if (!network?.id) return { state: 'withheld', reason: 'identity_unresolved', network_id: null };
  if (!NETWORK_MECHANISMS.includes(network.mechanism)) return { state: 'withheld', reason: 'mechanism_unclassified', network_id: network.id };
  if (network.mechanism === 'settles_to_parent' && !network.parent) return { state: 'withheld', reason: 'parent_not_stated', network_id: network.id };
  if (network.withheld) return { state: 'withheld', reason: network.withheld_reason || 'withheld', network_id: network.id };
  const factors = {};
  for (const x of FACTORS) {
    if (APPLICABILITY[network.mechanism][x.key] === 'not_applicable') { factors[x.key] = { state: 'not_applicable', reason: `not_applicable_to_${network.mechanism}`, value: null }; continue; }
    // Filled by inheritSettlement. Until the parent has been read, its state is unknown.
    if (x.key === 'parent_settlement') { factors[x.key] = { state: 'insufficient', value: null, reason: 'parent_not_read', parent: network.parent }; continue; }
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
function inheritSettlement(child, parent) {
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
function networkDependency(network_id, profiles, { max_depth = MAX_SETTLEMENT_DEPTH } = {}) {
  const chain = [], seen = new Set();
  let id = network_id, child = null;
  const states = [];
  while (id) {
    if (seen.has(id)) return { state: 'insufficient', reason: 'settlement_cycle', chain: [...chain, id] };
    if (chain.length >= max_depth) return { state: 'insufficient', reason: 'settlement_depth_exceeded', chain };
    seen.add(id); chain.push(id);
    const p = profiles?.[id];
    if (p?.network_id && p.network_id !== id) return { state: 'insufficient', reason: 'profile_for_other_network', at: id, chain };
    if (!p || p.state !== 'dimensions_only') return { state: 'insufficient', reason: child ? 'parent_profile_withheld' : 'network_profile_withheld', at: id, chain };
    const resolved = p.mechanism === 'settles_to_parent' ? inheritSettlement(p, profiles?.[p.parent]) : p;
    states.push(resolved.dimensions[SETTLEMENT_DIMENSION]);
    child = p; id = p.mechanism === 'settles_to_parent' ? p.parent : null;
  }
  const s = weakest(states.map((x) => (x === 'not_applicable' ? 'insufficient' : x)));
  // One known single sequencer decides it. Otherwise a link whose operators are unknown leaves it unknown, never false.
  const flags = chain.map((n) => profiles[n]?.flags?.single_sequencer);
  return { state: s, chain, settlement_states: states, single_sequencer: flags.includes(true) ? true : flags.includes(null) ? null : false };
}

return { NETWORK_PROFILE_VERSION, NETWORK_MECHANISMS, FRAME, SETTLEMENT_DIMENSION, FACTOR_STATES, PROFILE_STATES, STATE_WEAKNESS, MAX_SETTLEMENT_DEPTH, FACTORS, APPLICABILITY, DRAFT_PARAMS, unsetThresholds, overallRating, resolveFact, singleSequencerFlag, evaluateNetworkProfile, inheritSettlement, networkDependency, canon, latestPerSource };
})();

export const NETWORK_PROFILE_VERSION = draft.NETWORK_PROFILE_VERSION;
export const NETWORK_MECHANISMS = draft.NETWORK_MECHANISMS;
export const FRAME = draft.FRAME;
export const SETTLEMENT_DIMENSION = draft.SETTLEMENT_DIMENSION;
export const STATE_WEAKNESS = draft.STATE_WEAKNESS;
export const MAX_SETTLEMENT_DEPTH = draft.MAX_SETTLEMENT_DEPTH;
export const DRAFT_FACTORS = draft.FACTORS;
export const APPLICABILITY = draft.APPLICABILITY;
export const DRAFT_PARAMS = draft.DRAFT_PARAMS;
export const unsetThresholds = draft.unsetThresholds;
export const overallRating = draft.overallRating;
export const resolveFact = draft.resolveFact;
export const singleSequencerFlag = draft.singleSequencerFlag;
export const evaluateNetworkProfile = draft.evaluateNetworkProfile;
export const inheritSettlement = draft.inheritSettlement;
export const networkDependency = draft.networkDependency;

/* Network risk profile (#514): a network as a subject for evidence and
 * dependency purposes. Research slice; pure, no I/O.
 *
 * A profile is a set of dated, sourced dimension facts in one reporting frame
 * (five dimensions), with mechanism-specific factors chosen by an
 * applicability matrix. It carries NO overall score, band or rank, and no
 * severity: nothing here may be read as a rating of a network (#186 gate).
 *
 * Rules held here (fixture-proven in test/class-network.mjs):
 *  - A factor is assessed only from an observation with a source and an as-of
 *    at or before the evaluation time. Observations after as_of are invisible.
 *  - A missing factor is `insufficient`; it never defaults to a favourable or
 *    middle value. An inapplicable factor is `not_applicable` with its reason.
 *  - Two sources disagreeing on one factor make it `conflicting`, whatever
 *    order they arrive in; identical redeliveries collapse.
 *  - A factor older than its age budget is `stale`. A `later-first-party`
 *    factor observed from external data is `later_first_party` (lower
 *    confidence), never `assessed`.
 *  - Inheritance: a deployment's `operational_dependencies` reads its network
 *    and, for a network that settles elsewhere, every ancestor; the result is
 *    the weakest state along the chain (the #191 weakest-dependency rule).
 *    A withheld or missing ancestor makes the dimension `insufficient`.
 *    Traversal is bounded and a cycle is `unresolved_loop` (as in #191).
 */

export const PROFILE_VERSION = 'network-profile@0.1.0-draft';
export const DIMENSIONS = Object.freeze(['consensus_security', 'decentralisation_control', 'settlement_finality', 'operational_resilience', 'economic_sustainability']);
export const MECHANISMS = Object.freeze(['pow', 'pos', 'settles_elsewhere']);
export const FACTOR_STATES = Object.freeze(['assessed', 'not_applicable', 'insufficient', 'stale', 'conflicting', 'later_first_party']);
export const PROFILE_STATES = Object.freeze(['dimensions_only', 'withheld']);
// Order used for the weakest state (most severe evidence problem first).
const WEAKNESS = ['conflicting', 'insufficient', 'stale', 'later_first_party', 'assessed'];

const NA = (reason) => ({ applies: false, reason });
const ALL = { applies: true };

/**
 * Factors: question, unit, required observations, sources (with licence class),
 * availability tag, failure modes, and applicability per mechanism.
 */
export const FACTORS = Object.freeze([
  { key: 'consensus_mechanism', dimension: 'consensus_security', question: 'How does the network agree on the next block?', unit: 'enum: pow | pos | settles_elsewhere', values: ['pow', 'pos', 'settles_elsewhere'], required: 1,
    sources: [{ name: 'protocol documentation', licence_class: 'public_documentation' }], availability: 'M2-external',
    failure_modes: ['undocumented hybrid mechanism → unclassified'], applies: { pow: ALL, pos: ALL, settles_elsewhere: ALL } },
  { key: 'stake_or_hash_participation', dimension: 'consensus_security', question: 'How much stake or hashrate secures consensus, and how much of it participates?', unit: 'share of total stake participating, or network hashrate (H/s)', required: 1,
    sources: [{ name: 'public RPC / explorer', licence_class: 'public_api_terms_unreviewed' }, { name: 'own node', licence_class: 'first_party' }], availability: 'M2-external',
    failure_modes: ['explorer estimate without method', 'participation sampled outside the window'], applies: { pow: ALL, pos: ALL, settles_elsewhere: NA('security comes from the parent network and the proof system') } },
  { key: 'proof_system', dimension: 'consensus_security', question: 'Which proof makes the parent network reject an invalid state: fraud proofs, validity proofs, or none?', unit: 'enum: fraud | validity | none', values: ['fraud', 'validity', 'none'], required: 1,
    sources: [{ name: 'protocol documentation', licence_class: 'public_documentation' }, { name: 'independent rollup research dataset', licence_class: 'third_party_dataset_unreviewed' }], availability: 'M2-external',
    failure_modes: ['proof system documented but not live', 'permissioned provers only'], applies: { pow: NA('no parent network'), pos: NA('no parent network'), settles_elsewhere: ALL } },
  { key: 'proof_system_maturity', dimension: 'consensus_security', question: 'Is the proof system live, and can anyone submit a proof or challenge?', unit: 'enum: not_live | permissioned | permissionless', values: ['not_live', 'permissioned', 'permissionless'], required: 1,
    sources: [{ name: 'protocol documentation', licence_class: 'public_documentation' }, { name: 'parent-chain contract reads', licence_class: 'public_api_terms_unreviewed' }], availability: 'M2-external',
    failure_modes: ['allow-list hidden in contract'], applies: { pow: NA('no parent network'), pos: NA('no parent network'), settles_elsewhere: ALL } },
  { key: 'producer_concentration', dimension: 'decentralisation_control', question: 'What share of block production do the largest producers (pools, operators, sequencers) hold?', unit: 'share held by the top 1, 3 and 5 producers', required: 1,
    sources: [{ name: 'pool or validator distribution dataset', licence_class: 'third_party_dataset_unreviewed' }, { name: 'own node', licence_class: 'first_party' }], availability: 'M2-external',
    failure_modes: ['pool or identity is not common ownership (#513 attribution)'], applies: { pow: ALL, pos: ALL, settles_elsewhere: ALL } },
  { key: 'client_diversity', dimension: 'decentralisation_control', question: 'How much of the network runs on each client implementation?', unit: 'share per client implementation', required: 0,
    sources: [{ name: 'client-diversity dataset', licence_class: 'third_party_dataset_unreviewed' }], availability: 'later-first-party',
    failure_modes: ['crawler sample misses private nodes', 'self-reported client IDs'], applies: { pow: ALL, pos: ALL, settles_elsewhere: ALL } },
  { key: 'upgrade_control', dimension: 'decentralisation_control', question: 'Who can upgrade the system, and with what delay?', unit: 'holder type (eoa | multisig | governance | timelock) and delay in seconds', required: 1,
    sources: [{ name: 'parent-chain contract reads', licence_class: 'public_api_terms_unreviewed' }, { name: 'protocol documentation', licence_class: 'public_documentation' }], availability: 'M2-external',
    failure_modes: ['emergency council can bypass the delay', 'sources disagree on the delay'], applies: { pow: NA('upgrades are coordinated client releases; recorded under client_diversity'), pos: NA('upgrades are coordinated client releases; recorded under client_diversity'), settles_elsewhere: ALL } },
  { key: 'transaction_ordering', dimension: 'decentralisation_control', question: 'Who orders transactions?', unit: 'operator count and selection rule', required: 1,
    sources: [{ name: 'protocol documentation', licence_class: 'public_documentation' }], availability: 'M2-external',
    failure_modes: ['single operator presented as decentralised'], applies: { pow: NA('ordering is block production; see producer_concentration'), pos: NA('ordering is block production; see producer_concentration'), settles_elsewhere: ALL } },
  { key: 'finality', dimension: 'settlement_finality', question: 'What kind of finality does the network give, and how long does it typically take?', unit: 'type (probabilistic | deterministic) and seconds to finality', required: 1,
    sources: [{ name: 'protocol documentation', licence_class: 'public_documentation' }, { name: 'own node', licence_class: 'first_party' }], availability: 'M2-external',
    failure_modes: ['confirmation policy mistaken for protocol finality'], applies: { pow: ALL, pos: ALL, settles_elsewhere: ALL } },
  { key: 'reorg_history', dimension: 'settlement_finality', question: 'Have deep reorganisations or finality failures been recorded in the window?', unit: 'count and maximum depth over the stated window', required: 0,
    sources: [{ name: 'official post-mortems', licence_class: 'public_documentation' }, { name: 'own node', licence_class: 'first_party' }], availability: 'later-first-party',
    failure_modes: ['absence of a report read as absence of an event'], applies: { pow: ALL, pos: ALL, settles_elsewhere: ALL } },
  { key: 'challenge_window', dimension: 'settlement_finality', question: 'How long is the challenge or proof window before a state is final on the parent?', unit: 'seconds', required: 1,
    sources: [{ name: 'parent-chain contract reads', licence_class: 'public_api_terms_unreviewed' }], availability: 'M2-external',
    failure_modes: ['window changeable by an upgrade key'], applies: { pow: NA('no parent network'), pos: NA('no parent network'), settles_elsewhere: ALL } },
  { key: 'data_availability', dimension: 'settlement_finality', question: 'Where is transaction data published?', unit: 'enum: parent_chain | external_committee | none', values: ['parent_chain', 'external_committee', 'none'], required: 1,
    sources: [{ name: 'protocol documentation', licence_class: 'public_documentation' }], availability: 'M2-external',
    failure_modes: ['fallback to off-chain data without notice'], applies: { pow: NA('data is the chain itself'), pos: NA('data is the chain itself'), settles_elsewhere: ALL } },
  { key: 'forced_exit', dimension: 'settlement_finality', question: 'Can users force inclusion and exit without the operator, and after what delay?', unit: 'boolean and delay in seconds', required: 1,
    sources: [{ name: 'parent-chain contract reads', licence_class: 'public_api_terms_unreviewed' }, { name: 'protocol documentation', licence_class: 'public_documentation' }], availability: 'M2-external',
    failure_modes: ['mechanism exists but is disabled'], applies: { pow: NA('no operator between user and chain'), pos: NA('no operator between user and chain'), settles_elsewhere: ALL } },
  { key: 'recorded_halts', dimension: 'operational_resilience', question: 'Has the network halted or degraded in the window, and for how long?', unit: 'count and total duration (seconds) over the stated window', required: 1,
    sources: [{ name: 'official status history and post-mortems', licence_class: 'public_documentation' }, { name: 'own node', licence_class: 'first_party' }], availability: 'M2-external',
    failure_modes: ['our own observation gap read as a halt (kept separate, as in #187)'], applies: { pow: ALL, pos: ALL, settles_elsewhere: ALL } },
  { key: 'security_budget', dimension: 'economic_sustainability', question: 'What pays for security (issuance, fees), and how large is it relative to value secured?', unit: 'issuance and fee revenue per day in the native unit', required: 0,
    sources: [{ name: 'public RPC / explorer', licence_class: 'public_api_terms_unreviewed' }], availability: 'later-first-party',
    failure_modes: ['fee data from one source only'], applies: { pow: ALL, pos: ALL, settles_elsewhere: NA('security is paid for by the parent network') } },
  { key: 'operator_economics', dimension: 'economic_sustainability', question: 'Does the operator\'s revenue cover the cost of publishing to the parent?', unit: 'fee revenue and parent data cost per day', required: 0,
    sources: [{ name: 'parent-chain contract reads', licence_class: 'public_api_terms_unreviewed' }], availability: 'later-first-party',
    failure_modes: ['subsidised operator not disclosed'], applies: { pow: NA('no operator'), pos: NA('no operator'), settles_elsewhere: ALL } },
]);

/** The applicability matrix: dimension × factor × mechanism. */
export function applicabilityMatrix() {
  return FACTORS.map((f) => ({ key: f.key, dimension: f.dimension, ...Object.fromEntries(MECHANISMS.map((m) => [m, f.applies[m].applies ? 'applies' : `not_applicable: ${f.applies[m].reason}`])) }));
}

/**
 * The supported networks (worker/lib/chains.js) classified by mechanism from
 * their documentation. Documentation URLs are recorded; they are dated when the
 * first observation is taken, and none is re-fetched here.
 */
export const NETWORK_CLASSIFICATION = Object.freeze([
  { chain: 'ethereum', mechanism: 'pos', parent: null, doc: 'https://ethereum.org/developers/docs/consensus-mechanisms/pos/' },
  { chain: 'bnb', mechanism: 'pos', parent: null, doc: 'https://docs.bnbchain.org/bnb-smart-chain/overview/', note: 'proof of staked authority: a small elected validator set; the concentration factor carries this' },
  { chain: 'avalanche', mechanism: 'pos', parent: null, doc: 'https://build.avax.network/docs/quick-start/primary-network' },
  { chain: 'gnosis', mechanism: 'pos', parent: null, doc: 'https://docs.gnosischain.com/' },
  { chain: 'polygon', mechanism: 'pos', parent: null, doc: 'https://docs.polygon.technology/pos/overview', note: 'own validator set with checkpoints to Ethereum; checkpoints do not make Ethereum enforce its state, so not settles_elsewhere' },
  { chain: 'optimism', mechanism: 'settles_elsewhere', parent: 'ethereum', doc: 'https://docs.optimism.io/' },
  { chain: 'arbitrum', mechanism: 'settles_elsewhere', parent: 'ethereum', doc: 'https://docs.arbitrum.io/' },
  { chain: 'base', mechanism: 'settles_elsewhere', parent: 'ethereum', doc: 'https://docs.base.org/' },
  { chain: 'linea', mechanism: 'settles_elsewhere', parent: 'ethereum', doc: 'https://docs.linea.build/' },
  { chain: 'scroll', mechanism: 'settles_elsewhere', parent: 'ethereum', doc: 'https://docs.scroll.io/' },
  { chain: 'zksync', mechanism: 'settles_elsewhere', parent: 'ethereum', doc: 'https://docs.zksync.io/' },
]);

const ms = (t) => Date.parse(t);
const DAY = 86400000;
const { canon, latestPerSource } = draft;

function factorState(f, all, { as_of, max_age_days, network }) {
  const T = ms(as_of);
  const mine = all.filter((o) => o?.factor === f.key);
  // An observation may name its network. Another network's observation is never borrowed.
  const obs = mine.filter((o) => o.network === undefined || o.network === network.chain);
  const visible = obs.filter((o) => o.source && o.as_of && !Number.isNaN(ms(o.as_of)) && ms(o.as_of) <= T);
  const known = visible.filter((o) => usableValue(o.value) && (!f.values || f.values.includes(o.value)));
  const future = obs.filter((o) => o.as_of && ms(o.as_of) > T).length;
  if (!known.length) {
    return { key: f.key, state: 'insufficient', reason: visible.some((o) => o.value !== undefined && o.value !== null) ? 'value_not_usable'
      : future ? 'observation_after_evaluation_time' : mine.length > obs.length ? 'observation_for_other_network' : 'no_sourced_observation' };
  }
  // Latest observations per source; identical values from different sources agree.
  const latest = latestPerSource(known);
  const values = new Set(latest.map((o) => canon(o.value)));
  const sources = latest.filter((o, i) => i === latest.findIndex((x) => x.source === o.source)).map((o) => ({ source: o.source, as_of: o.as_of }));
  if (values.size > 1) return { key: f.key, state: 'conflicting', sources, values: latest.map((o) => ({ source: o.source, value: o.value })) };
  // The mechanism decides which factors apply, so evidence for another mechanism is a conflict with the classification.
  if (f.key === 'consensus_mechanism' && latest[0].value !== network.mechanism) return { key: f.key, state: 'conflicting', reason: 'mechanism_differs_from_classification', sources };
  const newest = latest.reduce((a, b) => (ms(b.as_of) > ms(a.as_of) ? b : a));
  const age = (T - ms(newest.as_of)) / DAY;
  if (age > max_age_days) return { key: f.key, state: 'stale', age_days: +age.toFixed(3), sources };
  const base = { key: f.key, value: newest.value, as_of: newest.as_of, sources };
  if (f.availability === 'later-first-party' && !latest.some((o) => o.first_party)) return { ...base, state: 'later_first_party', confidence: 'reduced' };
  return { ...base, state: 'assessed' };
}

const weakest = (states) => WEAKNESS.find((w) => states.includes(w)) || 'insufficient';

/**
 * Profile of one network. observations: [{ factor, value, source, as_of, first_party? }].
 * params: { max_age_days } (a model-version parameter; unset withholds).
 */
export function evaluateNetwork(network, observations, { as_of, params }) {
  const base = { network: network.chain, version: PROFILE_VERSION, as_of, mechanism: network.mechanism ?? null, parent: network.parent ?? null };
  if (!params || !Number.isFinite(params.max_age_days)) return { ...base, profile_state: 'withheld', reason: 'parameters_unset', dimensions: [] };
  if (!MECHANISMS.includes(network.mechanism)) return { ...base, profile_state: 'withheld', reason: 'mechanism_unclassified', dimensions: [] };
  if (network.mechanism === 'settles_elsewhere' && !network.parent) return { ...base, profile_state: 'withheld', reason: 'parent_network_unknown', dimensions: [] };
  const obs = observations || [];
  const factors = FACTORS.map((f) => (f.applies[network.mechanism].applies
    ? { ...factorState(f, obs, { as_of, max_age_days: params.max_age_days, network }), dimension: f.dimension, required: f.required > 0, availability: f.availability }
    : { key: f.key, dimension: f.dimension, state: 'not_applicable', reason: f.applies[network.mechanism].reason }));
  const dimensions = DIMENSIONS.map((d) => {
    const fs = factors.filter((x) => x.dimension === d && x.state !== 'not_applicable');
    const req = fs.filter((x) => x.required);
    const state = fs.length ? weakest((req.length ? req : fs).map((x) => x.state)) : 'not_applicable';
    return { key: d, state, has_required: req.length > 0, factors: factors.filter((x) => x.dimension === d) };
  });
  // Only dimensions with a required factor can withhold the profile; an optional-only dimension is reported as it is.
  const weak = dimensions.filter((d) => d.has_required && ['insufficient', 'conflicting', 'stale'].includes(d.state)).map((d) => d.key);
  return {
    ...base,
    profile_state: weak.length ? 'withheld' : 'dimensions_only',
    ...(weak.length ? { reason: 'required_dimension_not_assessed', dimensions_not_assessed: weak } : {}),
    dimensions,
  };
}

/**
 * Inheritance: the `operational_dependencies` reading of a deployment on
 * `chain`, from the profiles of the chain and its ancestors. profiles: { [chain]: profile }.
 * No severity: the result is a state and the chain of profiles it read.
 */
export function inheritNetworkDependency(chain, profiles, { max_depth = 4 } = {}) {
  const path = [];
  let at = chain;
  while (at) {
    if (path.includes(at)) return { dimension: 'operational_dependencies', state: 'unresolved_loop', reason: 'cycle', path: [...path, at] };
    if (path.length >= max_depth) return { dimension: 'operational_dependencies', state: 'unresolved_depth', reason: 'max_depth_exceeded', path };
    path.push(at);
    const p = profiles[at];
    if (!p) return { dimension: 'operational_dependencies', state: 'insufficient', reason: path.length === 1 ? 'network_profile_missing' : 'parent_profile_missing', path };
    if (p.network !== at) return { dimension: 'operational_dependencies', state: 'insufficient', reason: 'profile_for_other_network', path };
    if (p.profile_state === 'withheld') return { dimension: 'operational_dependencies', state: 'insufficient', reason: path.length === 1 ? 'network_profile_withheld' : 'parent_profile_withheld', withheld: at, path };
    at = p.mechanism === 'settles_elsewhere' ? p.parent : null;
  }
  const states = path.flatMap((c) => profiles[c].dimensions.filter((d) => d.has_required).map((d) => d.state));
  return { dimension: 'operational_dependencies', state: weakest(states), path, read: path.map((c) => ({ network: c, as_of: profiles[c].as_of, version: profiles[c].version })) };
}
