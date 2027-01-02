// Alert delivery (#228): idempotent ids, quiet periods across DST, grouping,
// rate ceiling, bounded retry, at-most-once on unknown outcomes, replay.
//
// Fake clock, in-memory ledger and a fake sender that counts outbound sends.
// All rules, users, channels and destinations are invented.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import {
  STATUS, STATUSES, REASON, DEFAULT_POLICY, deliveryId, quietState, plan, dispatch,
  retryMessages, reconcile, replayMessage, userStatusView, backoffMs,
} from "../worker/lib/alert-delivery.js";
import { alertSubject, evaluateRule, formatAlertHtml, formatAlertTelegram, formatAlertText, whatFired } from "../worker/lib/alerts.js";
import { send as sendTelegram } from "../worker/lib/telegram.js";
import { send as sendWebhook } from "../worker/lib/webhook.js";
// Same shape as eventId() in worker/lib/alert-state.js (#221, PR #298), inlined
// so this suite does not depend on that PR.
const eventId = (rule, type, at) => `ast:${rule}:${type}:${at}`;

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const Z = (s) => Date.parse(s);
const MIN = 60_000;

/* ---------- fakes ---------- */
class Ledger {
  constructor() { this.rows = new Map(); this.failFinish = 0; }
  apply(rows) { for (const r of rows) this.rows.set(r.id, { ...r }); }
  all() { return [...this.rows.values()]; }
  get(id) { return this.rows.get(id); }
  claim(ids, now) {
    const rs = ids.map((id) => this.rows.get(id));
    const ok = rs.every((r) => r && (r.status === STATUS.QUEUED || (r.status === STATUS.RETRY_SCHEDULED && r.next_at <= now)));
    if (!ok) return false;
    for (const r of rs) Object.assign(r, { status: STATUS.SENDING, claimed_at: now });
    return true;
  }
  finish(ids, patch) {
    if (this.failFinish > 0) { this.failFinish--; throw new Error("D1 write failed"); }
    for (const id of ids) Object.assign(this.rows.get(id), patch);
  }
}
class Sender {
  constructor() { this.sent = []; this.failures = 0; }
  async send(m) {
    if (this.failures > 0) { this.failures--; throw new Error("HTTP 503"); }
    this.sent.push(m);
  }
  count(channelId) { return this.sent.filter((m) => m.channel_id === channelId).length; }
}

const CHANNELS = [
  { id: "ch_mail", kind: "email", verified: true, destination: "someone@example.invalid", secret: null },
  { id: "ch_hook", kind: "webhook", verified: true, destination: "https://hooks.example.invalid/x", secret: "whsec_fixture_secret" },
];
const T0 = Z("2026-06-01T12:00:00Z");
const ev = (rule, type, at, extra = {}) => ({
  id: eventId(rule, type, at), rule_id: rule, user_id: "u_1", subject: "wallet:w_1",
  severity: "warning", occurred_at: at, type, payload: { kind: "health_factor", value: 1.4, type }, ...extra,
});

async function tick(ledger, sender, { events = [], now, prefs = {}, channels = CHANNELS, policy = DEFAULT_POLICY }) {
  const p = plan({ events, channels, prefs, rows: ledger.all(), now, policy });
  ledger.apply(p.rows);
  const report = await dispatch(p.messages, { ledger, sender, now, policy });
  return { p, report };
}

/* ---------- ids ---------- */
{
  const a = deliveryId("ast:r1:breached:1", "ch_mail");
  check("delivery id is deterministic per (event, channel) and differs across channels",
    a === deliveryId("ast:r1:breached:1", "ch_mail") && a !== deliveryId("ast:r1:breached:1", "ch_hook") && /^dlv_[0-9a-f]{32}$/.test(a));
}

/* ---------- overlapping ticks ---------- */
{
  const ledger = new Ledger(), sender = new Sender();
  const e = ev("r_hf", "breached", T0);
  await tick(ledger, sender, { events: [e], now: T0 });
  await tick(ledger, sender, { events: [e], now: T0 + 5 * MIN });
  check("overlapping ticks for one transition: exactly one send per channel",
    sender.count("ch_mail") === 1 && sender.count("ch_hook") === 1, sender.sent.map((m) => m.channel_id));
  const row = ledger.get(deliveryId(e.id, "ch_mail"));
  check("the repeat is counted on the unique row, not sent", row.status === STATUS.SENT && row.duplicates === 1, row);

  // Truly concurrent: two planners read the same empty ledger.
  const l2 = new Ledger(), s2 = new Sender();
  const p1 = plan({ events: [e], channels: CHANNELS, rows: [], now: T0 });
  const p2 = plan({ events: [e], channels: CHANNELS, rows: [], now: T0 });
  check("two planners produce identical rows and messages", eq(p1, p2));
  l2.apply(p1.rows); l2.apply(p2.rows);
  await Promise.all([dispatch(p1.messages, { ledger: l2, sender: s2, now: T0 }), dispatch(p2.messages, { ledger: l2, sender: s2, now: T0 })]);
  check("concurrent dispatch of the same plan: the claim lets one send through per channel",
    s2.count("ch_mail") === 1 && s2.count("ch_hook") === 1, s2.sent.length);
  check("a webhook message carries the event id as its idempotency key",
    s2.sent.find((m) => m.channel_id === "ch_hook").idempotency_key === e.id);
}

