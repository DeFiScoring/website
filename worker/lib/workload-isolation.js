// worker/lib/workload-isolation.js — lane admission for shared provider budgets
// (#144 separate budgets; #145 backfill beside forward ingestion; #197 replay).
// Contract: docs/data-contracts/workload-isolation.md.
//
// Customer requests, scheduled ingestion, backfills and replays all draw on the
// same upstream provider limits. This module decides, per operation, whether a
// lane may spend from a provider's window. It does this so that background work
// can never take the capacity that customer requests need.
//
//   customer  served first; may use the whole window. Once customer use in a
//             window reaches `pressure_threshold` of the reserve, or any
//             customer call is refused, background lanes shed for the rest
//             of that window
//   ingest    may use the window minus the customer reserve
//   backfill  may use at most `backfill_share` of what ingest may use, and
//             never more than ingest leaves unused (forward ingestion first)
//   replay    spends no provider budget at all: it reads committed datasets
//             only, never runs inside a request, and writes only to a replay
//             sink, never to a published store
//
// Spending is two-phase. reserve() takes a hold, keyed by op_id; commit()
// turns it into spend and release() drops it (both take reserve()'s decision). A hold that is neither
// committed nor released (the job was interrupted) lapses after `hold_ms`
// and stops counting. reserve() with an op_id it has already seen returns the
// earlier decision and charges nothing again (duplicate delivery). A charge
// stamped with an earlier window is booked to that window, never the current
// one (out-of-order delivery).
//
// The ledger sits behind a one-method store interface, update(key, fn), with
// one atomic read-modify-write per decision. memoryStore() is per-isolate
// (tests, single invocations). d1LedgerStore() is shared across isolates: it
// uses compare-and-set on the existing job_checkpoints table (0016) and needs
// no new table or binding. No fetch, no clock (callers pass `now`), no secrets.

export const WORKLOAD_ISOLATION_VERSION = "1";

export const LANES = Object.freeze(["customer", "ingest", "backfill", "replay"]);
export const ORIGINS = Object.freeze(["request", "scheduled", "queue", "admin", "test"]);

export const REASONS = Object.freeze({
  OK: "ok",
  DUPLICATE: "duplicate_op",
  UNKNOWN_LANE: "unknown_lane",
  UNKNOWN_ORIGIN: "unknown_origin",
  UNKNOWN_PROVIDER: "unknown_provider",
  BAD_COST: "invalid_cost",
  BAD_OP: "invalid_op_id",
  LANE_ORIGIN: "lane_not_allowed_from_origin",
  WINDOW_FULL: "provider_window_full",
  RESERVE_PROTECTED: "customer_reserve_protected",
  BACKFILL_SHARE: "backfill_share_exhausted",
  CUSTOMER_PRESSURE: "shed_for_customer_pressure",
  REPLAY_DISABLED: "replay_disabled",
  REPLAY_LIVE_TRANSPORT: "replay_requires_dataset_transport",
  REPLAY_SINK: "replay_sink_not_isolated",
  REPLAY_PERMITTED_USE: "dataset_not_cleared_for_replay",
  NON_PRODUCTION: "non_production_live_ingest",
  KILL_SWITCH: "lane_switched_off",
  LEDGER_UNAVAILABLE: "ledger_unavailable",
});

// Which origins may start which lane. Replay and backfill never run inside a
// customer request; a customer lane is only ever a request.
const ORIGIN_RULES = Object.freeze({
  customer: ["request", "test"],
  ingest: ["scheduled", "queue", "test"],
  backfill: ["scheduled", "queue", "admin", "test"],
  replay: ["queue", "admin", "test"],
});

// Dataset classes that allow a replay run: synthetic datasets, plus the
// test/lib/replay.mjs PERMITTED_USE keys that allow
// a replay run. `restricted` datasets are local-only and never replayed here.
export const REPLAYABLE_PERMITTED_USE = Object.freeze(["synthetic", "redistributable", "owner-cleared"]);

