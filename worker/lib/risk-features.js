/**
 * Risk-evidence collection contracts and feature computation for the first
 * cohort (#182). Model-specific: it maps the protocol-token class inputs of
 * docs/models/evidence-manifest.json to the scalar features the #188
 * evaluator reads (PT_FEATURES in worker/lib/risk-cohort.js).
 *
 *  - FEATURE_CONTRACTS: for each feature, the manifest entry it belongs to,
 *    the observation dataset (metric_key) it reads and its rule.
 *  - collectRiskPage(): writes one collector page (the generic adapter shape
 *    of worker/lib/ingest-adapters.js) through lineage.recordObservation, so
 *    every write goes through the #197 contract (applyBatch): a re-delivery
 *    writes nothing, a correction is a new revision that supersedes the old
 *    one, and a failed page is recorded as `unavailable`, never a zero.
 *  - computeFeatures(): pure. Observations known at `as_of` → feature rows.
 *    A feature counts an observation only when the coverage rules of
 *    evidence-manifest.js (inputState) count it, so a source with no licence
 *    record, an unset freshness budget or an expired curated record gives an
 *    `insufficient` feature with the reason in `missingness`, never a value.
 *  - computeAndRecord(): reads observations, computes, writes features with
 *    their input links. Recomputing at a past `as_of` gives the same rows,
 *    byte for byte, so the feature ids are equal and nothing new is written.
 *  - subjectCoverage(): the per-subject coverage record (evidence-manifest.js
 *    coverageRecord) the publication job reads (risk-cohort.js coverageContext).
 *
 * Nothing here fetches. Licences come from the #195 register, which does not
 * exist yet: REPO_LICENCE_REGISTER is empty, so every real source is
 * licence_missing. Only the synthetic fixture licence (licence class
 * `synthetic`, docs/data-contracts/licence-classes.md) can be passed in, and
 * only for repository-generated fixture data.
 */
import { inputState, coverageRecord } from './evidence-manifest.js';
import { observationsAsOf, recordObservation, recordFeature, isDecimalString } from './lineage.js';

export const FEATURE_DEFINITION_VERSION = 'risk-features/1';

/** #195 licence register as recorded in this repository: none yet. Never assumed. */
export const REPO_LICENCE_REGISTER = Object.freeze({});
/** The one licence this repository records: its own synthetic fixtures (licence class `synthetic`). */
export const SYNTHETIC_FIXTURE_LICENCE_ID = 'synthetic-fixture';
export const SYNTHETIC_FIXTURE_REGISTER = Object.freeze({
  [SYNTHETIC_FIXTURE_LICENCE_ID]: Object.freeze({ licence_class: 'synthetic', ref: 'docs/data-contracts/licence-classes.md#synthetic' }),
});

const FACTOR_OF = { 'pt.circulating_supply': 'supply_unlocks', 'pt.unlock_schedule': 'supply_unlocks', 'pt.mint_authority': 'supply_unlocks', 'pt.control_facets': 'governance_controls',
  'pt.treasury': 'treasury', 'pt.incidents': 'exploit_history', 'pt.ladder_depth': 'realizable_liquidity', 'pt.protocol_owned_liquidity': 'realizable_liquidity' };
const c = (entry, metric_key, rule, unit, required_unless = null) => Object.freeze({ entry, factor: FACTOR_OF[entry], metric_key, rule, unit, required_unless });
/**
 * Feature → manifest entry, observation dataset and rule. Rules:
 *  latest       the most recent counted observation (observed_at, then source_id)
 *  first_source the latest counted value of the first counted source by source_id
 *               (deterministic placeholder until the #161 source hierarchy orders sources)
 *  source_count number of counted sources
 *  source_spread (max − min) / min over the latest counted value of each source
 * `factor` is the card factor (dimension) the feature feeds; `required_unless`
 * names the feature value that makes this one not applicable (no reference
 * cost when the reference size is not fillable; no upgrade facets when the
 * contract is verified immutable).
 */
