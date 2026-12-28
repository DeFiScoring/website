/**
 * worker/lib/alert-pipeline.js — one alert tick end to end, against an
 * AlertRepository (worker/lib/alert-store.js): evaluate (alert-state.js),
 * commit with compare-and-set, plan deliveries (alert-delivery.js), persist
 * them, and dispatch through an injected sender.
 *
 * No D1, fetch or clock reads: the caller passes `now`, the observation and
 * the sender. The tests use the in-memory store and a fake sender; nothing
 * here sends a real notification.
 *
 * Contract: docs/data-contracts/alert-store.md.
 *
 * Guarantees, each pinned by test/alert-pipeline.mjs:
 *   - A tick is committed at most once: a concurrent tick for the same rule
 *     loses the version check, reloads, and finds its observation a duplicate.
 *   - CAS retries are bounded (`max_commit_attempts`); exhausting them writes
 *     nothing and reports `conflict_exhausted`.
 *   - An event id is inserted once; only newly inserted events are planned,
 *     so a replayed or re-run tick never plans a second delivery.
 *   - A message is dispatched only when every one of its rows was persisted
 *     by this call; a row another worker changed first is left to that worker.
 *   - Missing data pauses the condition: a gap observation is committed (it
 *     moves coverage timing) but cannot raise or clear a breach.
 *   - An inactive rule is not evaluated and nothing is written.
 */

import { step, memoryFromLegacy, initialMemory, replay, ruleConfig, EVENT } from "./alert-state.js";
import { plan, dispatch, retryMessages, reconcile, quietState, DEFAULT_POLICY, REASON, SEVERITY, STATUS } from "./alert-delivery.js";

export const PIPELINE_VERSION = "1.0.0";
export const DEFAULT_MAX_COMMIT_ATTEMPTS = 3;
// Raw per-tick observations are kept for 30 days (owner decision, 2026-12-10).
// Older ones are folded into a replay seed, so replay still verifies the
// retained window; events and delivery rows are not pruned here.
export const OBSERVATION_RETENTION_DAYS = 30;

// Window of delivery rows read back for the rate ceiling and digests.
const LOOKBACK_MS = 3600_000;

// Most storage calls of a sweep, as D1AlertStore makes them: four lists; an
// update per row and a read-back per step, counted as two for each row; a claim
// and an outcome, each read back, per message.
const SWEEP_READS = 4, ROW_CALLS = 2, MESSAGE_CALLS = 4;

const DEFAULT_BREACH_SEVERITY = Object.freeze({
  liquidation_risk: "critical",
  health_factor: "warning",
  price: "warning",
  score_change: "warning",
});

/** How severe a breach of this wallet rule is: its own setting, else the default of its kind. */
export function breachSeverity(rule) {
  return SEVERITY[rule.params?.severity] ? rule.params.severity : DEFAULT_BREACH_SEVERITY[rule.kind] ?? "warning";
}

/** Rule row (D1 shape, params_json) or object with params → the shape alert-state expects. */
export function normalizeRule(rule) {
  if (!rule || typeof rule.id !== "string" || !rule.id) throw new TypeError("rule.id required");
  let params = rule.params;
  if (params == null && typeof rule.params_json === "string") {
    try { params = JSON.parse(rule.params_json); } catch { throw new TypeError("rule.params_json is not JSON"); }
  }
  return { ...rule, params: params || {} };
}

/** alert-state event → the event shape alert-delivery plans. */
export function deliveryEvent(rule, ev) {
  const p = rule.params || {};
  let severity;
  if (ev.type === EVENT.BREACHED || ev.type === EVENT.CHANGED) {
    severity = breachSeverity({ ...rule, params: p });
  } else {
    severity = "info";   // cleared, coverage lost / restored never page
  }
  const { id, rule_id, at, type, kind, ...detail } = ev;
  return {
    id, rule_id, user_id: rule.user_id ?? null,
    subject: rule.wallet_address ?? rule_id,
    severity, occurred_at: at, type,
    payload: { type, kind, at, ...detail },
  };
}

