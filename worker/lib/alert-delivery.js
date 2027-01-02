// worker/lib/alert-delivery.js
// ----------------------------------------------------------------------------
// Alert delivery planning (#228). Contract: docs/data-contracts/alert-delivery.md.
//
// Pure decisions plus a small dispatcher that only talks to an injected
// ledger and sender, so the whole path runs under a fake clock in tests:
//
//   deliveryId(event_id, channel_id)    deterministic row id (UNIQUE per pair)
//   quietState(prefs, channel, at)      { quiet, until, timezone, tz_fallback }
//   plan({ events, channels, prefs, rows, now, policy })
//                                       → { rows, messages } (what to record, what to send)
//   dispatch(messages, { ledger, sender, now, policy })
//                                       claim → send → finish, at most once
//   reconcile(rows, now, policy)        stale `sending` → failed: outcome_unknown
//   replayMessage(row, event, now)      operator replay with original content
//   userStatusView(status)              what the user list shows for a status
//
// Event ids come from the #221 evaluator (worker/lib/alert-state.js):
// `ast:<rule>:<type>:<at>`, deterministic per transition, so an overlapping
// tick produces the same event id and therefore the same delivery id.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";

export const DELIVERY_CONTRACT_VERSION = "1.0.0";

// Existing CHECK values (migrations/0011) plus the ones #228 adds.
export const STATUS = Object.freeze({
  QUEUED: "queued",
  SENDING: "sending",
  SENT: "sent",
  RETRY_SCHEDULED: "retry_scheduled",
  FAILED: "failed",
  DEFERRED: "deferred",
  DEDUPLICATED: "deduplicated",
  SUPPRESSED: "suppressed",
});
export const STATUSES = Object.freeze(Object.values(STATUS));

export const REASON = Object.freeze({
  QUIET_PERIOD: "quiet_period",
  RATE_LIMITED: "rate_limited",
  NO_VERIFIED_CHANNEL: "no_verified_channel",
  WEBHOOK_NOT_IN_PLAN: "webhook_not_in_plan", // the account went to a plan without webhooks
  SEND_ERROR: "send_error",
  MAX_ATTEMPTS: "max_attempts",
  OUTCOME_UNKNOWN: "outcome_unknown",       // sent? bookkeeping failed; never auto-resent
  REJECTED: "rejected",                     // refused for good: no channel, unsafe address, 4xx
  ALREADY_DELIVERED: "already_delivered",
  DIGEST: "digest",
  DIGEST_OVERFLOW: "digest_overflow",   // past digest_max_items: counted in the digest's overflow summary
  GROUPED: "grouped",
  EXPIRED: "expired",                       // found too late to send as news
  RECIPIENT_REMOVED: "recipient_removed",   // held, and the rule stopped naming the channel meanwhile
});

export const SEVERITY = Object.freeze({ info: 1, warning: 2, critical: 3 });

export const DEFAULT_POLICY = Object.freeze({
  max_attempts: 4,
  backoff_base_ms: 60_000,         // 1 min, 2, 4 … capped
  backoff_cap_ms: 60 * 60_000,
  sending_lease_ms: 10 * 60_000,   // a claim older than this has an unknown outcome
  group_window_ms: 10 * 60_000,    // provisional until baseline measurement
  rate_ceiling_per_hour: 20,       // per channel
  // Largest digest message. A longer backlog is split into several digests,
  // in occurred_at order, each claimed on its own (#228). Provisional.
  // null means one digest with every item. digest_overflow: true keeps one
  // message and summarises the rows past the cap instead of splitting.
  digest_max_items: 50,
});

/* ---------- ids ---------- */

export function deliveryId(eventId, channelId) {
  if (typeof eventId !== "string" || !eventId) throw new TypeError("event_id required");
  return "dlv_" + hex(sha256(utf8(`${eventId}\u0000${channelId ?? "none"}`))).slice(0, 32);
}

function messageId(deliveryIds) {
  return "msg_" + hex(sha256(utf8([...deliveryIds].sort().join(",")))).slice(0, 32);
}

/* ---------- quiet periods ---------- */

