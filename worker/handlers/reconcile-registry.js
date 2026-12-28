// worker/handlers/reconcile-registry.js — the crosswalk reconciliation job (#154).
//
// Each tick: ask every enabled provider source for its listing, compare it with
// the registry (worker/lib/reconcile.js, pure), and store the findings, the
// per-provider ledger row and the coverage (worker/lib/crosswalk-store.js).
//
// It never changes a mapping. A proposed mapping waits for a steward
// (crosswalk-apply.js), and so does closing one. A source that fails, times out
// or answers in part is recorded as such: it closes nothing and is never read
// as a mass delisting. The same holds for a listing that is out of date, or no
// newer than the last one compared.
//
// Off unless RECONCILE_ENABLED is "1", and no source is registered here: a live
// one needs a recorded licence (#114, #195). Called daily from worker/index.js.
import { reconcile, runStatus, RUN_STATUS } from '../lib/reconcile.js';
import { recordRun, priorFor, storeAvailable, lastCompleteAt, listingAge } from '../lib/crosswalk-store.js';
import { registryAvailable } from '../lib/registry.js';
import { sourceGate } from '../lib/sources/contract.js';

export const DEFAULT_LISTING_TIMEOUT_MS = 20_000;

/** The registry state reconcile() compares against: published and provisional deployments, those that ended, and mappings in force. */
export async function registryView(db) {
  const [deployments, mappings] = await Promise.all([
    db.prepare('SELECT id, natural_key, asset_id, decimals, status, valid_to FROM registry_deployments ORDER BY id').all(),
    db.prepare("SELECT provider, provider_id_kind, provider_id, subject_id, state FROM registry_identifier_mappings WHERE state <> 'closed' ORDER BY id").all(),
  ]);
  const inForce = (d) => d.valid_to == null && d.status !== 'withdrawn';
  return { deployments: deployments.results.filter(inForce), retired: deployments.results.filter((d) => !inForce(d)), mappings: mappings.results };
}

/** One source's listing. Whatever goes wrong becomes a run status, never an empty listing. */
async function listingOf(source, now, timeoutMs) {
  const failed = (extra) => ({ provider: source.provider, observedAt: now, run: { ok: false, timedOut: false, ...extra }, items: [] });
  const ctl = new AbortController();
  let timer;
  try {
    const got = await Promise.race([
      source.fetchListing({ now, signal: ctl.signal }),
      new Promise((_, no) => { timer = setTimeout(() => { ctl.abort(); no(Object.assign(new Error('timeout'), { timedOut: true })); }, timeoutMs); }),
    ]);
    // One item this code cannot read makes the whole answer unusable: dropping
    // it would count the asset as missing from a complete listing.
    const readable = (i) => i && i.providerId != null && Array.isArray(i.deployments);
    if (!got || !got.run || !Array.isArray(got.items) || !got.items.every(readable)) return failed();
    return { provider: source.provider, observedAt: Number.isSafeInteger(got.observedAt) ? got.observedAt : now, run: got.run, items: got.items };
  } catch (e) {
    console.warn(`[reconcile] ${source.provider} listing failed:`, e && e.message);
    return failed({ timedOut: !!(e && e.timedOut) });
  } finally { clearTimeout(timer); }
}

/**
 * One tick. opts: { run, now, sources, allowRecorded, timeoutMs, clock }
 *   sources: [{ provider, source_id, licence_id, redistribution, recorded?, enabled?,
 *               fetchListing({ now, signal }) → { observedAt?, run, items } }]
 * Returns the shape runScheduledJob records in job_runs.
 */
export async function runRegistryReconciliation(env, opts = {}) {
  if (String(env.RECONCILE_ENABLED || '0') !== '1') return { ok: true, skipped: 'disabled', outcome: 'skipped' };
  const now = opts.now ?? Date.now();
  const db = env.HEALTH_DB;
  const refused = [], sources = [];
  for (const s of opts.sources || []) {
    const st = sourceGate(s, { allowRecorded: !!opts.allowRecorded });
    if (st.enabled) sources.push(s); else refused.push({ provider: s.provider, reason: st.reason });
  }
  if (!sources.length) return { ok: true, skipped: refused.length ? 'all_refused' : 'no_sources', outcome: 'skipped', refused };
  // Without these tables there is nothing to compare or to write. Say so
  // before asking a provider for anything.
  if (!(await registryAvailable(db)) || !(await storeAvailable(db))) {
    return { ok: false, outcome: 'failed', errorClass: 'tables_missing', attempted: 0, succeeded: 0, failed: 0, refused };
  }

  const listings = await Promise.all(sources.map((s) => listingOf(s, now, opts.timeoutMs ?? DEFAULT_LISTING_TIMEOUT_MS)));
  const providers = listings.map((l) => l.provider);
  // An old answer is not a new observation. The ledger has no state of its own
  // for it (0058), so it is stored as unavailable and named in the run.
  const last = await lastCompleteAt(db, providers), aged = {};
  for (const l of listings) {
    if (runStatus({ ...l.run, items: l.items }) !== RUN_STATUS.complete) continue;
    const why = listingAge(l.observedAt, last[l.provider], now);
    if (why) { aged[l.provider] = why; l.run = { ...l.run, ok: false }; }
  }
  // The registry and the ledger are read after the listings, so a slow provider
  // is compared with the registry as it is now.
  const result = reconcile(listings, await registryView(db), await priorFor(db, providers));
  const runId = opts.run?.available ? `reconcile-registry:${opts.run.id}` : `reconcile-registry:${now}`;
  const stored = await recordRun(db, { runId, result, listings, recordedAt: now, recordedBy: `job:${runId}` });

  const statuses = Object.fromEntries(providers.map((p) => [p, result.runs[p].status]));
  const complete = providers.filter((p) => statuses[p] === RUN_STATUS.complete).length;
  if (stored.status !== 'applied' && stored.status !== 'no-op') {
    return { ok: false, outcome: 'failed', errorClass: stored.status, attempted: providers.length, succeeded: 0, failed: providers.length, refused };
  }
  const outcome = complete === providers.length ? 'ok' : complete ? 'partial' : 'failed';
  return {
    ok: outcome !== 'failed', outcome, attempted: providers.length, succeeded: complete, failed: providers.length - complete,
    errorClass: outcome === 'ok' ? null : Object.keys(aged).length ? 'stale_listing' : 'incomplete_listing', refused, runs: statuses, aged,
    detail: JSON.stringify({ opened: stored.opened ?? 0, cleared: stored.cleared ?? 0, awaiting_steward: result.proposals.length, blocked: result.blocked_subjects.length, ...(Object.keys(aged).length ? { aged } : {}) }),
    proposals: result.proposals, blocked_subjects: result.blocked_subjects,
  };
}