export const FEATURE_CONTRACTS = Object.freeze({
  'pt.circulating_supply': c('pt.circulating_supply', 'pt.circulating_supply', 'first_source', 'token units'),
  'pt.circulating_sources': c('pt.circulating_supply', 'pt.circulating_supply', 'source_count', 'count'),
  'pt.circulating_spread': c('pt.circulating_supply', 'pt.circulating_supply', 'source_spread', 'fraction'),
  'pt.unlock_share_in_horizon': c('pt.unlock_schedule', 'pt.unlock_share_in_horizon', 'latest', 'fraction of circulating'),
  'pt.mint_authority': c('pt.mint_authority', 'pt.mint_authority', 'latest', 'code 0 none, 1 capped, 2 uncapped'),
  'pt.controls_immutable': c('pt.control_facets', 'pt.controls_immutable', 'latest', '1 verified immutable, 0 has controls'),
  'pt.controls_eoa_upgrade': c('pt.control_facets', 'pt.controls_eoa_upgrade', 'latest', '1 EOA holds upgrade, 0 not', { 'pt.controls_immutable': '1' }),
  'pt.controls_min_delay_seconds': c('pt.control_facets', 'pt.controls_min_delay_seconds', 'latest', 'seconds', { 'pt.controls_immutable': '1' }),
  'pt.treasury_own_share': c('pt.treasury', 'pt.treasury_own_share', 'latest', 'fraction'),
  'pt.incident_review_age_days': c('pt.incidents', 'pt.incident_review_age_days', 'latest', 'days'),
  'pt.incidents_in_lookback': c('pt.incidents', 'pt.incidents_in_lookback', 'latest', 'count'),
  'pt.incidents_unremediated': c('pt.incidents', 'pt.incidents_unremediated', 'latest', 'count'),
  'pt.liq_ref_cost_bps': c('pt.ladder_depth', 'pt.liq_ref_cost_bps', 'latest', 'basis points at the reference ladder size', { 'pt.liq_ref_insufficient_depth': '1' }),
  'pt.liq_ref_insufficient_depth': c('pt.ladder_depth', 'pt.liq_ref_insufficient_depth', 'latest', '1 reference size not fillable'),
  'pt.liq_pol_share': c('pt.protocol_owned_liquidity', 'pt.liq_pol_share', 'latest', 'fraction'),
  'pt.liq_venue_coverage': c('pt.ladder_depth', 'pt.liq_venue_coverage', 'latest', 'count'),
});
export const RULES = Object.freeze(['latest', 'first_source', 'source_count', 'source_spread']);
const COUNTED = ['present', 'observed_zero'];

/** Observation datasets a class's collector must deliver (from the contracts). */
export const metricKeysFor = (entryIds) => [...new Set(Object.values(FEATURE_CONTRACTS).filter((x) => !entryIds || entryIds.includes(x.entry)).map((x) => x.metric_key))].sort();

/**
 * Problems between the contracts and the manifest's `collection` blocks: every
 * contract names a manifest entry that lists the feature and its metric key,
 * and every feature an entry lists has a contract. Empty = consistent.
 */
export function contractProblems(manifest) {
  const p = [];
  const byId = new Map(manifest.entries.map((e) => [e.id, e]));
  for (const [key, k] of Object.entries(FEATURE_CONTRACTS)) {
    const e = byId.get(k.entry);
    if (!e) { p.push(`contract_entry_unknown:${key}`); continue; }
    if (!RULES.includes(k.rule)) p.push(`contract_rule_unknown:${key}`);
    if (!e.collection?.features?.includes(key)) p.push(`entry_does_not_list_feature:${k.entry}:${key}`);
    if (!e.collection?.metric_keys?.includes(k.metric_key)) p.push(`entry_does_not_list_metric:${k.entry}:${k.metric_key}`);
    if (e.factor !== k.factor) p.push(`contract_factor_mismatch:${key}`);
  }
  for (const e of manifest.entries) for (const f of e.collection?.features || []) if (!FEATURE_CONTRACTS[f] || FEATURE_CONTRACTS[f].entry !== e.id) p.push(`listed_feature_without_contract:${e.id}:${f}`);
  return p;
}

