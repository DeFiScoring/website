// worker/handlers/ingest-market.js — scheduled price and supply ingestion (#162).
// ----------------------------------------------------------------------------
// Contract: docs/data-contracts/market-ingestion.md.
//
// One run walks every enabled source × dataset partition in subject-id order,
// from that partition's checkpoint, in budgeted batches:
//
//   request → callSource (one typed failure taxonomy) → store the raw body as
//   evidence → adapter.parse → one append per subject through
//   worker/lib/observations.js (#160) → advance the checkpoint past the
//   subjects that completed.
//
// What it never does:
//   - write a row for a failed fetch (no zeros, no "unavailable" rows that
//     would hide the last good value from "latest as of T");
//   - update or delete an observation (a changed value at the same source time
//     is a new row that names the one it supersedes);
//   - write the same observation twice (natural key: source, subject,
//     definition, observation time, value; for a record without a source time,
//     the response's content hash);
//   - run a live source without a recorded licence (sourceGate);
//   - share a failure domain with re-scoring or alert scanning:
//     scheduledMarketIngest() never throws.
//
// It is off unless MARKET_INGEST_ENABLED is "1". Wiring into scheduled() and a
// cron trigger in wrangler.jsonc are coordinated through #200 and not part of
// this module.
// ----------------------------------------------------------------------------

import { storeRawResponse, evidenceUsable, EvidenceRefused } from "../lib/raw-evidence.js";
import { withJobRun, readCheckpoint, advanceCheckpoint } from "../lib/jobs.js";
import { freshness } from "../lib/freshness.js";
import { validateEnvelope } from "../lib/evidence.js";
import { appendPrice, appendSupply, SOURCE_KINDS } from "../lib/observations.js";
import { SourceFailure, callSource, recordProblem, sourceGate } from "../lib/sources/contract.js";

export const JOB = "market-ingest";

/**
 * Provisional per-run budgets, to be replaced after a baseline is measured
 * (#114). A budget that runs out ends the run `partial`; the checkpoint has
 * then advanced only past completed subjects, and the next run resumes there.
 */
export const DEFAULT_BUDGETS = Object.freeze({ maxSubrequests: 40, maxRowsWritten: 1000, maxWallMs: 25000 });

const FRESHNESS_DATASET = { price: "price_observation", supply: "supply_observation" };

/** Is the job switched on for this environment? Off by default. */
export function ingestEnabled(env) {
  return String(env?.MARKET_INGEST_ENABLED ?? "") === "1";
}

/**
 * Entry point for scheduled(): never throws, so a failing ingestion cannot
 * stop re-scoring or alert scanning in the same invocation.
 */
export async function scheduledMarketIngest(env, opts = {}) {
  try {
    return await runMarketIngest(env, opts);
  } catch (e) {
    console.error("[market-ingest] run failed:", e?.message || e);
    return { outcome: "failed", error: e?.message || String(e) };
  }
}

/**
 * opts: {
 *   sources: adapter[]               (worker/lib/sources/*)
 *   subjects: [{ subject_type, subject_id, provider_ids: { [source_id]: id } }]
 *            or listSubjects(env) → same (the registry's eligible list, #153/#154)
 *   transport(req, { signal })       → { status, text, headers? }
 *   evidence: { put(key, text) }     raw-response store (#114/#196); required: without it
 *                                    nothing is requested or written (evidence_unavailable)
 *   budgets, now(), allowRecorded, timeoutMs
 * }
 * Throws only on programming errors or a failing evidence store (rows are
 * never written without their evidence); withJobRun records the failure.
 */
