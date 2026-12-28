// worker/lib/crosswalk-store.js — durable crosswalk findings, the provider
// run ledger and the coverage summary (#154). Migration 0058.
// ----------------------------------------------------------------------------
// reconcile.js is the pure diff. This module stores what it found:
//
//   recordRun()        one ledger row per provider listing, and the findings,
//                      in one atomic batch. Replaying a run id writes nothing.
//   priorFor()         the `prior` argument for the next reconcile() call,
//                      rebuilt from the ledger (delisting counters).
//   closeFinding()     a steward accepts or dismisses an open finding.
//   coverageSummary()  per provider and chain, as of T, reconciled to the
//                      registry's own deployment totals.
//
// Rules:
//   - Nothing here writes a registry_* table. A finding is a report; a mapping
//     changes only through registry.js (crosswalk-apply.js, steward closeRow).
//   - Only a complete run clears a finding, and only a finding whose every
//     provider ran complete in this batch and did not report it again. A
//     partial, unavailable or silent run clears nothing (also a CHECK).
//   - Once a steward accepts or dismisses a dedupe key, the same finding is
//     not reopened by later runs (it is counted as suppressed). A cleared
//     finding that recurs opens a new occurrence; the old row stays.
//   - The store needs every finding the diff saw, so reconcile() must be
//     called with openFindingKeys empty (priorFor() does that). A result
//     computed against earlier keys is refused: it would look like a
//     resolution of everything it skipped.
// ----------------------------------------------------------------------------

import { RECONCILE_VERSION, FINDING_TYPES, RUN_STATUS } from './reconcile.js';
import { listingEvidence } from './crosswalk-apply.js';
import { _internals as R } from './registry.js';
import { freshness, FRESHNESS } from './freshness.js';

export const CROSSWALK_STORE_VERSION = '1.0.0';
export const FINDING_STATES = Object.freeze(['open', 'cleared', 'accepted', 'dismissed']);
export const STEWARD_CLOSE_STATES = Object.freeze(['accepted', 'dismissed']);
export const STORE_TABLES = Object.freeze(['crosswalk_runs', 'crosswalk_findings']);

const SUBJECT_ID_RE = /^(ast|col|dep|ent|prt)_[0-9a-hjkmnp-tv-z]+$/;
const STEWARD_RE = /^steward:.+$/;
const KEY_CHUNK = 90; // binds per IN (...) list, under D1's 100-parameter limit
const isMs = (v) => Number.isSafeInteger(v) && v >= 0;

export class CrosswalkStoreError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/**
 * True when migration 0058 has been applied to this database. The statement
 * fails when a table is missing, and looks up a row id no table has, so it
 * scans nothing. Asking sqlite_master scans the whole schema.
 */
export async function storeAvailable(db) {
  try {
    await db.prepare(`SELECT 1 FROM ${STORE_TABLES.join(', ')} WHERE ${STORE_TABLES.map((t) => `${t}.rowid = 0`).join(' AND ')} LIMIT 0`).first();
    return true;
  } catch { return false; }
}

const providersOf = (finding) => String(finding.provider).split('+');
const subjectsOf = (finding) => [...new Set((finding.sides || []).map((s) => s.value).filter((v) => SUBJECT_ID_RE.test(String(v))))].sort();
function detailOf(f) {
  const out = {};
  for (const k of ['reason', 'action', 'complete_runs_missing']) if (f[k] !== undefined) out[k] = f[k];
  return out;
}

async function rowsByKeys(db, keys) {
  const out = [];
  for (let i = 0; i < keys.length; i += KEY_CHUNK) {
    const part = keys.slice(i, i + KEY_CHUNK);
    const { results } = await db.prepare(
      `SELECT id, dedupe_key, state FROM crosswalk_findings WHERE dedupe_key IN (${part.map(() => '?').join(',')}) ORDER BY dedupe_key, id`,
    ).bind(...part).all();
    out.push(...results);
  }
  return out;
}

/**
 * Store one reconcile() result.
 *   runId       job run id (#109); with the provider it is the ledger key
 *   result      reconcile(listings, registry, priorFor(...)) output
 *   listings    the listings that result was computed from
 *   recordedAt  unix ms; recordedBy: job run id or 'steward:<id>'
 * Returns { status: 'applied' | 'no-op', runs: [...], opened, reobserved,
 * suppressed, cleared } or { status: 'rejected-conflict', error } when a
 * concurrent writer won.
 */
