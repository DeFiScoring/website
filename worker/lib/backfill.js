// worker/lib/backfill.js — checkpointed, idempotent, resumable backfill (#145).
//
// A backfill is a range (one source × a set of partitions × a page window),
// split into partitions. Each partition has:
//   - a work item (job "backfill:<id>") that gives exactly one invocation a
//     lease (claimDue is one UPDATE … RETURNING);
//   - a checkpoint (job_checkpoints, job "backfill", partition "<id>:<p>")
//     advanced by compare-and-set after every page.
// One invocation processes at most `pages_per_invocation` pages per
// partition, within the subrequest budget it is given, then yields. A throw
// mid-run leaves the checkpoint at the last completed page. The next
// invocation that holds the lease resumes there and never restarts from
// page 1.
//
// Pages are numbered: the cursor is the next page as a decimal string.
// Writes go through the plan's sink (SINKS in handlers/ingest.js), the same
// ones live ingestion uses: "staging" by default (INSERT OR IGNORE, keyed on
// source, subject, quantity, observed_at and value) or "contract" (#197), so:
//   - replays, provider retries and out-of-order pages produce no duplicates;
//   - a restated value is kept as a second revision with its own ingested_at.
// A page the source cannot serve after `gap_after` attempts is recorded as a
// gap with its reason and skipped, never silently. For chain-derived pages
// (a page that returns `block: { number, hash, parent_hash }`), a parent
// hash that does not match the stored block hash rewinds the partition by
// `rewind_pages` and rewrites idempotently. Full reorg and finality
// semantics belong to #115; this is the hook.
//
// The plan and its status live in job_checkpoints too (partition
// "plan:<id>"), so this needs no migration beyond 0016 and 0026.
import { readCheckpoint, advanceCheckpoint, upsertWorkItem, claimDue, completeItem, guardedCheckpointStatements, workItemStatement } from "./jobs.js";
import { SINKS } from "../handlers/ingest.js";
import { ADAPTERS } from "./ingest-adapters.js";
import { admitCall, settleCall, opId } from "./workload-isolation.js";

export const BACKFILL_JOB = "backfill";
export const BACKFILL_STATES = ["planned", "running", "paused", "completed", "completed_with_gaps", "cancelled", "failed"];
export const PARTITION_STATES = ["pending", "leased", "done", "gap", "rewound", "invalid_cursor"];
const NEVER = Number.MAX_SAFE_INTEGER; // due_at for a finished partition: never claimed again
const TRANSITIONS = {
  start: { from: ["planned"], to: "running" },
  pause: { from: ["running"], to: "paused" },
  resume: { from: ["paused"], to: "running" },
  cancel: { from: ["planned", "running", "paused"], to: "cancelled" },
};

const planKey = (id) => `plan:${id}`;
const partKey = (id, p) => `${id}:${p}`;
const itemJob = (id) => `${BACKFILL_JOB}:${id}`;
const parse = (cp, dflt) => { if (!cp || cp.state !== "present") return null; try { return { ...dflt, ...JSON.parse(cp.cursor) }; } catch { return null; } };

function validId(id) {
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(String(id || ""))) throw new Error("backfill: id must be 1-64 chars of a-z 0-9 . _ -");
}

/**
 * Spec problems, each a stable reason; empty when the spec can be planned.
 * Checked before anything is written, audited or estimated, so a bad spec
 * never becomes a plan whose dry run reports negative or doubled work, and
 * an unknown adapter fails here rather than at the first tick.
 */