export async function runMarketIngest(env, opts = {}) {
  const now = opts.now || (() => Date.now());
  if (!ingestEnabled(env)) return { outcome: "skipped", detail: "disabled" };
  const db = env.HEALTH_DB;
  const budgets = { ...DEFAULT_BUDGETS, ...(opts.budgets || {}) };
  const started = now();

  return withJobRun(env, JOB, async (run) => {
    const subjects = await subjectList(env, opts);
    const m = { subrequests: 0, rows_read: 0, rows_written: 0, wall_ms: 0, raw_stored: 0 };
    const outcomes = {};            // subject_id → { "<source>|<dataset>": outcome }
    const sources = {};             // source_id → { state, reason }
    const partitions = [];
    let budgetHit = null;

    const enabled = [];
    for (const src of opts.sources || []) {
      const gate = sourceGate(src, { allowRecorded: !!opts.allowRecorded, now: started });
      sources[src?.source_id ?? "?"] = { state: gate.state, reason: gate.reason };
      if (gate.enabled) enabled.push(src);
    }
    if (!enabled.length || !subjects.length) {
      return { outcome: "skipped", detail: !enabled.length ? "no-enabled-source" : "no-subjects", sources, metrics: m, partitions, outcomes };
    }

    // #196: an observation without its stored evidence is unavailable, so none is fetched.
    if (!evidenceUsable(opts.evidence)) {
      for (const src of enabled) sources[src.source_id] = { state: "unavailable", reason: "evidence_unavailable" };
      return { outcome: "failed", errorClass: "evidence_unavailable", attempted: 0, succeeded: 0, failed: 0, subrequests: 0, sources, metrics: m, partitions, outcomes };
    }

    const ctx = { db, env, run, now, opts, budgets, m, outcomes, started };
    outer: for (const src of enabled) {
      if (!SOURCE_KINDS.includes(src.kind)) throw new Error(`source ${src.source_id}: kind ${src.kind} is not a #160 source kind`);
      for (const dataset of src.datasets) {
        const p = await ingestPartition(ctx, src, dataset, subjects);
        partitions.push(p);
        if (p.failures) sources[src.source_id] = { state: "degraded", reason: p.lastFailure };
        if (p.budget) { budgetHit = p.budget; break outer; }
      }
    }

    m.wall_ms = now() - started;
    const anyOk = partitions.some((p) => p.advanced > 0 || p.complete);
    const allComplete = partitions.length > 0 && partitions.every((p) => p.complete && !p.failures);
    const outcome = allComplete && !budgetHit ? "ok" : anyOk ? "partial" : "failed";
    let attempted = 0, succeeded = 0, failed = 0;
    for (const per of Object.values(outcomes)) for (const o of Object.values(per)) {
      attempted++;
      if (["observed", "observed-zero", "stale", "unchanged"].includes(o)) succeeded++; else failed++;
    }
    return {
      outcome, attempted, succeeded, failed, subrequests: m.subrequests,
      errorClass: budgetHit ? `budget:${budgetHit}` : null,
      detail: JSON.stringify({ budget: budgetHit, ...m }),
      metrics: m, partitions, outcomes, sources, budget: budgetHit,
    };
  }, { now: started, trigger: opts.trigger || "cron", clock: now });
}

async function subjectList(env, opts) {
  const list = opts.subjects || (opts.listSubjects ? await opts.listSubjects(env) : []);
  return [...list].sort((a, b) => cmp(a.subject_id, b.subject_id));
}
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------
// One source × dataset partition
// ---------------------------------------------------------------------------

function cursorOf(cp) {
  if (!cp || cp.state !== "present") return { after: null, cycle: 0, last_complete_at: null };
  try { return { after: null, cycle: 0, last_complete_at: null, ...JSON.parse(cp.cursor) }; } catch { return { after: null, cycle: 0, last_complete_at: null }; }
}

