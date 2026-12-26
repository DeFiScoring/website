// worker/lib/cohort-assembly.js
// ----------------------------------------------------------------------------
// From stored rows to a rank snapshot's declared input (#165, #169, #170).
//
// The kernels are separate and pure: inclusion (#153), source policy (#161),
// netting (#164), selection (#169), snapshot (#165), coverage (#167). This
// module is the join between them:
//
//   readUniverse(db, { at, knownAt })  reads D1; decides nothing
//   assembleCohort(universe, options)  pure; same rows in any order, same result
//
// Two times, never mixed:
//   at       what the figures describe (valid time and observed time)
//   knownAt  what had been recorded by then. knownAt = the publication time
//            replays a snapshot as published; a later knownAt gives the
//            corrected view of the same `at`, for a restatement.
//
// Nothing here publishes. worker/lib/publication-gate.js does, and refuses by
// default. No threshold is supplied here: an uncalibrated source policy, a
// missing age budget or a missing policy version stops the assembly.
// Contract: docs/data-contracts/cohort-assembly.md.
// ----------------------------------------------------------------------------

import { _internals as R, registryAvailable } from './registry.js';
import { assetStatusFrom } from './registry-lifecycle.js';
import { classify } from './classification.js';
import { decisionsAt, policyAt, REASONS as INCLUSION_REASONS } from './inclusion.js';
import { selectInputs, sourcePolicyAt, uncalibrated } from './source-policy.js';
import { nettedUniverse, NETTING_RULES_VERSION, WITHHELD_STATUSES } from './supply-netting.js';
import { chainIndex, chainOf, coverageLegs } from './deployment-chains.js';
import { selectCohort } from './cohort-selection.js';
import { ESCROW_PROBLEMS, escrowTotals, readEscrows } from './escrow.js';

export const COHORT_ASSEMBLY_VERSION = '1.2.0';

export const REFUSALS = Object.freeze({
  registryUnavailable: 'registry-unavailable',
  noInclusionPolicy: 'no-inclusion-policy-in-force',
  noSourcePolicy: 'no-source-policy-in-force',
  notCalibrated: 'policy-not-calibrated',
});

/**
 * Owner decision, 2026-12-23: a token whose primary class is `rwa` is ranked
 * only in the RWA cohorts (#171), never here, so an issuer-stated value is not
 * ordered against market prices. The primary class decides: a stablecoin that
 * also carries the `rwa` label is counted once, in this cohort (cohort-transforms.js).
 */
export const SEPARATE_COHORT_REASON = 'separate-rwa-cohort';

const SUBJECT_TYPE = 'asset'; // fungible only; NFT collections have their own cohort and measure (#172)
const iso = (ms) => new Date(ms).toISOString();
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const group = (rows, keyOf) => {
  const m = new Map();
  for (const r of rows) { const k = keyOf(r); if (m.has(k)) m.get(k).push(r); else m.set(k, [r]); }
  return m;
};
const needTime = (name, v) => {
  if (!Number.isSafeInteger(v) || v < 0) throw new TypeError(`${name} must be unix ms (integer)`);
  return v;
};

// ---- D1 reads ------------------------------------------------------------------

// The newest rows of each series as of (at, knownAt). RANK keeps every row
// tied at that instant, so a source that contradicts itself is seen as such
// instead of being settled by row order. A row replaced by a restatement
// recorded by knownAt is not read.
const latestRows = (table, series) => `SELECT * FROM (
    SELECT o.*, RANK() OVER (PARTITION BY ${series} ORDER BY o.observed_at DESC) AS recency FROM ${table} o
     WHERE o.subject_type = '${SUBJECT_TYPE}' AND o.observed_at <= ? AND o.ingested_at <= ?
       AND NOT EXISTS (SELECT 1 FROM ${table} r WHERE r.supersedes = o.obs_id AND r.ingested_at <= ?)
  ) WHERE recency = 1 ORDER BY obs_id`;

/**
 * Every stored row an assembly needs, as of `at` and as known at `knownAt`.
 * A fixed number of statements, whatever the size of the catalogue.
 */