export function specProblems(spec, { adapters = ADAPTERS, sinks = SINKS } = {}) {
  const out = [];
  if (!spec || typeof spec !== "object") return ["spec_not_object"];
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(String(spec.id || ""))) out.push("invalid_id");
  if (!spec.source_id || typeof spec.source_id !== "string") out.push("missing_source_id");
  if (!spec.adapter) out.push("missing_adapter");
  else if (!adapters[spec.adapter]) out.push("unknown_adapter");
  if (spec.sink != null && !Object.hasOwn(sinks, spec.sink)) out.push("unknown_sink");
  if (!Array.isArray(spec.partitions) || !spec.partitions.length) out.push("missing_partitions");
  else {
    if (spec.partitions.some((p) => typeof p !== "string" || !p.trim())) out.push("empty_partition");
    if (new Set(spec.partitions).size !== spec.partitions.length) out.push("duplicate_partition");
  }
  const posInt = (v) => v == null || (Number.isInteger(Number(v)) && Number(v) >= 1);
  if (!posInt(spec.pages_hint)) out.push("invalid_pages_hint");
  if (!posInt(spec.pages_per_invocation)) out.push("invalid_pages_per_invocation");
  if (!posInt(spec.gap_after)) out.push("invalid_gap_after");
  if (spec.rewind_pages != null && !(Number.isInteger(Number(spec.rewind_pages)) && Number(spec.rewind_pages) >= 0)) out.push("invalid_rewind_pages");
  return out;
}

/** Pure: what a plan would do. estimated_calls counts one subrequest per page when the window is known. */
export function dryRun(plan) {
  const pages = Number(plan.pages_hint) || null;
  return {
    id: plan.id, source_id: plan.source_id, adapter: plan.adapter, sink: plan.sink || "staging",
    partitions: plan.partitions.map((p) => ({ partition: p, pages: pages })),
    estimated_calls: pages ? pages * plan.partitions.length : null,
    invocations_per_partition: pages ? Math.ceil(pages / (plan.pages_per_invocation || 2)) : null,
  };
}

/** Create a backfill in state "planned". Idempotent per id: a second plan with the same id changes nothing. */
// `commit(statements, summary)`, when given, commits every write of the call in
// one batch with the caller's audit row (#236); without it they run one by one.
export async function planBackfill(env, spec, { now = Date.now(), adapters = ADAPTERS, commit = null } = {}) {
  validId(spec.id);
  if (!spec.source_id || !spec.adapter || !Array.isArray(spec.partitions) || !spec.partitions.length) throw new Error("backfill: source_id, adapter and partitions are required");
  const problems = specProblems(spec, { adapters });
  if (problems.length) throw new Error("backfill: invalid spec: " + problems.join(","));
  const plan = {
    id: spec.id, source_id: spec.source_id, adapter: spec.adapter, sink: spec.sink || "staging", partitions: [...spec.partitions],
    pages_per_invocation: Math.max(1, Number(spec.pages_per_invocation) || 2),
    gap_after: Math.max(1, Number(spec.gap_after) || 3),
    rewind_pages: Math.max(0, Number(spec.rewind_pages ?? 2)),
    pages_hint: spec.pages_hint ? Number(spec.pages_hint) : null,
    status: "planned", created_at: now, updated_at: now,
  };
  const first = JSON.stringify({ page: "1", state: "pending", gaps: [], pages_done: 0, attempts: 0, rewinds: 0, block: null });
  if (commit) {
    const cur = await readPlan(env, plan.id);
    if (cur.available === false) return cur;
    if (cur.plan) return { available: true, ok: false, state: "exists" };
    const db = env.HEALTH_DB;
    const estimate = dryRun(plan);
    await commit([
      ...guardedCheckpointStatements(db, BACKFILL_JOB, planKey(plan.id), { expectedVersion: null, cursor: JSON.stringify(plan), now }),
      ...plan.partitions.flatMap((p) => [
        ...guardedCheckpointStatements(db, BACKFILL_JOB, partKey(plan.id, p), { expectedVersion: null, cursor: first, now }),
        workItemStatement(db, itemJob(plan.id), "partition", p, { partition: plan.id, dueAt: now, now }),
      ]),
    ], { status: "planned", dry_run: estimate });
    return { available: true, ok: true, plan, dry_run: estimate };
  }
  const r = await advanceCheckpoint(env, BACKFILL_JOB, planKey(plan.id), { expectedVersion: null, cursor: JSON.stringify(plan), now });
  if (r.available === false) return r;
  if (!r.ok) return { available: true, ok: false, state: "exists" };
  for (const p of plan.partitions) {
    await advanceCheckpoint(env, BACKFILL_JOB, partKey(plan.id, p), {
      expectedVersion: null, cursor: first, now,
    });
    await upsertWorkItem(env, itemJob(plan.id), "partition", p, { partition: plan.id, dueAt: now, now });
  }
  return { available: true, ok: true, plan, dry_run: dryRun(plan) };
}

