/**
 * worker/handlers/subject-alerts.js — the scheduled job for subject alert
 * rules (#227, #228, #811). Contract: docs/data-contracts/subject-alert-scan.md.
 *
 * Off unless SUBJECT_ALERTS_ENABLED is "true". Per user it
 *   1. evaluates each active rule on the current published data and commits
 *      the new state, the observation and any event in one batch;
 *   2. plans every committed event that has no delivery row yet, all of the
 *      user's rules together, so rules on one subject share a message and an
 *      event survives a run that stopped after step 1;
 *   3. records the delivery rows, then claims and sends;
 *   4. sweeps held, retried and abandoned rows.
 * The decisions are in worker/lib/alert-state.js and alert-delivery.js.
 */
import { step, initialMemory, EVENT } from "../lib/alert-state.js";
import { plan, dispatch, DEFAULT_POLICY, STATUS, REASON } from "../lib/alert-delivery.js";
import { deliveryEvent, pruneObservations, sweep } from "../lib/alert-pipeline.js";
import { D1AlertStore, SUBJECT_ALERT_TABLES } from "../lib/alert-store-d1.js";
import { toEvaluatorRule, observe, notificationContent } from "../lib/alert-rules-v1.js";
import { D1RuleRepo } from "../lib/alert-rules-store-d1.js";
import { PublishedSubjects } from "../lib/subject-alert-source.js";
import { alertSender } from "../lib/subject-alert-message.js";
import { onPlanSql } from "../lib/tiers.js";
import { readCheckpoint, advanceCheckpoint } from "../lib/jobs.js";
import { redactAddresses } from "../lib/log-redact.js";
import { d1Meter } from "./cron.js";

export const JOB = "subject-alert-scan";
const PARTITION = "users";
const MAX_USERS = 200;
const MAX_COMMIT_ATTEMPTS = 3;
const CORRECTED = "corrected";
const HOUR = 3600_000;
/** An event older than this with no delivery row is not sent any more. */
export const UNDELIVERED_WINDOW_MS = 24 * HOUR;
// Most database calls of each part of a run (#757). An account: its context
// and what it still has to send; a rule; one message; storing the cursor; the
// sweep without its sends; and recording the new deliveries before them.
const CONTEXT_D1 = 4, RULE_D1 = 9, SEND_D1 = 5, CLOSE_D1 = 3, SWEEP_D1 = 11, RECORD_D1 = 7;
const TAIL_D1 = RECORD_D1 + SWEEP_D1 + CLOSE_D1;
/** Below this a run could check a rule and have nothing left to send its alert. */
export const MIN_D1_BUDGET = 3 + CONTEXT_D1 + RULE_D1 + SEND_D1 + TAIL_D1;

export const enabled = (env) => env?.SUBJECT_ALERTS_ENABLED === "true";

const levelKey = (r) => JSON.stringify([r.metric, r.comparator, r.trigger, r.clear]);
const configKey = (r) => JSON.stringify([levelKey(r), r.dwell || null]);
const levelsOf = (key) => { try { return JSON.parse(key)[0]; } catch { return null; } };
const uniq = (a) => [...new Set(a)];

/** The item a notification points at: the asset, or the watchlist member that gave the value. */
function citedItem(rule, items, value) {
  if (rule.subject_type === "asset") return items[0] ?? null;
  return items.find((i) => observe({ ...rule, subject_type: "asset" }, i, 0).value === value) ?? null;
}

async function lastCited(db, ruleId) {
  const r = await db.prepare("SELECT event_json FROM subject_alert_events WHERE rule_id = ? AND type IN (?, ?) ORDER BY at DESC, id DESC LIMIT 1")
    .bind(ruleId, EVENT.BREACHED, CORRECTED).first();
  return r ? JSON.parse(r.event_json) : null;
}

