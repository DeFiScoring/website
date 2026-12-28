// worker/lib/publication-gate.js
// ----------------------------------------------------------------------------
// The one decision that lets a built rank snapshot become public (#165, #167,
// #169, #170, #195). Refuses by default: every condition needs a record, a
// missing record is a refusal, and all refusals are returned together so the
// owner sees the whole list and not the first item.
//
// This module sets no threshold and grants no right or approval. It reads
// records that people make. Contract: docs/data-contracts/cohort-assembly.md.
// ----------------------------------------------------------------------------

import { contentHash, assertInvariants, loadCitedObservations, persistSnapshot, restateSnapshot } from './rank-snapshot.js';
import { reconcileSnapshot, explainShadowDiff } from './cohort-selection.js';
import { loadCitedEscrows, unbackedLegs } from './escrow.js';
import { withheldRate } from './cohort-expansion.js';
import { computeCoverage, persistCoverage, ALL_CHAINS } from './coverage.js';
import { derivedDecision, registerProblems } from './licence-register.js';
import { rightDecision } from './source-rights.js';
import { parseDecimal } from './cap-math.js';
import { fencedPublication } from './recovery-fence.js';
import { permitStatement, readWriteFence, refusedByWriteFence } from './publication-fence.js';

export const PUBLICATION_GATE_VERSION = '1.3.0';

/** Where a published rank is served; a cited source must be cleared on each. */
export const PUBLICATION_CHANNELS = Object.freeze(['page', 'api']);
/** A rank is a figure computed from the source. Showing the source's own value is a different right. */
export const PUBLICATION_RIGHTS = Object.freeze(['derive']);

export const NUMERIC_GATES = Object.freeze({
  entity_coverage: { kind: 'min', what: 'ranked / eligible catalogued (#167 entity ratio)' },
  withheld_rate: { kind: 'max', what: 'withheld / eligible in the snapshot' },
  unexplained_rank_changes: { kind: 'max', what: 'rank changes since the previous snapshot with no input behind them' },
});
/** Not set. Each is an owner decision taken from the measured #169 baseline. */
export const UNSET_NUMERIC_GATES = Object.freeze(Object.fromEntries(Object.keys(NUMERIC_GATES).map((k) => [k, null])));

const HASH = /^[0-9a-f]{64}$/;
const text = (v) => typeof v === 'string' && v.trim() !== '';
const time = (v) => (typeof v === 'string' ? Date.parse(v) : NaN);

function over(a, b) {
  const s = Math.max(a.scale, b.scale);
  return a.int * 10n ** BigInt(s - a.scale) > b.int * 10n ** BigInt(s - b.scale);
}