/* ---------- send succeeds, bookkeeping fails ---------- */
{
  const ledger = new Ledger(), sender = new Sender();
  const e = ev("r_lr", "breached", T0, { severity: "critical" });
  ledger.failFinish = 2;               // both channels' finish writes fail
  const first = await tick(ledger, sender, { events: [e], now: T0 });
  check("a sent message whose bookkeeping failed is reported as sent_unrecorded",
    first.report.every((r) => r.outcome === "sent_unrecorded"), first.report);
  for (let i = 1; i <= 4; i++) await tick(ledger, sender, { events: [e], now: T0 + i * 5 * MIN });
  check("failed bookkeeping: still exactly one outbound send per channel over the next ticks",
    sender.count("ch_mail") === 1 && sender.count("ch_hook") === 1, sender.sent.length);
  const stale = reconcile(ledger.all(), T0 + DEFAULT_POLICY.sending_lease_ms);
  check("after the lease, the claim is recorded as failed: outcome_unknown (never resent)",
    stale.length === 2 && stale.every((r) => r.status === STATUS.FAILED && r.reason === REASON.OUTCOME_UNKNOWN), stale);
}

/* ---------- retry ---------- */
{
  const ledger = new Ledger(), sender = new Sender();
  const one = [CHANNELS[1]];
  const e = ev("r_hf", "breached", T0);
  sender.failures = 2;
  await tick(ledger, sender, { events: [e], now: T0, channels: one });
  const id = deliveryId(e.id, "ch_hook");
  const r1 = { ...ledger.get(id) };
  check("a failed send is retry_scheduled with attempt 1 and a backoff",
    r1.status === STATUS.RETRY_SCHEDULED && r1.attempt === 1 && r1.next_at === T0 + backoffMs(1, r1.message_id), r1);
  let report = await dispatch(retryMessages(ledger.all(), r1.next_at - 1), { ledger, sender, now: r1.next_at - 1 });
  check("not retried before next_at", report.length === 0);
  await dispatch(retryMessages(ledger.all(), r1.next_at), { ledger, sender, now: r1.next_at });
  const r2 = ledger.get(id);
  await dispatch(retryMessages(ledger.all(), r2.next_at), { ledger, sender, now: r2.next_at });
  check("third attempt succeeds: sent once, attempt 3", ledger.get(id).status === STATUS.SENT && ledger.get(id).attempt === 3 &&
    sender.count("ch_hook") === 1, ledger.get(id));
  const l2 = new Ledger(), s2 = new Sender();
  s2.failures = 99;
  await tick(l2, s2, { events: [e], now: T0, channels: one });
  let now = T0;
  for (let i = 0; i < 10; i++) {
    const due = l2.all().find((r) => r.status === STATUS.RETRY_SCHEDULED);
    if (!due) break;
    now = due.next_at;
    await dispatch(retryMessages(l2.all(), now), { ledger: l2, sender: s2, now });
  }
  const last = l2.get(id);
  check("bounded: gives up as failed: max_attempts after policy.max_attempts",
    last.status === STATUS.FAILED && last.reason === REASON.MAX_ATTEMPTS && last.attempt === DEFAULT_POLICY.max_attempts, last);
  const b = [1, 2, 3, 4, 10].map((a) => backoffMs(a, "msg_x"));
  check("backoff grows and is capped (with ±20% deterministic jitter)",
    b[0] < b[1] && b[1] < b[2] && b[2] < b[3] && b[4] <= DEFAULT_POLICY.backoff_cap_ms && b[0] >= 48_000 && b[0] <= 72_000, b);
}