/** One rule, one observation. Returns { outcome, events }. */
export async function evaluateRule(db, store, rule, source, now, more = () => true) {
  const evalRule = toEvaluatorRule(rule);
  const key = configKey(rule);
  const got = await source.forRule(rule);
  const seen = observe(rule, got.state, now, got.ids);
  const obs = seen.status === "observed" || seen.status === "partial" ? seen
    : { ...seen, ...(got.stale ? { status: "stale" } : {}), reason: got.reason || seen.reason };

  for (let attempt = 0; attempt < MAX_COMMIT_ATTEMPTS && (!attempt || more()); attempt++) {
    const loaded = await store.loadRule(rule.id);
    let memory = loaded ? loaded.memory : initialMemory();
    const edited = loaded && loaded.config_key !== key;
    // Edited levels start again. An edited dwell keeps the state it has.
    if (edited && levelsOf(loaded.config_key) !== levelKey(rule)) memory = initialMemory();
    const r = step(evalRule, memory, obs);
    if (r.outcome === "duplicate" || r.outcome === "out_of_order") return { outcome: r.outcome, events: [] };
    // The replay log restarts with the new configuration, so it stays checkable.
    if (edited) await store.compactObservations(rule.id, now, memory);

    // A gap cites no figure, although other assets of a list may still have one.
    const item = r.outcome === "gap" && rule.subject_type !== "asset" ? null : citedItem(rule, got.items, obs.value ?? null);
    const events = r.events.slice();
    let correction = null;
    if (item?.revision_of) {
      const cited = await lastCited(db, rule.id);
      if (await source.revises(item, cited?.content?.snapshot_id)) {
        correction = { corrects_event_id: cited.id, revises: cited.content.snapshot_id, reason: item.revision_reason };
        // Still past the limit, but the figure we sent was wrong: say so once per revision.
        const told = events.some((e) => e.type === EVENT.CLEARED || e.type === EVENT.BREACHED);
        if (!told && r.memory.state === "breached" && Number.isFinite(obs.value) && obs.value !== cited.content.value) {
          events.push({ id: `ast:${rule.id}:${CORRECTED}:${item.snapshot_id}`, rule_id: rule.id, at: now, type: CORRECTED, kind: "metric",
            value: obs.value, previous_value: cited.content.value });
        }
      }
    }
    // A figure put back or restated is not a market move: say so (#235).
    const moved = events.some((e) => e.type === EVENT.CLEARED || e.type === EVENT.BREACHED);
    const how = moved && !correction ? await source.publishedAs(item) : null;
    const members = rule.subject_type === "asset_watchlist" && Array.isArray(got.state) ? { usable: got.items.length, total: got.state.length } : null;
    const stored = events.map((e) => ({
      ...e,
      content: { ...notificationContent(rule, e, item), ...(correction ? { correction } : {}), ...(how || {}), ...(members ? { members } : {}),
        ...(item && rule.subject_type === "asset_watchlist" ? { subject_label: item.subject.id } : {}) },
      ...(rule.notify_coverage_loss === false && (e.type === EVENT.COVERAGE_LOST || e.type === EVENT.COVERAGE_RESTORED) ? { notify: false } : {}),
    }));
    const commit = await store.commitTick({ rule_id: rule.id, expected_version: loaded?.version ?? 0, memory: r.memory, events: stored, observation: obs, config_key: key });
    if (!commit.ok) continue;
    const m = r.memory;
    // What the rule list shows. Only for the version evaluated: an edit made meanwhile wins.
    await db.prepare(`UPDATE subject_alert_rules SET state = ?, coverage = ?, state_since = ?, last_value = ?, last_observed_at = ?,
        last_tick_at = ?, gap_since = ?, last_reason = ? WHERE id = ? AND user_id = ? AND version = ?`)
      .bind(m.state, m.coverage, m.state_since, m.last_observed_value, m.last_observed_at, m.last_tick_at, m.gap_since, m.last_reason, rule.id, rule.user_id, rule.version).run();
    return { outcome: r.outcome, events: stored.filter((e) => commit.inserted_event_ids.includes(e.id)) };
  }
  return { outcome: "conflict_exhausted", events: [] };
}