/**
 * One tick for one rule.
 *
 * opts: { rule, observation: { at, status, value, reason? }, now,
 *         channels: [{ id, kind, verified }], prefs, sender, policy,
 *         max_commit_attempts, legacy_seed_at }
 *
 * prefs.notify_coverage === false records coverage events but plans no
 * delivery for them.
 */
export async function runTick(repo, opts) {
  const rule = normalizeRule(opts.rule);
  const { observation, now, channels = [], prefs = {}, sender, policy = DEFAULT_POLICY } = opts;
  if (!Number.isFinite(now)) throw new TypeError("now (epoch ms) required");
  const maxAttempts = opts.max_commit_attempts ?? DEFAULT_MAX_COMMIT_ATTEMPTS;
  if (rule.is_active === 0 || rule.is_active === false) {
    return { rule_id: rule.id, outcome: "paused", reason: "rule_inactive", committed: false, attempts: 0 };
  }
  const cfg = ruleConfig(rule);

  let commit = null, result = null, attempts = 0;
  while (attempts < maxAttempts) {
    attempts++;
    const loaded = await repo.loadRule(rule.id);
    const memory = loaded ? loaded.memory : memoryFromLegacy(rule, opts.legacy_seed_at ?? null);
    result = step(cfg, memory, observation);
    if (result.outcome === "duplicate" || result.outcome === "out_of_order") {
      return { rule_id: rule.id, outcome: result.outcome, committed: false, attempts, version: loaded?.version ?? 0 };
    }
    commit = await repo.commitTick({
      rule_id: rule.id, expected_version: loaded?.version ?? 0,
      memory: result.memory, events: result.events, observation,
    });
    if (commit.ok) break;
    commit = null;
  }
  if (!commit) return { rule_id: rule.id, outcome: "conflict_exhausted", committed: false, attempts };

  const insertedIds = new Set(commit.inserted_event_ids);
  const fresh = result.events.filter((e) => insertedIds.has(e.id));
  const toPlan = fresh
    .filter((e) => prefs.notify_coverage !== false ||
      (e.type !== EVENT.COVERAGE_LOST && e.type !== EVENT.COVERAGE_RESTORED))
    .map((e) => deliveryEvent(rule, e));

  const out = {
    rule_id: rule.id, outcome: result.outcome, committed: true, attempts, version: commit.version,
    state: result.memory.state, coverage: result.memory.coverage,
    events: fresh.map((e) => e.id), duplicate_event_ids: commit.duplicate_event_ids,
    deliveries: { inserted: [], updated: [], lost_race: [] }, dispatch: [],
  };
  if (!toPlan.length) return out;

  const existing = await repo.listDeliveries({ user_id: rule.user_id, since: now - LOOKBACK_MS });
  const planned = plan({ events: toPlan, channels, prefs, rows: existing, now, policy });
  const persisted = await persistPlan(repo, planned, existing, out.deliveries);
  if (sender) out.dispatch = await dispatch(persisted.messages, { ledger: repo, sender, now, policy });
  return out;
}

/**
 * Housekeeping for one user, run on the same cron: stale `sending` claims
 * become failed: outcome_unknown (never resent), deferred rows whose quiet
 * period has ended go out as a digest, and retries that are due are sent. A
 * queued row that no run claimed (the run stopped between recording and
 * sending) is sent too. Retries and such rows wait for the end of a quiet
 * period that has started since.
 *
 * `d1_budget` is the most storage calls this run may make (none: no limit).
 * Work is taken oldest first, and only when every call it needs up to its
 * recorded outcome still fits, so a run never sends what it cannot record.
 * The rest waits, unchanged, for the next run: `waiting` counts it and
 * `oldest_waiting_at` says since when the oldest has been due.
 *
 * `more` (optional) is for a caller that shares one budget between several
 * steps: it says before each send whether there is room for another. A message
 * that is not started is reported as `waiting` in its list and keeps its rows,
 * and a later sweep sends it.
 */