// Store names a replay may never write to. A replay sink must be named
// `replay:*` and must not be one of these.
export const PUBLISHED_STORES = Object.freeze(["observations", "cohorts", "scores", "evidence", "cache"]);

export const DEFAULTS = Object.freeze({
  window_ms: 60_000,
  customer_reserve_ratio: "0.4",
  backfill_share: "0.5",
  hold_ms: 120_000,
  pressure_threshold: "0.8",
});

const OP_RE = /^[a-z0-9][a-z0-9:._-]{2,127}$/;

function ratio(s, name) {
  if (typeof s !== "string" || !/^(0(\.\d{1,4})?|1(\.0{1,4})?)$/.test(s)) throw new Error(`workload-isolation: ${name} must be a decimal string in [0,1]`);
  return s;
}
// floor(n * r) for an integer n and a decimal-string ratio r, exactly.
function floorMul(n, r) {
  const [i, f = ""] = r.split(".");
  const scale = 10 ** f.length;
  return Math.floor((n * (Number(i) * scale + Number(f || 0))) / scale);
}

/**
 * Validate and freeze a budget policy:
 *   { providers: { <id>: { limit: int } }, window_ms?, customer_reserve_ratio?,
 *     backfill_share?, hold_ms?, pressure_threshold?, switched_off?: [lane] }
 */
export function policy(p) {
  if (!p || typeof p !== "object" || !p.providers || typeof p.providers !== "object") throw new Error("workload-isolation: providers required");
  const providers = {};
  for (const [id, v] of Object.entries(p.providers)) {
    if (!Number.isSafeInteger(v?.limit) || v.limit < 1) throw new Error(`workload-isolation: provider ${id} needs an integer limit ≥ 1`);
    providers[id] = Object.freeze({ limit: v.limit });
  }
  const out = {
    providers: Object.freeze(providers),
    window_ms: p.window_ms ?? DEFAULTS.window_ms,
    hold_ms: p.hold_ms ?? DEFAULTS.hold_ms,
    customer_reserve_ratio: ratio(p.customer_reserve_ratio ?? DEFAULTS.customer_reserve_ratio, "customer_reserve_ratio"),
    backfill_share: ratio(p.backfill_share ?? DEFAULTS.backfill_share, "backfill_share"),
    pressure_threshold: ratio(p.pressure_threshold ?? DEFAULTS.pressure_threshold, "pressure_threshold"),
    switched_off: Object.freeze([...(p.switched_off || [])]),
  };
  if (!Number.isSafeInteger(out.window_ms) || out.window_ms < 1000) throw new Error("workload-isolation: window_ms ≥ 1000");
  if (!Number.isSafeInteger(out.hold_ms) || out.hold_ms < 1) throw new Error("workload-isolation: hold_ms ≥ 1");
  for (const l of out.switched_off) if (!LANES.includes(l)) throw new Error(`workload-isolation: unknown lane ${l}`);
  return Object.freeze(out);
}

/** Per-provider caps derived from the policy, all integers. */
export function caps(pol, provider) {
  const limit = pol.providers[provider].limit;
  const reserve = Math.max(1, floorMul(limit, pol.customer_reserve_ratio));
  const background = Math.max(0, limit - reserve);
  return { limit, reserve, background, backfill: floorMul(background, pol.backfill_share), pressure: Math.max(1, floorMul(reserve, pol.pressure_threshold)) };
}

export const windowOf = (pol, t) => Math.floor(t / pol.window_ms);

/**
 * Ledger store interface: `update(key, fn)` applies `fn(doc | null) →
 * { doc, result }` atomically and returns `result`. `fn` is synchronous and
 * pure, so a store may call it again after a version conflict. A store that
 * cannot complete the update throws LedgerUnavailable.
 */
export class LedgerUnavailable extends Error {
  constructor(reason) { super(`lane ledger unavailable: ${reason}`); this.reason = reason; }
}