const fmtCache = new Map();
function localParts(timeZone, at) {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", weekday: "short", hour: "2-digit", minute: "2-digit",
    });
    fmtCache.set(timeZone, f);
  }
  const parts = Object.fromEntries(f.formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday);
  return { minutes: Number(parts.hour) * 60 + Number(parts.minute), day };
}

function resolveZone(tz) {
  if (typeof tz === "string" && tz) {
    try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return { zone: tz, fallback: false }; }
    catch { /* unknown zone */ }
  }
  return { zone: "UTC", fallback: true };
}

const hm = (s) => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s || "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

function quietAt(win, zone, at) {
  const { minutes: m, day } = localParts(zone, at);
  const onDay = (d) => !win.days || win.days.includes(d);
  if (win.start === win.end) return false;
  if (win.start < win.end) return m >= win.start && m < win.end && onDay(day);
  // Window crosses midnight: the evening part belongs to today, the morning
  // part to the day the window started (yesterday).
  return (m >= win.start && onDay(day)) || (m < win.end && onDay((day + 6) % 7));
}

// Did the local wall clock pass `target` (minute of day) between the minute
// before `t` and `t`? Forward moves (a normal minute, midnight, a skipped
// hour) count; a backward move (the repeated hour) passes nothing.
function crossed(zone, t, target) {
  const p = localParts(zone, t - 60_000).minutes, c = localParts(zone, t).minutes;
  const delta = (c - p + 1440) % 1440;
  if (delta === 0 || delta >= 720) return false;
  return (target - p + 1440) % 1440 > 0 && (target - p + 1440) % 1440 <= delta;
}

const WALK_BACK_MS = 26 * 3600_000;   // a window is under 24 h plus one DST hour

// UTC offset in minutes (mod one day), enough to tell whether a DST change
// happened between two instants.
function offsetOf(zone, at) {
  const local = localParts(zone, at).minutes;
  const utc = Math.floor((at % 86_400_000 + 86_400_000) % 86_400_000 / 60_000);
  return (local - utc + 1440) % 1440;
}

// Is `at` inside a quiet window? A window starts when the local clock first
// reaches quiet_start on an allowed day (in a skipped hour: the first minute
// after it) and ends when the clock first reaches quiet_end after that (in a
// repeated hour: the first time, so the repeat is not quiet again).
function inWindow(win, zone, at) {
  if (win.start === win.end) return false;
  // No DST change in the last 26 h: the wall clock alone decides.
  if (offsetOf(zone, at) === offsetOf(zone, at - WALK_BACK_MS)) return quietAt(win, zone, at);
  for (let t = Math.floor(at / 60_000) * 60_000; t > at - WALK_BACK_MS; t -= 60_000) {
    if (crossed(zone, t, win.end)) return false;
    if (crossed(zone, t, win.start) && (!win.days || win.days.includes(localParts(zone, t).day))) return true;
  }
  return false;
}

function windowEnd(win, zone, at) {
  const limit = at + 8 * 24 * 3600_000;
  for (let t = Math.floor(at / 60_000) * 60_000 + 60_000; t < limit; t += 60_000) {
    if (crossed(zone, t, win.end)) return t;
  }
  return limit;
}

/**
 * prefs: { timezone, quiet_start "HH:MM", quiet_end "HH:MM", days?: [0..6],
 *          bypass_severity?: "critical"|"warning"|null,
 *          channels?: { [channel_id]: { quiet: false } | { quiet_start, quiet_end, days } } }
 * The window is found from the user's zone data, not offset arithmetic: it
 * opens when the local clock first reaches quiet_start (a start inside a
 * skipped hour opens at the first minute after the jump) and closes when the
 * clock first reaches quiet_end after that (an end inside a repeated hour
 * closes at the first pass; the repeat is not quiet again, and a window that
 * opened in the first pass of a repeated hour stays open through the second).
 */
export function quietState(prefs, channelId, at) {
  const { zone, fallback } = resolveZone(prefs?.timezone);
  const override = prefs?.channels?.[channelId];
  if (override && override.quiet === false) return { quiet: false, until: null, timezone: zone, tz_fallback: fallback };
  const src = override?.quiet_start ? override : prefs || {};
  const win = { start: hm(src.quiet_start), end: hm(src.quiet_end), days: src.days ?? null };
  if (win.start == null || win.end == null) return { quiet: false, until: null, timezone: zone, tz_fallback: fallback };
  if (!inWindow(win, zone, at)) return { quiet: false, until: null, timezone: zone, tz_fallback: fallback };
  return { quiet: true, until: windowEnd(win, zone, at), timezone: zone, tz_fallback: fallback };
}