export async function readPlan(env, id) {
  const cp = await readCheckpoint(env, BACKFILL_JOB, planKey(id));
  if (cp.available === false) return { available: false };
  const plan = parse(cp, {});
  return plan ? { available: true, plan, version: cp.version } : { available: true, plan: null };
}

/** start / pause / resume / cancel, compare-and-set on the plan row. A pause takes effect at the next invocation. */
export async function controlBackfill(env, id, action, { now = Date.now(), commit = null } = {}) {
  const t = TRANSITIONS[action];
  if (!t) return { ok: false, error: "unknown_action" };
  const cur = await readPlan(env, id);
  if (!cur.available) return { ok: false, error: "tables_missing" };
  if (!cur.plan) return { ok: false, error: "not_found" };
  if (!t.from.includes(cur.plan.status)) return { ok: false, error: "invalid_transition", status: cur.plan.status };
  const next = { ...cur.plan, status: t.to, updated_at: now };
  const write = { expectedVersion: cur.version, cursor: JSON.stringify(next), now };
  if (commit) {
    await commit(guardedCheckpointStatements(env.HEALTH_DB, BACKFILL_JOB, planKey(id), write), { status: t.to, from: cur.plan.status });
    return { ok: true, status: t.to, from: cur.plan.status };
  }
  const r = await advanceCheckpoint(env, BACKFILL_JOB, planKey(id), write);
  return r.ok ? { ok: true, status: t.to, from: cur.plan.status } : { ok: false, error: "conflict" };
}

async function listRunning(env) {
  try {
    const { results } = await env.HEALTH_DB.prepare(
      `SELECT partition_key, cursor, version FROM job_checkpoints WHERE job = ? AND partition_key LIKE 'plan:%' ORDER BY updated_at, partition_key`,
    ).bind(BACKFILL_JOB).all();
    return results.map((r) => ({ ...JSON.parse(r.cursor), _version: r.version })).filter((p) => p.status === "running");
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return null;
    throw e;
  }
}

/** Per-partition and overall completion record, with gaps listed. */
export async function backfillReport(env, id) {
  const cur = await readPlan(env, id);
  if (!cur.available || !cur.plan) return cur;
  const parts = [];
  for (const p of cur.plan.partitions) {
    const cp = await readCheckpoint(env, BACKFILL_JOB, partKey(id, p));
    const st = parse(cp, {});
    const bad = cp.available === false ? null : cursorProblem(cp, st);
    parts.push({ partition: p, state: bad ? "invalid_cursor" : st?.state ?? "pending", ...(bad ? { problem: bad } : {}), next_page: st?.page ?? null, pages_done: st?.pages_done ?? 0, rows: st?.rows ?? 0, dead_letters: st?.dead_letters ?? 0, gaps: st?.gaps ?? [], rewinds: st?.rewinds ?? 0 });
  }
  return {
    available: true, id, status: cur.plan.status, partitions: parts,
    gaps: parts.flatMap((p) => p.gaps.map((g) => ({ partition: p.partition, ...g }))),
    rows: parts.reduce((n, p) => n + p.rows, 0),
  };
}

/**
 * Progress of the most recent backfills for the admin health view (#148):
 * one row per plan (newest first, at most `limit`) with its status,
 * partitions done/total and gap count, all taken from backfillReport.
 * Read-only. Returns null when the job-state tables are absent (old
 * schema); other errors propagate to the caller, which must not let them
 * fail health.
 */