async function ingestPartition(ctx, src, dataset, subjects) {
  const { env, run, now, budgets, m } = ctx;
  const partition = `${src.source_id}|${dataset}`;
  const p = { partition, batchesOk: 0, advanced: 0, failures: 0, lastFailure: null, complete: false, budget: null, resumedAfter: null, stoppedAt: null };
  let cp = await readCheckpoint(env, JOB, partition);
  const useCp = cp.available !== false;
  let cur = cursorOf(cp);
  let version = cp.state === "present" ? cp.version : null;
  p.resumedAfter = cur.after;

  let i = cur.after == null ? 0 : subjects.findIndex((s) => s.subject_id > cur.after);
  if (i < 0) i = subjects.length;

  const save = async (next) => {
    cur = next;
    if (!useCp) return true;
    const r = await advanceCheckpoint(env, JOB, partition, {
      expectedVersion: version, cursor: JSON.stringify(cur), asOf: cur.last_complete_at, runId: run.id ?? null, now: now(),
    });
    if (r.ok) { version = r.version; return true; }
    p.lastFailure = "checkpoint-conflict"; p.failures++;
    return false;
  };

  while (i < subjects.length) {
    if (m.subrequests >= budgets.maxSubrequests) { p.budget = "subrequests"; break; }
    if (now() - ctx.started >= budgets.maxWallMs) { p.budget = "wall-time"; break; }
    const batch = subjects.slice(i, i + src.batch_size);
    const result = await ingestBatch(ctx, src, dataset, batch);
    // Completed subjects: everything before the first one the batch could not finish.
    const done = result.completed;
    if (done > 0) {
      const last = batch[done - 1].subject_id;
      const atEnd = i + done >= subjects.length;
      const ok = await save(atEnd
        ? { after: null, cycle: cur.cycle + 1, last_complete_at: now() }
        : { ...cur, after: last });
      if (!ok) { p.stoppedAt = batch[done - 1].subject_id; return p; }
      i += done;
      p.advanced += done;
    }
    if (result.failure) { p.failures++; p.lastFailure = result.failure; p.stoppedAt = batch[0].subject_id; return p; }
    if (result.budget) { p.budget = result.budget; break; }
    p.batchesOk++;
  }
  if (!p.budget && i >= subjects.length) p.complete = true;
  return p;
}

// Returns { completed: number of leading subjects finished, failure?, budget? }.
async function ingestBatch(ctx, src, dataset, batch) {
  const { db, opts, now, m, budgets, outcomes } = ctx;
  const key = `${src.source_id}|${dataset}`;
  const mark = (s, o) => { (outcomes[s.subject_id] ||= {})[key] = o; };

  const mapped = batch.filter((s) => s.provider_ids && s.provider_ids[src.source_id]);
  for (const s of batch) if (!mapped.includes(s)) mark(s, "unavailable"); // no provider mapping (#154)
  if (!mapped.length) return { completed: batch.length };

  const ids = mapped.map((s) => s.provider_ids[src.source_id]);
  const req = src.request(dataset, ids, now());
  const newest_before = await newestRow(db, dataset);
  m.rows_read++;
  m.subrequests++;
  const res = { ...await callSource(opts.transport, req, { timeoutMs: opts.timeoutMs, now }), newest_before };
  if (!res.ok) {
    for (const s of mapped) mark(s, res.failure);
    return { completed: 0, failure: res.failure };
  }

  let records;
  try {
    records = src.parse(dataset, res.text, ids);
  } catch (e) {
    if (!(e instanceof SourceFailure)) throw e;
    for (const s of mapped) mark(s, e.kind);
    return { completed: 0, failure: e.kind };
  }

  // Raw evidence first: no row is written without the body it came from.
  let rawKey;
  try {
    rawKey = await storeRawResponse(opts.evidence, src, { sub_kind: dataset === "price" ? "spot_price" : "supply", res, now: now() });
  } catch (e) {
    if (!(e instanceof EvidenceRefused)) throw e;
    for (const s of mapped) mark(s, e.refused);
    return { completed: 0, failure: e.refused };
  }
  m.raw_stored++;

  let completed = 0;
  for (const s of batch) {
    if (!mapped.includes(s)) { completed++; continue; }
    const rec = records.get(s.provider_ids[src.source_id]);
    if (typeof rec === "string") { mark(s, rec); completed++; continue; }
    if (m.rows_written >= budgets.maxRowsWritten) return { completed, budget: "rows" };
    try { mark(s, await writeRecord(ctx, src, dataset, s, rec, res, rawKey)); }
    catch (e) {
      if (!(e instanceof ResponseOvertaken)) throw e;
      mark(s, "overtaken");
      return { completed, failure: "overtaken" };
    }
    completed++;
  }
  return { completed };
}