/* ---------- planning ---------- */

/**
 * events:   [{ id, rule_id, user_id, subject, severity, occurred_at, type, payload }]
 * channels: [{ id, kind, verified, in_plan? }] for the user; in_plan false: a webhook the plan does not include
 * rows:     existing delivery rows (the ledger), keyed by `id`
 * Returns { rows: [new or updated rows], messages: [{ id, channel_id, kind, items[], digest, delivery_ids[] }] }.
 * Every (event, channel) outcome is a row: nothing is silent.
 */
export function plan({ events = [], channels = [], prefs = {}, rows = [], now, policy = DEFAULT_POLICY }) {
  if (!Number.isFinite(now)) throw new TypeError("now (epoch ms) required");
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Map();
  const put = (r) => { out.set(r.id, r); byId.set(r.id, r); };
  const allVerified = channels.filter((c) => c.verified);
  const bypass = SEVERITY[prefs.bypass_severity] ?? Infinity;
  const queued = [];

  // The ceiling is on messages, not alerts: a digest of 30 alerts is one
  // message, and so are the alerts on one subject planned together below.
  const sentLastHour = (channelId) => new Set([...byId.values()].filter((r) =>
    r.channel_id === channelId && (
      ((r.status === STATUS.SENT || r.status === STATUS.SENDING) && r.delivered_at != null && now - r.delivered_at < 3600_000) ||
      // A message an earlier run planned and had no budget to send still goes out.
      (r.status === STATUS.QUEUED && r.message_id != null && now - r.fired_at < 3600_000))).map((r) => r.message_id ?? r.id)).size;
  const planned = new Map(); // channel id → subjects with a message in this plan

  for (const ev of [...events].sort((a, b) => a.occurred_at - b.occurred_at || cmp(a.id, b.id))) {
    // A subject rule names its own channels (#227); without a list, all of them.
    const verified = Array.isArray(ev.channel_ids) ? allVerified.filter((c) => ev.channel_ids.includes(c.id)) : allVerified;
    if (!verified.length) {
      const id = deliveryId(ev.id, null);
      if (!byId.has(id)) put(row(ev, null, id, STATUS.SUPPRESSED, REASON.NO_VERIFIED_CHANNEL, now));
      continue;
    }
    for (const ch of verified) {
      const id = deliveryId(ev.id, ch.id);
      const existing = byId.get(id);
      if (existing) {
        // Overlapping tick or replayed log: the unique row is reused, and the
        // repeat is counted on it rather than sent.
        put({ ...existing, duplicates: (existing.duplicates || 0) + 1, last_duplicate_at: now });
        continue;
      }
      if (ch.in_plan === false) {
        put(row(ev, ch, id, STATUS.SUPPRESSED, REASON.WEBHOOK_NOT_IN_PLAN, now));
        continue;
      }
      const q = quietState(prefs, ch.id, now);
      if (q.quiet && (SEVERITY[ev.severity] ?? 0) < bypass) {
        put({ ...row(ev, ch, id, STATUS.DEFERRED, REASON.QUIET_PERIOD, now), until: q.until, timezone: q.timezone, tz_fallback: q.tz_fallback });
        continue;
      }
      const subjects = planned.get(ch.id) || new Set();
      if (!subjects.has(ev.subject) && sentLastHour(ch.id) + subjects.size >= policy.rate_ceiling_per_hour) {
        put(row(ev, ch, id, STATUS.SUPPRESSED, REASON.RATE_LIMITED, now));
        continue;
      }
      planned.set(ch.id, subjects.add(ev.subject));
      const r = row(ev, ch, id, STATUS.QUEUED, null, now);
      put(r);
      queued.push({ row: r, ev, ch });
    }
  }

  // Deferred rows whose window has ended go out as digests per channel, at
  // most digest_max_items each, oldest first.
  // The quiet hours may have been changed since: a row that is still inside
  // them waits for their new end.
  const due = [];
  for (const r of [...byId.values()]) {
    if (r.status !== STATUS.DEFERRED || r.until > now) continue;
    const q = quietState(prefs, r.channel_id, now);
    if (q.quiet && (SEVERITY[r.severity] ?? 0) < bypass) put({ ...r, until: q.until, timezone: q.timezone, tz_fallback: q.tz_fallback });
    else due.push(r);
  }
  const messages = [];
  // A partial policy override that does not name digest_max_items keeps the
  // default cap; only an explicit null means one uncapped digest.
  const rawCap = policy.digest_max_items === undefined ? DEFAULT_POLICY.digest_max_items : policy.digest_max_items;
  const summary = policy.digest_overflow === true && Number.isInteger(rawCap) && rawCap > 0;
  for (const [chId, list] of groupBy(due, (r) => r.channel_id)) {
    const items = list.sort((a, b) => a.occurred_at - b.occurred_at || cmp(a.id, b.id));
    if (summary && items.length > rawCap) {
      items.forEach((r, i) => put({ ...r, status: STATUS.QUEUED, reason: i < rawCap ? REASON.DIGEST : REASON.DIGEST_OVERFLOW, digest: { shown: rawCap, part: null } }));
      messages.push(withOverflow(message(chId, items[0].channel_kind, items, true), items, rawCap));
      continue;
    }
    const cap = rawCap == null ? items.length : Math.max(1, Math.floor(rawCap));
    const parts = Math.ceil(items.length / cap);
    for (let k = 0; k < parts; k++) {
      const m = message(chId, items[0].channel_kind, items.slice(k * cap, (k + 1) * cap), true);
      if (parts > 1) m.digest_part = { index: k + 1, of: parts };
      for (const r of items.slice(k * cap, (k + 1) * cap)) put({ ...r, status: STATUS.QUEUED, reason: REASON.DIGEST, digest: { shown: null, part: m.digest_part ?? null } });
      messages.push(m);
    }
  }

  // Grouping: same subject and channel within the window → one message.
  for (const [, list] of groupBy(queued, (q) => `${q.ch.id}|${q.ev.subject}`)) {
    let bucket = [];
    for (const q of list) {
      if (bucket.length && q.ev.occurred_at - bucket[0].ev.occurred_at > policy.group_window_ms) {
        messages.push(message(bucket[0].ch.id, bucket[0].ch.kind, bucket.map((b) => b.row), false));
        bucket = [];
      }
      bucket.push(q);
    }
    if (bucket.length) messages.push(message(bucket[0].ch.id, bucket[0].ch.kind, bucket.map((b) => b.row), false));
  }
  for (const m of messages) {
    if (m.delivery_ids.length > 1 && !m.digest) {
      for (const id of m.delivery_ids) put({ ...byId.get(id), reason: REASON.GROUPED, message_id: m.id });
    } else {
      for (const id of m.delivery_ids) put({ ...byId.get(id), message_id: m.id });
    }
  }
  return {
    rows: [...out.values()].sort((a, b) => cmp(a.id, b.id)),
    messages: messages.sort((a, b) => cmp(a.id, b.id)),
  };
}