/** In-memory ledger store. Per-isolate; tests and single invocations only. */
export function memoryStore() {
  const m = new Map();
  return {
    async update(k, fn) {
      const cur = m.has(k) ? structuredClone(m.get(k)) : null;
      const { doc, result } = fn(cur);
      if (doc !== undefined) m.set(k, structuredClone(doc));
      return result;
    },
    async get(k) { return m.has(k) ? structuredClone(m.get(k)) : null; },
    dump() { return Object.fromEntries([...m.entries()].sort(([a], [b]) => (a < b ? -1 : 1))); },
  };
}

const wkey = (provider, w) => `w:${provider}:${w}`;
const rkey = (w) => `replay:${w}`;
const emptyWindow = () => ({ spent: { customer: 0, ingest: 0, backfill: 0 }, holds: {}, customer_refused: 0, ops: {} });

function live(win, now) {
  // Holds that have lapsed (interrupted jobs) stop counting.
  const out = { customer: win.spent.customer, ingest: win.spent.ingest, backfill: win.spent.backfill };
  for (const h of Object.values(win.holds)) if (h.expires_at > now) out[h.lane] += h.cost;
  return out;
}
const total = (u) => u.customer + u.ingest + u.backfill;
// A recorded op is compact: enough to de-duplicate and settle, nothing more,
// so a window record stays small (it is one D1 row in d1LedgerStore).
const entry = (d) => ({ lane: d.lane, cost: d.cost, admitted: d.admitted, reason: d.reason, settled: null });
const dup = (op_id, provider, w, e) => ({
  op_id, lane: e.lane, provider, cost: e.cost, admitted: e.admitted, window: w,
  reason: REASONS.DUPLICATE, duplicate: true, first_reason: e.reason,
});
// Ops recorded per window record, at most. Admitted ops with a cost are
// bounded by the provider limit; past the cap, customer refusals are still
// counted but no longer recorded individually.
export const maxOpsPerRecord = (limit) => 4 * limit + 64;

/**
 * Decide whether `lane` may spend `cost` calls on `provider` in the window that
 * contains `at`. Returns
 *   { admitted, reason, op_id, lane, provider, window, cost, usage, caps }
 * and, when admitted with cost > 0, records a hold under op_id.
 *
 * `at` is the operation's own time (for a queue message, its enqueue time)
 * and defaults to `now`. A redelivery must carry the same `at`: op ids are
 * de-duplicated within the window record of `at`, in the same atomic update
 * that books the spend.
 *
 * Refusals that depend only on the request (origin, kill switch, environment,
 * replay conditions, unknown provider) are recomputed, not stored, so a
 * redelivery gets the same refusal. So is a refused background op and an
 * admitted op with no cost: neither changed the ledger. Admitted ops with a
 * cost, and customer refusals, are recorded compactly (see entry()).
 *
 * If the ledger store is unavailable: a customer call is admitted with reason
 * ledger_unavailable (the provider's own limit still applies), and every
 * other lane is refused with that reason. This is a proposed default (see the
 * contract).
 *
 * ctx: { origin, env?: { ENVIRONMENT?, INGEST_ALLOW_NON_PRODUCTION?, REPLAY_ENABLED? },
 *        transport?: "live"|"dataset", sink?: string, permitted_use?: string,
 *        provider_live?: boolean }
 */