/* ---------- quiet periods across daylight saving ---------- */
const NY = { timezone: "America/New_York", quiet_start: "22:00", quiet_end: "07:00" };
{
  const spring = quietState(NY, "ch_mail", Z("2026-03-08T05:00:00Z"));      // 00:00 EST, DST starts 02:00
  check("spring forward: quiet until 07:00 EDT = 11:00Z (not 12:00Z)",
    spring.quiet && spring.until === Z("2026-03-08T11:00:00Z"), new Date(spring.until).toISOString());
  const fall = quietState(NY, "ch_mail", Z("2026-11-01T04:00:00Z"));        // 00:00 EDT, DST ends 02:00
  check("fall back: quiet until 07:00 EST = 12:00Z",
    fall.quiet && fall.until === Z("2026-11-01T12:00:00Z"), new Date(fall.until).toISOString());
  check("outside the window: not quiet", !quietState(NY, "ch_mail", Z("2026-06-01T16:00:00Z")).quiet);
  check("exactly at the window end: not quiet", !quietState(NY, "ch_mail", Z("2026-06-01T11:00:00Z")).quiet);
  const weekdays = { ...NY, days: [1, 2, 3, 4, 5] };                         // Mon–Fri nights
  check("days: a Friday-night window covers Saturday 03:00, a Saturday-night one does not",
    quietState(weekdays, "x", Z("2026-06-06T07:00:00Z")).quiet && !quietState(weekdays, "x", Z("2026-06-07T07:00:00Z")).quiet);
  const bad = quietState({ timezone: "Mars/Olympus", quiet_start: "22:00", quiet_end: "07:00" }, "x", Z("2026-06-01T23:00:00Z"));
  check("unknown time zone falls back to UTC and says so", bad.timezone === "UTC" && bad.tz_fallback && bad.quiet, bad);
  const override = { ...NY, channels: { ch_hook: { quiet: false } } };
  check("per-channel override: webhook not quiet while email is",
    !quietState(override, "ch_hook", Z("2026-06-02T04:00:00Z")).quiet && quietState(override, "ch_mail", Z("2026-06-02T04:00:00Z")).quiet);
}
{
  const ledger = new Ledger(), sender = new Sender();
  const at = Z("2026-03-08T05:00:00Z");
  const evs = [ev("r_a", "breached", at, { subject: "wallet:w_1" }), ev("r_b", "breached", at + 30 * MIN, { subject: "wallet:w_2" })];
  await tick(ledger, sender, { events: [evs[0]], now: at, prefs: NY });
  await tick(ledger, sender, { events: [evs[1]], now: at + 30 * MIN, prefs: NY });
  await tick(ledger, sender, { now: Z("2026-03-08T10:59:00Z"), prefs: NY });
  check("quiet hours: nothing is sent during the window", sender.sent.length === 0, sender.sent);
  check("deferred rows say why and until when",
    ledger.all().every((r) => r.status === STATUS.DEFERRED && r.reason === REASON.QUIET_PERIOD && r.until === Z("2026-03-08T11:00:00Z")));
  // The end moves from 07:00 to 09:00 local time while the alerts wait.
  await tick(ledger, sender, { now: Z("2026-03-08T11:00:00Z"), prefs: { ...NY, quiet_end: "09:00" } });
  check("quiet hours made longer meanwhile: still held, until the new end",
    sender.sent.length === 0 && ledger.all().every((r) => r.status === STATUS.DEFERRED && r.until === Z("2026-03-08T13:00:00Z")), ledger.all());
  await tick(ledger, sender, { now: Z("2026-03-08T13:00:00Z"), prefs: NY });
  const mail = sender.sent.filter((m) => m.channel_id === "ch_mail");
  check("after the window: one digest per channel listing each deferred event with its original time",
    sender.sent.length === 2 && mail.length === 1 && mail[0].digest &&
    eq(mail[0].items.map((i) => i.occurred_at), [at, at + 30 * MIN]), sender.sent);
  check("digested rows are sent with reason digest", ledger.all().every((r) => r.status === STATUS.SENT && r.reason === REASON.DIGEST));
}
{
  const ledger = new Ledger(), sender = new Sender();
  const at = Z("2026-03-08T05:00:00Z");
  await tick(ledger, sender, { events: [ev("r_lr", "breached", at, { severity: "critical" })], now: at,
    prefs: { ...NY, bypass_severity: "critical" } });
  check("bypass severity: a critical event during quiet hours is sent immediately", sender.sent.length === 2, sender.sent);
  const l2 = new Ledger(), s2 = new Sender();
  await tick(l2, s2, { events: [ev("r_hf", "breached", at, { severity: "warning" })], now: at, prefs: { ...NY, bypass_severity: "critical" } });
  check("below the bypass severity: deferred", s2.sent.length === 0 && l2.all().every((r) => r.status === STATUS.DEFERRED));
}