export async function backfillSummary(env, { limit = 20 } = {}) {
  let rows;
  try {
    ({ results: rows } = await env.HEALTH_DB.prepare(
      `SELECT partition_key FROM job_checkpoints WHERE job = ? AND partition_key LIKE 'plan:%' ORDER BY updated_at DESC, partition_key LIMIT ?`,
    ).bind(BACKFILL_JOB, Math.max(1, Math.min(100, Number(limit) || 20))).all());
  } catch (e) {
    if (/no such table/i.test(String(e && e.message))) return null;
    throw e;
  }
  const out = [];
  for (const r of rows || []) {
    const id = String(r.partition_key).slice("plan:".length);
    const rep = await backfillReport(env, id);
    if (rep.available === false) return null;
    if (!rep.partitions) { out.push({ id, status: "invalid_plan", partitions_done: 0, partitions_total: 0, gaps: 0 }); continue; }
    out.push({
      id, status: rep.status,
      partitions_done: rep.partitions.filter((p) => p.state === "done").length,
      partitions_total: rep.partitions.length,
      gaps: rep.gaps.length,
    });
  }
  return out;
}

async function finishIfDone(env, plan) {
  const rep = await backfillReport(env, plan.id);
  if (!rep.partitions.every((p) => p.state === "done")) return null;
  // A record that could not be stored is missing data too: never a clean "completed" (#197).
  const status = rep.gaps.length || rep.partitions.some((p) => p.dead_letters) ? "completed_with_gaps" : "completed";
  const cur = await readPlan(env, plan.id);
  if (cur.plan.status !== "running") return cur.plan.status;
  await advanceCheckpoint(env, BACKFILL_JOB, planKey(plan.id), { expectedVersion: cur.version, cursor: JSON.stringify({ ...cur.plan, status, updated_at: Date.now() }) });
  return status;
}

/**
 * One backfill invocation. opts: { adapters, budget, owner, now, fetch, run }.
 * Returns { outcome, subrequests, pages, plans: [...] }. Called by the
 * ingestion tick with the budget forward ingestion left over, so a backfill
 * can never take forward ingestion's share.
 */