/** A digest of ranks and caps only, for a reviewer who shares no code with the builder. */
export async function rankDigest(rows) {
  const body = rows.filter((r) => r.rank != null).sort((a, b) => a.rank - b.rank)
    .map((r) => `${r.rank}\t${r.subject_type}\t${r.subject_id}\t${r.cap_value}\n`).join('');
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

/**
 * evaluatePublication({
 *   built,            // buildSnapshot result
 *   observations,     // loadPublicationObservations result
 *   coverage,         // { chains, legs } from assembleCohort
 *   previous,         // { rows } of the published predecessor, or null for the first snapshot
 *   register,         // source licence register (source-licences/1)
 *   gates,            // { [gate]: { threshold: 'decimal', decision_ref } }
 *   reconstruction,   // { content_hash, rank_digest, reviewer_kind, reviewer_role, independent, completed_at, evidence_ref }
 *   approval,         // { content_hash, decision: 'go', approver_role, decided_at, decision_ref }
 *   now,              // ISO time of the publication attempt
 * })
 * Returns { decision: 'allowed' | 'refused', content_hash, rank_digest, failing: [{ gate, reason, … }], measured }.
 */
export async function evaluatePublication({ built, observations, coverage = {}, previous, register, gates = UNSET_NUMERIC_GATES, reconstruction = null, approval = null, now }) {
  const at = time(now);
  if (!Number.isFinite(at)) throw new TypeError('now must be an ISO-8601 time');
  const failing = [];
  const fail = (gate, reason, detail = {}) => failing.push({ gate, reason, ...detail });
  const { header, rows } = built;

  // 1. The build itself.
  let sound = true;
  try { assertInvariants(header, rows); } catch (e) { sound = false; console.error('[publication-gate] invariant broken:', e?.message || e); fail('integrity', 'invariant-broken'); }
  if (await contentHash(header, rows) !== header.content_hash) { sound = false; fail('integrity', 'content-hash-mismatch'); }
  if (!header.complete) fail('completeness', header.incomplete_reason || 'incomplete');
  if (!header.n_ranked) fail('completeness', 'no-ranked-rows');
  if (time(header.snapshot_at) > at) fail('integrity', 'snapshot-in-the-future');
  const digest = await rankDigest(rows);

  const rec = reconcileSnapshot({ header, rows, observations });
  if (!rec.ok) fail('reconciliation', 'ranked-rows-do-not-reconcile', { unreconciled: rec.unreconciled.map((u) => ({ subject_id: u.subject_id, reason: u.reason })) });

  // Bridged legs again, from the escrow rows they cite (#164).
  const unbacked = unbackedLegs(header, rows, observations);
  if (unbacked.length) fail('reconciliation', 'bridged-supply-not-backed', { legs: unbacked });

  // 2. Source rights: each source any ranked row cites, on each channel.
  const cited = new Set();
  for (const r of rows.filter((x) => x.rank != null)) {
    const i = typeof r.inputs === 'string' ? JSON.parse(r.inputs) : r.inputs || {};
    for (const [kind, id] of [['price', i.price_obs_id], ['supply', i.supply_obs_id], ['fx', i.fx_obs_id],
      ...(i.netted || []).flatMap((e) => [['supply', e.supply_obs_id], ['supply', e.minted_obs_id], ...(e.escrow_obs_ids || []).map((x) => ['escrow', x])])]) {
      const o = id ? observations[kind]?.get(id) : null;
      if (o) cited.add(o.source_id);
    }
  }
  const problems = registerProblems(register);
  if (problems.length) fail('source-rights', 'register-invalid', { problems });
  else {
    for (const source of [...cited].sort()) {
      const ids = register.licences.filter((l) => l.source === source).map((l) => l.licence_id);
      for (const channel of PUBLICATION_CHANNELS) {
        const d = derivedDecision(register, ids, channel, at);
        if (d.decision === 'withheld') fail('source-rights', d.reason, { source, channel });
      }
      for (const right of PUBLICATION_RIGHTS) for (const id of ids) {
        const d = rightDecision(register, id, right, at);
        if (!d.permitted && d.reason.startsWith('right_')) fail('source-rights', d.reason, { source, right });
      }
    }
  }

  // 3. Numbers, against recorded thresholds only.
  const measured = { entity_coverage: null, withheld_rate: null, unexplained_rank_changes: null };
  if (sound) {
    const cov = computeCoverage({ header, rows, chains: coverage.chains, legs: coverage.legs });
    measured.entity_coverage = cov.metrics.find((m) => m.chain === ALL_CHAINS && m.metric === 'entity')?.ratio ?? null;
    measured.withheld_rate = withheldRate(header);
    if (cov.invariants.unattributed.length) fail('coverage', 'cap-not-attributed-to-a-chain', { subjects: cov.invariants.unattributed });
    if (!cov.invariants.chain_sum_exact) fail('coverage', 'chain-sum-differs-from-cohort-sum');
    if (previous === undefined) fail('numeric', 'previous-snapshot-not-stated', { metric: 'unexplained_rank_changes' });
    else measured.unexplained_rank_changes = previous === null ? '0' : String(explainShadowDiff(previous, { rows }).unexplained.length);
  }
  for (const [metric, def] of Object.entries(NUMERIC_GATES)) {
    const g = gates?.[metric];
    if (g === null || g === undefined) { fail('numeric', 'threshold-not-set', { metric }); continue; }
    const limit = typeof g.threshold === 'string' ? parseDecimal(g.threshold) : null;
    if (!limit) { fail('numeric', 'threshold-not-a-decimal-string', { metric }); continue; }
    if (!text(g.decision_ref)) { fail('numeric', 'threshold-without-decision', { metric }); continue; }
    if (metric === 'unexplained_rank_changes' && previous === undefined) continue; // already refused above
    const v = measured[metric] === null ? null : parseDecimal(measured[metric]);
    if (!v) { fail('numeric', 'not-measured', { metric }); continue; }
    if (def.kind === 'max' ? over(v, limit) : over(limit, v)) fail('numeric', def.kind === 'max' ? 'above-threshold' : 'below-threshold', { metric, measured: measured[metric], threshold: g.threshold });
  }

  // 4. A person outside the build rebuilt exactly these ranks.
  if (!reconstruction) fail('reconstruction', 'not-recorded');
  else {
    if (reconstruction.content_hash !== header.content_hash) fail('reconstruction', 'other-snapshot');
    if (!HASH.test(reconstruction.rank_digest || '') || reconstruction.rank_digest !== digest) fail('reconstruction', 'ranks-differ');
    // An automated or model review does not replace the independent person (#169).
    if (reconstruction.reviewer_kind !== 'human') fail('reconstruction', 'reviewer-not-human');
    if (reconstruction.independent !== true) fail('reconstruction', 'reviewer-not-independent');
    if (!text(reconstruction.reviewer_role) || !text(reconstruction.evidence_ref)) fail('reconstruction', 'record-incomplete');
    const t = time(reconstruction.completed_at);
    if (!(t <= at && t >= time(header.snapshot_at))) fail('reconstruction', 'completed-at-invalid');
  }

  // 5. The designated owner said go, for exactly this content.
  if (!approval) fail('owner-approval', 'not-recorded');
  else {
    if (approval.content_hash !== header.content_hash) fail('owner-approval', 'other-snapshot');
    if (approval.decision !== 'go') fail('owner-approval', 'decision-is-not-go');
    if (approval.approver_role !== 'designated_owner') fail('owner-approval', 'approver-not-designated-owner');
    if (!text(approval.decision_ref)) fail('owner-approval', 'record-incomplete');
    const t = time(approval.decided_at);
    if (!(t <= at && t >= time(header.snapshot_at))) fail('owner-approval', 'decided-at-invalid');
    else if (reconstruction && !(t >= time(reconstruction.completed_at))) fail('owner-approval', 'decided-before-reconstruction');
  }

  return { version: PUBLICATION_GATE_VERSION, decision: failing.length ? 'refused' : 'allowed', content_hash: header.content_hash, rank_digest: digest, measured, failing };
}

/** The published snapshot just before `built` in its cohort: { rows }, or null for the first. */
async function publishedBefore(db, header) {
  const h = await db.prepare(
    `SELECT snapshot_id FROM rank_snapshots WHERE cohort_id = ? AND snapshot_at < ? AND status = 'published'
      ORDER BY snapshot_at DESC, revision DESC LIMIT 1`).bind(header.cohort_id, header.snapshot_at).first();
  if (!h) return null;
  return { rows: (await db.prepare('SELECT * FROM rank_snapshot_rows WHERE snapshot_id = ?').bind(h.snapshot_id).all()).results || [] };
}

/** Everything the ranked rows cite: prices, supplies, FX and locked balances. */
export async function loadPublicationObservations(db, rows) {
  const cited = await loadCitedObservations(db, rows), { minted, escrow } = await loadCitedEscrows(db, rows);
  return { ...cited, supply: new Map([...minted, ...cited.supply]), escrow };
}

/** A snapshot's place, which its corrections share, and its exact content: what the recovery journal records. */
export const publicationKey = (h) => `${h.cohort_id}@${h.snapshot_at}`;
export const publicationRef = (h) => `snapshot:${publicationKey(h)}#${h.content_hash}`;

const fenceRefusal = (gate, reason) => ({ ...gate, decision: 'refused', failing: [{ gate: 'restoration-fence', reason }] });

/** The public snapshots in D1, as publicationGaps() compares them with the journal. */
export async function publishedRefs(db) {
  const { results } = await db.prepare(`SELECT cohort_id, snapshot_at, content_hash FROM rank_snapshots
    WHERE status IN ('published', 'restated', 'superseded') ORDER BY cohort_id, snapshot_at, revision`).all();
  return (results || []).map((h) => ({ ref: publicationRef(h), key: publicationKey(h) }));
}

/**
 * After a restore: what is public in D1, and the copy of the generation that
 * was in force before the rows were read. No writer of an older generation can
 * add a row after that, so publicationGaps() misses none. Run syncWriteFence()
 * first; reconcile() refuses otherwise.
 */
export async function publishedSnapshots(db) {
  const write_fence = await readWriteFence(db);
  return { write_fence, rows: await publishedRefs(db) };
}

/**
 * Publish, or restate with { restates, note }. The cited observations and the
 * previous snapshot are read here, not taken from the caller. A refusal
 * writes nothing.
 *
 * `control` is the recovery control record (recovery-fence.js, #755). Without
 * it, or while a restore is being checked, the gate refuses: a snapshot is
 * public only once it passed the fence and is on record outside D1. The write
 * tests the generation again, in its own batch (publication-fence.js).
 *
 * The snapshot's coverage rows (#167) are stored with it. If that write fails
 * after the snapshot was stored, the error is thrown, and running the same
 * publication again stores the missing rows and nothing else.
 *
 * `archive(built)` writes the immutable copy (snapshot-archive.js). It runs
 * once the gate allows and before anything becomes public; unless it answers
 * { ok: true }, the result is 'not-archived' and nothing is published.
 */
export async function publishSnapshot(db, built, records, { now, restates = null, note = null, control = null, archive = null } = {}) {
  const gate = await evaluatePublication({
    ...records, built, now,
    observations: await loadPublicationObservations(db, built.rows),
    previous: await publishedBefore(db, built.header),
  });
  if (gate.decision !== 'allowed') return { result: 'refused-by-gate', gate };
  const { header, rows } = built;
  const done = await fencedPublication(control, { ref: publicationRef(header), key: publicationKey(header), now }, async (generation) => {
    const guard = (id) => [permitStatement(db, id, { generation, now })];
    const copy = archive ? await archive(built) : null;
    if (archive && copy?.ok !== true) return { public: false, value: { result: 'not-archived', gate, archive: copy } };
    let write;
    try {
      write = restates ? await restateSnapshot(db, restates, built, { note, now, guard }) : await persistSnapshot(db, built, { now, guard });
    } catch (e) {
      if (!refusedByWriteFence(e)) throw e;
      return { public: false, value: { result: 'refused-by-gate', gate: fenceRefusal(gate, 'stale_generation_at_write') } };
    }
    if (write.result !== 'applied' && write.result !== 'no-op') return { public: false, value: { ...write, gate } };
    const { chains, legs, references } = records.coverage ?? {};
    const metrics = computeCoverage({ header, rows, chains, legs, references });
    const stored = await persistCoverage(db, { ...header, snapshot_id: write.snapshot_id }, metrics, { now, guard });
    return { public: true, value: { ...write, gate, coverage: stored.result, ...(copy ? { archive: copy } : {}) } };
  });
  if (!done.ok) {
    return { result: 'refused-by-gate', gate: fenceRefusal(gate, done.error) };
  }
  return { ...done.value, fence: { generation: done.generation, current: done.current } };
}