/* ---------- more daylight-saving edges (#228) ---------- */
{
  const iso = (t) => (t == null ? null : new Date(t).toISOString());
  const q = (prefs, at) => { const s = quietState(prefs, "ch_mail", Z(at)); return { quiet: s.quiet, until: iso(s.until) }; };
  // New York, spring 2026-03-08: 02:00 EST jumps to 03:00 EDT (07:00Z).
  const skipped = { timezone: "America/New_York", quiet_start: "02:30", quiet_end: "06:00" };
  check("quiet start in the skipped hour: not quiet at 01:59 EST",
    !q(skipped, "2026-03-08T06:59:00Z").quiet);
  check("…the window opens at the first minute after the jump (03:00 EDT = 07:00Z) and ends 06:00 EDT = 10:00Z",
    eq(q(skipped, "2026-03-08T07:00:00Z"), { quiet: true, until: "2026-03-08T10:00:00.000Z" }), q(skipped, "2026-03-08T07:00:00Z"));
  check("…and on an ordinary night it opens at 02:30 local", !q(skipped, "2026-03-15T06:29:00Z").quiet && q(skipped, "2026-03-15T06:30:00Z").quiet);
  // New York, fall 2026-11-01: 01:00–01:59 happens twice (05:00Z EDT, then 06:00Z EST).
  const repeated = { timezone: "America/New_York", quiet_start: "22:00", quiet_end: "01:30" };
  check("quiet end in the repeated hour: the window ends at the first 01:30 (EDT, 05:30Z)",
    eq(q(repeated, "2026-11-01T05:20:00Z"), { quiet: true, until: "2026-11-01T05:30:00.000Z" }) && !q(repeated, "2026-11-01T05:30:00Z").quiet,
    q(repeated, "2026-11-01T05:20:00Z"));
  check("…and the repeated 01:00–01:29 (EST, 06:00–06:29Z) is not quiet again",
    !q(repeated, "2026-11-01T06:00:00Z").quiet && !q(repeated, "2026-11-01T06:10:00Z").quiet && !q(repeated, "2026-11-01T06:29:00Z").quiet,
    [q(repeated, "2026-11-01T06:00:00Z"), q(repeated, "2026-11-01T06:10:00Z")]);
  const startRepeated = { timezone: "America/New_York", quiet_start: "01:15", quiet_end: "05:00" };
  check("quiet start in the first pass of the repeated hour stays quiet through the second pass, until 05:00 EST = 10:00Z",
    q(startRepeated, "2026-11-01T05:15:00Z").quiet && eq(q(startRepeated, "2026-11-01T06:05:00Z"), { quiet: true, until: "2026-11-01T10:00:00.000Z" }),
    q(startRepeated, "2026-11-01T06:05:00Z"));
  // Europe/London: 2026-03-29 01:00 GMT → 02:00 BST (01:00Z); 2026-10-25 02:00 BST → 01:00 GMT (01:00Z).
  const LDN = { timezone: "Europe/London", quiet_start: "01:30", quiet_end: "07:00" };
  check("London spring: a 01:30 start falls in the skipped hour and opens at 02:00 BST (01:00Z), until 07:00 BST = 06:00Z",
    !q(LDN, "2026-03-29T00:59:00Z").quiet && eq(q(LDN, "2026-03-29T01:00:00Z"), { quiet: true, until: "2026-03-29T06:00:00.000Z" }), q(LDN, "2026-03-29T01:00:00Z"));
  check("London autumn: opens at 01:30 BST (00:30Z), stays quiet through the repeated 01:00–01:29 GMT, until 07:00 GMT = 07:00Z",
    !q(LDN, "2026-10-25T00:29:00Z").quiet && eq(q(LDN, "2026-10-25T00:30:00Z"), { quiet: true, until: "2026-10-25T07:00:00.000Z" }) &&
    eq(q(LDN, "2026-10-25T01:20:00Z"), { quiet: true, until: "2026-10-25T07:00:00.000Z" }) && !q(LDN, "2026-10-25T07:00:00Z").quiet,
    [q(LDN, "2026-10-25T00:30:00Z"), q(LDN, "2026-10-25T01:20:00Z")]);
  const LDN_NIGHT = { timezone: "Europe/London", quiet_start: "23:00", quiet_end: "01:30" };
  check("London autumn: a window ending at 01:30 ends at the first 01:30 (BST, 00:30Z); the repeat is not quiet",
    eq(q(LDN_NIGHT, "2026-10-25T00:00:00Z"), { quiet: true, until: "2026-10-25T00:30:00.000Z" }) && !q(LDN_NIGHT, "2026-10-25T01:10:00Z").quiet,
    [q(LDN_NIGHT, "2026-10-25T00:00:00Z"), q(LDN_NIGHT, "2026-10-25T01:10:00Z")]);
  check("London on an ordinary night is unchanged (01:30–07:00 GMT)", q(LDN, "2026-01-10T01:30:00Z").quiet && !q(LDN, "2026-01-10T07:00:00Z").quiet && !q(LDN, "2026-01-10T01:29:00Z").quiet);
  // End to end: an event deferred in the first pass of the repeated hour goes out in a digest at 05:30Z, and an
  // event in the second pass is sent at once, not held again.
  const ledger = new Ledger(), sender = new Sender();
  await tick(ledger, sender, { events: [ev("r_dst1", "breached", Z("2026-11-01T05:10:00Z"))], now: Z("2026-11-01T05:10:00Z"), prefs: repeated, channels: [CHANNELS[0]] });
  await tick(ledger, sender, { now: Z("2026-11-01T05:30:00Z"), prefs: repeated, channels: [CHANNELS[0]] });
  await tick(ledger, sender, { events: [ev("r_dst2", "breached", Z("2026-11-01T06:10:00Z"))], now: Z("2026-11-01T06:10:00Z"), prefs: repeated, channels: [CHANNELS[0]] });
  check("repeated hour end to end: one digest at the first 01:30, then the 01:10 EST event sent at once (not deferred)",
    sender.sent.length === 2 && sender.sent[0].digest && !sender.sent[1].digest && ledger.all().every((r) => r.status === STATUS.SENT), sender.sent.map((m) => m.digest));
}

/* ---------- optional digest size cap with an overflow summary (#228) ---------- */
{
  const at = Z("2026-03-08T05:00:00Z");
  const evs = Array.from({ length: 12 }, (_, i) => ev(`r_cap${i}`, "breached", at + i * MIN, { subject: `wallet:w_${i % 3}` }));
  const run = async (policy) => {
    const ledger = new Ledger(), sender = new Sender();
    await tick(ledger, sender, { events: evs, now: at + 12 * MIN, prefs: NY, channels: [CHANNELS[0]], policy });
    await tick(ledger, sender, { now: Z("2026-03-08T11:00:00Z"), prefs: NY, channels: [CHANNELS[0]], policy });
    return { ledger, sender };
  };
  const none = await run({ ...DEFAULT_POLICY, digest_max_items: null });
  check("an explicit null cap: the digest lists all 12 items and has no overflow",
    none.sender.sent.length === 1 && none.sender.sent[0].items.length === 12 && !("overflow" in none.sender.sent[0]));
  const capped = await run({ ...DEFAULT_POLICY, digest_max_items: 5, digest_overflow: true });
  const m = capped.sender.sent[0];
  check("with digest_max_items 5: one message, the 5 oldest items in full", capped.sender.sent.length === 1 && m.digest &&
    eq(m.items.map((i) => i.occurred_at), evs.slice(0, 5).map((e) => e.occurred_at)), m.items.length);
  check("…and an overflow summary of the other 7: count, time span, per subject, event ids",
    m.overflow && m.overflow.count === 7 && m.overflow.first_at === evs[5].occurred_at && m.overflow.last_at === evs[11].occurred_at &&
    Object.values(m.overflow.by_subject).reduce((a, b) => a + b, 0) === 7 && eq(m.overflow.event_ids, evs.slice(5).map((e) => e.id)), m.overflow);
  check("every row is claimed and finished with the one message (none silent, none resent)",
    m.delivery_ids.length === 12 && capped.ledger.all().every((r) => r.status === STATUS.SENT && r.message_id === m.id));
  check("rows past the cap say so: reason digest_overflow; the first 5 keep reason digest",
    capped.ledger.all().filter((r) => r.reason === REASON.DIGEST_OVERFLOW).length === 7 && capped.ledger.all().filter((r) => r.reason === REASON.DIGEST).length === 5);
  check("the user list explains an overflow row", /digest summary/.test(userStatusView(STATUS.SENT, REASON.DIGEST_OVERFLOW).reason));
  const small = await run({ ...DEFAULT_POLICY, digest_max_items: 50 });
  check("a cap above the digest size changes nothing", small.sender.sent[0].items.length === 12 && !("overflow" in small.sender.sent[0]));
}
{
  // A policy override that leaves digest_max_items out keeps the default cap
  // of 50 (Codex review on #897): 60 deferred items become two digests, not one.
  const at = Z("2026-03-08T05:00:00Z");
  const evs = Array.from({ length: 60 }, (_, i) => ev(`r_part${i}`, "breached", at + i * 1000));
  const partial = { rate_ceiling_per_hour: 1000 };
  const ledger = new Ledger(), sender = new Sender();
  await tick(ledger, sender, { events: evs, now: at + 60 * 1000, prefs: NY, channels: [CHANNELS[0]], policy: { ...DEFAULT_POLICY, ...partial } });
  const sentBefore = sender.sent.length;
  await tick(ledger, sender, { now: Z("2026-03-08T11:00:00Z"), prefs: NY, channels: [CHANNELS[0]], policy: partial });
  const digests = sender.sent.slice(sentBefore);
  check("a partial policy without digest_max_items keeps the default cap: 60 items → digests of 50 and 10",
    sentBefore === 0 && eq(digests.map((m) => m.items.length).sort((a, b) => a - b), [10, 50]), digests.map((m) => m.items.length));
}