function row(ev, ch, id, status, reason, now) {
  return {
    id, event_id: ev.id, rule_id: ev.rule_id, user_id: ev.user_id, subject: ev.subject,
    channel_id: ch?.id ?? null, channel_kind: ch?.kind ?? null,
    occurred_at: ev.occurred_at, fired_at: now, status, reason, attempt: 0,
    next_at: null, delivered_at: null, payload: ev.payload ?? null, severity: ev.severity ?? null,
  };
}

function message(channelId, kind, rows, digest) {
  const ids = rows.map((r) => r.id);
  return {
    id: messageId(ids), channel_id: channelId, kind, digest,
    delivery_ids: ids,
    // The idempotency key a webhook receiver can use; also sent as a header.
    idempotency_key: ids.length === 1 ? rows[0].event_id : messageId(ids),
    items: rows.map((r) => ({ event_id: r.event_id, rule_id: r.rule_id, subject: r.subject,
      occurred_at: r.occurred_at, payload: r.payload })),
  };
}

/** A capped digest: the oldest `shown` items in full, the rest as a summary. */
function withOverflow(m, items, shown) {
  const rest = items.slice(shown);
  m.items = m.items.slice(0, shown);
  m.overflow = {
    count: rest.length, first_at: rest[0].occurred_at, last_at: rest.at(-1).occurred_at,
    by_subject: Object.fromEntries(groupBy(rest, (r) => r.subject ?? "unknown").map(([k, v]) => [k, v.length])),
    event_ids: rest.map((r) => r.event_id),
  };
  return m;
}