// ── collection ──────────────────────────────────────────────────────────────

/**
 * Write one collector page. `page` is the adapter result shape
 * ({ status, reason?, observations: [{ subject_id, quantity, value, unit, observed_at(ms) }], subrequests }).
 * `expected`: [{ subject_id, metric_key }] the run asked for; on a failed page
 * each is recorded as `unavailable` at the attempt time with the failure reason,
 * so a provider failure is a recorded attempt, never a zero or a carried value.
 * `curated` (for curated_record inputs): { as_of, review_by, source, author_role } per record.
 * Returns counts and the measured cost of the run.
 */
export async function collectRiskPage(db, page, { source_id, source_class, evidence, subject_type = 'asset', ingested_at, run_id, expected = [], units = {}, curated = null, cpuClock = defaultCpuClock }) {
  const t0 = cpuClock();
  const out = { subrequests: page.subrequests ?? 0, page_status: page.status, written: 0, replayed: 0, revisions: 0, unavailable: 0, rejected: [] };
  const write = async (o, note = null) => {
    try {
      const r = await recordObservation(db, { ...o, subject_type, source_id, source_class, evidence: { ...evidence, ...(curated ? curatedEvidence(curated) : {}), ...(note ? { note } : {}) }, ingested_at, job_run_id: run_id });
      if (!r.inserted) out.replayed++; else if (r.supersedes_id) out.revisions++; else out.written++;
      if (o.status === 'unavailable') out.unavailable++;
    } catch (e) { out.rejected.push({ subject_id: o.subject_id, metric_key: o.metric_key, reason: e.code || e.message }); }
  };
  if (page.status === 'unavailable') {
    out.failure_reason = page.reason || 'unavailable';
    // The failure reason travels in the envelope's non-fact `note`, so the feature can name it.
    for (const x of expected) await write({ subject_id: x.subject_id, metric_key: x.metric_key, unit: units[x.metric_key] || 'unknown', value_text: null, status: 'unavailable', observed_at: ingested_at }, `collector_failure:${out.failure_reason}`);
  } else {
    for (const o of page.observations || []) {
      const valued = o.value != null;
      const status = !valued ? 'unavailable' : Number(o.value) === 0 && isDecimalString(String(o.value)) ? 'observed_zero' : 'observed';
      await write({ subject_id: o.subject_id, metric_key: o.quantity, unit: o.unit || units[o.quantity] || 'unknown', value_text: valued ? String(o.value) : null, status,
        observed_at: new Date(o.observed_at).toISOString() });
    }
  }
  const t1 = cpuClock();
  out.cpu_ms = t0 == null || t1 == null ? null : Math.max(0, t1 - t0);
  return out;
}

/** CPU time where the runtime exposes it (node: process.cpuUsage); null otherwise, never a guess. */
function defaultCpuClock() {
  const p = globalThis.process;
  if (!p || typeof p.cpuUsage !== 'function') return null;
  const u = p.cpuUsage();
  return (u.user + u.system) / 1000;
}

/** Curated records (#182): dated, reviewed, sourced, with an author role. Refused otherwise. */
export const CURATED_FIELDS = Object.freeze(['as_of', 'review_by', 'source', 'author_role']);
export function curatedRecordProblems(r, { as_of } = {}) {
  const p = [];
  for (const f of CURATED_FIELDS) if (!r || typeof r[f] !== 'string' || !r[f]) p.push(`curated_field_missing:${f}`);
  if (p.length) return p;
  if (Number.isNaN(Date.parse(r.as_of))) p.push('curated_as_of_invalid');
  if (Number.isNaN(Date.parse(r.review_by))) p.push('curated_review_by_invalid');
  else if (Date.parse(r.review_by) < Date.parse(r.as_of)) p.push('curated_review_by_before_as_of');
  if (as_of && Date.parse(r.review_by) < Date.parse(as_of)) p.push('curated_review_expired');
  return p;
}
function curatedEvidence(r) {
  const p = curatedRecordProblems(r);
  if (p.length) throw Object.assign(new Error(p.join(',')), { code: p[0] });
  // evidence.js (S06) requires reviewer and reviewed_at for curated_research; the
  // #182 record fields travel beside them in the envelope (see the S06 request).
  return { reviewer: r.author_role, reviewed_at: r.as_of, review_by: r.review_by, curated_source: r.source, author_role: r.author_role };
}