/* ---------- grouping and rate ceiling ---------- */
{
  const ledger = new Ledger(), sender = new Sender();
  const evs = [0, 1, 2, 3, 4].map((i) => ev(`r_${i}`, "breached", T0 + i * MIN));
  await tick(ledger, sender, { events: evs, now: T0 + 5 * MIN });
  check("grouping: five events on one subject within the window → one message per channel with five items",
    sender.sent.length === 2 && sender.sent.every((m) => m.items.length === 5), sender.sent.map((m) => m.items.length));
  check("grouped rows record reason grouped and the message id",
    ledger.all().every((r) => r.status === STATUS.SENT && r.reason === REASON.GROUPED && r.message_id));
  const l2 = new Ledger(), s2 = new Sender();
  const apart = [ev("r_x", "breached", T0), ev("r_y", "breached", T0 + 30 * MIN)];
  await tick(l2, s2, { events: apart, now: T0 + 30 * MIN });
  check("events further apart than the window are separate messages", s2.sent.length === 4);
}
{
  const ledger = new Ledger(), sender = new Sender();
  const policy = { ...DEFAULT_POLICY, rate_ceiling_per_hour: 3 };
  const evs = [0, 1, 2, 3, 4].map((i) => ev(`r_${i}`, "breached", T0 + i * MIN, { subject: `wallet:w_${i}` }));
  await tick(ledger, sender, { events: evs, now: T0 + 5 * MIN, channels: [CHANNELS[0]], policy });
  const sup = ledger.all().filter((r) => r.status === STATUS.SUPPRESSED);
  check("rate ceiling 3/h: three sent, two recorded suppressed: rate_limited",
    sender.sent.length === 3 && sup.length === 2 && sup.every((r) => r.reason === REASON.RATE_LIMITED), ledger.all().map((r) => r.status));
}
{
  // Five alerts on one subject are one message, so the ceiling of 3 is not reached.
  const ledger = new Ledger(), sender = new Sender();
  const policy = { ...DEFAULT_POLICY, rate_ceiling_per_hour: 3 };
  await tick(ledger, sender, { events: [0, 1, 2, 3, 4].map((i) => ev(`r_${i}`, "breached", T0, { subject: "asset:one" })), now: T0, channels: [CHANNELS[0]], policy });
  await tick(ledger, sender, { events: [ev("r_9", "breached", T0 + 10 * MIN, { subject: "asset:two" })], now: T0 + 10 * MIN, channels: [CHANNELS[0]], policy });
  check("the ceiling counts messages: a grouped message does not use it up", sender.sent.length === 2 && ledger.all().every((r) => r.status === STATUS.SENT), ledger.all().map((r) => [r.status, r.reason]));
}
{
  const ledger = new Ledger(), sender = new Sender();
  await tick(ledger, sender, { events: [ev("r_hf", "breached", T0)], now: T0, channels: [{ id: "ch_x", kind: "email", verified: false }] });
  check("no verified channel: one suppressed row with that reason, nothing sent",
    sender.sent.length === 0 && ledger.all().length === 1 && ledger.all()[0].reason === REASON.NO_VERIFIED_CHANNEL);
}

/* ---------- nothing silent ---------- */
{
  const ledger = new Ledger(), sender = new Sender();
  const policy = { ...DEFAULT_POLICY, rate_ceiling_per_hour: 1 };
  sender.failures = 1;
  await tick(ledger, sender, { events: [ev("r_1", "breached", T0, { subject: "s1" }), ev("r_2", "breached", T0, { subject: "s2" })],
    now: T0, channels: [CHANNELS[0]], policy });
  const notSent = ledger.all().filter((r) => r.status !== STATUS.SENT);
  check("every non-sent outcome has a row with a status in the vocabulary and a reason",
    notSent.length === 2 && notSent.every((r) => STATUSES.includes(r.status) && r.reason), notSent);
}

