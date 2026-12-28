/**
 * Evidence-to-feature manifest and per-subject coverage record (#182).
 *
 * The manifest (docs/models/evidence-manifest.json) names, for each required
 * input of an M1 class card, the observation type, the feature that consumes
 * it, its unit, window parameter and source classes, the draft parameter that
 * will hold its freshness limit, its lawful availability, its effect on
 * confidence, and what blocks its collector. This module checks the manifest's shape, lists its blocking gaps,
 * and builds the coverage record a publisher reads to rate or withhold.
 *
 * No collector code lives here and nothing fetches. A null licence record,
 * freshness budget or an unbuilt collector is reported as a gap; the manifest
 * never reads as "ready" while any gap remains.
 */

export const COLLECTOR_KINDS = Object.freeze(['scheduled', 'curated_record']);
export const COLLECTOR_STATUSES = Object.freeze(['not_built', 'built_shadow', 'running']);
export const INPUT_STATES = Object.freeze(['present', 'observed_zero', 'stale', 'missing', 'unavailable', 'read_unpublished', 'licence_missing', 'budget_unset']);
/** Source classes that are reads of a chain: they count only where that chain family's read is published (S05-049). */
export const CHAIN_READ_CLASSES = Object.freeze(['node_rpc', 'indexer']);
const SOURCE_CLASSES = ['node_rpc', 'indexer', 'market_feed', 'issuer_filing', 'attestation', 'marketplace', 'curated_research'];
const CURATED_FIELDS = ['as_of', 'review_by', 'source', 'author_role'];

/** Structural problems with a manifest. Empty = well-formed (not "ready"). */
export function manifestProblems(m) {
  const p = [];
  if (!Array.isArray(m?.entries) || !m.entries.length) return ['manifest_empty'];
  const ids = new Set();
  for (const e of m.entries) {
    const k = e.id || '?';
    if (!e.id || ids.has(e.id)) p.push(`entry_id_invalid:${k}`);
    ids.add(e.id);
    for (const f of ['class_label', 'card', 'factor', 'dossier_path', 'observation_type', 'feature', 'unit', 'window_param', 'fixture']) if (!e[f]) p.push(`entry_field_missing:${k}:${f}`);
    if (!Array.isArray(e.source_classes) || !e.source_classes.length || e.source_classes.some((s) => !SOURCE_CLASSES.includes(s))) p.push(`entry_sources_invalid:${k}`);
    if (!('freshness_budget_ref' in e) || !('licence_record_ref' in e)) p.push(`entry_gate_refs_missing:${k}`);
    if (!('freshness_param' in e)) p.push(`entry_freshness_param_missing:${k}`);
    if (typeof e.availability !== 'string' || !e.availability) p.push(`entry_availability_missing:${k}`);
    if (typeof e.confidence_effect !== 'string' || !e.confidence_effect) p.push(`entry_confidence_effect_missing:${k}`);
    if (!COLLECTOR_KINDS.includes(e.collector?.kind) || !COLLECTOR_STATUSES.includes(e.collector?.status)) p.push(`entry_collector_invalid:${k}`);
    if (e.collector?.kind === 'curated_record' && JSON.stringify(e.curated_record_fields) !== JSON.stringify(CURATED_FIELDS)) p.push(`entry_curated_fields_invalid:${k}`);
    if (e.source_classes?.length === 1 && e.source_classes[0] === 'node_rpc' && e.availability !== 'later-first-party') p.push(`entry_needs_own_node:${k}`);
  }
  return p;
}

/** What blocks each entry from being collected. Never empty while a licence, budget or collector is missing. */
export function manifestGaps(m) {
  return (m.entries || []).map((e) => ({
    id: e.id,
    gaps: [
      ...(e.licence_record_ref ? [] : ['licence_record_missing (#195)']),
      ...(e.freshness_budget_ref ? [] : ['freshness_budget_unset (#146)']),
      ...(e.collector?.status === 'running' ? [] : [`collector_${e.collector?.status || 'unknown'}`]),
    ],
  })).filter((x) => x.gaps.length);
}

/**
 * Entries of a class with no collection contract (#182): no `collection` block
 * naming the features it feeds, the datasets a collector must deliver and the
 * fixture pages that exercise it. A contract is not a running collector; the
 * collector status and the licence and budget gaps are reported by manifestGaps.
 */
export function uncoveredCollectors(m, class_label) {
  return m.entries.filter((e) => e.class_label === class_label)
    .filter((e) => !(Array.isArray(e.collection?.features) && e.collection.features.length && Array.isArray(e.collection?.metric_keys) && e.collection.metric_keys.length && e.collection?.fixture_pages))
    .map((e) => e.id);
}