/** Committed events with no delivery row: this run's, and any an earlier run left behind. */
async function undelivered(db, userId, now) {
  const { results } = await db.prepare(
    `SELECT e.event_json, e.created_at FROM subject_alert_events e JOIN subject_alert_rules r ON r.id = e.rule_id
      WHERE r.user_id = ? AND json_extract(e.event_json, '$.notify') IS NOT 0
        AND NOT EXISTS (SELECT 1 FROM subject_alert_deliveries d WHERE d.event_id = e.id)
      ORDER BY e.at, e.id LIMIT 200`,
  ).bind(userId).all();
  const fresh = [], expired = [];
  for (const r of results || []) (r.created_at >= now - UNDELIVERED_WINDOW_MS ? fresh : expired).push(JSON.parse(r.event_json));
  return { fresh, expired };
}

/** A held or retried alert is not sent to a channel its rule no longer names. */
async function dropRevoked(db, userId) {
  await db.prepare(
    `UPDATE subject_alert_deliveries SET status = ?1, reason = ?2, row_json = json_set(COALESCE(row_json, '{}'), '$.status', ?1, '$.reason', ?2)
      WHERE user_id = ?3 AND status IN ('queued', 'deferred', 'retry_scheduled') AND channel_id IS NOT NULL
        AND channel_id NOT IN (SELECT value FROM subject_alert_rules r, json_each(r.channels_json) WHERE r.id = subject_alert_deliveries.rule_id)`,
  ).bind(STATUS.SUPPRESSED, REASON.RECIPIENT_REMOVED, userId).run();
}

/** How many messages the account still has to send: alerts due now, and events with no delivery row. */
async function owed(db, userId, now, policy) {
  const r = await db.prepare(
    `SELECT (SELECT COUNT(DISTINCT channel_id || '|' || CASE status WHEN 'deferred' THEN '' ELSE COALESCE(message_id, id) END) FROM subject_alert_deliveries
        WHERE user_id = ?1 AND ((status = 'deferred' AND until_at <= ?2) OR (status = 'retry_scheduled' AND next_at <= ?2) OR (status = 'queued' AND fired_at <= ?2 - ?3)))
      + (SELECT COALESCE(SUM(json_array_length(r.channels_json)), 0) FROM subject_alert_events e JOIN subject_alert_rules r ON r.id = e.rule_id
        WHERE r.user_id = ?1 AND json_extract(e.event_json, '$.notify') IS NOT 0
          AND NOT EXISTS (SELECT 1 FROM subject_alert_deliveries d WHERE d.event_id = e.id)) AS n`,
  ).bind(userId, now, policy.sending_lease_ms ?? DEFAULT_POLICY.sending_lease_ms).first();
  return r?.n ?? 0;
}

async function deliver(db, store, ctx, now, policy, more) {
  const { fresh: events, expired } = await undelivered(db, ctx.id, now);
  const toPlan = (e) => {
    const rule = ctx.rules.get(e.rule_id) || { id: e.rule_id, user_id: ctx.id, channels: [] };
    return { ...deliveryEvent({ ...rule, kind: "metric", params: {} }, e), subject: `${e.content.subject_type}:${e.content.subject_id}`, channel_ids: rule.channels };
  };
  // Too late to send as news: recorded with the reason, so that no event is without an outcome.
  if (expired.length) {
    await store.insertDeliveries(plan({ events: expired.map(toPlan), channels: [], now, policy }).rows.map((r) => ({ ...r, reason: REASON.EXPIRED })));
  }
  if (!events.length) return [];
  const planned = plan({
    events: events.map(toPlan),
    channels: ctx.channels, prefs: ctx.prefs, now, policy,
    rows: await store.listDeliveries({ user_id: ctx.id, since: now - HOUR }),
  });
  // One batch: an event never has a row for one channel and none for another.
  const { inserted } = await store.insertDeliveries(planned.rows.filter((r) => r.fired_at === now && r.attempt === 0 && events.some((e) => e.id === r.event_id)));
  const mine = new Set(inserted);
  return dispatch(planned.messages.filter((m) => m.delivery_ids.every((id) => mine.has(id))), { ledger: store, sender: ctx.sender, now, policy, more });
}