export async function runBackfillTick(env, opts = {}) {
  const now = opts.now ?? Date.now();
  const owner = opts.owner || `backfill-${now}-${Math.random().toString(36).slice(2, 8)}`;
  const budget = Math.max(0, Number(opts.budget ?? env.BACKFILL_SUBREQUEST_BUDGET ?? 10));
  const adapters = opts.adapters || {};
  const sinks = opts.sinks || SINKS;
  const runId = opts.run && opts.run.available ? opts.run.id : null;
  // Sources the ingestion config switches off (`enabled: false`) get no
  // provider call from a backfill either (S07-N44). Nor does a source absent
  // from the config, when the caller passes the configured ids: removing a
  // source from INGEST_SOURCES stops every call to it (owner decision). A
  // backfill-only source is listed with `partitions: []`. Either way the
  // plan stays running and makes no progress until the source is listed and
  // switched on again, or the plan is paused or cancelled.
  const disabled = opts.disabledSources instanceof Set ? opts.disabledSources : new Set(opts.disabledSources || []);
  const configured = opts.configuredSources == null ? null
    : opts.configuredSources instanceof Set ? opts.configuredSources : new Set(opts.configuredSources);
  const plans = await listRunning(env);
  if (plans === null) return { outcome: "failed", errorClass: "tables_missing", subrequests: 0, pages: 0 };
  if (!plans.length) return { outcome: "skipped", subrequests: 0, pages: 0, plans: [] };

  let used = 0, pages = 0, written = 0, aborted = false;
  const cost = {}; // what the sinks say they spent, summed (#162)
  const report = [];
  let ran = 0;
  for (const plan of plans) {
    if (disabled.has(plan.source_id)) { report.push({ id: plan.id, skipped: "source_disabled" }); continue; }
    if (configured && !configured.has(plan.source_id)) { report.push({ id: plan.id, skipped: "source_not_configured" }); continue; }
    ran++;
    const adapter = adapters[plan.adapter];
    if (!adapter) { report.push({ id: plan.id, error: "unknown_adapter" }); continue; }
    // Never defaulted: rows meant for one store are not written to another.
    const sinkId = plan.sink || "staging";
    const sink = Object.hasOwn(sinks, sinkId) ? sinks[sinkId] : null;
    if (!sink) { report.push({ id: plan.id, error: "unknown_sink" }); continue; }
    while (used + adapter.costPerPage <= budget) {
      // Re-read status each claim: a pause written mid-invocation stops the next claim.
      const live = await readPlan(env, plan.id);
      if (!live.plan || live.plan.status !== "running") break;
      const claim = await claimDue(env, itemJob(plan.id), { limit: 1, owner, now, subjectType: "partition" });
      const item = claim.items && claim.items[0];
      if (!item) break;
      let r;
      try {
        r = await runPartition(env, plan, { adapter, sink }, item, { now, budgetLeft: budget - used, fetch: opts.fetch, runId, admission: opts.admission, spent: (n, m) => { written += n; addCost(cost, m); } });
      } catch (e) {
        // An adapter or storage throw fails this partition, never the tick:
        // the tick also carries forward ingestion's result. Retried with backoff.
        console.warn(`[backfill] ${plan.id}/${item.subject_id} threw:`, e && e.message);
        await completeItem(env, item, { ok: false, errorClass: "partition_threw", now });
        report.push({ id: plan.id, partition: item.subject_id, error: "partition_threw" });
        used += adapter.costPerPage; // the call may have been spent
        continue;
      }
      if (r.invalid) {
        // A cursor that cannot be read is never guessed at (no restart from
        // page 1, no skip): the partition is parked for an operator.
        await completeItem(env, item, { ok: false, errorClass: `invalid_cursor:${r.invalid}`, parkAfter: 1, now });
        report.push({ id: plan.id, partition: item.subject_id, error: `invalid_cursor:${r.invalid}` });
        continue;
      }
      used += r.subrequests; pages += r.pages;
      // Due again from the next invocation, never this one: a partition yields after one bounded batch.
      await completeItem(env, item, { ok: true, nextDueAt: r.done ? NEVER : now + 1, now });
      report.push({ id: plan.id, partition: item.subject_id, ...r });
      if (r.budgetStop) { aborted = true; break; }
    }
    if (used + (adapter?.costPerPage || 1) > budget) aborted = true;
    const status = await finishIfDone(env, plan);
    if (status) report.push({ id: plan.id, status });
    if (aborted) break;
  }
  if (!ran) return { outcome: "skipped", reason: report.every((r) => r.skipped === "source_disabled") ? "source_disabled" : "source_not_configured", subrequests: 0, pages: 0, plans: report };
  // A partition that failed is not a success: "failed" when nothing got through, else "partial".
  const errors = report.filter((r) => r.error);
  const outcome = aborted ? "aborted" : !errors.length ? "ok" : report.some((r) => r.pages > 0) ? "partial" : "failed";
  return { outcome, ...(errors.length ? { errorClass: errors[0].error } : {}), subrequests: used, pages, written, cost, plans: report };
}

// Adds one page's measured reads and stored bodies to a run's cost. A sink that
// does not count one leaves it out, never a zero nobody measured.
export function addCost(cost, metrics) {
  for (const k of ["rows_read", "raw_stored"]) if (Number.isFinite(metrics?.[k])) cost[k] = (cost[k] || 0) + metrics[k];
}

// Why a partition checkpoint cannot be resumed from, or null. Pages are
// decimal strings from 1; a finished partition has page null.
export function cursorProblem(cp, st) {
  if (!cp || cp.state !== "present") return "cursor_missing";
  if (!st) return "cursor_unreadable";
  if (st.state === "done") return null;
  if (typeof st.page !== "string" || !/^[1-9]\d*$/.test(st.page) || !Number.isSafeInteger(Number(st.page))) return "cursor_page_invalid";
  return null;
}