// ---------------------------------------------------------------------------
// One record → at most one appended row
// ---------------------------------------------------------------------------

function canonical(v) {
  if (!v.includes(".")) return v;
  const t = v.replace(/0+$/, "").replace(/\.$/, "");
  return t === "" ? "0" : t;
}
/**
 * A response that has been overtaken: another run stored a different value for
 * the same source time after this one was requested. Which of the two the source
 * said last cannot be known, so nothing is written and the page is read again.
 */
export class ResponseOvertaken extends Error {
  constructor(id) { super(`observation write: ${id} was stored after this response was requested`); this.name = "ResponseOvertaken"; this.reason = "overtaken"; }
}

const tableOf = (dataset) => (dataset.split(":")[0] === "price" ? "price_observations" : "supply_observations");

/**
 * The newest row before a request is sent: { n, obs_id }, or n 0 when there is
 * none. Rows are never deleted, so a later row has a higher number, until a
 * database restore starts the numbers again. The id tells the two apart.
 */
export async function newestRow(db, dataset) {
  const r = await db.prepare(`SELECT rowid AS n, obs_id FROM ${tableOf(dataset)} ORDER BY rowid DESC LIMIT 1`).first();
  return { n: Number(r?.n ?? 0), obs_id: r?.obs_id ?? null };
}

/** Was row `n` stored before the request that noted `before`? */
async function storedBefore({ db, m }, dataset, n, before) {
  if (!before) return true; // the caller noted nothing (recorded responses, single runs)
  if (n > before.n) return false;
  const r = await db.prepare(`SELECT obs_id FROM ${tableOf(dataset)} WHERE rowid = ?`).bind(before.n).first();
  m.rows_read++;
  return r?.obs_id === before.obs_id;
}

const isZero = (v) => /^0+(\.0+)?$/.test(v);

// Two runs can overlap. A run that finds another row appended since its read
// reads again; it gives up after this many attempts, and the page is retried.
const WRITE_ATTEMPTS = 4;

export async function writeRecord(ctx, src, dataset, subject, rec, res, rawKey) {
  for (let i = 0; i < WRITE_ATTEMPTS; i++) {
    const outcome = await tryWriteRecord(ctx, src, dataset, subject, rec, res, rawKey);
    if (outcome !== null) return outcome;
  }
  throw new Error(`observation write: ${WRITE_ATTEMPTS} attempts lost to other runs`);
}

