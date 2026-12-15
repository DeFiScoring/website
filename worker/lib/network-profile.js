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
  { key: 'consensus_mechanism', dimension: 'consensus_security', question: 'How does the network agree on the next block?', unit: 'enum: pow | pos | settles_elsewhere', required: 1,
    sources: [{ name: 'protocol documentation', licence_class: 'public_documentation' }], availability: 'M2-external',
    failure_modes: ['undocumented hybrid mechanism → unclassified'], applies: { pow: ALL, pos: ALL, settles_elsewhere: ALL } },
  { key: 'stake_or_hash_participation', dimension: 'consensus_security', question: 'How much stake or hashrate secures consensus, and how much of it participates?', unit: 'share of total stake participating, or network hashrate (H/s)', required: 1,
    sources: [{ name: 'public RPC / explorer', licence_class: 'public_api_terms_unreviewed' }, { name: 'own node', licence_class: 'first_party' }], availability: 'M2-external',
    failure_modes: ['explorer estimate without method', 'participation sampled outside the window'], applies: { pow: ALL, pos: ALL, settles_elsewhere: NA('security comes from the parent network and the proof system') } },
  { key: 'proof_system', dimension: 'consensus_security', question: 'Which proof makes the parent network reject an invalid state: fraud proofs, validity proofs, or none?', unit: 'enum: fraud | validity | none', required: 1,
    sources: [{ name: 'protocol documentation', licence_class: 'public_documentation' }, { name: 'independent rollup research dataset', licence_class: 'third_party_dataset_unreviewed' }], availability: 'M2-external',
    failure_modes: ['proof system documented but not live', 'permissioned provers only'], applies: { pow: NA('no parent network'), pos: NA('no parent network'), settles_elsewhere: ALL } },
  { key: 'proof_system_maturity', dimension: 'consensus_security', question: 'Is the proof system live, and can anyone submit a proof or challenge?', unit: 'enum: not_live | permissioned | permissionless', required: 1,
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
  { key: 'data_availability', dimension: 'settlement_finality', question: 'Where is transaction data published?', unit: 'enum: parent_chain | external_committee | none', required: 1,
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
const canon = (v) => JSON.stringify(v, Object.keys(v && typeof v === 'object' ? v : {}).sort());

function factorState(f, obs, { as_of, max_age_days }) {
  const T = ms(as_of);
  const known = obs.filter((o) => o.factor === f.key && o.source && o.as_of && !Number.isNaN(ms(o.as_of)) && ms(o.as_of) <= T && o.value !== undefined && o.value !== null);
  const future = obs.filter((o) => o.factor === f.key && o.as_of && ms(o.as_of) > T).length;
  if (!known.length) return { key: f.key, state: 'insufficient', reason: future ? 'observation_after_evaluation_time' : 'no_sourced_observation' };
  // Latest observation per source; identical values from different sources agree.
  const bySource = new Map();
  for (const o of [...known].sort((a, b) => ms(a.as_of) - ms(b.as_of) || String(a.source).localeCompare(String(b.source)))) bySource.set(o.source, o);
  const latest = [...bySource.values()];
  const values = [...new Set(latest.map((o) => (typeof o.value === 'object' ? canon(o.value) : JSON.stringify(o.value))))];
  const sources = latest.map((o) => ({ source: o.source, as_of: o.as_of })).sort((a, b) => a.source.localeCompare(b.source));
  if (values.length > 1) return { key: f.key, state: 'conflicting', sources, values: latest.map((o) => ({ source: o.source, value: o.value })).sort((a, b) => a.source.localeCompare(b.source)) };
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
    ? { ...factorState(f, obs, { as_of, max_age_days: params.max_age_days }), dimension: f.dimension, required: f.required > 0, availability: f.availability }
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
    if (p.profile_state === 'withheld') return { dimension: 'operational_dependencies', state: 'insufficient', reason: path.length === 1 ? 'network_profile_withheld' : 'parent_profile_withheld', withheld: at, path };
    at = p.mechanism === 'settles_elsewhere' ? p.parent : null;
  }
  const states = path.flatMap((c) => profiles[c].dimensions.filter((d) => d.has_required).map((d) => d.state));
  return { dimension: 'operational_dependencies', state: weakest(states), path, read: path.map((c) => ({ network: c, as_of: profiles[c].as_of, version: profiles[c].version })) };
}