export async function readUniverse(db, { at, knownAt }) {
  needTime('at', at); needTime('knownAt', knownAt);
  if (!(await registryAvailable(db))) return { status: 'refused', reason: REFUSALS.registryUnavailable, at, knownAt };
  const all = async (sql, ...b) => (await db.prepare(sql).bind(...b).all()).results || [];
  const b = R.asOfBinds(at, knownAt);
  const [assets, events, labels, deployments, edges, decisions, prices, supplies, disputes, escrows] = await Promise.all([
    all(`SELECT * FROM registry_assets WHERE asset_kind = 'fungible' AND valid_from <= ? AND recorded_at <= ? ORDER BY id`, at, knownAt),
    all(`SELECT row_ref, after_json, evidence_locator FROM registry_events WHERE table_name = 'registry_assets' AND recorded_at <= ? ORDER BY id`, knownAt),
    all(`SELECT * FROM registry_labels WHERE ${R.AS_OF_SQL} ORDER BY subject_id, id`, ...b),
    all(`SELECT * FROM registry_deployments WHERE provisional = 0 AND ${R.AS_OF_SQL} ORDER BY id`, ...b),
    all(`SELECT * FROM registry_relationships WHERE valid_from <= ? AND recorded_at <= ? ORDER BY id`, at, knownAt),
    decisionsAt(db, at),
    all(latestRows('price_observations', 'o.subject_id, o.source_id, o.quote_currency'), at, knownAt, knownAt),
    all(latestRows('supply_observations', "o.subject_id, o.source_id, o.definition, COALESCE(o.chain_ref, '')"), at, knownAt, knownAt),
    all(`SELECT DISTINCT q.subject_id FROM correction_requests q
           JOIN correction_actions a ON a.action_id = (SELECT MAX(action_id) FROM correction_actions WHERE request_id = q.request_id AND recorded_at <= ?)
          WHERE q.duplicate_of IS NULL AND a.disputed = 1 AND a.state IN ('received', 'needs-evidence', 'under-review') ORDER BY q.subject_id`, knownAt),
    readEscrows(db, { at, knownAt }),
  ]);
  // A closure recorded after knownAt had not happened yet as far as this view knows.
  const asKnown = (r) => (r.closed_at != null && r.closed_at > knownAt
    ? { ...r, valid_to: null, closed_at: null, ...(r.state === 'closed' ? { state: 'current' } : {}) } : r);
  const byAsset = group(events, (e) => e.row_ref);
  return {
    status: 'ok', at, knownAt,
    assets: assets.map(asKnown).map((a) => ({ ...a, lifecycle: assetStatusFrom(byAsset.get(a.id) || [], a, at).status })),
    labels,
    // Withdrawn means the deployment never held (a reorganised block): it is
    // dropped once that is known, and kept in an earlier view.
    deployments: deployments.filter((d) => !(d.status === 'withdrawn' && d.closed_at != null && d.closed_at <= knownAt)),
    relationships: edges.map(asKnown),
    decisions: [...decisions.values()].filter((d) => d.subject_type === SUBJECT_TYPE),
    prices, supplies, escrows,
    disputed: disputes.map((r) => r.subject_id),
  };
}

// ---- assembly ------------------------------------------------------------------

const tokens = (o) => ({ base: o.amount_base, decimals: o.decimals });
const sameAmount = (a, b) => {
  const s = Math.max(a.decimals, b.decimals);
  return BigInt(a.base) * 10n ** BigInt(s - a.decimals) === BigInt(b.base) * 10n ** BigInt(s - b.decimals);
};
const minus = (a, legs) => {
  const s = Math.max(a.decimals, ...legs.map((l) => l.decimals));
  const up = (x) => BigInt(x.base) * 10n ** BigInt(s - x.decimals);
  return { int: legs.reduce((t, l) => t - up(l), up(a)), decimals: s };
};

/**
 * The supply that ranks one asset, and the netting entries that let a reader
 * replay it from the cited rows (#164 per-leg contract).
 *
 * One deployment: the chosen supply is that leg. Several: the chosen supply
 * is a whole-asset figure (no chain named), and it must agree exactly with
 * the per-chain legs, either as the gross figure (minus the bridged legs) or
 * as the net one. Anything else is unreconciled and carries no supply, but
 * still lists the legs that were excluded, so a withheld row shows them too.
 */