/* ---------- dispatch (injected ledger + sender) ---------- */

/** Backoff for the given attempt number (1-based), capped, deterministic jitter from the id. */
export function backoffMs(attempt, id, policy = DEFAULT_POLICY) {
  const base = Math.min(policy.backoff_cap_ms, policy.backoff_base_ms * 2 ** Math.max(0, attempt - 1));
  const jitter = parseInt(hex(sha256(utf8(`${id}:${attempt}`))).slice(0, 6), 16) / 0xffffff;
  return Math.min(policy.backoff_cap_ms, Math.round(base * (0.8 + 0.4 * jitter)));
}

/**
 * ledger: { claim(ids, now) → bool  (atomic: all queued/retry-due → sending),
 *           finish(ids, patch) → void (may throw: bookkeeping failure) }
 * sender: { send(message) → Promise<void> (throws on failure) }
 *
 * An error with `outcome: "unknown"` (timeout, connection lost after the
 * request left) or `outcome: "rejected"` (refused for good) ends the attempt.
 * Any other error is retried with backoff.
 *
 * Claim before send: a message whose rows cannot be claimed is not sent. If
 * the send succeeds and `finish` throws, the rows stay `sending`; reconcile()
 * later marks them failed: outcome_unknown and they are never re-sent
 * automatically. That is the at-most-once rule; operator replay is the way to
 * send again.
 */
export async function dispatch(messages, { ledger, sender, now, policy = DEFAULT_POLICY, more = () => true }) {
  const report = [];
  for (const m of messages) {
    // No budget left: not claimed, so its rows stay as they are and a later sweep sends them.
    if (!more()) { report.push({ message_id: m.id, outcome: "waiting" }); continue; }
    if (!(await ledger.claim(m.delivery_ids, now))) { report.push({ message_id: m.id, outcome: "not_claimed" }); continue; }
    let sent = false, error = null, outcome = null;
    try { await sender.send(m); sent = true; } catch (e) { error = String(e?.message || e); outcome = e?.outcome ?? null; }
    const attempt = Math.max(...m.delivery_ids.map((id) => ledger.get?.(id)?.attempt ?? 0)) + 1;
    let patch;
    if (sent) patch = { status: STATUS.SENT, delivered_at: now, attempt, error: null };
    // The receiver may have acted on it: never sent again automatically (#757).
    else if (outcome === "unknown") patch = { status: STATUS.FAILED, reason: REASON.OUTCOME_UNKNOWN, attempt, error };
    else if (outcome === "rejected") patch = { status: STATUS.FAILED, reason: REASON.REJECTED, attempt, error };
    else if (attempt >= policy.max_attempts) patch = { status: STATUS.FAILED, reason: REASON.MAX_ATTEMPTS, attempt, error };
    else patch = { status: STATUS.RETRY_SCHEDULED, reason: REASON.SEND_ERROR, attempt, error,
      next_at: now + backoffMs(attempt, m.id, policy) };
    try { await ledger.finish(m.delivery_ids, patch); report.push({ message_id: m.id, outcome: patch.status }); }
    catch { report.push({ message_id: m.id, outcome: sent ? "sent_unrecorded" : "failed_unrecorded" }); }
  }
  return report;
}

/**
 * Rows due for another attempt, as the messages they were first sent in: a
 * group or digest is one message again, with the same id and idempotency key.
 */
export function retryMessages(rows, now) {
  const due = rows.filter((r) => r.status === STATUS.RETRY_SCHEDULED && r.next_at <= now);
  return groupBy(due, (r) => `${r.channel_id}|${r.message_id ?? r.id}`).map(([, list]) => {
    const items = list.sort((a, b) => a.occurred_at - b.occurred_at || cmp(a.id, b.id));
    const digest = items.find((r) => r.digest)?.digest;
    const m = message(items[0].channel_id, items[0].channel_kind, items, !!digest);
    if (digest?.part) m.digest_part = digest.part;
    return Number.isInteger(digest?.shown) && digest.shown < items.length ? withOverflow(m, items, digest.shown) : m;
  });
}