/* ---------- replay ---------- */
{
  const ledger = new Ledger(), sender = new Sender();
  const e = ev("r_hf", "breached", T0);
  await tick(ledger, sender, { events: [e], now: T0, channels: [CHANNELS[1]] });
  const original = { ...ledger.get(deliveryId(e.id, "ch_hook")) };
  const render = (evn) => ({ subject: "Health Factor alert", text: `Health factor ${evn.payload.value}`,
    body: { event: "alert.fired", snapshot: evn.payload } });
  const { row, message } = replayMessage(original, e, T0 + 60 * MIN, render);
  check("replay: a new row pointing at the original, which is unchanged",
    row.replayed_from === original.id && row.id !== original.id && eq(ledger.get(original.id), original));
  check("replay is marked in the event header, webhook body and text",
    message.headers["x-defiscoring-event"] === "alert.replayed" && message.content.body.event === "alert.replayed" &&
    message.content.body.replayed_from === original.id && message.content.text.startsWith("[Replay of an alert") &&
    message.content.subject === "Replay: Health Factor alert", message);
  check("replay carries the original content, not a placeholder",
    message.content.text.includes("Health factor 1.4") && !JSON.stringify(message).includes("(no body)"));
  let threw = false; try { replayMessage(original, e, T0, () => ({})); } catch { threw = true; }
  check("a replay without content is refused", threw);
  ledger.apply([row]);
  await dispatch([message], { ledger, sender, now: T0 + 60 * MIN });
  check("the replay is sent once and the original row stays sent", sender.count("ch_hook") === 2 &&
    ledger.get(row.id).status === STATUS.SENT && ledger.get(original.id).status === STATUS.SENT);
}