export async function reserve(store, pol, req, ctx = {}) {
  const { op_id, lane, provider, cost = 1, now, at = now } = req || {};
  const base = { op_id, lane, provider, cost };
  const no = (reason, extra = {}) => ({ ...base, admitted: false, reason, ...extra });
  if (typeof op_id !== "string" || !OP_RE.test(op_id)) return no(REASONS.BAD_OP);
  if (!LANES.includes(lane)) return no(REASONS.UNKNOWN_LANE);
  if (!ORIGINS.includes(ctx.origin)) return no(REASONS.UNKNOWN_ORIGIN);
  if (!Number.isSafeInteger(cost) || cost < 0) return no(REASONS.BAD_COST);
  if (!Number.isFinite(now) || !Number.isFinite(at)) throw new Error("workload-isolation: now is required");

  if (!ORIGIN_RULES[lane].includes(ctx.origin)) return no(REASONS.LANE_ORIGIN, { origin: ctx.origin });
  if (pol.switched_off.includes(lane)) return no(REASONS.KILL_SWITCH);

  const env = ctx.env || {};
  const w = windowOf(pol, at);
  if (lane === "replay") {
    // Replay never touches a provider: dataset transport, isolated sink,
    // a dataset cleared for it, and an explicit switch.
    if (env.REPLAY_ENABLED !== "true") return no(REASONS.REPLAY_DISABLED);
    if (ctx.transport !== "dataset" || ctx.provider_live) return no(REASONS.REPLAY_LIVE_TRANSPORT);
    if (!replaySinkIsolated(ctx.sink)) return no(REASONS.REPLAY_SINK, { sink: ctx.sink ?? null });
    if (!REPLAYABLE_PERMITTED_USE.includes(ctx.permitted_use)) return no(REASONS.REPLAY_PERMITTED_USE);
    const d = { ...base, provider: null, cost: 0, admitted: true, reason: REASONS.OK, window: w };
    try {
      return await store.update(rkey(w), (doc) => {
        const cur = doc || { ops: {} };
        if (cur.ops[op_id]) return { doc: undefined, result: dup(op_id, null, w, cur.ops[op_id]) };
        cur.ops[op_id] = entry(d);
        return { doc: cur, result: d };
      });
    } catch (e) {
      if (!(e instanceof LedgerUnavailable)) throw e;
      return no(REASONS.LEDGER_UNAVAILABLE);
    }
  }

  if (!pol.providers[provider]) return no(REASONS.UNKNOWN_PROVIDER);
  if ((lane === "ingest" || lane === "backfill") && ctx.transport !== "dataset"
      && env.ENVIRONMENT && env.ENVIRONMENT !== "production" && env.INGEST_ALLOW_NON_PRODUCTION !== "1") {
    return no(REASONS.NON_PRODUCTION);
  }

  const c = caps(pol, provider);
  try {
    return await store.update(wkey(provider, w), (doc) => {
      const win = doc || emptyWindow();
      if (win.ops[op_id]) return { doc: undefined, result: dup(op_id, provider, w, win.ops[op_id]) };
      const u = live(win, now);
      let reason = REASONS.OK;
      if (total(u) + cost > c.limit) reason = REASONS.WINDOW_FULL;
      else if (lane !== "customer") {
        if (win.customer_refused > 0 || u.customer >= c.pressure) reason = REASONS.CUSTOMER_PRESSURE;
        else if (u.ingest + u.backfill + cost > c.background) reason = REASONS.RESERVE_PROTECTED;
        else if (lane === "backfill" && u.backfill + cost > c.backfill) reason = REASONS.BACKFILL_SHARE;
      }
      // A refused background op changes nothing and is not recorded: a
      // redelivery is decided afresh. A customer refusal is counted (it sheds
      // background for the window) and recorded so it is counted once. An
      // admitted op with no cost holds nothing and is not recorded.
      if (reason !== REASONS.OK) {
        const d = no(reason, { window: w, usage: u, caps: c });
        if (lane !== "customer") return { doc: undefined, result: d };
        win.customer_refused += 1;
        if (Object.keys(win.ops).length < maxOpsPerRecord(c.limit)) win.ops[op_id] = entry(d);
        return { doc: win, result: d };
      }
      const d = { ...base, admitted: true, reason, window: w, usage: { ...u, [lane]: u[lane] + cost }, caps: c };
      if (cost === 0) return { doc: undefined, result: d };
      win.holds[op_id] = { lane, cost, expires_at: now + pol.hold_ms };
      win.ops[op_id] = entry(d);
      return { doc: win, result: d };
    });
  } catch (e) {
    if (!(e instanceof LedgerUnavailable)) throw e;
    return lane === "customer"
      ? { ...base, admitted: true, reason: REASONS.LEDGER_UNAVAILABLE, window: w, degraded: true }
      : no(REASONS.LEDGER_UNAVAILABLE, { window: w });
  }
}