async function runPartition(env, plan, { adapter, sink }, item, { now, budgetLeft, fetch, runId, admission, spent = () => {} }) {
  const key = partKey(plan.id, item.subject_id);
  let cp = await readCheckpoint(env, BACKFILL_JOB, key);
  let st = parse(cp, { gaps: [], pages_done: 0, attempts: 0, rewinds: 0, rows: 0 });
  const invalid = cursorProblem(cp, st);
  if (invalid) return { subrequests: 0, pages: 0, done: false, budgetStop: false, state: "invalid_cursor", invalid };
  let used = 0, pages = 0, done = st.state === "done", budgetStop = false, laneStop = null;
  while (!done && pages < plan.pages_per_invocation) {
    if (used + adapter.costPerPage > budgetLeft) { budgetStop = true; break; }
    // Optional lane admission (#144): a refused page is not fetched and not
    // an attempt; the partition yields and the page is retried next tick.
    const lane = await admitCall(admission, {
      lane: "backfill", provider: plan.source_id, cost: adapter.costPerPage, now,
      op: opId("backfill", plan.id, item.subject_id, st.page, now),
    }, { env });
    if (lane && !lane.admitted) { laneStop = lane.reason; break; }
    let page;
    try {
      page = await adapter.fetchObservations(plan.source_id, item.subject_id, st.page, { fetch, now, backfill: true });
    } catch (e) {
      await settleCall(admission, lane, { now, used: adapter.costPerPage }); // the call may have been spent
      throw e;
    }
    await settleCall(admission, lane, { now, used: Number(page.subrequests ?? adapter.costPerPage) });
    used += Number(page.subrequests ?? adapter.costPerPage);
    pages++;
    const n = Number(st.page);
    let next;
    // The same block delivered again is a duplicate page, not a reorganisation.
    if (page.block && st.block && page.block.hash !== st.block.hash && page.block.parent_hash && page.block.parent_hash !== st.block.hash && plan.rewind_pages > 0) {
      next = { ...st, page: String(Math.max(1, n - plan.rewind_pages)), state: "rewound", rewinds: st.rewinds + 1, reread_to: Math.max(n, st.reread_to || 0), block: null, attempts: 0 };
    } else if (page.status === "unavailable") {
      const attempts = st.attempts + 1;
      if (attempts >= plan.gap_after) {
        const gaps = [...st.gaps, { page: st.page, reason: page.reason || "unavailable", at: now }];
        const end = plan.pages_hint && n >= plan.pages_hint;
        // A gap breaks block continuity: the next page cannot be checked against this one.
        next = { ...st, gaps, attempts: 0, block: null, page: end ? null : String(n + 1), state: end ? "done" : "gap" };
      } else {
        next = { ...st, attempts };
      }
    } else {
      const observations = page.observations || [];
      let stored;
      try {
        stored = await sink.write(env, {
          source: plan.source_id, partition: `backfill:${plan.id}:${item.subject_id}`, observations, runId, now,
          page: { cursor: st.page, next_cursor: page.nextCursor ?? null, as_of: page.asOf ?? null },
        });
      } catch (e) {
        spent(e?.metrics?.rows_written || 0, e?.metrics); // rows stored before the failure were still spent
        throw e;
      }
      const { written: w, dead_letters: dead = 0 } = stored;
      spent(w, stored.metrics);
      // After a rewind, pages up to the one that no longer fitted are the re-read chain: rows of the
      // replaced blocks are marked, not left current. Later pages hold blocks not stored before.
      if (st.rewinds > 0 && n <= (st.reread_to ?? Infinity) && sink.reconcile) await sink.reconcile(env, { source: plan.source_id, observations, block: page.block, runId, now });
      const end = page.nextCursor == null || (plan.pages_hint && n >= plan.pages_hint);
      next = {
        ...st, attempts: 0, pages_done: st.pages_done + 1, rows: st.rows + w, ...(dead ? { dead_letters: (st.dead_letters || 0) + dead } : {}),
        page: end ? null : String(page.nextCursor ?? n + 1), state: end ? "done" : "leased",
        block: page.block ? { number: page.block.number, hash: page.block.hash } : st.block,
      };
    }
    const adv = await advanceCheckpoint(env, BACKFILL_JOB, key, { expectedVersion: cp.version, cursor: JSON.stringify(next), now });
    if (!adv.ok) break; // another invocation advanced it: no double advance
    cp = { ...cp, version: adv.version };
    st = next;
    done = st.state === "done";
    if (page.status === "unavailable" && st.attempts > 0) break; // retry this page next invocation
  }
  return { subrequests: used, pages, done, budgetStop, state: st.state, next_page: st.page, ...(laneStop ? { lane_refused: laneStop } : {}) };
}

