// worker/lib/protocol-track.js
// ----------------------------------------------------------------------------
// Gated protocol-risk research track (#505): applicability matrix, factor
// list, unset draft thresholds, entry-gate requirements and a pure draft
// evaluator that reports per-factor evidence states.
// Track document: docs/models/tracks/protocol.md.
//
// Pure functions only: no I/O, no storage, no network.
//
// Rules held here:
//  - The subject is a protocol (prt_). A protocol's token (ast_), its chain
//    deployments (dep_) and a position in it are different subjects and are
//    refused as protocol subjects.
//  - The output is an ordinal severity (risk_severity), never a probability
//    of exploit or loss (#249). This draft produces no severity at all: every
//    threshold is null until baseline measurement, so the overall rating is
//    always withheld.
//  - Missing control, parameter or liquidity evidence is `insufficient`,
//    never a neutral default.
//  - Audit count, TVL, token capitalization and the legacy protocol composite
//    (#180) are never read.
//  - Sources with no #195 grant leave a factor `insufficient`.
//  - Evidence naming another protocol is never borrowed: the factor is
//    `insufficient` (`evidence_for_other_subject`).
//  - The #186 artifacts other than the card (exclusions, source hierarchy,
//    confidence rules) are generated here (`gateArtifacts`) and stored as
//    docs/models/tracks/protocol.artifacts.json; the fixtures tally comes
//    from test/protocol-track.mjs. Reviewer sign-off is not claimed.
//  - This track is not registered in worker/lib/class-gate.js CLASS_TRACKS:
//    that is a follow-up for the class-gate owner (see ENTRY_GATE).
// ----------------------------------------------------------------------------

import { isCanonicalId, parseId, PARSE_STATUS } from './ids.js';
import { COMMON_DIMENSIONS, AVAILABILITY } from './common-dimensions.js';
import { controlState, sourceAdmission, CORRESPONDENCE_STATES } from './deployment-evidence.js';
import { isStatedValue } from './stated-value.js';
import { subjectStatus } from './loss-events.js';

export const PROTOCOL_TRACK_VERSION = 'draft-0.1.0';
export const FAMILY = 'protocol-risk';
export const ISSUE = '#505';
export const QUANTITY = Object.freeze({
  key: 'risk_severity', value_type: 'ordinal_severity_level', direction: 'higher_is_more_risk',
  is_probability: false, horizon: null, horizon_state: 'unset until baseline measurement',
});

/** First categories. Everything else stays class_model_not_ready. */
export const CATEGORIES = Object.freeze({
  lending: 'Lending markets: deposits lent to borrowers against collateral.',
  dex: 'DEX and liquidity pools: swaps against pooled liquidity.',
  liquid_staking: 'Liquid staking and restaking: a receipt token for staked assets.',
});
export const CATEGORY_NAMES = Object.freeze(Object.keys(CATEGORIES));
/** Catalog categories (_data/protocols.yml) mapped to track categories. */
export const CATALOG_CATEGORY_MAP = Object.freeze({ lending: 'lending', dex: 'dex', liquid_staking: 'liquid_staking' });

export const FACTOR_STATES = Object.freeze(['assessed', 'observed-none', 'not-applicable', 'insufficient', 'stale', 'conflicting']);
export const PROTOCOL_STATES = Object.freeze(['rated', 'dimensions-only', 'withheld', 'excluded', 'category-not-supported']);

/**
 * Factor list. `applies_to` is the category set; every other category is
 * not-applicable for that factor. `maps_to` is a #177 common dimension or
 * `class_specific` with a justification. `availability` follows #177.
 * `evidence_types` are #194 types. `required` factors leave the overall
 * rating withheld when insufficient.
 */
