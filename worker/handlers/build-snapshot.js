// worker/handlers/build-snapshot.js — the rank snapshot builder job (#165).
//
// One tick: for each declared cohort, build the snapshot of the latest
// declared time from stored rows, and publish it if the publication gate
// (worker/lib/publication-gate.js) allows. No provider call.
//
// What may be built and published is declared in
// docs/data-contracts/rank-publications.json, reviewed like code: the cohorts,
// the source register, and per snapshot the independent reconstruction and the
// owner's approval. It ships empty, so the job builds nothing.
//
// Idempotent without state of its own. The snapshot time is a multiple of the
// cohort's cadence, and the rows are read as known now, so a repeated tick
// builds the same content or, if something it depends on was corrected since,
// a different content hash. An approval holds for one content hash only, so a
// late correction voids it instead of being published over.
//
// Nothing is published while the crawl is incomplete for the declared time;
// the last published snapshot stays current, and the result gives its age.
// Nothing is published without its immutable copy (snapshot-archive.js), nor
// without the recovery control record, which nothing binds yet (recovery-fence.js).
//
// Off unless RANK_SNAPSHOT_JOB_ENABLED is "1", and refused outside production
// unless RANK_SNAPSHOT_ALLOW_NON_PRODUCTION is "1" (an isolated database). The
// cron line goes through the integrator (#200):
//   track("build-snapshot", (run) => runSnapshotBuild(env, { run }));
// Contract: docs/data-contracts/snapshot-builder.md.

import DECLARATION from '../../docs/data-contracts/rank-publications.json' with { type: 'json' };
import LICENCES from '../../docs/data-contracts/source-licences.json' with { type: 'json' };
import { readUniverse, assembleCohort } from '../lib/cohort-assembly.js';
import { buildSnapshot } from '../lib/rank-snapshot.js';
import { publishSnapshot, NUMERIC_GATES, UNSET_NUMERIC_GATES } from '../lib/publication-gate.js';
import { archiveSnapshot, findSnapshotArchive } from '../lib/snapshot-archive.js';
import { evidenceStoreFromEnv } from '../lib/evidence-runtime.js';
import { recoveryControlFromEnv } from '../do/recovery-control-do.js';
import { readCheckpoint } from '../lib/jobs.js';
import { INGEST_JOB } from './ingest.js';

export const DECLARATION_SCHEMA = 'rank-publications/1';
/** cohort-assembly.js reads fungible assets only; RWA and NFT have their own builders and measures (#171, #172). */
export const BUILDABLE_COHORTS = Object.freeze(['fungible']);
/** Snapshot times tried per tick: the latest due one, and older ones that have records. */
export const MAX_TIMES_PER_TICK = 3;

const iso = (ms) => new Date(ms).toISOString();
const text = (v) => typeof v === 'string' && v.trim() !== '';
const posInt = (v) => Number.isSafeInteger(v) && v > 0;
const isoTime = (v) => { const t = typeof v === 'string' ? Date.parse(v) : NaN; return Number.isFinite(t) && iso(t) === v ? t : null; };

/** Problems with the declaration (strings; [] when valid). One problem stops the whole tick. */
export function declarationProblems(d) {
  if (d?.schema !== DECLARATION_SCHEMA) return [`schema must be ${DECLARATION_SCHEMA}`];
  const p = [], cohorts = new Map(), sources = new Set();
  for (const k of ['sources', 'cohorts', 'publications']) if (!Array.isArray(d[k])) return [`${k} must be a list`];
  for (const s of d.sources) {
    const w = `source ${s?.source_id ?? '(no id)'}`;
    if (!text(s?.source_id) || sources.has(s.source_id)) p.push(`${w}: missing or duplicate source_id`);
    sources.add(s?.source_id);
    for (const k of ['kind', 'licence_class', 'independence_group']) if (!text(s?.[k])) p.push(`${w}: no ${k}`);
    if (!Array.isArray(s?.attests) || !s.attests.length) p.push(`${w}: attests nothing`);
  }
  for (const c of d.cohorts) {
    const w = `cohort ${c?.cohort_id ?? '(no id)'}`;
    if (!BUILDABLE_COHORTS.includes(c?.cohort_id)) p.push(`${w}: not a cohort this job builds`);
    if (cohorts.has(c?.cohort_id)) p.push(`${w}: declared twice`);
    cohorts.set(c?.cohort_id, c);
    for (const k of ['size', 'cadence_s', 'max_observation_age_s']) if (!posInt(c?.[k])) p.push(`${w}: ${k} must be a positive integer`);
    if (!text(c?.decision_ref)) p.push(`${w}: no decision_ref (no size, cadence or age is assumed)`);
    for (const g of Object.keys(c?.gates || {})) if (!Object.hasOwn(NUMERIC_GATES, g)) p.push(`${w}: unknown gate ${g}`);
  }
  if (d.cohorts.length && !d.sources.length) p.push('cohorts are declared without a source register');
  for (const r of d.publications) {
    const w = `publication ${r?.cohort_id ?? '?'} ${r?.snapshot_at ?? '?'}`, at = isoTime(r?.snapshot_at), c = cohorts.get(r?.cohort_id);
    if (!c) p.push(`${w}: cohort is not declared`);
    if (at === null) p.push(`${w}: snapshot_at must be an ISO-8601 UTC time with milliseconds`);
    else if (c && posInt(c.cadence_s) && at % (c.cadence_s * 1000) !== 0) p.push(`${w}: not a snapshot time of this cohort`);
  }
  return p;
}