/**
 * Settle a decision returned by reserve(): `decision` needs op_id, provider
 * and window (the decision object itself is enough).
 */
async function settle(store, pol, decision, { now, used } = {}, mode) {
  const { op_id, provider, window: w } = decision || {};
  if (typeof op_id !== "string" || !pol.providers[provider] || !Number.isSafeInteger(w)) return { ok: false, reason: "unknown_op" };
  try {
    return await store.update(wkey(provider, w), (doc) => {
      const op = doc && doc.ops[op_id];
      if (!op) return { doc: undefined, result: { ok: false, reason: "unknown_op" } };
      if (op.settled) return { doc: undefined, result: { ok: true, reason: "already_settled", settled: op.settled } };
      if (!op.admitted || op.cost === 0) {
        op.settled = mode;
        return { doc, result: { ok: true, reason: "nothing_held", settled: mode } };
      }
      const h = doc.holds[op_id];
      delete doc.holds[op_id];
      if (mode === "committed") {
        // The provider was called; count what it actually used, capped at the
        // hold. Committing after the hold lapsed still counts: the calls happened.
        const n = used == null ? op.cost : Math.min(op.cost, Math.max(0, used | 0));
        doc.spent[op.lane] += n;
      }
      op.settled = mode;
      op.lapsed = !h || h.expires_at <= now;
      return { doc, result: { ok: true, reason: mode, settled: mode, lapsed: op.lapsed } };
    });
  } catch (e) {
    if (!(e instanceof LedgerUnavailable)) throw e;
    // Unsettled: the hold lapses after hold_ms on its own.
    return { ok: false, reason: REASONS.LEDGER_UNAVAILABLE };
  }
}
export const commit = (store, pol, decision, o) => settle(store, pol, decision, o, "committed");
export const release = (store, pol, decision, o) => settle(store, pol, decision, o, "released");

/**
 * D1 ledger store over job_checkpoints (migration 0016): one row per key
 * under job "lane-ledger", the record as JSON in `cursor`, and compare-and-set
 * on `version` through worker/lib/jobs.js. No new table, binding or slot.
 * A conflict re-reads and re-applies fn, up to `maxAttempts`.
 */
export const LEDGER_JOB = "lane-ledger";
export function d1LedgerStore(env, { readCheckpoint, advanceCheckpoint, maxAttempts = 5, clock } = {}) {
  if (typeof readCheckpoint !== "function" || typeof advanceCheckpoint !== "function") {
    throw new Error("d1LedgerStore: pass readCheckpoint and advanceCheckpoint from worker/lib/jobs.js");
  }
  return {
    async update(k, fn) {
      for (let i = 0; i < maxAttempts; i++) {
        const cp = await readCheckpoint(env, LEDGER_JOB, k);
        if (!cp.available) throw new LedgerUnavailable("read_failed");
        let cur = null;
        if (cp.state === "present") {
          try { cur = JSON.parse(cp.cursor); } catch { throw new LedgerUnavailable("corrupt_record"); }
        }
        const { doc, result } = fn(cur);
        if (doc === undefined) return result;
        const r = await advanceCheckpoint(env, LEDGER_JOB, k, {
          expectedVersion: cp.state === "present" ? cp.version : null,
          cursor: JSON.stringify(doc),
          ...(clock ? { now: clock() } : {}),
        });
        if (!r.available) throw new LedgerUnavailable("write_failed");
        if (r.ok) return result;
      }
      throw new LedgerUnavailable("contention");
    },
  };
}