export const FACTORS = Object.freeze([
  // shared
  { key: 'control_evidence', applies_to: CATEGORY_NAMES, maps_to: 'governance', availability: 'later-first-party', required: true,
    evidence_types: ['chain_state', 'issuer_disclosure', 'curated_research'], input: '#506 control observations per deployment (upgrade authority, admin role, timelock delay, pause power)', window: 'point_in_time' },
  { key: 'audit_correspondence', applies_to: CATEGORY_NAMES, maps_to: 'class_specific', availability: 'M2-external', required: false,
    justification: 'whether reviewed code is the deployed code is a property of contract deployments; it is evidence about a stated scope, never a count',
    evidence_types: ['issuer_disclosure', 'chain_state'], input: '#506 audit records with correspondence state', window: 'point_in_time' },
  { key: 'oracle_dependence', applies_to: CATEGORY_NAMES, maps_to: 'data_oracle_quality', availability: 'M2-external', required: true,
    evidence_types: ['curated_research', 'chain_state'], input: 'typed oracle dependencies with source and as-of', window: 'point_in_time' },
  { key: 'operational_dependencies', applies_to: CATEGORY_NAMES, maps_to: 'operational_dependencies', availability: 'M2-external', required: false,
    evidence_types: ['curated_research', 'issuer_disclosure'], input: 'typed dependency list (bridge, custodian, sequencer, upstream protocol)', window: 'point_in_time' },
  { key: 'loss_events', applies_to: CATEGORY_NAMES, maps_to: 'operational_dependencies', availability: 'M2-external', required: false,
    evidence_types: ['curated_research'], input: '#507 external loss events and subject reviews, as of the evaluation date', window: 'all recorded history as of the date' },
  // lending
  { key: 'collateral_concentration', applies_to: ['lending'], maps_to: 'concentration', availability: 'later-first-party', required: true,
    evidence_types: ['chain_state', 'chain_index'], input: 'collateral composition by asset id and share of total collateral', window: 'point_in_time' },
  { key: 'utilisation_withdrawable', applies_to: ['lending'], maps_to: 'liquidity', availability: 'later-first-party', required: true,
    evidence_types: ['chain_state'], input: 'utilisation and withdrawable liquidity per market', window: 'point_in_time' },
  { key: 'risk_parameters', applies_to: ['lending'], maps_to: 'class_specific', availability: 'later-first-party', required: true,
    justification: 'loan-to-value, liquidation threshold, bonus, close factor and caps are lending-mechanism parameters with no counterpart in another category',
    evidence_types: ['chain_state', 'issuer_disclosure'], input: 'published risk parameters per market', window: 'point_in_time' },
  { key: 'health_factor_definition', applies_to: ['lending'], maps_to: 'class_specific', availability: 'M2-external', required: true,
    justification: 'each protocol defines its own liquidation condition; one formula is not assumed for all',
    evidence_types: ['issuer_disclosure'], input: 'the protocol-declared health factor formula with its documentation reference', window: 'point_in_time' },
  { key: 'reserves', applies_to: ['lending'], maps_to: 'class_specific', availability: 'later-first-party', required: false,
    justification: 'protocol reserves absorb losses before depositors; a lending-mechanism property',
    evidence_types: ['chain_state'], input: 'reserve balances per market', window: 'point_in_time' },
  { key: 'bad_debt', applies_to: ['lending'], maps_to: 'class_specific', availability: 'later-first-party', required: true,
    justification: 'recorded under-collateralized debt is a solvency fact of a lending market',
    evidence_types: ['chain_state', 'issuer_disclosure'], input: 'recorded bad debt per market (explicit none when verified absent)', window: 'point_in_time' },
  // dex / pools
  { key: 'exit_cost_ladder', applies_to: ['dex'], maps_to: 'liquidity', availability: 'later-first-party', required: true,
    evidence_types: ['chain_state', 'chain_index'], input: 'exit cost at the #177 trade-size ladder from pool state', window: 'point_in_time' },
  { key: 'depth_near_price', applies_to: ['dex'], maps_to: 'liquidity', availability: 'later-first-party', required: true,
    evidence_types: ['chain_state'], input: 'concentrated-liquidity depth within a stated band of the current price', window: 'point_in_time' },
  { key: 'provider_concentration', applies_to: ['dex'], maps_to: 'concentration', availability: 'later-first-party', required: true,
    evidence_types: ['chain_state', 'chain_index'], input: 'share of pool liquidity per provider', window: 'point_in_time' },
  { key: 'pool_imbalance', applies_to: ['dex'], maps_to: 'class_specific', availability: 'later-first-party', required: false,
    justification: 'the ratio of pooled reserves against the target weights exists only for pools',
    evidence_types: ['chain_state'], input: 'reserve ratio against target weights', window: 'point_in_time' },
  { key: 'incentive_dependence', applies_to: ['dex'], maps_to: 'class_specific', availability: 'M2-external', required: false,
    justification: 'liquidity that stays only while emissions last is specific to incentivized pools',
    evidence_types: ['chain_index', 'issuer_disclosure'], input: 'share of liquidity provider return paid as incentives, with schedule', window: 'parameter (unset)' },
  // liquid staking / restaking
  { key: 'operator_concentration', applies_to: ['liquid_staking'], maps_to: 'concentration', availability: 'M2-external', required: true,
    evidence_types: ['chain_state', 'issuer_disclosure'], input: 'stake share per node operator', window: 'point_in_time' },
  { key: 'withdrawal_queue', applies_to: ['liquid_staking'], maps_to: 'liquidity', availability: 'later-first-party', required: true,
    evidence_types: ['chain_state'], input: 'withdrawal queue size and observed redemption time', window: 'parameter (unset)' },
  { key: 'receipt_discount', applies_to: ['liquid_staking'], maps_to: 'volatility_drawdown', availability: 'later-first-party', required: true,
    evidence_types: ['chain_state', 'market_feed'], input: 'market discount of the receipt token to its redemption value, from pool state', window: 'parameter (unset)' },
  { key: 'underlying_solvency', applies_to: ['liquid_staking'], maps_to: 'class_specific', availability: 'later-first-party', required: true,
    justification: 'whether staked assets back the receipts is separate from the market discount and has no counterpart outside staking',
    evidence_types: ['chain_state'], input: 'staked balance against receipt supply', window: 'point_in_time' },
  { key: 'slashing_record', applies_to: ['liquid_staking'], maps_to: 'operational_dependencies', availability: 'later-first-party', required: false,
    evidence_types: ['chain_state'], input: 'slashing events of the operator set (explicit none when verified absent)', window: 'all recorded history as of the date' },
]);
export const FACTOR_KEYS = Object.freeze(FACTORS.map((f) => f.key));