/** Stale claims: the send may or may not have happened. Recorded, never resent. */
export function reconcile(rows, now, policy = DEFAULT_POLICY) {
  return rows.filter((r) => r.status === STATUS.SENDING && now - r.claimed_at >= policy.sending_lease_ms)
    .map((r) => ({ ...r, status: STATUS.FAILED, reason: REASON.OUTCOME_UNKNOWN }));
}

/* ---------- replay ---------- */

/**
 * An operator replay is a new row with `replayed_from`; the original row is
 * not touched. The message carries the original event content (re-rendered by
 * the caller's formatter), and is marked as a replay in the event header, the
 * webhook body and the human-readable text.
 */
export function replayMessage(original, event, now, render) {
  if (!original?.event_id) throw new TypeError("original delivery row required");
  const replayEventId = `${original.event_id}:replay:${now}`;
  const id = deliveryId(replayEventId, original.channel_id);
  const content = render(event);
  if (!content || (!content.text && !content.html && !content.body)) throw new TypeError("replay needs the original content");
  return {
    row: { ...original, id, event_id: replayEventId, replayed_from: original.id, status: STATUS.QUEUED,
      reason: null, attempt: 0, fired_at: now, delivered_at: null, next_at: null, duplicates: 0, message_id: null },
    message: {
      id: messageId([id]), channel_id: original.channel_id, kind: original.channel_kind, digest: false,
      delivery_ids: [id], idempotency_key: replayEventId,
      headers: { "x-defiscoring-event": "alert.replayed", "x-defiscoring-idempotency-key": replayEventId },
      content: {
        ...content,
        subject: content.subject ? `Replay: ${content.subject}` : undefined,
        text: content.text ? `[Replay of an alert first sent ${new Date(original.occurred_at).toISOString()}]\n${content.text}` : undefined,
        body: content.body ? { ...content.body, event: "alert.replayed", replayed_from: original.id } : undefined,
      },
    },
  };
}

/* ---------- user list ---------- */

const VIEW = {
  queued: { tone: "pending", label: "Queued" },
  sending: { tone: "pending", label: "Sending" },
  sent: { tone: "success", label: "Sent" },
  retry_scheduled: { tone: "warning", label: "Retrying" },
  failed: { tone: "error", label: "Failed" },
  deferred: { tone: "pending", label: "Deferred (quiet hours)" },
  deduplicated: { tone: "muted", label: "Duplicate, not resent" },
  suppressed: { tone: "muted", label: "Not sent" },
};
const REASON_TEXT = {
  quiet_period: "held for your quiet hours",
  rate_limited: "channel rate limit reached",
  no_verified_channel: "no confirmed channel",
  webhook_not_in_plan: "webhooks are not part of your plan",
  send_error: "send failed, will retry",
  max_attempts: "gave up after the last retry",
  outcome_unknown: "it may have arrived; not resent automatically",
  rejected: "the channel refused it",
  already_delivered: "already delivered",
  confirmed_delivered: "confirmed by our support team",
  confirmed_not_delivered: "did not arrive",
  digest: "sent in a digest",
  digest_overflow: "counted in a digest summary (the digest was capped)",
  grouped: "sent with related alerts",
  expired: "found too late to send",
  recipient_removed: "you removed this channel from the rule",
};

/** What the user and operator lists show. Throws on a status outside the vocabulary. */
export function userStatusView(status, reason = null) {
  const v = VIEW[status];
  if (!v) throw new TypeError("unknown delivery status " + JSON.stringify(status));
  // Neither sent nor failed: nobody knows whether it arrived (#757).
  if (reason === REASON.OUTCOME_UNKNOWN) return { tone: "warning", label: "Not confirmed", reason: REASON_TEXT[reason] };
  return { ...v, reason: reason ? (REASON_TEXT[reason] ?? reason) : null };
}

/* ---------- helpers ---------- */

function groupBy(list, key) {
  const m = new Map();
  for (const x of list) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k).push(x); }
  return [...m.entries()].sort((a, b) => cmp(String(a[0]), String(b[0])));
}
function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function utf8(s) { return new TextEncoder().encode(s); }
function hex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""); }