export async function sweep(repo, { user_id, channels = [], prefs = {}, now, sender, policy = DEFAULT_POLICY, d1_budget = Infinity, more }) {
  if (!Number.isFinite(now)) throw new TypeError("now (epoch ms) required");
  if (typeof d1_budget !== "number" || Number.isNaN(d1_budget)) throw new TypeError("d1_budget must be a number");
  const report = { reconciled: [], digest: [], retried: [], held: [], lost_race: [], waiting: 0, oldest_waiting_at: null };
  const wait = (since) => { report.waiting++; report.oldest_waiting_at = Math.min(report.oldest_waiting_at ?? since, since); };
  let left = d1_budget - SWEEP_READS;
  if (left < 0) return { ...report, waiting: null }; // not even the reads fit: what waits is unknown
  const open = await repo.listDeliveries({ user_id, statuses: [STATUS.SENDING, STATUS.DEFERRED, STATUS.RETRY_SCHEDULED] });

  // Each step writes its rows in one call, so the cost does not grow with the backlog.
  const update = async (changes, done) => {
    const ok = new Set(changes.length ? await repo.updateDeliveries(changes) : []);
    for (const c of changes) (ok.has(c.id) ? done : report.lost_race).push(c.id);
  };
  const settled = [];
  for (const r of reconcile(open, now, policy).sort((a, b) => a.claimed_at - b.claimed_at)) {
    if (left < ROW_CALLS) { wait(r.claimed_at + policy.sending_lease_ms); continue; }
    left -= ROW_CALLS;
    settled.push({ id: r.id, expected: STATUS.SENDING, patch: { status: r.status, reason: r.reason } });
  }
  await update(settled, report.reconciled);

  const recent = await repo.listDeliveries({ user_id, since: now - LOOKBACK_MS });
  const deferred = await repo.listDeliveries({ user_id, statuses: [STATUS.DEFERRED] });
  // A digest holds `cap` rows; each further one costs a claim and an outcome.
  const rawCap = policy.digest_max_items === undefined ? DEFAULT_POLICY.digest_max_items : policy.digest_max_items;
  const cap = rawCap == null ? Infinity : Math.max(1, Math.floor(rawCap));
  const held = new Set(), taken = new Map();
  for (const r of deferred.filter((d) => d.until <= now).sort((a, b) => a.until - b.until || a.occurred_at - b.occurred_at || (a.id < b.id ? -1 : 1))) {
    const n = taken.get(r.channel_id) || 0;
    const cost = ROW_CALLS + (n % cap === 0 ? MESSAGE_CALLS : 0);
    if (cost > left) { held.add(r.id); wait(r.until); continue; }
    left -= cost;
    taken.set(r.channel_id, n + 1);
  }
  const rows = mergeById(recent, deferred).filter((r) => !held.has(r.id));
  const planned = plan({ events: [], channels, prefs, rows, now, policy });
  const bucket = { inserted: [], updated: [], lost_race: report.lost_race };
  const persisted = await persistPlan(repo, planned, rows, bucket);
  if (sender && persisted.messages.length) {
    report.digest = await dispatch(persisted.messages, { ledger: repo, sender, now, policy, more });
  }

  const due = await repo.listDeliveries({ user_id, statuses: [STATUS.RETRY_SCHEDULED, STATUS.QUEUED] });
  const bypass = SEVERITY[prefs.bypass_severity] ?? Infinity;
  const dueAt = new Map(due.map((r) => [r.id, r.status === STATUS.RETRY_SCHEDULED ? r.next_at : r.fired_at + policy.sending_lease_ms]));
  const ready = [], hold = [];
  for (const r of due.sort((a, b) => dueAt.get(a.id) - dueAt.get(b.id))) {
    if (r.legacy) continue;   // written before #228: its outcome is not known here
    if (dueAt.get(r.id) > now) continue;
    const q = quietState(prefs, r.channel_id, now);
    if (!q.quiet || (SEVERITY[r.severity] ?? 0) >= bypass) { ready.push(r); continue; }
    if (left < ROW_CALLS) { wait(dueAt.get(r.id)); continue; }
    left -= ROW_CALLS;
    hold.push({ id: r.id, expected: r.status, patch: { status: STATUS.DEFERRED, reason: REASON.QUIET_PERIOD, until: q.until } });
  }
  await update(hold, report.held);
  const since = (m) => Math.min(...m.delivery_ids.map((id) => dueAt.get(id)));
  const retries = [];
  for (const m of retryMessages(ready.map((r) => ({ ...r, status: STATUS.RETRY_SCHEDULED, next_at: now })), now).sort((a, b) => since(a) - since(b))) {
    if (left < MESSAGE_CALLS) { wait(since(m)); continue; }
    left -= MESSAGE_CALLS;
    retries.push(m);
  }
  if (sender && retries.length) report.retried = await dispatch(retries, { ledger: repo, sender, now, policy, more });
  return report;
}