/** Inputs that are never evidence of safety and are never read. */
export const NEVER_INPUTS = Object.freeze(['tvl', 'market_cap', 'audit_count', 'token_capitalization', 'legacy_protocol_score']);

/**
 * Draft thresholds: every one null, "to be set after baseline measurement".
 * An unset threshold is a recorded unknown, never a default.
 */
export const DRAFT_THRESHOLDS = Object.freeze(Object.fromEntries(FACTORS.map((f) => [f.key, Object.freeze({
  severity_cutoffs: null, staleness_limit_ms: null, note: 'to be set after baseline measurement',
})])));
export const DRAFT_ACTIVATION = Object.freeze({ state: 'in_research', activated: false, gate_passed: false });

/** Applicability matrix: factor × category → 'applies' | 'not-applicable'. */
export function applicabilityMatrix() {
  return Object.fromEntries(FACTORS.map((f) => [f.key, Object.fromEntries(CATEGORY_NAMES.map((c) => [c, f.applies_to.includes(c) ? 'applies' : 'not-applicable']))]));
}

/** Requirements before this track may enter the #186 class gate. */
export const ENTRY_GATE = Object.freeze([
  { id: 'class_track_registered', text: "CLASS_TRACKS in worker/lib/class-gate.js lists { class_label: 'protocol', issue: '#505' }; follow-up for the class-gate owner, whose test pins six tracks", owner: 'class-gate owner (#186)' },
  { id: 'blocked_by_closed', text: 'Blocking issues closed: #186, #177, #176, #178, #159, #114, #506', owner: 'issue owners' },
  { id: 'sources_admitted', text: 'Each factor has at least one source admitted under #195 (no publication right found for The Graph, the Aave API or Compound data; DEX depth sources unverified)', owner: '#195' },
  { id: 'artifacts_complete', text: 'The five #186 artifacts exist and pass their checks: model card, exclusions, source hierarchy, fixtures, confidence rules', owner: 'track owner' },
  { id: 'baseline_measured', text: 'Every threshold and staleness limit set from baseline measurement, with the measurement cited', owner: '#118 / track owner' },
  { id: 'independent_review', text: 'An independent #186 reviewer signs off every artifact', owner: 'independent reviewer' },
  { id: 'owner_approval', text: 'Owner approval before canary or active', owner: 'owner' },
]);