/** Factor groups a class card requires that have no manifest entry. */
export function uncoveredFactors(m, class_label, factorGroups) {
  const have = new Set(m.entries.filter((e) => e.class_label === class_label).map((e) => e.factor));
  return factorGroups.filter((f) => !have.has(f));
}

/**
 * Coverage record for one subject: the state of each required input and of
 * each factor, and whether the publisher may rate. An input whose source has
 * no licence record is `licence_missing` and never counts (lawful availability
 * first, #195). Inputs whose freshness budget is unset are `budget_unset`,
 * which never counts as fresh.
 *  observations: { [entry_id]: { state?: 'unavailable', value, as_of } | undefined }
 *  budgets: { [entry_id]: seconds | null }
 *  licences: { [entry_id]: [source_class, …] | true } — licence records confirmed
 *            for this run, per source, in addition to an entry's own
 *            licence_record_ref ({ [source_class]: ref }, or a string ref).
 *            Licensing is never inferred from one source to another (S05-N32):
 *            an observation counts only if its own source_class is licensed.
 *            `true` or a string ref covers an entry only when it lists one
 *            source class; on a multi-source entry an observation that does not
 *            name its source_class is licence_missing.
 *  chain_family: the subject's chain family (e.g. 'evm', 'utxo', 'move'), when known
 *  published_reads: chain families whose read capability is published for this run.
 *            A chain-read observation (source_class node_rpc or indexer) for a
 *            family not listed is `read_unpublished`: it never counts, and a zero
 *            from it is never `observed_zero`. With no chain_family and a
 *            chain-read observation, the family is unknown and the same rule holds.
 *  position_type: for derivative positions; an entry with `applies_to` is required only for the
 *            types it lists. Not given: every entry is required.
 */
/** Is observation `o` of entry `e` licensed? Per source; never inferred across sources (S05-N32). */
export function licensed(e, o, grant) {
  const listed = Array.isArray(e.source_classes) ? e.source_classes : [];
  const single = listed.length === 1 ? listed[0] : null;
  const src = o.source_class || single;
  if (!src) return false;
  const ref = e.licence_record_ref;
  if (ref && typeof ref === 'object' && ref[src]) return true;
  if (typeof ref === 'string' && ref && src === single) return true;
  if (grant === true) return src === single;
  return Array.isArray(grant) && grant.includes(src);
}

/**
 * State of one observation `o` of entry `e` at `as_of`, by the rules above, in
 * this order: missing, unavailable, read_unpublished, licence_missing,
 * budget_unset, stale, observed_zero / present. A curated record (#182) whose
 * `review_by` date has passed at `as_of` is stale whatever its budget.
 * Shared by coverageRecord and the feature computation (worker/lib/risk-features.js),
 * so a feature never counts an input the coverage record would not.
 */
export function inputState(e, o, { as_of, budget, grant, chain_family = null, published_reads = [] }) {
  if (!o) return 'missing';
  if (o.state === 'unavailable') return 'unavailable';
  if (CHAIN_READ_CLASSES.includes(o.source_class) && !(chain_family && published_reads.includes(chain_family))) return 'read_unpublished';
  if (!licensed(e, o, grant)) return 'licence_missing';
  if (!Number.isFinite(budget)) return 'budget_unset';
  if ((Date.parse(as_of) - Date.parse(o.as_of)) / 1000 > budget) return 'stale';
  if (o.review_by && Date.parse(o.review_by) < Date.parse(as_of)) return 'stale';
  return o.value === 0 ? 'observed_zero' : 'present';
}

export function coverageRecord(m, class_label, subject_id, observations, { as_of, budgets = {}, licences = {}, chain_family = null, published_reads = [], position_type = null }) {
  const entries = m.entries.filter((e) => e.class_label === class_label && (position_type === null || !e.applies_to || e.applies_to.includes(position_type)));
  const inputs = entries.map((e) => {
    const o = observations[e.id];
    const state = inputState(e, o, { as_of, budget: budgets[e.id], grant: licences[e.id], chain_family, published_reads });
    return { id: e.id, factor: e.factor, state, as_of: o?.as_of || null };
  });
  const factors = {};
  for (const i of inputs) (factors[i.factor] ||= []).push(i.state);
  const factorState = Object.fromEntries(Object.entries(factors).map(([f, s]) => {
    const ok = s.filter((x) => x === 'present' || x === 'observed_zero').length;
    return [f, ok === s.length ? 'present' : ok ? 'partial' : s.includes('stale') ? 'stale' : 'missing'];
  }));
  return { subject_id, class_label, as_of, inputs, factors: factorState, can_rate: Object.values(factorState).every((s) => s === 'present') };
}