async function tryWriteRecord(ctx, src, dataset, subject, rec, res, rawKey) {
  const { db, now, m } = ctx;
  if (recordProblem(dataset, rec)) return "malformed";
  const [kind, definition] = dataset.split(":");
  const value = canonical(rec.value);
  const started_at = now();
  const zero = isZero(value);
  if (zero && kind === "price") return "malformed"; // a listed price of 0 is a source error, not an observation

  let observed_at = rec.observed_at;
  let reason = null;
  let status = zero ? "observed_zero" : "observed";
  if (observed_at == null) {
    observed_at = res.received_at;
    reason = "source-time-missing";
  } else {
    const f = freshness(FRESHNESS_DATASET[kind], observed_at, started_at);
    if (f.freshness === "stale" || f.freshness === "expired") {
      if (!zero) status = "stale";
      reason = f.freshness === "stale" ? "source-time-stale" : "source-time-beyond-withhold";
    }
  }

  // Natural key → unchanged | restatement | new.
  const table = kind === "price" ? "price_observations" : "supply_observations";
  const col = kind === "price" ? "price" : "amount_base";
  const defSql = kind === "price" ? "" : " AND definition = ?";
  const defArg = kind === "price" ? [] : [definition];
  // The unit is part of the value: the same number in another currency or
  // with other decimals is a restatement, not a repeat.
  const unitCol = kind === "price" ? "quote_currency" : "decimals";
  const unit = kind === "price" ? rec.unit : rec.decimals;
  const series = { source_id: src.source_id, subject_type: subject.subject_type, subject_id: subject.subject_id, ...(kind === "price" ? {} : { definition }) };
  let prev, match, latest;
  if (reason === "source-time-missing") {
    prev = await db.prepare(
      `SELECT obs_id, ${col} AS v FROM ${table} WHERE source_id = ? AND subject_type = ? AND subject_id = ?${defSql}
         AND evidence_hash = ? AND reason = 'source-time-missing' ORDER BY ingested_at DESC, rowid DESC LIMIT 1`,
    ).bind(src.source_id, subject.subject_type, subject.subject_id, ...defArg, res.hash).first();
    m.rows_read++;
    if (prev && prev.v === value) return "unchanged";
    match = { ...series, evidence_hash: res.hash, reason };
    latest = prev?.obs_id ?? null;
    prev = null; // a different response without a time is a new observation, not a restatement
  } else {
    prev = await db.prepare(
      `SELECT rowid AS n, obs_id, ingested_at, ${col} AS v, ${unitCol} AS u FROM ${table} WHERE source_id = ? AND subject_type = ? AND subject_id = ?${defSql}
         AND observed_at = ? ORDER BY ingested_at DESC, rowid DESC LIMIT 1`,
    ).bind(src.source_id, subject.subject_type, subject.subject_id, ...defArg, observed_at).first();
    m.rows_read++;
    if (prev && prev.v === value && prev.u === unit) return "unchanged";
    // Only a response asked for after `prev` was stored may restate it.
    if (prev && !await storedBefore(ctx, dataset, Number(prev.n), res.newest_before)) throw new ResponseOvertaken(prev.obs_id);
    match = { ...series, observed_at };
    latest = prev?.obs_id ?? null;
  }

  // A scheduled tick stamps its rows with its start. One that started earlier can
  // still ask later: its row then belongs after the row it restates, not before.
  const ingested_at = Math.max(started_at, Number(prev?.ingested_at ?? 0));

  const envelope = {
    evidence_type: "market_feed", sub_kind: kind === "price" ? "spot_price" : "supply",
    source_id: src.source_id, licence_id: src.licence_id || "unregistered",
    observed_at: new Date(observed_at).toISOString(), ingested_at: new Date(ingested_at).toISOString(),
    unit: kind === "price" ? rec.unit : "base-unit", locator: res.locator,
    raw_ref: rawKey, status, subject_id: subject.subject_id, value,
    ...(definition ? { definition } : {}),
  };
  if (validateEnvelope(envelope).result === "rejected") return "malformed";

  const common = {
    subject: { subject_type: subject.subject_type, subject_id: subject.subject_id },
    source_id: src.source_id, observed_at, ingested_at, status, reason,
    evidence_locator: `evidence://${rawKey}`, evidence_hash: res.hash, supersedes: prev ? prev.obs_id : null,
  };
  const ifLatest = { match, id: latest };
  let done;
  if (kind === "price") {
    done = await appendPrice(db, { ...common, price: value, quote_currency: rec.unit, source_kind: src.kind }, { ifLatest });
  } else {
    done = await appendSupply(db, {
      ...common, definition, amount_base: value, decimals: rec.decimals, units: "token",
      attribution: "third_party_computed", methodology_ref: src.methodology_ref || `source:${src.source_id}`,
    }, { ifLatest });
  }
  if (!done) return null; // another run appended first: read again
  m.rows_written++;
  return zero ? "observed-zero" : status === "stale" ? "stale" : "observed";
}

// ---------------------------------------------------------------------------
// Reading back: the last complete set and its age
// ---------------------------------------------------------------------------

/**
 * When did the partition last complete a full pass, and how old is that?
 * A failed or partial run does not move this, so after a failure the
 * previous complete set stays the answer and its age keeps growing.
 */
export async function lastCompleteSet(env, sourceId, dataset, now = Date.now()) {
  const cp = await readCheckpoint(env, JOB, `${sourceId}|${dataset}`);
  if (cp.available === false) return { available: false };
  const cur = cursorOf(cp);
  const kind = dataset.split(":")[0];
  return {
    available: true, cycle: cur.cycle, completed_at: cur.last_complete_at, in_progress_after: cur.after,
    freshness: freshness(FRESHNESS_DATASET[kind], cur.last_complete_at, now),
  };
}