// ── #186 gate artifacts (drafts; reviewer sign-off not claimed) ─────────────

/**
 * Exclusions artifact items. `id` is what a dossier names in
 * `excluded.reason_code` (or what the evaluator gives in `details`);
 * `reason_code` is the #178 code the evaluator withholds with.
 */
export const EXCLUSIONS = Object.freeze([
  { id: 'subject_not_protocol', reason_code: 'subject_model_mismatch',
    description: "A token (ast_), deployment (dep_), position or unparseable id given as the protocol subject; a protocol is identified only by its registry prt_ id." },
  { id: 'bridge_or_oracle_subject', reason_code: 'subject_model_mismatch',
    description: 'Bridges and oracles given as subjects; they are out of scope for this track (#505) and are not rated as protocols here.' },
  { id: 'category_not_in_track', reason_code: 'class_model_not_ready',
    description: 'Protocols whose category is not lending, DEX or liquid staking; they stay class_model_not_ready until a track covers them.' },
  { id: 'fork_without_evidence', reason_code: 'subject_excluded',
    description: "A fork or clone whose own deployments and controls are not evidenced; another protocol's evidence is never borrowed." },
  { id: 'protocol_identity_unverified', reason_code: 'subject_excluded',
    description: 'Protocol identity not verified in the registry (#149, #150), including name lookalikes of catalog protocols.' },
  { id: 'protocol_tombstoned', reason_code: 'subject_tombstoned',
    description: 'Protocol merged, migrated or retired in the registry; its history is kept but it is not evaluated.' },
]);
export const EXCLUSION_IDS = Object.freeze(EXCLUSIONS.map((e) => e.id));
const NON_PROTOCOL_CATEGORIES = Object.freeze(['bridge', 'oracle']);

/** #194 evidence type → #186 source class (worker/lib/class-gate.js SOURCE_CLASSES). */
export const SOURCE_CLASS_OF = Object.freeze({
  chain_state: 'node_rpc', chain_index: 'indexer', market_feed: 'market_feed', issuer_disclosure: 'issuer_filing', curated_research: 'curated_research',
});
const TIE_BREAK = Object.freeze({
  node_rpc: 'a chain read with a block reference outranks an indexer',
  indexer: 'an indexer outranks documentation',
  market_feed: 'pool state outranks a quoted price',
  issuer_filing: "the protocol's own dated documentation outranks a research summary",
  curated_research: 'a reviewed research record is the lowest rank and never stands in for chain state',
});

/** Source hierarchy artifact: one feature per factor, ranked by evidence type. */
export function sourceHierarchy() {
  return { features: FACTORS.map((f) => {
    const sources = [...new Set(f.evidence_types.map((t) => SOURCE_CLASS_OF[t]))];
    return { feature: f.key, sources, corroboration_min: 1,
      tie_break: TIE_BREAK[sources[0]] + '; a source with no #195 grant is never used',
      max_age_days: null, on_disagreement: f.required ? 'withhold' : 'flag_and_use_higher_rank' };
  }) };
}