// ── features ────────────────────────────────────────────────────────────────

/** Gate view of one stored observation row for inputState(). */
function gateView(row) {
  const env = row.envelope_json ? JSON.parse(row.envelope_json) : {};
  return {
    state: row.status === 'unavailable' ? 'unavailable' : undefined,
    value: row.value_text == null ? null : Number(row.value_text),
    as_of: row.observed_at, source_class: row.source_class, review_by: env.review_by || null, licence_id: env.licence_id || null, note: env.note || null,
  };
}

/** Latest observation per source known at as_of (observed and ingested no later than as_of). */
function latestPerSource(rows, as_of) {
  const by = new Map();
  for (const r of rows) {
    if (r.observed_at > as_of || r.ingested_at > as_of) continue;
    const p = by.get(r.source_id);
    if (!p || r.observed_at > p.observed_at || (r.observed_at === p.observed_at && r.revision > p.revision)) by.set(r.source_id, r);
  }
  return [...by.values()].sort((a, b) => (a.source_id < b.source_id ? -1 : 1));
}

/** Exact decimal string for a computed number; never exponent notation. */
function dec(x) {
  if (!Number.isFinite(x)) return null;
  let s = String(Number(x.toPrecision(15)));
  if (/e/i.test(s)) s = x.toFixed(20).replace(/0+$/, '').replace(/\.$/, '');
  return s === '-0' ? '0' : s;
}

/**
 * Pure: one feature row from the observation rows of its dataset.
 * opts: { as_of, manifest, register, budgets, chain_family, published_reads }.
 */
export function computeFeature(feature_key, rows, { subject_type, subject_id, as_of, manifest, register = REPO_LICENCE_REGISTER, budgets = {}, chain_family = null, published_reads = [] }) {
  const k = FEATURE_CONTRACTS[feature_key];
  const e = manifest.entries.find((x) => x.id === k.entry);
  const considered = latestPerSource(rows.filter((r) => r.metric_key === k.metric_key), as_of);
  const judged = considered.map((r) => {
    const o = gateView(r);
    const grant = register[o.licence_id] ? [o.source_class] : [];
    return { r, state: inputState(e, o, { as_of, budget: budgets[e.id], grant, chain_family, published_reads }) };
  });
  const counted = judged.filter((j) => COUNTED.includes(j.state));
  const missingness = judged.filter((j) => !COUNTED.includes(j.state)).map((j) => {
    const note = j.state === 'unavailable' ? gateView(j.r).note : null;
    return { source_id: j.r.source_id, metric_key: k.metric_key, status: j.state, ...(note ? { reason: note } : {}) };
  });
  if (!considered.length) missingness.push({ metric_key: k.metric_key, status: 'missing' });
  const times = (counted.length ? counted : judged).map((j) => j.r.observed_at).sort();
  const window_start = times[0] || as_of, window_end = times[times.length - 1] || as_of;
  let value = null, status;
  if (counted.length) {
    const vals = counted.map((j) => j.r.value_text);
    if (k.rule === 'latest') value = counted.slice().sort((a, b) => (a.r.observed_at < b.r.observed_at ? 1 : a.r.observed_at > b.r.observed_at ? -1 : a.r.source_id < b.r.source_id ? -1 : 1))[0].r.value_text;
    else if (k.rule === 'first_source') value = vals[0];
    else if (k.rule === 'source_count') value = String(counted.length);
    else if (k.rule === 'source_spread') {
      const n = vals.map(Number), lo = Math.min(...n), hi = Math.max(...n);
      if (lo > 0) value = dec((hi - lo) / lo); else missingness.push({ metric_key: k.metric_key, status: 'spread_base_not_positive' });
    }
    status = value == null ? 'insufficient' : missingness.length ? 'partial' : 'observed';
  } else {
    status = judged.length && judged.every((j) => j.state === 'unavailable') ? 'unavailable' : 'insufficient';
  }
  return {
    subject_type, subject_id, feature_key, definition_version: FEATURE_DEFINITION_VERSION, value_text: value, unit: k.unit, status,
    window_start, window_end, sampling: { rule: k.rule, sources_considered: judged.length, sources_counted: counted.length },
    computed_at: as_of, age_seconds: Math.max(0, Math.floor((Date.parse(as_of) - Date.parse(window_end)) / 1000)),
    missingness, disagreement: null,
    input_observation_ids: judged.map((j) => j.r.observation_id).sort(),
  };
}