/**
 * Rebuild a rule's memory and events from its stored observation log and
 * compare with what is stored. Replay starts from the compaction seed when
 * there is one, otherwise from `seed` (initialMemory() unless the rule was
 * seeded from a legacy row).
 */
export async function verifyReplay(repo, ruleRow, seed = initialMemory()) {
  const rule = normalizeRule(ruleRow);
  const stored = await repo.loadRule(rule.id);
  const compacted = await repo.getReplaySeed(rule.id);
  const log = await repo.observations(rule.id);
  const r = replay(rule, log, compacted ? compacted.memory : seed);
  const ids = r.events.map((e) => e.id);
  const found = new Set((await repo.getEvents(ids)).map((e) => e.id));
  const missing = ids.filter((id) => !found.has(id));
  const memoryMatches = JSON.stringify(sortKeys(r.memory)) === JSON.stringify(sortKeys(stored?.memory ?? initialMemory()));
  return {
    consistent: memoryMatches && missing.length === 0, memory_matches: memoryMatches, missing_events: missing,
    replayed_events: ids.length, window_start: compacted ? compacted.at : null,
  };
}

/**
 * Drop observations older than the retention window, folding them into the
 * replay seed first. `seed` is the rule's starting memory, used only for the
 * first compaction. Returns { compacted, removed, cutoff }.
 */
export async function pruneObservations(repo, ruleRow, { now, retention_days = OBSERVATION_RETENTION_DAYS, seed = initialMemory() }) {
  if (!Number.isFinite(now)) throw new TypeError("now (epoch ms) required");
  const rule = normalizeRule(ruleRow);
  const cutoff = now - retention_days * 86400_000;
  const prev = await repo.getReplaySeed(rule.id);
  if (prev && cutoff <= prev.at) return { compacted: false, removed: 0, cutoff };
  const old = (await repo.observations(rule.id)).filter((o) => o.at < cutoff);
  if (!old.length) return { compacted: false, removed: 0, cutoff };
  const seedMemory = replay(rule, old, prev ? prev.memory : seed).memory;
  const r = await repo.compactObservations(rule.id, cutoff, seedMemory);
  return { compacted: r.ok, removed: r.removed, cutoff };
}

/* ---------- internals ---------- */

async function persistPlan(repo, planned, previous, bucket) {
  const prevById = new Map(previous.map((r) => [r.id, r]));
  const fresh = planned.rows.filter((r) => !prevById.has(r.id));
  const changed = planned.rows.filter((r) => prevById.has(r.id));
  const { inserted } = await repo.insertDeliveries(fresh);
  const updated = changed.length ? await repo.updateDeliveries(changed.map((r) => ({ id: r.id, expected: prevById.get(r.id).status, patch: r }))) : [];
  const ok = new Set([...inserted, ...updated]);
  bucket.inserted.push(...inserted);
  bucket.updated.push(...updated);
  bucket.lost_race.push(...planned.rows.filter((r) => !ok.has(r.id)).map((r) => r.id));
  const messages = planned.messages.filter((m) => m.delivery_ids.every((id) => ok.has(id)));
  return { messages };
}

function mergeById(...lists) {
  const m = new Map();
  for (const l of lists) for (const r of l) m.set(r.id, r);
  return [...m.values()];
}

function sortKeys(v) {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])]));
  return v;
}