/** Confidence rules artifact. The minimum is a draft; no confidence is computed while thresholds are unset. */
export const CONFIDENCE_RULES = Object.freeze({
  labels: ['Low confidence', 'Medium confidence', 'High confidence'],
  factors: ['source_count', 'source_agreement', 'input_age', 'coverage', 'counterevidence'],
  derivation: 'Start at High. One step lower each for a required factor resting on a single source, for an optional factor insufficient, and for a deployment of the protocol without control evidence. Any required factor conflicting or stale withholds instead of lowering confidence.',
  min_for_overall: 'Medium confidence',
});

/** The three stored gate artifacts besides the card and the fixtures tally. */
export function gateArtifacts() {
  return { class_label: 'protocol', track: FAMILY, version: PROTOCOL_TRACK_VERSION,
    exclusions: { items: EXCLUSIONS.map((e) => ({ ...e })) }, source_hierarchy: sourceHierarchy(), confidence_rules: { ...CONFIDENCE_RULES, labels: [...CONFIDENCE_RULES.labels], factors: [...CONFIDENCE_RULES.factors] } };
}

// ── subject identifiers ─────────────────────────────────────────────────────

/**
 * Kind of a subject reference: 'protocol' (prt_), 'token' (ast_),
 * 'deployment' (dep_), 'position' ({ kind: 'position', holder, protocol_id,
 * market }), or 'other'. A position has no canonical id kind under #149; it
 * is a composite reference and never a prt_ or ast_ id.
 */
export function subjectKindOf(ref) {
  if (ref && typeof ref === 'object') {
    if (ref.kind === 'position' && typeof ref.holder === 'string' && isCanonicalId(ref.protocol_id, 'protocol') && ref.market) return 'position';
    return 'other';
  }
  const p = parseId(ref);
  if (p.status !== PARSE_STATUS.valid) return 'other';
  return { protocol: 'protocol', asset: 'token', deployment: 'deployment' }[p.kind] || 'other';
}

// ── evaluation ──────────────────────────────────────────────────────────────

const STATE_OF = Object.freeze({ value: 'assessed', none: 'observed-none', unknown: 'insufficient', stale: 'stale', conflicting: 'conflicting' });

/** Observations that do not name this protocol: evidence for another, or for nobody in particular, is never borrowed. */
function foreign(observations, subject_id) {
  return (observations || []).filter((o) => o?.protocol_id !== subject_id).map((o) => o.source_ref ?? null);
}

function unadmitted(observations) {
  return (observations || []).filter((o) => !sourceAdmission(o?.source_ref).admitted).map((o) => o.source_ref);
}

/** The observations known at `as_of`. A later record never changes an earlier evaluation. */
function visibleAt(observations, as_of) {
  const t = Date.parse(as_of);
  return observations.filter((o) => Date.parse(o?.recorded_at) <= t && Date.parse(o?.observed_at) <= t);
}

const FACTOR_BY_KEY = Object.freeze(Object.fromEntries(FACTORS.map((f) => [f.key, f])));
const namesNeverInput = (v) => !!v && typeof v === 'object' && Object.entries(v).some(([k, x]) => NEVER_INPUTS.includes(k.toLowerCase().replace(/_usd$/, '')) || namesNeverInput(x));

/** Why an observation cannot be read as evidence for this factor, or null. */
function observationProblem(o, key) {
  if (typeof o.source_ref !== 'string' || !o.source_ref.trim()) return 'source_ref_missing';
  if (!FACTOR_BY_KEY[key].evidence_types.includes(o.source_class)) return 'source_class_not_accepted';
  if (o.value_state === 'unknown') return null;
  if (o.value_state === 'none') return o.value === undefined || o.value === null ? null : 'value_state_contradicts_value';
  if (o.value_state !== 'value') return 'value_state_invalid';
  if (!isStatedValue(o.value)) return 'value_not_usable';
  if (namesNeverInput(o.value)) return 'never_an_input';
  if (key === 'audit_correspondence') {
    if (!CORRESPONDENCE_STATES.includes(o.value)) return 'value_not_usable';
    if (o.value === 'not-assessed' || o.value === 'not-stated') return 'correspondence_not_established';
  }
  return null;
}