/** Pure: every contracted feature for one subject from rows keyed by metric_key. */
export function computeFeatures(rowsByMetric, opts) {
  return Object.keys(FEATURE_CONTRACTS).sort().map((key) => computeFeature(key, rowsByMetric[FEATURE_CONTRACTS[key].metric_key] || [], opts));
}

async function readRows(db, subject, as_of) {
  const out = {};
  for (const m of metricKeysFor()) out[m] = await observationsAsOf(db, { subject_type: subject.subject_type, subject_id: subject.subject_id, metric_key: m }, as_of);
  return out;
}

/**
 * Compute and store the features of one subject at as_of. Returns the rows
 * written (with feature_id) and the subject's coverage record.
 */
export async function computeAndRecord(db, subject, as_of, opts) {
  const rows = await readRows(db, subject, as_of);
  const feats = computeFeatures(rows, { ...opts, ...subject, as_of });
  const written = [];
  for (const f of feats) {
    const { input_observation_ids, ...row } = f;
    const feature_id = await recordFeature(db, row, input_observation_ids);
    written.push({ feature_id, ...f });
  }
  return { features: written, coverage: subjectCoverage(rows, { ...opts, ...subject, as_of }) };
}

/**
 * Coverage record (evidence-manifest.js coverageRecord) for one subject: for
 * each manifest entry of the class, the latest counted observation of its
 * datasets, else the latest observation; licences are per observation.
 */
export function subjectCoverage(rowsByMetric, { subject_id, as_of, manifest, class_label = 'protocol_token', register = REPO_LICENCE_REGISTER, budgets = {}, chain_family = null, published_reads = [] }) {
  const obs = {}, licences = {};
  for (const e of manifest.entries.filter((x) => x.class_label === class_label)) {
    const metrics = metricKeysFor([e.id]);
    const cands = metrics.flatMap((m) => latestPerSource(rowsByMetric[m] || [], as_of)).map((r) => ({ r, o: gateView(r) }))
      .map((x) => ({ ...x, state: inputState(e, x.o, { as_of, budget: budgets[e.id], grant: register[x.o.licence_id] ? [x.o.source_class] : [], chain_family, published_reads }) }))
      .sort((a, b) => (a.r.observed_at < b.r.observed_at ? 1 : a.r.observed_at > b.r.observed_at ? -1 : a.r.source_id < b.r.source_id ? -1 : 1));
    const pick = cands.find((x) => COUNTED.includes(x.state)) || cands[0];
    if (!pick) continue;
    obs[e.id] = pick.o;
    licences[e.id] = register[pick.o.licence_id] ? [pick.o.source_class] : [];
  }
  const rec = coverageRecord(manifest, class_label, subject_id, obs, { as_of, budgets, licences, chain_family, published_reads });
  const sources = new Set();
  for (const m of Object.keys(rowsByMetric)) for (const r of latestPerSource(rowsByMetric[m], as_of)) {
    const e = manifest.entries.find((x) => x.id === Object.values(FEATURE_CONTRACTS).find((k) => k.metric_key === m)?.entry);
    if (e && COUNTED.includes(inputState(e, gateView(r), { as_of, budget: budgets[e.id], grant: register[gateView(r).licence_id] ? [r.source_class] : [], chain_family, published_reads }))) sources.add(r.source_id);
  }
  return { ...rec, counted_sources: [...sources].sort() };
}