async function userContext(env, db, id, opts) {
  const [rules, channels, prefs] = await Promise.all([
    new D1RuleRepo(db).list(id),
    db.prepare(`SELECT id, kind, is_verified, (kind <> 'webhook' OR ${onPlanSql("alert_channels.user_id", "plus")}) AS in_plan FROM alert_channels WHERE user_id = ?`).bind(id).all(),
    db.prepare("SELECT prefs_json FROM alert_preferences WHERE user_id = ?").bind(id).first(),
  ]);
  return {
    id, rules: new Map(rules.map((r) => [r.id, r])),
    channels: (channels.results || []).map((c) => ({ id: c.id, kind: c.kind, verified: c.is_verified === 1, in_plan: c.in_plan === 1 })),
    prefs: prefs ? JSON.parse(prefs.prefs_json) : {},
    sender: opts.sender ? opts.sender(id) : alertSender(env, db, id, opts.transports),
  };
}

/**
 * opts (tests): { now, transports, sender, d1Budget, maxUsers, maxAgeSeconds, policy, hooks }.
 * Users are taken in id order from where the last run stopped, so a backlog
 * larger than one run is worked through instead of the first users repeating.
 */
export async function scanSubjectAlerts(rawEnv, _ctx, opts = {}) {
  if (!enabled(rawEnv)) return { ok: true, skipped: "disabled" };
  if (!rawEnv.HEALTH_DB) return { ok: false, error: "db_unavailable" };
  const meter = d1Meter(opts.d1Budget ?? rawEnv.SUBJECT_ALERT_D1_BUDGET);
  if (meter.limit < MIN_D1_BUDGET) return { ok: false, error: "d1_budget_too_small", d1_budget: meter.limit, needed: MIN_D1_BUDGET };
  const db = meter.wrap(rawEnv.HEALTH_DB);
  const env = { ...rawEnv, HEALTH_DB: db };
  const now = opts.now ?? Date.now();
  const policy = opts.policy ?? DEFAULT_POLICY;
  const maxUsers = opts.maxUsers ?? MAX_USERS;
  const source = new PublishedSubjects(db, { now, maxAgeSeconds: opts.maxAgeSeconds });

  const cp = await readCheckpoint(env, JOB, PARTITION).catch(() => ({ available: false }));
  const start = cp.available && cp.state === "present" ? cp.cursor : "";
  // An account that is suspended or without a paid plan is neither evaluated nor sent anything.
  const { results } = await db.prepare(
    `SELECT u.id, (SELECT COUNT(*) FROM subject_alert_rules r WHERE r.user_id = u.id AND r.status = 'active') AS rules FROM users u
      WHERE u.suspended_at IS NULL AND ${onPlanSql("u.id", "pro")} AND (
        EXISTS (SELECT 1 FROM subject_alert_rules r WHERE r.user_id = u.id AND r.status = 'active')
        OR EXISTS (SELECT 1 FROM subject_alert_deliveries d WHERE d.user_id = u.id AND d.status IN ('queued', 'sending', 'deferred', 'retry_scheduled')))
      ORDER BY (u.id <= ?), u.id LIMIT ?`,
  ).bind(start, maxUsers + 1).all();
  const due = results || [];

  const out = { users: 0, evaluated: 0, gaps: 0, events: 0, sent: 0, failed: 0, waiting: 0 };
  const tally = (report) => { for (const r of report) { if (r.outcome === STATUS.SENT) out.sent++; else if (r.outcome === "waiting") out.waiting++; else if (r.outcome !== "not_claimed") out.failed++; } };
  let last = null, capped = due.length > maxUsers;
  for (const u of due.slice(0, maxUsers)) {
    // An account that needs more than a whole run is still taken, first in its
    // run and as far as the budget goes. Otherwise it would block all after it.
    if (meter.left() < CONTEXT_D1 + TAIL_D1 + SEND_D1 + (out.users ? RULE_D1 * u.rules : RULE_D1)) { capped = true; break; }
    last = u.id;
    out.users++;
    try {
      const ctx = await userContext(env, db, u.id, opts);
      const store = new D1AlertStore(db, { clock: () => now, tables: SUBJECT_ALERT_TABLES, hooks: opts.hooks });
      // Longest unchecked first, so that an account cut short continues with its other rules.
      const active = [...ctx.rules.values()].filter((r) => r.status === "active").sort((a, b) => (a.last_tick_at ?? 0) - (b.last_tick_at ?? 0));
      // Sending comes before new checks. Otherwise an account could raise alerts
      // faster than its runs send them, until the oldest expire.
      let toSend = await owed(db, u.id, now, policy);
      const room = () => meter.left() >= TAIL_D1 + RULE_D1 + SEND_D1 * (toSend + 1);
      for (const rule of active) {
        if (!room()) { capped = true; break; }
        try {
          const r = await evaluateRule(db, store, rule, source, now, room);
          out.evaluated++;
          if (r.outcome === "gap") out.gaps++;
          out.events += r.events.length;
          toSend += r.events.filter((e) => e.notify !== false).length * rule.channels.length;
        } catch (e) {
          out.failed++;
          console.warn(`[${JOB}] rule ${rule.id} failed:`, redactAddresses(e?.message));
        }
      }
      await dropRevoked(db, u.id);
      tally(await deliver(db, store, ctx, now, policy, () => meter.left() >= SEND_D1 + SWEEP_D1 + CLOSE_D1));
      const s = await sweep(store, { user_id: u.id, channels: ctx.channels, prefs: ctx.prefs, now, sender: ctx.sender, policy, more: () => meter.left() >= SEND_D1 + CLOSE_D1 });
      tally([...s.digest, ...s.retried]);
    } catch (e) {
      out.failed++;
      console.warn(`[${JOB}] one account failed:`, redactAddresses(e?.message));
    }
  }

  if (out.waiting) capped = true;

  if (cp.available && last) {
    const cursor = capped ? last : due.length ? due[due.length - 1].id : last;
    await advanceCheckpoint(env, JOB, PARTITION, { expectedVersion: cp.state === "present" ? cp.version : null, cursor, asOf: now })
      .catch((e) => console.warn(`[${JOB}] could not store the cursor:`, redactAddresses(e?.message)));
  }
  return {
    ok: true, ...out, capped, d1_calls: meter.used(),
    outcome: capped ? "aborted" : out.failed ? "partial" : "ok",
    attempted: out.evaluated + out.failed, succeeded: out.evaluated,
  };
}

/** Daily: observations older than 30 days are folded into the replay seed. */
export async function pruneSubjectAlerts(env, { now = Date.now(), limit = 500 } = {}) {
  if (!enabled(env) || !env.HEALTH_DB) return { ok: true, skipped: "disabled" };
  const { results } = await env.HEALTH_DB.prepare(
    "SELECT rule_id, MIN(at) AS oldest FROM subject_alert_observations GROUP BY rule_id ORDER BY oldest LIMIT ?",
  ).bind(limit).all();
  const store = new D1AlertStore(env.HEALTH_DB, { clock: () => now, tables: SUBJECT_ALERT_TABLES });
  let removed = 0;
  for (const r of results || []) {
    const row = await env.HEALTH_DB.prepare("SELECT user_id FROM subject_alert_rules WHERE id = ?").bind(r.rule_id).first();
    const rule = row && (await new D1RuleRepo(env.HEALTH_DB).get(row.user_id, r.rule_id));
    if (rule) removed += (await pruneObservations(store, toEvaluatorRule(rule), { now })).removed;
  }
  return { ok: true, removed };
}