function rankedSupply(row, whole, legRows, escrow) {
  // What a bridged leg cites, so the gate can check its backing again.
  const backing = (e) => (escrow.get(e.deploymentId)?.obs_ids ? { minted_obs_id: legRows.get(e.deploymentId)?.obs_id ?? null, escrow_obs_ids: escrow.get(e.deploymentId).obs_ids } : {});
  const listed = row.excluded.map((e) => ({ deployment_id: e.deploymentId, reason: e.reason, backed_by: e.backed_by ?? null, ...backing(e) }));
  if (WITHHELD_STATUSES.includes(row.status)) return { unreconciled: row.reasons.join(',') || row.status, netted: listed };
  if (!whole) return { netted: listed };
  if (sameAmount(tokens(whole), row.counted)) {
    return { supply: tokens(whole), netted: listed };
  }
  const bridged = row.excluded.map((e) => ({ e, o: legRows.get(e.deploymentId) }));
  if (bridged.length && bridged.every((x) => x.o)) {
    const net = minus(tokens(whole), bridged.map((x) => tokens(x.o)));
    if (net.int > 0n && sameAmount({ base: net.int.toString(), decimals: net.decimals }, row.counted)) {
      return {
        supply: { base: net.int.toString(), decimals: net.decimals },
        netted: bridged.map(({ e, o }) => ({ supply_obs_id: o.obs_id, amount_base: o.amount_base, decimals: o.decimals, chain: o.chain_ref, deployment_id: e.deploymentId, reason: e.reason, backed_by: e.backed_by ?? null, ...backing(e) })),
      };
    }
  }
  return { unreconciled: 'whole-asset-supply-does-not-match-its-legs', netted: listed };
}

/**
 * assembleCohort(universe, {
 *   cohort_id, size, max_observation_age_s,
 *   sources,            // source registry entries for the source policy (#161)
 *   sourcePolicy?,      // default: the published version in force at `at`
 *   crawl,              // { complete, reason? }
 * })
 *
 * Returns { status: 'refused', reason, … } or
 *   { status: 'assembled', version, at, known_at,
 *     input,       buildSnapshot input
 *     selection,   selectCohort result (queue, cut-off)
 *     coverage,    { chains, legs } for computeCoverage
 *     evidence }   per subject: the source policy's full verdict and netting
 */