function ingestPartitions(env) {
  try { const v = JSON.parse(env.INGEST_SOURCES || '[]'); return Array.isArray(v) ? v : []; } catch { return []; }
}

/**
 * Whether every declared source was read completely at or after `at`, from the
 * ingestion checkpoints (#144). A source that is not configured, disabled,
 * never finished or only partly read makes the crawl incomplete.
 * Returns { complete: true } or { complete: false, reason, waiting }.
 */
export async function crawlState(env, sources, at) {
  const configured = ingestPartitions(env), waiting = [];
  for (const s of sources) {
    const rows = configured.filter((c) => c?.source_id === s.source_id && c.enabled !== false);
    if (!rows.length) { waiting.push(`${s.source_id}:not-configured`); continue; }
    for (const key of rows.flatMap((c) => (c.partitions || ['']).map((x) => `${s.source_id}:${x}`))) {
      const cp = await readCheckpoint(env, INGEST_JOB, key);
      if (cp.available === false) return { complete: false, reason: 'checkpoints-unavailable', waiting: [key] };
      let asOf = null;
      try { asOf = cp.state === 'present' ? JSON.parse(cp.cursor).last_complete_as_of ?? null : null; } catch { /* unreadable counts as never finished */ }
      if (!(Number.isFinite(asOf) && asOf >= at)) waiting.push(key);
    }
  }
  return waiting.length ? { complete: false, reason: 'crawl-incomplete', waiting } : { complete: true };
}

const currentOf = (db, cohort_id) => db.prepare(
  `SELECT snapshot_id, cohort_id, snapshot_at, published_at, content_hash FROM rank_snapshots
    WHERE cohort_id = ? AND status = 'published' ORDER BY snapshot_at DESC, revision DESC LIMIT 1`).bind(cohort_id).first();

/** What a published snapshot still lacks: its coverage rows, its immutable copy. */
async function gaps(db, snap, store) {
  const out = [];
  const n = await db.prepare('SELECT COUNT(*) AS n FROM coverage_metrics WHERE snapshot_id = ?').bind(snap.snapshot_id).first();
  if (!n?.n) out.push('coverage');
  // Without a store nothing can be looked up or repaired; publishing already refuses.
  if (store && !(await findSnapshotArchive(db, snap))) out.push('archive');
  return out;
}

/** Records for this exact content, or the last ones for this time so the gate can say what differs. */
function recordsFor(declaration, cohort_id, snapshot_at, content_hash) {
  const rows = declaration.publications.filter((r) => r.cohort_id === cohort_id && r.snapshot_at === snapshot_at);
  return rows.find((r) => r.approval?.content_hash === content_hash) ?? rows.find((r) => r.reconstruction?.content_hash === content_hash) ?? rows.at(-1) ?? {};
}

async function buildOne(env, cohort, at, ctx, repairs = null) {
  const { db, now, declaration, store } = ctx;
  const out = { cohort_id: cohort.cohort_id, snapshot_at: iso(at) };
  const crawl = await crawlState(env, declaration.sources, at);
  if (!crawl.complete) return { ...out, state: 'crawl-incomplete', reason: crawl.reason, waiting: crawl.waiting };

  // A repair must rebuild what was published, so it reads the rows as known then.
  const universe = await readUniverse(db, { at, knownAt: repairs ? Date.parse(repairs.published_at) : now });
  const assembled = assembleCohort(universe, {
    cohort_id: cohort.cohort_id, size: cohort.size, max_observation_age_s: cohort.max_observation_age_s,
    sources: declaration.sources, crawl: { complete: true },
    ...(ctx.sourcePolicy ? { sourcePolicy: ctx.sourcePolicy } : {}),
  });
  if (assembled.status !== 'assembled') return { ...out, state: 'not-assembled', reason: assembled.reason };
  const built = await buildSnapshot(assembled.input);
  out.content_hash = built.header.content_hash;
  if (repairs && repairs.content_hash !== built.header.content_hash) return { ...out, state: 'failed', reason: 'published-snapshot-does-not-rebuild' };

  const records = recordsFor(declaration, cohort.cohort_id, out.snapshot_at, built.header.content_hash);
  const publish = () => publishSnapshot(db, built, {
    coverage: assembled.coverage, register: ctx.register, gates: cohort.gates ?? UNSET_NUMERIC_GATES,
    reconstruction: records.reconstruction ?? null, approval: records.approval ?? null,
  }, { now: iso(now), control: ctx.control, archive: (b) => archiveSnapshot(store, assembled.input, b, { now: iso(now) }) });
  let r;
  try { r = await publish(); } catch (e) {
    // Another tick may have published the same content between the read and
    // the write. Then the second attempt is a no-op; anything else throws.
    console.warn('[build-snapshot] publication retried once:', e?.message || e);
    r = await publish();
  }
  out.rank_digest = r.gate?.rank_digest;
  if (r.result === 'refused-by-gate') {
    return { ...out, state: repairs ? 'failed' : 'awaiting-records', ...(repairs ? { reason: 'repair-refused-by-gate' } : {}),
      gates: [...new Set(r.gate.failing.map((f) => f.gate))], failing: r.gate.failing };
  }
  if (r.result === 'not-archived') return { ...out, state: 'failed', reason: `not-archived:${r.archive?.reason}` };
  if (r.result !== 'applied' && r.result !== 'no-op') return { ...out, state: 'failed', reason: r.result };
  return { ...out, state: repairs ? 'repaired' : r.result === 'applied' ? 'published' : 'already-published', snapshot_id: r.snapshot_id, archive_ref: r.archive.ref };
}