/** Generic factor: a list of dated, sourced observations (as in #506). */
function observedFactor(key, input, as_of, staleness, subject_id) {
  if (!input || !Array.isArray(input.observations) || !input.observations.length) return { state: 'insufficient', reason: 'evidence_missing' };
  const obs = visibleAt(input.observations, as_of);
  if (!obs.length) return { state: 'insufficient', reason: 'not_assessed' };
  if (foreign(obs, subject_id).length) return { state: 'insufficient', reason: 'evidence_for_other_subject' };
  const bad = unadmitted(obs);
  if (bad.length) return { state: 'insufficient', reason: 'source_not_admitted_195', sources: bad };
  const problem = obs.map((o) => observationProblem(o, key)).find(Boolean);
  if (problem) return { state: 'insufficient', reason: problem };
  const s = controlState(obs, { as_of, max_age_ms: staleness });
  return { state: STATE_OF[s.state], reason: s.reason ?? null, ...(s.state === 'value' ? { value: s.value } : {}), observed_at: s.observed_at ?? null, sources: s.source_refs ?? s.sources?.map((x) => x.source_ref) ?? [] };
}

const REQUIRED_CONTROL_FACETS = Object.freeze(['upgrade_authority', 'admin_role', 'timelock_delay', 'pause_power']);

function controlFactor(input, as_of, staleness, subject_id) {
  const obs = Array.isArray(input?.observations) ? visibleAt(input.observations, as_of) : [];
  if (!obs.length) return { state: 'insufficient', reason: 'control_evidence_missing' };
  if (foreign(obs, subject_id).length) return { state: 'insufficient', reason: 'evidence_for_other_subject' };
  const bad = unadmitted(obs);
  if (bad.length) return { state: 'insufficient', reason: 'source_not_admitted_195', sources: bad };
  const problem = obs.map((o) => observationProblem(o, 'control_evidence')).find(Boolean);
  if (problem) return { state: 'insufficient', reason: problem };
  const facets = Object.fromEntries(REQUIRED_CONTROL_FACETS.map((f) => [f, controlState(obs.filter((o) => o.facet === f), { as_of, max_age_ms: staleness }).state]));
  const states = Object.values(facets);
  const state = states.includes('conflicting') ? 'conflicting' : states.includes('unknown') ? 'insufficient' : states.includes('stale') ? 'stale' : 'assessed';
  return { state, reason: state === 'insufficient' ? 'control_facet_unknown' : null, facets };
}

function lossEventsFactor(input, subject_id, as_of) {
  if (!input) return { state: 'insufficient', reason: 'not_reviewed' };
  const s = subjectStatus(input.records || [], input.reviews || [], subject_id, { as_of });
  const state = { events_found: 'assessed', none_recorded_as_of: 'observed-none', review_stale: 'stale', not_reviewed: 'insufficient' }[s.state];
  return { state, reason: s.state, event_ids: s.event_ids, review: s.review };
}

/**
 * Evaluate one protocol dossier as of a date. Returns per-factor states and
 * a protocol state. Never returns a severity, score or probability.
 *   dossier = { subject_id, category, excluded?: { reason_code }, factors: { <key>: input } }
 *   options = { as_of, thresholds = DRAFT_THRESHOLDS, gate_passed = false }
 */