/**
 * A plan's findings, each with a kind, so missing data and restated data are
 * never read as one another:
 *   missing   a page recorded as a gap (nothing was written for it), with its reason
 *   restated  a stored observation (subject, quantity, observed_at) of the plan's
 *             source holding more than one value, every revision listed in
 *             ingestion order; nothing is overwritten
 *   dead_letter  records of a partition that could not be stored (contract sink)
 *   orphaned  rows of a block a reorganisation replaced: kept, not current (contract sink)
 */
export async function backfillFindings(env, id) {
  const rep = await backfillReport(env, id);
  if (!rep.available) return rep;
  const cur = await readPlan(env, id);
  if (cur.plan.sink === "contract") {
    return { available: true, id, status: rep.status, findings: [
      ...rep.gaps.map((g) => ({ kind: "missing", ...g })),
      ...rep.partitions.filter((p) => p.dead_letters).map((p) => ({ kind: "dead_letter", partition: p.partition, records: p.dead_letters })),
      ...await contractFindings(env, cur.plan.source_id),
    ] };
  }
  const { results } = await env.HEALTH_DB.prepare(
    `SELECT subject_id, quantity, observed_at, value, ingested_at FROM ingest_staging
      WHERE source_id = ? AND (subject_id, quantity, observed_at) IN (
        SELECT subject_id, quantity, observed_at FROM ingest_staging WHERE source_id = ?
         GROUP BY subject_id, quantity, observed_at HAVING COUNT(DISTINCT value) > 1)
      ORDER BY subject_id, quantity, observed_at, ingested_at, value`,
  ).bind(cur.plan.source_id, cur.plan.source_id).all();
  const restated = new Map();
  for (const r of results) {
    const k = `${r.subject_id}\u0000${r.quantity}\u0000${r.observed_at}`;
    if (!restated.has(k)) restated.set(k, { kind: "restated", subject_id: r.subject_id, quantity: r.quantity, observed_at: r.observed_at, revisions: [] });
    restated.get(k).revisions.push({ value: r.value, ingested_at: r.ingested_at });
  }
  return {
    available: true, id, status: rep.status,
    findings: [...rep.gaps.map((g) => ({ kind: "missing", ...g })), ...restated.values()],
  };
}

// Restated and orphaned rows of a source in the observations table (#197).
async function contractFindings(env, sourceId) {
  const { results } = await env.HEALTH_DB.prepare(
    `SELECT obs_key, subject_id, metric_key, observed_at, value_text, state, state_reason, ingested_at FROM observations
      WHERE source_id = ? AND (state = 'orphaned' OR obs_key IN (SELECT obs_key FROM observations WHERE source_id = ? AND revision > 1))
      ORDER BY obs_key, revision`,
  ).bind(sourceId, sourceId).all();
  const restated = new Map(), orphaned = [];
  for (const r of results) {
    const row = { subject_id: r.subject_id, quantity: r.metric_key, observed_at: r.observed_at };
    if (r.state === "orphaned") { orphaned.push({ kind: "orphaned", ...row, value: r.value_text, reason: r.state_reason }); continue; }
    if (!restated.has(r.obs_key)) restated.set(r.obs_key, { kind: "restated", ...row, revisions: [] });
    restated.get(r.obs_key).revisions.push({ value: r.value_text, ingested_at: r.ingested_at });
  }
  return [...restated.values(), ...orphaned];
}

/** Deterministic export of a source's stored rows, for byte-equal comparison of two runs. */
export async function exportRows(env, sourceId, { sink = "staging" } = {}) {
  if (sink === "contract") {
    const { results } = await env.HEALTH_DB.prepare(
      `SELECT obs_key, revision, state, value_text, unit, status, observed_at, envelope_json FROM observations
        WHERE source_id = ? ORDER BY obs_key, revision`,
    ).bind(sourceId).all();
    return JSON.stringify(results);
  }
  const { results } = await env.HEALTH_DB.prepare(
    `SELECT subject_id, quantity, value, unit, status, observed_at FROM ingest_staging
      WHERE source_id = ? ORDER BY subject_id, quantity, observed_at, value_key`,
  ).bind(sourceId).all();
  return JSON.stringify(results);
}