export function assembleCohort(universe, options) {
  if (universe?.status !== 'ok') return { status: 'refused', reason: universe?.reason ?? REFUSALS.registryUnavailable };
  const { at, knownAt } = universe;
  const { cohort_id, size, max_observation_age_s: maxAge, sources, crawl } = options || {};
  if (!Number.isInteger(maxAge) || maxAge <= 0) throw new TypeError('max_observation_age_s must be a positive integer');
  if (!Array.isArray(sources)) throw new TypeError('sources (the source registry) is required');
  const inclusionPolicy = policyAt(at);
  if (!inclusionPolicy) return { status: 'refused', reason: REFUSALS.noInclusionPolicy };
  const policy = options.sourcePolicy ?? sourcePolicyAt(at);
  if (!policy) return { status: 'refused', reason: REFUSALS.noSourcePolicy };
  const missing = uncalibrated(policy);
  if (missing.length) return { status: 'refused', reason: REFUSALS.notCalibrated, policy_version: policy.version, missing };

  const labels = group(universe.labels, (r) => r.subject_id);
  const deps = group(universe.deployments, (d) => d.asset_id);
  const prices = group(universe.prices, (r) => r.subject_id);
  const supplies = group(universe.supplies, (r) => r.subject_id);
  const decisions = new Map(universe.decisions.map((d) => [d.subject_id, d]));
  const disputed = new Set(universe.disputed);

  // An asset that had ended, or been delisted, by `at` keeps a dated row and is never a candidate.
  const ended = [], live = [];
  for (const a of [...universe.assets].sort((x, y) => cmp(x.id, y.id))) {
    ((a.valid_to != null && a.valid_to <= at) || a.lifecycle === 'delisted' ? ended : live).push(a);
  }

  const facts = new Map(), netAssets = [], netSupplies = [];
  for (const a of live) {
    const ds = deps.get(a.id) || [];
    const cls = classify(labels.get(a.id) || []).primary;
    const mine = supplies.get(a.id) || [];
    const pick = (rows) => selectInputs({ class: cls, at, prices: prices.get(a.id) || [], supplies: rows, sources, policy });
    // With one deployment a figure for its chain is the whole asset. With
    // several it is one leg, and must never stand in for the whole.
    const onlyChain = ds.length === 1 ? chainOf(ds[0]) : null;
    const verdict = pick(mine.filter((s) => s.chain_ref == null || s.chain_ref === onlyChain));
    const find = (rows, id) => rows.find((r) => r.obs_id === id) ?? null;
    const price = verdict.chosen.price ? find(prices.get(a.id), verdict.chosen.price.obs_id) : null;
    const whole = verdict.chosen.supply ? find(mine, verdict.chosen.supply.obs_id) : null;

    const legRows = new Map(), legVerdicts = {};
    const perChain = group(ds, chainOf);
    for (const d of ds) {
      let row = null;
      if (onlyChain) row = whole;
      // Two deployments on one chain: a figure for the chain cannot be split.
      else if (perChain.get(chainOf(d)).length === 1) {
        const v = pick(mine.filter((s) => s.chain_ref === chainOf(d)));
        legVerdicts[d.id] = v;
        row = v.chosen.supply ? find(mine, v.chosen.supply.obs_id) : null;
      }
      if (row) {
        legRows.set(d.id, row);
        netSupplies.push({ subject_id: d.id, measure: 'circulating', ...tokens(row), observed_at: row.observed_at, status: 'observed' });
      }
    }
    const dec = decisions.get(a.id) || null;
    netAssets.push({ id: a.id, deployments: ds.map((d) => ({ id: d.id, decimals: d.decimals, status: 'active' })),
      ...(dec && dec.decision !== 'included' ? { exclusion: { reason: dec.reasons.join(',') || dec.decision } } : {}) });
    facts.set(a.id, { a, cls, verdict, price, whole, legRows, legVerdicts, dec });
  }
  // Locked balances, for legs with an open bridge edge only. The escrow has to
  // be on the deployment that edge names, or on any other one of the asset
  // when the edge names the asset itself.
  const backing = new Map(), owner = new Map([...facts.keys()].flatMap((id) => (deps.get(id) || []).map((d) => [d.id, id])));
  for (const e of universe.relationships) {
    if (e.kind !== 'bridged_from' || (e.valid_to != null && e.valid_to <= at)) continue;
    const own = owner.get(e.from_id);
    if (!own) continue;
    const others = deps.get(own).map((d) => d.id).filter((id) => id !== e.from_id);
    backing.set(e.from_id, new Set(others.filter((id) => e.to_id === own || id === e.to_id)));
  }
  const escrow = escrowTotals(universe.escrows || [], { backing, at, maxAgeMs: maxAge * 1000 });
  for (const [leg, t] of escrow) {
    if (!t.problem) netSupplies.push({ subject_id: leg, measure: 'escrow', base: t.base, decimals: t.decimals, observed_at: t.observed_at, status: 'observed' });
  }
  const net = nettedUniverse(netAssets, universe.relationships, netSupplies, {}, { asOf: at });

  const candidates = [], stale = new Set(), evidence = {};
  for (const row of net.rows) {
    const { cls, verdict, price, whole, legRows, legVerdicts, dec } = facts.get(row.assetId);
    const tooOld = (o) => o && at - o.observed_at > maxAge * 1000;
    const legObs = [...legRows.values()];
    const locked = Object.fromEntries((deps.get(row.assetId) || []).filter((d) => escrow.has(d.id)).map((d) => [d.id, escrow.get(d.id)]));
    const escrowIs = (problem) => Object.values(locked).some((t) => t.problem === problem);
    const isStale = escrowIs(ESCROW_PROBLEMS.stale) || [verdict, ...Object.values(legVerdicts)].some((v) => v.verdict === 'stale-input' && !v.computable)
      || [price, whole, ...legObs].some(tooOld);
    if (isStale) stale.add(row.assetId);
    const s = rankedSupply(row, whole, legRows, escrow);
    // Counted through what it represents: ranking it too would expose the same value twice.
    const duplicate = row.representation?.of && !WITHHELD_STATUSES.includes(row.status);
    const inclusion = !dec ? { decision: 'pending', reasons: [INCLUSION_REASONS.notEvaluated] }
      : dec.decision === 'included' && duplicate ? { decision: 'excluded', reasons: [INCLUSION_REASONS.duplicateRepresentation] }
      : dec.decision === 'included' && cls === 'rwa' ? { decision: 'excluded', reasons: [SEPARATE_COHORT_REASON] }
      : { decision: dec.decision, reasons: dec.reasons };
    const usedLegs = (s.netted || []).filter((e) => e.supply_obs_id).map((e) => legVerdicts[e.deployment_id]);
    const used = [verdict, ...usedLegs];
    const flags = {
      ...(disputed.has(row.assetId) ? { underCorrection: true } : {}),
      ...(used.some((v) => v.flags.includes('licence-restricted')) ? { licenceRestricted: true } : {}),
      ...([verdict, ...Object.values(legVerdicts)].some((v) => v.verdict === 'conflicting') || escrowIs(ESCROW_PROBLEMS.contradictory) ? { conflictingSources: true } : {}),
      ...(s.unreconciled && whole && !isStale ? { unreconciled: true } : {}),
    };
    candidates.push({
      subject: { subject_type: SUBJECT_TYPE, subject_id: row.assetId }, inclusion, flags,
      price: price && !isStale ? { amount: price.price, currency: price.quote_currency, observed_at: iso(price.observed_at) } : null,
      supply: s.supply && !isStale ? { ...s.supply, observed_at: iso(Math.min(whole.observed_at, ...(s.netted || []).filter((e) => e.supply_obs_id).map((e) => legRows.get(e.deployment_id).observed_at))) } : null,
      inputs: {
        price_obs_id: price?.obs_id ?? null, supply_obs_id: whole?.obs_id ?? null,
        source_verdict: verdict.verdict, source_flags: verdict.flags, price_basis: verdict.chosen.price?.tier ?? null, class: cls ?? null,
        netting_status: row.status, ...(s.unreconciled ? { netting_reason: s.unreconciled } : {}), netted: s.netted ?? [],
        ...(row.representation?.of ? { represents: { kind: row.representation.kind, of: row.representation.of } } : {}),
      },
    });
    evidence[row.assetId] = { source: verdict, legs: legVerdicts, netting: row, escrow: locked };
  }

  const selection = selectCohort(candidates, { size });
  // An aged input is given to selection as no input at all, so it cannot take
  // a place in the cohort. Its row then says why, instead of `no-price`.
  const members = selection.members.map((m) => (m.decision === 'eligible' && stale.has(m.subject_id)
    ? { ...m, price: { amount: '0', currency: 'USD', observed_at: null }, supply: { base: '0', decimals: 0, observed_at: null } } : m));
  for (const q of selection.queue) {
    if (q.row_status === 'withheld' && stale.has(q.subject_id) && (q.reason === 'no-price' || q.reason === 'no-attributable-supply')) q.reason = 'stale-input';
  }
  for (const a of ended) {
    members.push({ subject_type: SUBJECT_TYPE, subject_id: a.id, decision: 'tombstoned', reason: a.lifecycle || 'ended',
      inputs: { successor_id: a.valid_to != null ? a.successor_id ?? null : null } });
  }

  const index = chainIndex(universe.deployments);
  return {
    status: 'assembled', version: COHORT_ASSEMBLY_VERSION, at, known_at: knownAt,
    input: {
      cohort_id, snapshot_at: iso(at), max_observation_age_s: maxAge,
      policies: { inclusion: inclusionPolicy.version, source: policy.version, netting: NETTING_RULES_VERSION, selection: selection.version },
      crawl, members,
    },
    selection: { ...selection, members },
    coverage: {
      chains: new Map(live.map((a) => [a.id, [...new Set((deps.get(a.id) || []).map(chainOf))].sort()])),
      ...coverageLegs(net.rows.filter((r) => r.counted), index),
    },
    evidence,
  };
}