export async function recordRun(db, { runId, result, listings, recordedAt, recordedBy }) {
  if (typeof runId !== 'string' || !runId) throw new CrosswalkStoreError('BAD_VALUE', 'runId is required');
  if (!isMs(recordedAt)) throw new CrosswalkStoreError('BAD_VALUE', 'recordedAt must be unix ms');
  if (typeof recordedBy !== 'string' || !recordedBy) throw new CrosswalkStoreError('BAD_VALUE', 'recordedBy is required');
  if (!result || !result.runs || !Array.isArray(result.findings) || !result.next) throw new CrosswalkStoreError('BAD_VALUE', 'result must be a reconcile() output');
  if (result.version !== RECONCILE_VERSION) throw new CrosswalkStoreError('BAD_VERSION', `reconcile ${result.version}; the store expects ${RECONCILE_VERSION}`);
  const runKeys = new Set(result.findings.map((f) => f.dedupe_key));
  if ((result.next.openFindingKeys || []).some((k) => !runKeys.has(k))) {
    throw new CrosswalkStoreError('PRIOR_DEDUPE', 'reconcile() was given openFindingKeys; call it with priorFor() so every finding it sees reaches the store');
  }
  for (const f of result.findings) {
    if (!FINDING_TYPES.includes(f.type)) throw new CrosswalkStoreError('BAD_VALUE', `finding type ${f.type}`);
  }
  const byProvider = new Map((listings || []).map((l) => [l.provider, l]));
  const providers = Object.keys(result.runs).sort();
  for (const p of providers) {
    if (!byProvider.has(p)) throw new CrosswalkStoreError('BAD_VALUE', `no listing given for provider ${p}`);
  }
  if (!(await storeAvailable(db))) return { status: 'unavailable', reason: 'crosswalk_tables_missing' };

  // Idempotent on the run id: a replay writes nothing.
  const { results: existing } = await db.prepare(
    'SELECT provider FROM crosswalk_runs WHERE run_id = ? ORDER BY provider').bind(runId).all();
  if (existing.length) {
    const same = existing.length === providers.length && existing.every((r, i) => r.provider === providers[i]);
    return same ? { status: 'no-op' } : { status: 'rejected-conflict', error: `run ${runId} is recorded with other providers` };
  }

  const complete = new Set(providers.filter((p) => result.runs[p].status === RUN_STATUS.complete));
  const observedAtOf = (f) => {
    if (isMs(f.observed_at)) return f.observed_at;
    const ts = providersOf(f).map((p) => result.runs[p]?.observedAt).filter(isMs);
    return ts.length ? Math.max(...ts) : Math.max(...providers.map((p) => result.runs[p].observedAt));
  };

  // Current state of every key this run saw, and every open finding.
  const known = await rowsByKeys(db, [...runKeys]);
  const latest = new Map();
  for (const r of known) latest.set(r.dedupe_key, r); // ORDER BY id: the last row wins
  const { results: openRows } = await db.prepare(
    "SELECT id, dedupe_key, provider FROM crosswalk_findings WHERE state = 'open' ORDER BY id").all();

  const stmts = [];
  const tally = new Map(providers.map((p) => [p, { opened: 0, reobserved: 0, suppressed: 0, cleared: 0 }]));
  const counts = { opened: 0, reobserved: 0, suppressed: 0, cleared: 0 };
  const credit = (f, field) => { counts[field]++; for (const p of providersOf(f)) if (tally.has(p)) tally.get(p)[field]++; };

  for (const f of result.findings) {
    const prev = latest.get(f.dedupe_key);
    const at = observedAtOf(f);
    if (prev && prev.state === 'open') {
      stmts.push(db.prepare(
        "UPDATE crosswalk_findings SET last_run_id = ?, last_observed_at = MAX(last_observed_at, ?) WHERE id = ? AND state = 'open'",
      ).bind(runId, at, prev.id));
      credit(f, 'reobserved');
    } else if (prev && STEWARD_CLOSE_STATES.includes(prev.state)) {
      credit(f, 'suppressed');
    } else {
      stmts.push(db.prepare(
        `INSERT INTO crosswalk_findings (dedupe_key, finding_type, provider, subject_key, sides_json, subjects_json, detail_json,
           reconcile_version, observed_at, first_run_id, recorded_at, recorded_by, last_run_id, last_observed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(f.dedupe_key, f.type, f.provider, String(f.subject_key), JSON.stringify(f.sides), JSON.stringify(subjectsOf(f)),
        JSON.stringify(detailOf(f)), result.version, at, runId, recordedAt, recordedBy, runId, at));
      credit(f, 'opened');
    }
  }

  // Clear: open, not seen again, and every provider it names ran complete.
  for (const r of openRows) {
    if (runKeys.has(r.dedupe_key)) continue;
    const ps = providersOf(r);
    if (!ps.every((p) => complete.has(p))) continue;
    stmts.push(db.prepare(
      `UPDATE crosswalk_findings SET state = 'cleared', closed_at = ?, closed_by = ?, close_reason = ?, closed_run_id = ?
        WHERE id = ? AND state = 'open'`,
    ).bind(recordedAt, recordedBy, 'not reported by a complete run of every provider it names', runId, r.id));
    counts.cleared++;
    for (const p of ps) tally.get(p).cleared++;
  }

  const runRows = [];
  for (const p of providers) {
    const listing = byProvider.get(p);
    const ev = await listingEvidence(listing);
    const run = result.runs[p];
    const missing = Object.fromEntries(Object.entries(result.next.missing || {}).filter(([k]) => k.startsWith(`${p}|`)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const t = tally.get(p);
    const row = {
      run_id: runId, provider: p, status: run.status, items_listed: Array.isArray(listing.items) ? listing.items.length : 0,
      findings_opened: t.opened, findings_reobserved: t.reobserved, findings_suppressed: t.suppressed, findings_cleared: t.cleared,
    };
    runRows.push(row);
    stmts.push(db.prepare(
      `INSERT INTO crosswalk_runs (run_id, provider, status, reconcile_version, items_listed, findings_opened, findings_reobserved,
         findings_suppressed, findings_cleared, missing_json, coverage_json, observed_at, recorded_at, recorded_by, evidence_locator, evidence_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(runId, p, run.status, result.version, row.items_listed, t.opened, t.reobserved, t.suppressed, t.cleared,
      JSON.stringify(missing), JSON.stringify(result.coverage?.[p] || {}), run.observedAt, recordedAt, recordedBy, ev.locator, ev.hash));
  }

  try {
    await db.batch(stmts);
  } catch (e) {
    const m = String(e?.message || e);
    if (/UNIQUE|constraint|CHECK|immutable|append-only/i.test(m)) return { status: 'rejected-conflict', error: m };
    throw e;
  }
  return { status: 'applied', runs: runRows, ...counts };
}

/**
 * The `prior` argument for the next reconcile() of these providers: the
 * delisting counters from each provider's latest ledger row (a non-complete
 * run carries them unchanged), and no open keys (see the header).
 */
export async function priorFor(db, providers) {
  const missing = {};
  if (!(await storeAvailable(db))) return { missing, openFindingKeys: [] };
  for (const p of [...new Set(providers)].sort()) {
    const row = await db.prepare(
      'SELECT missing_json FROM crosswalk_runs WHERE provider = ? ORDER BY recorded_at DESC, run_id DESC LIMIT 1').bind(p).first();
    if (row) Object.assign(missing, JSON.parse(row.missing_json));
  }
  return { missing, openFindingKeys: [] };
}

/**
 * { provider: unix ms or null }: when each provider's newest compared listing
 * was observed. Only a complete run was compared (#154).
 */
export async function lastCompleteAt(db, providers) {
  const out = {};
  for (const p of [...new Set(providers)].sort()) {
    const row = await db.prepare("SELECT MAX(observed_at) AS at FROM crosswalk_runs WHERE provider = ? AND status = 'complete'").bind(p).first();
    out[p] = row?.at ?? null;
  }
  return out;
}

/**
 * Why a complete listing may not be compared, or null when it may:
 *   'stale'     its observation is past the provider_listing budget, or dated ahead
 *   'repeated'  it is no newer than one already compared
 * Either way it says nothing about the provider today. Counting it would let
 * one cached answer, served twice, pass for two listings without an asset.
 */
export function listingAge(observedAt, lastAt, now) {
  if (freshness('provider_listing', observedAt, now).freshness !== FRESHNESS.FRESH) return 'stale';
  return lastAt != null && observedAt <= lastAt ? 'repeated' : null;
}

/**
 * A steward accepts or dismisses one open finding. Changes no mapping: a
 * delisting accepted here is closed in the registry with closeRow().
 */
export async function closeFinding(db, { id, state, steward, reason, at }) {
  if (!STEWARD_CLOSE_STATES.includes(state)) throw new CrosswalkStoreError('BAD_VALUE', `state ${state}: only ${STEWARD_CLOSE_STATES.join(', ')}`);
  if (!STEWARD_RE.test(String(steward))) throw new CrosswalkStoreError('BAD_VALUE', "steward must be 'steward:<id>'");
  if (typeof reason !== 'string' || !reason.trim()) throw new CrosswalkStoreError('BAD_VALUE', 'reason is required');
  if (!isMs(at)) throw new CrosswalkStoreError('BAD_VALUE', 'at must be unix ms');
  const row = await db.prepare('SELECT id, state FROM crosswalk_findings WHERE id = ?').bind(id).first();
  if (!row) return { status: 'not-found' };
  if (row.state !== 'open') return { status: 'rejected-conflict', error: `finding ${id} is ${row.state}` };
  const r = await db.prepare(
    "UPDATE crosswalk_findings SET state = ?, closed_at = ?, closed_by = ?, close_reason = ? WHERE id = ? AND state = 'open'",
  ).bind(state, at, steward, reason.trim(), id).run();
  return r.meta?.changes === 0 ? { status: 'rejected-conflict', error: `finding ${id} changed concurrently` } : { status: 'applied' };
}

/** Open findings as known at `knownAt` (default now), oldest first. */
export async function openFindings(db, { knownAt = Number.MAX_SAFE_INTEGER, provider = null } = {}) {
  if (!(await storeAvailable(db))) return { status: 'unavailable', findings: [] };
  const { results } = await db.prepare(
    `SELECT * FROM crosswalk_findings
      WHERE recorded_at <= ? AND (state = 'open' OR closed_at > ?) ${provider ? "AND ('+' || provider || '+') LIKE ?" : ''}
      ORDER BY recorded_at, id`,
  ).bind(knownAt, knownAt, ...(provider ? [`%+${provider}+%`] : [])).all();
  return {
    status: 'ok',
    findings: results.map((r) => ({
      id: r.id, dedupe_key: r.dedupe_key, type: r.finding_type, provider: r.provider, subject_key: r.subject_key,
      sides: JSON.parse(r.sides_json), subjects: JSON.parse(r.subjects_json), detail: JSON.parse(r.detail_json),
      observed_at: r.observed_at, last_observed_at: r.last_observed_at, recorded_at: r.recorded_at, first_run_id: r.first_run_id,
    })),
  };
}

/**
 * Registry ids that may not be ranked as known at `knownAt`: every subject named
 * by a mapping conflict that is open, or that a steward accepted (it is real) and
 * nobody has settled yet: no mapping, deployment, merge or split of one of its
 * subjects is recorded since the conflict was. A dismissed one blocks nothing
 * (#154, #153). A failed read throws. No table →
 * `status: 'unavailable'`, which a caller must not read as "nothing blocked".
 */
export async function blockedSubjects(db, { knownAt } = {}) {
  const open = await openFindings(db, knownAt === undefined ? {} : { knownAt });
  if (open.status !== 'ok') return { status: open.status, subjects: [] };
  const t = knownAt ?? Number.MAX_SAFE_INTEGER;
  const { results: accepted } = await db.prepare(
    `SELECT f.subjects_json FROM crosswalk_findings f
      WHERE f.finding_type = 'mapping-conflict' AND f.state = 'accepted' AND f.closed_at <= ?
        AND NOT EXISTS (SELECT 1 FROM json_each(f.subjects_json) s JOIN registry_events e ON e.subject_id = s.value
          WHERE (e.table_name IN ('registry_identifier_mappings', 'registry_deployments') OR e.op IN ('merge', 'split')) AND e.recorded_at > f.recorded_at AND e.recorded_at <= ?)`,
  ).bind(t, t).all();
  return { status: 'ok', subjects: [...new Set([
    ...open.findings.filter((f) => f.type === 'mapping-conflict').flatMap((f) => f.subjects),
    ...accepted.flatMap((f) => JSON.parse(f.subjects_json))])].sort() };
}

// The age of the newest compared listing, judged at the time asked about.
function comparedAge(at, asOf) {
  if (at == null) return null;
  const f = freshness('provider_listing', at, asOf);
  return { observed_at: at, freshness: f.freshness, budget: f.budget };
}

/**
 * Coverage per provider and chain as of `asOf` (valid time), as recorded by
 * `knownAt`. Every registry deployment valid then is counted exactly once per
 * provider: mapped (a non-disputed mapping to it or its asset), disputed
 * (only disputed mappings), or unmapped. So for each provider and chain,
 * mapped + disputed + unmapped equals the registry total for that chain.
 * Providers are those with a ledger row or a mapping by `knownAt`.
 */
export async function coverageSummary(db, opts = {}) {
  const { asOf, knownAt } = R.times(opts);
  const { results: deps } = await db.prepare(
    `SELECT id, asset_id, chain_namespace || ':' || chain_reference AS chain FROM registry_deployments
      WHERE ${R.AS_OF_SQL} ORDER BY id`).bind(...R.asOfBinds(asOf, knownAt)).all();
  const { results: maps } = await db.prepare(
    `SELECT provider, subject_id, state FROM registry_identifier_mappings WHERE ${R.AS_OF_SQL} ORDER BY id`,
  ).bind(...R.asOfBinds(asOf, knownAt)).all();
  const store = await storeAvailable(db);
  const runs = store ? (await db.prepare(
    `SELECT r.provider, r.run_id, r.status, r.observed_at, r.recorded_at FROM crosswalk_runs r
      WHERE r.recorded_at <= ? AND r.observed_at <= ?
        AND NOT EXISTS (SELECT 1 FROM crosswalk_runs n WHERE n.provider = r.provider AND n.recorded_at <= ? AND n.observed_at <= ?
                          AND (n.recorded_at > r.recorded_at OR (n.recorded_at = r.recorded_at AND n.run_id > r.run_id)))
      ORDER BY r.provider`).bind(knownAt, asOf, knownAt, asOf).all()).results : [];
  const compared = store ? (await db.prepare(
    `SELECT provider, MAX(observed_at) AS at FROM crosswalk_runs
      WHERE status = 'complete' AND recorded_at <= ? AND observed_at <= ? GROUP BY provider`).bind(knownAt, asOf).all()).results : [];
  const findings = store ? (await openFindings(db, { knownAt })).findings : [];

  const registryByChain = {};
  for (const d of deps) registryByChain[d.chain] = (registryByChain[d.chain] || 0) + 1;

  const providers = [...new Set([...runs.map((r) => r.provider), ...maps.map((m) => m.provider)])].sort();
  const out = {};
  for (const p of providers) {
    const good = new Set(); const disputed = new Set();
    for (const m of maps) if (m.provider === p) (m.state === 'disputed' ? disputed : good).add(m.subject_id);
    const byChain = {};
    const totals = { mapped: 0, disputed: 0, unmapped: 0, registry: deps.length };
    for (const d of deps) {
      const c = byChain[d.chain] || (byChain[d.chain] = { mapped: 0, disputed: 0, unmapped: 0, registry: registryByChain[d.chain] });
      const k = good.has(d.id) || good.has(d.asset_id) ? 'mapped' : disputed.has(d.id) || disputed.has(d.asset_id) ? 'disputed' : 'unmapped';
      c[k]++; totals[k]++;
    }
    const run = runs.find((r) => r.provider === p) || null;
    const open = {};
    for (const f of findings) if (providersOf(f).includes(p)) open[f.type] = (open[f.type] || 0) + 1;
    out[p] = {
      last_run: run && { run_id: run.run_id, status: run.status, observed_at: run.observed_at, recorded_at: run.recorded_at },
      last_complete: comparedAge(compared.find((r) => r.provider === p)?.at ?? null, asOf),
      totals, by_chain: byChain, open_findings: open,
    };
  }
  const reconciles = Object.values(out).every((v) =>
    v.totals.mapped + v.totals.disputed + v.totals.unmapped === deps.length &&
    Object.entries(v.by_chain).every(([c, x]) => x.mapped + x.disputed + x.unmapped === registryByChain[c]));
  return {
    version: CROSSWALK_STORE_VERSION, as_of: asOf, known_at: knownAt === Number.MAX_SAFE_INTEGER ? null : knownAt,
    registry: { deployments: deps.length, by_chain: registryByChain }, providers: out, reconciles,
    store: store ? 'available' : 'unavailable',
  };
}