async function runCohort(env, cohort, ctx) {
  const { db, now, declaration, store } = ctx, results = [], step = cohort.cadence_s * 1000;
  let current = await currentOf(db, cohort.cohort_id);
  if (current) {
    const missing = await gaps(db, current, store);
    if (missing.length) results.push({ ...(await buildOne(env, cohort, Date.parse(current.snapshot_at), ctx, current)), missing });
  }
  const after = current ? Date.parse(current.snapshot_at) : -1, due = Math.floor(now / step) * step;
  const recorded = declaration.publications.filter((r) => r.cohort_id === cohort.cohort_id).map((r) => Date.parse(r.snapshot_at));
  // Oldest first, so the comparison with the previous snapshot is made in order.
  const times = [...new Set([...recorded, due])].filter((t) => t > after && t <= now).sort((a, b) => a - b).slice(-MAX_TIMES_PER_TICK);
  for (const at of times) results.push(await buildOne(env, cohort, at, ctx));
  current = await currentOf(db, cohort.cohort_id);
  return { cohort_id: cohort.cohort_id, results,
    current: current ? { snapshot_id: current.snapshot_id, snapshot_at: current.snapshot_at, age_s: Math.floor((now - Date.parse(current.snapshot_at)) / 1000) } : null };
}

// job_runs keeps 300 characters. For the newest snapshot these are what a
// reviewer needs: its time, content hash and rank digest, and what it waits for.
function detailOf(cohorts) {
  const last = cohorts.flatMap((c) => c.results).at(-1);
  if (!last) return JSON.stringify({ state: 'up-to-date', at: cohorts[0]?.current?.snapshot_at ?? null });
  return JSON.stringify({ state: last.state, at: last.snapshot_at, hash: last.content_hash, digest: last.rank_digest,
    ...(last.gates ? { gates: last.gates.join(',') } : {}), ...(last.reason ? { reason: String(last.reason).slice(0, 60) } : {}) });
}

/**
 * One tick. opts: { run, now, declaration, register, store, sourcePolicy, control }.
 * Returns what runScheduledJob records, and `cohorts` with every result.
 * Waiting for a crawl or for records is a normal outcome, not a failure.
 */
export async function runSnapshotBuild(env, opts = {}) {
  const skip = (skipped) => ({ ok: true, skipped, outcome: 'skipped' });
  if (String(env.RANK_SNAPSHOT_JOB_ENABLED || '0') !== '1') return skip('disabled');
  if (env.ENVIRONMENT !== 'production' && env.RANK_SNAPSHOT_ALLOW_NON_PRODUCTION !== '1') return skip('non_production');
  const declaration = opts.declaration ?? DECLARATION;
  const problems = declarationProblems(declaration);
  if (problems.length) return { ok: false, outcome: 'failed', errorClass: 'declaration_invalid', detail: problems.join('; '), problems, attempted: 0, succeeded: 0, failed: 0 };
  if (!declaration.cohorts.length) return skip('no_cohort_declared');

  const ctx = {
    db: env.HEALTH_DB, now: opts.now ?? Date.now(), declaration, register: opts.register ?? LICENCES,
    store: opts.store !== undefined ? opts.store : evidenceStoreFromEnv(env), sourcePolicy: opts.sourcePolicy,
    control: opts.control !== undefined ? opts.control : recoveryControlFromEnv(env),
  };
  const cohorts = [];
  for (const cohort of declaration.cohorts) {
    try { cohorts.push(await runCohort(env, cohort, ctx)); } catch (e) {
      console.error(`[build-snapshot] ${cohort.cohort_id}:`, e?.stack || e);
      cohorts.push({ cohort_id: cohort.cohort_id, results: [{ cohort_id: cohort.cohort_id, state: 'failed', reason: 'threw' }], current: null });
    }
  }
  const all = cohorts.flatMap((c) => c.results);
  const failed = all.filter((r) => r.state === 'failed').length;
  return {
    ok: failed === 0, outcome: !failed ? 'ok' : failed === all.length ? 'failed' : 'partial',
    attempted: all.length, succeeded: all.length - failed, failed, errorClass: failed ? 'snapshot_build_failed' : null,
    published: all.filter((r) => r.state === 'published').length, cohorts, detail: detailOf(cohorts),
  };
}