/**
 * Delete ledger records last written before `before` (ms). Only rows of job
 * "lane-ledger" are touched. Returns the number of rows deleted.
 */
export async function pruneLedger(env, { before }) {
  if (!Number.isFinite(before)) throw new Error("pruneLedger: before is required");
  const r = await env.HEALTH_DB.prepare(`DELETE FROM job_checkpoints WHERE job = ? AND updated_at < ?`).bind(LEDGER_JOB, before).run();
  return r.meta?.changes ?? 0;
}

/** A replay sink is `replay:<name>` and never a published store. */
export function replaySinkIsolated(sink) {
  if (typeof sink !== "string" || !/^replay:[a-z0-9][a-z0-9._-]{0,63}$/.test(sink)) return false;
  return !PUBLISHED_STORES.includes(sink.slice("replay:".length));
}

/**
 * Run `fn(sink)` as a replay, only once the replay lane admits it. `sinks`
 * maps sink names to stores; only `ctx.sink` is handed to fn, so a replay
 * cannot reach a published store through this call. A redelivered op_id is
 * admitted again (reason duplicate_op): fn must be idempotent, as applyBatch
 * is per attempt id.
 */
export async function runReplay(ledger, pol, { op_id, now, ctx = {}, sinks = {} }, fn) {
  const decision = await reserve(ledger, pol, { op_id, lane: "replay", cost: 0, now }, ctx);
  if (!decision.admitted) return { ok: false, decision };
  if (!Object.prototype.hasOwnProperty.call(sinks, ctx.sink)) return { ok: false, decision: { ...decision, admitted: false, reason: REASONS.REPLAY_SINK } };
  return { ok: true, decision, result: await fn(sinks[ctx.sink]) };
}

/**
 * Build an op id from parts: lower-cased, characters outside [a-z0-9:._-]
 * replaced by "-", at most 128 characters. Parts are joined with ":".
 */
export function opId(...parts) {
  let s = parts.map((p) => String(p ?? "")).join(":").toLowerCase().replace(/[^a-z0-9:._-]/g, "-");
  if (!/^[a-z0-9]/.test(s)) s = "op" + s;
  if (s.length < 3) s = s.padEnd(3, "-");
  return s.slice(0, 128);
}

/**
 * Optional admission around one provider call, for job loops.
 * `admission` is { store, policy } or null/undefined. With none, returns
 * null and the caller proceeds exactly as without lane admission.
 * Otherwise returns reserve()'s decision; the caller makes the call only if
 * decision.admitted, then calls settleCall() with what it used.
 */
export async function admitCall(admission, { lane, provider, cost, now, op }, ctx = {}) {
  if (!admission) return null;
  return reserve(admission.store, admission.policy, { op_id: op, lane, provider, cost, now }, { origin: "scheduled", ...ctx });
}

/** Settle an admitCall() decision. No-op when admission is off or the call was refused. */
export async function settleCall(admission, decision, { now, used }) {
  if (!admission || !decision || !decision.admitted || decision.degraded) return null;
  return commit(admission.store, admission.policy, decision, { now, used });
}

/**
 * One structured log line per decision. Carries no subject, address, key,
 * locator or credential: lane, provider id, window, counters and reason only.
 */
export function logLine(d, { job = null } = {}) {
  return {
    event: "lane_admission",
    v: WORKLOAD_ISOLATION_VERSION,
    job,
    lane: d.lane ?? null,
    provider: d.provider ?? null,
    window: d.window ?? null,
    admitted: !!d.admitted,
    reason: d.reason,
    cost: d.cost ?? null,
    used_customer: d.usage?.customer ?? null,
    used_background: d.usage ? d.usage.ingest + d.usage.backfill : null,
    reserve: d.caps?.reserve ?? null,
    limit: d.caps?.limit ?? null,
  };
}

export const LOG_FIELDS = Object.freeze(Object.keys(logLine({ reason: "ok" })));