export function evaluateProtocol(dossier, { as_of, thresholds = DRAFT_THRESHOLDS, gate_passed = DRAFT_ACTIVATION.gate_passed } = {}) {
  if (typeof as_of !== 'string' || !Number.isFinite(Date.parse(as_of))) throw new TypeError('evaluateProtocol needs an as_of date');
  const raw = dossier?.subject_id;
  const kind = subjectKindOf(raw);
  // Compare evidence against the canonical (lower-case) form of the id.
  const subject_id = kind === 'protocol' ? parseId(raw).id : raw;
  const base = { family: FAMILY, version: PROTOCOL_TRACK_VERSION, quantity: QUANTITY.key, as_of, subject_id: typeof subject_id === 'string' ? subject_id : null };
  if (kind !== 'protocol') return { ...base, state: 'withheld', reasons: ['subject_model_mismatch'], details: ['subject_not_protocol', `subject_is_${kind}`], factors: {} };
  const category = dossier.category;
  if (NON_PROTOCOL_CATEGORIES.includes(category)) return { ...base, category, state: 'withheld', reasons: ['subject_model_mismatch'], details: ['bridge_or_oracle_subject'], factors: {} };
  if (!CATEGORY_NAMES.includes(category)) return { ...base, category: category ?? null, state: 'category-not-supported', reasons: ['class_model_not_ready'], details: ['category_not_in_track'], factors: {} };
  if (dossier.excluded) {
    const code = String(dossier.excluded.reason_code || 'unstated');
    const item = EXCLUSIONS.find((e) => e.id === code && e.reason_code !== 'class_model_not_ready' && e.reason_code !== 'subject_model_mismatch');
    return { ...base, category, state: 'excluded', reasons: [item ? item.reason_code : 'subject_excluded'], details: item ? [code] : [code, 'exclusion_not_in_artifact'], factors: {} };
  }

  const inputs = dossier.factors || {};
  const factors = {};
  for (const f of FACTORS) {
    if (!f.applies_to.includes(category)) { factors[f.key] = { state: 'not-applicable', reason: `not_applicable_to_${category}` }; continue; }
    const staleness = thresholds?.[f.key]?.staleness_limit_ms ?? null;
    const input = inputs[f.key];
    if (f.key === 'control_evidence') factors[f.key] = controlFactor(input, as_of, staleness, subject_id);
    else if (f.key === 'loss_events') factors[f.key] = lossEventsFactor(input, subject_id, as_of);
    else factors[f.key] = observedFactor(f.key, input, as_of, staleness, subject_id);
  }

  const required = FACTORS.filter((f) => f.required && f.applies_to.includes(category));
  const reasons = new Set();
  const details = [];
  const unset = FACTORS.filter((f) => f.applies_to.includes(category) && thresholds?.[f.key]?.severity_cutoffs == null).map((f) => f.key);
  if (unset.length) { reasons.add('class_model_not_ready'); details.push('thresholds_unset'); }
  if (!gate_passed) { reasons.add('class_model_not_ready'); details.push('gate_not_passed'); }
  if (required.some((f) => factors[f.key].state === 'insufficient')) reasons.add('required_dimension_insufficient');
  if (required.some((f) => factors[f.key].state === 'conflicting')) reasons.add('sources_in_conflict');
  if (required.some((f) => factors[f.key].state === 'stale')) reasons.add('input_stale');
  if (Object.values(factors).some((x) => x.reason === 'source_not_admitted_195')) details.push('source_not_admitted_195');

  let state;
  if (reasons.has('class_model_not_ready')) state = 'withheld';
  else if (reasons.size) state = 'dimensions-only';
  else { state = 'withheld'; details.push('band_rule_unset_178'); }
  return { ...base, category, state, reasons: [...reasons], details: [...new Set(details)], factors };
}

/**
 * Catalog status: every catalog protocol in the three categories with its
 * factor states or withheld reason, as of a date, from the dossiers held
 * (none today). `resolveId(slug)` returns the registry-seeded prt_ id or null.
 */