/* ---------- user list mapping ---------- */
{
  const sql = readFileSync(new URL("../migrations/0011_alert_deliveries_audit.sql", import.meta.url), "utf8");
  const existing = JSON.parse("[" + /status\s+TEXT NOT NULL CHECK \(status IN \(([^)]*)\)\)/.exec(sql)[1].replace(/'/g, '"') + "]");
  check("every status in the current CHECK constraint is in the vocabulary", existing.every((s) => STATUSES.includes(s)), existing);
  check("the user list maps every status (sent is success, not a warning)",
    STATUSES.every((s) => userStatusView(s).label) && userStatusView("sent").tone === "success", STATUSES.map((s) => userStatusView(s)));
  check("reasons render as human-readable text",
    userStatusView("suppressed", "rate_limited").reason === "channel rate limit reached" &&
    userStatusView("failed", "outcome_unknown").reason.includes("not resent"));
  check("an unknown outcome is called neither sent, sending nor failed", ["sending", "failed"].every((st) => userStatusView(st, "outcome_unknown").label === "Not confirmed" && userStatusView(st, "outcome_unknown").tone === "warning"));
  let threw = false; try { userStatusView("delivered"); } catch { threw = true; }
  check("an unknown status (the old 'delivered' check) is refused, not shown as a warning", threw);

  // The browser list (assets/js/dashboard-alerts.js "Recent triggers") against
  // the CHECK lists of 0011 and 0040 and the library's words (#228).
  const sql40 = readFileSync(new URL("../migrations/0040_alert_store.sql", import.meta.url), "utf8");
  const current = JSON.parse("[" + /status\s+TEXT NOT NULL CHECK \(status IN \(([^)]*)\)\)/.exec(sql40)[1].replace(/\s+/g, "").replace(/'/g, '"') + "]");
  const ctx = { window: {}, document: { addEventListener() {} } };
  ctx.window = ctx;
  vm.runInNewContext(readFileSync(new URL("../assets/js/dashboard-alerts.js", import.meta.url), "utf8"), ctx);
  const view = ctx.DefiAlertDeliveryView;
  check("0040's CHECK list is the library vocabulary", eq([...current].sort(), [...STATUSES].sort()), current);
  check("dashboard list: every status of 0011 and 0040 has a label, with the library's label and tone",
    typeof view === "function" && [...new Set([...existing, ...current])].every((s) => { const v = view({ status: s }); const l = userStatusView(s); return v.label === l.label && v.tone === l.tone; }),
    [...new Set([...existing, ...current])].map((s) => [s, view({ status: s }).label]));
  check("dashboard list: `sent` is shown as success (it used to be the warning colour)", view({ status: "sent" }).tone === "success" && /defi-good/.test(view({ status: "sent" }).color));
  check("dashboard list: every reason reads as the library's text",
    Object.values(REASON).every((r) => view({ status: "suppressed", reason: r }).reason === userStatusView("suppressed", r).reason));

  // The sentence for each kind of rule, from the evaluators' own answers.
  const token = "0x" + "22".repeat(20);
  const fired = (kind, params, state, last) => {
    const e = evaluateRule({ kind, params, last_value: last ? JSON.stringify(last) : null }, state);
    return e.fire ? whatFired(kind, e.snapshot) : e;
  };
  const hf = (healthFactor) => ({ health: { healthFactor } }), price = (p) => ({ prices: { ["ethereum:" + token]: p } });
  const approvals = (n) => ({ approvals: Array.from({ length: n }, (_, i) => ({ token, spender: "0x" + String(i + 1).repeat(40), risk: "high" })) });
  const sentences = [
    [fired("health_factor", { threshold: 1.3, direction: "below" }, hf(1.2064)), "Health factor was 1.21, below 1.3"],
    [fired("health_factor", { threshold: 2, direction: "above" }, hf(2.5), { hf: 1.9 }), "Health factor was 2.5, above 2"],
    // Rounding never puts a reading on the other side of its limit.
    [fired("health_factor", { threshold: 1.3, direction: "below" }, hf(1.2996)), "Health factor was 1.2996, below 1.3"],
    [fired("health_factor", { threshold: 1.3, direction: "below" }, hf(0.9997)), "Health factor was 0.9997, below 1.3"],
    [fired("liquidation_risk", { threshold: 1.1 }, hf(1.05)), "Liquidation risk: health factor was 1.05, below 1.1"],
    [fired("price", { token, chain: "ethereum", threshold: 1800, direction: "below" }, price(1790.5)), "Token price was $1,790.50, below $1,800 (token 0x2222\u20262222)"],
    [fired("price", { token, chain: "ethereum", threshold: 0.00002, direction: "below" }, price(0.00001234)), "Token price was $0.0000123, below $0.00002 (token 0x2222\u20262222)"],
    [fired("price", { token, chain: "ethereum", threshold: 0.000000002, direction: "below" }, price(0.0000000012)), "Token price was $0.0000000012, below $0.000000002 (token 0x2222\u20262222)"],
    [fired("score_change", { delta: 50, direction: "down" }, { score: { value: 640 } }, { score: 700 }), "Score fell 60 points, from 700 to 640"],
    [fired("score_change", { delta: 1, direction: "up" }, { score: { value: 701 } }, { score: 700 }), "Score rose 1 point, from 700 to 701"],
    [fired("approval_change", {}, approvals(1)), "1 new token approval"],
    [fired("approval_change", {}, approvals(2)), "2 new token approvals"],
  ];
  check("a sentence for every kind of rule, from what its evaluator stores", sentences.every(([is, want]) => is === want), sentences.filter(([is, want]) => is !== want));
  check("without the limit the sentence names the kind of rule, never the raw snapshot or its code",
    whatFired("health_factor", { hf: 1.2 }) === "Health Factor alert" && whatFired("price", null) === "Price alert" && whatFired(undefined, undefined) === "DeFi Scoring alert");
  const payload = { kind: "health_factor", reason: "hf_below_threshold", snapshot: { hf: 1.2 } };
  check("dashboard list: it shows the server's sentence, and without one only the kind of rule",
    view({ status: "sent", summary: "Health factor was 1.2, below 1.3", payload }).summary === "Health factor was 1.2, below 1.3" && view({ status: "sent", payload }).summary === "Health factor",
    view({ status: "sent", payload }));

  // The three messages, for each kind of rule.
  const W = "0x" + "a1".repeat(20), at = Date.UTC(2026, 0, 2, 3, 4);
  const cases = [
    ["health_factor", { hf: 1.2064, threshold: 1.3, direction: "below" }, /Below 1, the lending protocol may liquidate/, "/dashboard/score/?wallet=" + W],
    ["health_factor", { hf: 2.5, threshold: 2, direction: "above" }, /was 2\.5, above 2/, "/dashboard/score/?wallet=" + W],
    ["liquidation_risk", { hf: 1.05, threshold: 1.1 }, /Below 1, the lending protocol may liquidate/, "/dashboard/score/?wallet=" + W],
    ["score_change", { score: 640, previous: 700, delta: -60 }, /Score fell 60 points, from 700 to 640/, "/dashboard/score/?wallet=" + W],
    ["price", { price: 1790.5, threshold: 1800, direction: "below", token }, /\$1,790\.50, below \$1,800/, null],
    ["approval_change", { approvals: [], new: Array.from({ length: 7 }, (_, i) => ({ chain: "base", token, spender: "0x" + String(i + 1).repeat(40), unlimited: i === 0, risk: "high" })) },
      /0x1{40} may spend any amount of token 0x2{40} on Base[^]*0x2{40} may spend a limited amount[^]*and 2 more/, "/dashboard/approvals/"],
    ["protocol_event", { events: [{ protocol: "<b>x</b>", kind: "implementation_change", class: "observed_event", evidence_ref: "ref-1" }] }, /implementation change, observed_event, reference ref-1/, null],
  ];
  const linksTo = (m, path) => (m.match(/https:\/\/[^\s"<>]+/g) || []).some((l) => l.replace(/&amp;/g, "&") === "https://defiscoring.com" + path);
  const bad = cases.filter(([kind, snapshot, says, link]) => {
    const rule = { kind, wallet_address: W }, title = whatFired(kind, snapshot);
    const all = [formatAlertText, formatAlertHtml, formatAlertTelegram].map((f) => f(rule, { snapshot }, at));
    return !all.every((m) => m.includes(title) && m.includes(W) && m.includes("2026-01-02 03:04 UTC") && says.test(m) && linksTo(m, "/dashboard/alerts/") &&
      (link ? linksTo(m, link) : !/dashboard\/(score|approvals)/.test(m)) && !/[{}]|undefined|null|NaN|threshold/.test(m)) ||
      /<b>x/.test(all[1] + all[2]) || alertSubject(rule, { snapshot }) !== `[DeFi Scoring] ${title.replace("\u2026", "...")}, wallet 0xa1a1...a1a1`;
  });
  check("mail and Telegram: the sentence, the whole wallet, the time, what it means and two links; no raw data, and foreign text is escaped", bad.length === 0,
    bad.map(([kind, snapshot]) => formatAlertText({ kind, wallet_address: W }, { snapshot }, at)));
  check("above a limit there is no word about liquidation", !/liquidat/.test(formatAlertText({ kind: "health_factor", wallet_address: W }, { snapshot: cases[1][1] }, at)));

  // Why a message was not delivered, from the transports' own answers. They can
  // repeat what a provider said, and none of that is shown.
  const realFetch = globalThis.fetch, errors = {};
  const answer = (status) => { globalThis.fetch = async () => new Response("SECRET provider text", { status, headers: { location: "https://hooks.example.com/other" } }); };
  const hook = (url = "https://hooks.example.com/x", secret = "whsec_fixture") => sendWebhook({}, { url, secret, payload: {}, deliveryId: "d" }).then((r) => r.error);
  try {
    answer(500); errors["your endpoint answered with status 500"] = await hook();
    answer(302); errors["your endpoint answered with a redirect"] = await hook();
    errors["that endpoint address can't be used"] = await hook("https://10.0.0.1/x");
    errors["this webhook has no signing secret"] = await hook(undefined, "");
    answer(403); errors["Telegram does not let our bot write to that chat"] = (await sendTelegram({ TELEGRAM_BOT_TOKEN: "fixture" }, { chatId: "1", text: "x" })).error;
    answer(502); errors["the message could not be sent"] = (await sendTelegram({ TELEGRAM_BOT_TOKEN: "fixture" }, { chatId: "1", text: "x" })).error;

    // The endpoint decides how long its answer is: 8 MB here.
    for (const status of [500, 200, 302]) {
      let read = 0, cancelled = 0;
      globalThis.fetch = async () => new Response(new ReadableStream({
        pull(c) { if (read >= 8e6) return c.close(); read += 16384; c.enqueue(new Uint8Array(16384).fill(120)); }, cancel() { cancelled++; },
      }), { status });
      const error = await hook();
      check(`webhook: of a long answer (${status}) only the start is read, and the connection is let go`, read <= 65536 && cancelled === 1
        && error === { 500: "http_500:" + "x".repeat(200), 302: "redirect_not_followed" }[status], { read, cancelled, error });
    }
  } finally { globalThis.fetch = realFetch; }
  const shown = Object.entries(errors).map(([want, error]) => [want, view({ status: "failed", error_message: error }).reason, error]);
  check("dashboard list: a failure is said in words, and a provider's own text is not shown", shown.length === 6 && shown.every(([want, is, error]) => is === want && !!error && !/SECRET/.test(is)), shown);
  check("dashboard list: a reason the scheduled run writes for a rule without a confirmed channel", view({ status: "suppressed", error_message: REASON.NO_VERIFIED_CHANNEL }).reason === "no confirmed channel");
  check("dashboard list: an unknown status is labelled as unknown, not shown as success", view({ status: "delivered" }).tone !== "success" && /Unknown status/.test(view({ status: "delivered" }).label));
  const handler = readFileSync(new URL("../worker/handlers/alerts.js", import.meta.url), "utf8");
  check("the deliveries route returns the reason column the list shows", /SELECT id, rule_id, channel_id, fired_at, status, \$\{col\("reason"\)\}, payload_json/.test(handler));
}

/* ---------- privacy and determinism ---------- */
{
  const p = plan({ events: [0, 1].map((i) => ev(`r_${i}`, "breached", T0 + i)), channels: CHANNELS, rows: [], now: T0 + 2 });
  const text = JSON.stringify(p);
  check("no destination address or webhook secret in rows or messages",
    !text.includes("someone@example.invalid") && !text.includes("hooks.example.invalid") && !text.includes("whsec_fixture_secret"));
  const again = plan({ events: [0, 1].map((i) => ev(`r_${i}`, "breached", T0 + i)).reverse(), channels: CHANNELS, rows: [], now: T0 + 2 });
  check("plan is deterministic regardless of event order", eq(p, again));
}

/* ---------- bounded digests (#228) ---------- */
{
  // 120 deferred events across one quiet night → 3 digests of ≤ 50, oldest
  // first, every event once, each with its original time; each digest is its
  // own claim, so one failing send does not hold back or resend the others.
  const ledger = new Ledger(), sender = new Sender();
  const at = Z("2026-03-08T05:00:00Z");
  const evs = Array.from({ length: 120 }, (_, i) => ev("r_big", "breached", at + i * MIN, { subject: `wallet:w_${i}` }));
  await tick(ledger, sender, { events: evs, now: at + 120 * MIN, prefs: NY });
  check("bounded digest: nothing sent during the window", sender.sent.length === 0, sender.sent.length);
  const r = plan({ events: [], channels: CHANNELS, prefs: NY, rows: ledger.all(), now: Z("2026-03-08T11:00:00Z") });
  const mail = r.messages.filter((m) => m.channel_id === "ch_mail");
  check("bounded digest: 120 items become 3 digests of at most 50",
    eq(mail.map((m) => m.items.length), [50, 50, 20]) && mail.every((m) => m.digest), mail.map((m) => m.items.length));
  const ordered = mail.slice().sort((a, b) => a.digest_part.index - b.digest_part.index);
  const times = ordered.flatMap((m) => m.items.map((i) => i.occurred_at));
  check("bounded digest: parts are numbered and in occurred_at order, every event once with its original time",
    eq(times, evs.map((e) => e.occurred_at)) && eq(ordered.map((m) => m.digest_part), [1, 2, 3].map((index) => ({ index, of: 3 }))), ordered.map((m) => m.digest_part));
  check("bounded digest: message ids differ per part", new Set(mail.map((m) => m.id)).size === 3);
  const small = plan({ events: [], channels: CHANNELS, prefs: NY, rows: ledger.all(), now: Z("2026-03-08T11:00:00Z"), policy: { ...DEFAULT_POLICY, digest_max_items: 1000 } });
  check("bounded digest: under the cap there is one digest and no part marker",
    small.messages.filter((m) => m.channel_id === "ch_mail").length === 1 && small.messages.every((m) => !m.digest_part));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