export function catalogStatus(protocols, { as_of, resolveId = () => null, dossiers = {} } = {}) {
  return (protocols || []).map((p) => {
    const category = CATALOG_CATEGORY_MAP[p.category] ?? null;
    if (!category) return { slug: p.slug, catalog_category: p.category, subject_id: null, state: 'category-not-supported', reasons: ['class_model_not_ready'], details: ['category_not_in_track'] };
    const subject_id = resolveId(p.slug);
    if (!subject_id) {
      return { slug: p.slug, catalog_category: p.category, subject_id: null, state: 'withheld', reasons: ['class_model_not_ready', 'required_dimension_insufficient'],
        details: ['prt_id_resolved_at_seed', 'thresholds_unset', 'gate_not_passed', 'no_dossier'],
        factors: Object.fromEntries(FACTORS.map((f) => [f.key, f.applies_to.includes(category) ? 'insufficient' : 'not-applicable'])) };
    }
    const r = evaluateProtocol({ subject_id, category, factors: dossiers[p.slug]?.factors || {} }, { as_of });
    return { slug: p.slug, catalog_category: p.category, subject_id, state: r.state, reasons: r.reasons, details: r.details,
      factors: Object.fromEntries(Object.entries(r.factors).map(([k, v]) => [k, v.state])) };
  });
}

// ── generated tables for the track document ─────────────────────────────────

export function renderMatrix() {
  const m = applicabilityMatrix();
  const rows = FACTORS.map((f) => `| \`${f.key}\` | ${CATEGORY_NAMES.map((c) => (m[f.key][c] === 'applies' ? 'applies' : '`not-applicable`')).join(' | ')} |`);
  return [`| Factor | ${CATEGORY_NAMES.map((c) => `\`${c}\``).join(' | ')} |`, `|---|${CATEGORY_NAMES.map(() => '---').join('|')}|`, ...rows].join('\n');
}

export function renderFactors() {
  const rows = FACTORS.map((f) => `| \`${f.key}\` | ${f.maps_to === 'class_specific' ? `class-specific: ${f.justification}` : `\`${f.maps_to}\``} | \`${f.availability}\` | ${f.required ? 'yes' : 'no'} | ${f.evidence_types.map((t) => `\`${t}\``).join(', ')} | ${f.window} | ${f.input} |`);
  return ['| Factor | #177 dimension | Availability | Required | Evidence types (#194) | Window | Input |', '|---|---|---|---|---|---|---|', ...rows].join('\n');
}

export function renderThresholds() {
  const rows = FACTORS.map((f) => `| \`${f.key}\` | unset (null) | unset (null) | ${DRAFT_THRESHOLDS[f.key].note} |`);
  return ['| Factor | Severity cut-offs | Staleness limit | Note |', '|---|---|---|---|', ...rows].join('\n');
}

function factorSummary(factors) {
  if (!factors) return 'none (category not in track)';
  const n = {};
  for (const st of Object.values(factors)) n[st] = (n[st] || 0) + 1;
  return FACTOR_STATES.filter((st) => n[st]).map((st) => `${n[st]} ${st}`).join(', ');
}

export function renderCatalog(statuses) {
  const rows = statuses.map((s) => `| \`${s.slug}\` | ${s.catalog_category} | ${s.subject_id ? `\`${s.subject_id}\`` : 'registry prt_ (resolved at seed)'} | \`${s.state}\` | ${s.reasons.map((r) => `\`${r}\``).join(', ')} | ${(s.details || []).join(', ')} | ${factorSummary(s.factors)} |`);
  return ['| Catalog slug | Catalog category | Subject id | State | Reasons (#178) | Details | Factor states |', '|---|---|---|---|---|---|---|', ...rows].join('\n');
}

/** Fixtures artifact table (#186 shape: positive and each negative kind with count, passed, failed). */
export function renderFixtures(artifact) {
  const rows = [['positive', artifact.positive], ...Object.entries(artifact.negative)].map(([k, v]) => `| ${k} | ${v.count} | ${v.passed} | ${v.failed} |`);
  return ['| Fixture kind | Count | Passed | Failed |', '|---|---|---|---|', ...rows].join('\n');
}

export function renderEntryGate() {
  return ['| Requirement | What must hold | Who |', '|---|---|---|', ...ENTRY_GATE.map((g) => `| \`${g.id}\` | ${g.text} | ${g.owner} |`)].join('\n');
}

export { COMMON_DIMENSIONS, AVAILABILITY };
