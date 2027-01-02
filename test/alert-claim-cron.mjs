// #757: the scheduled alert scanner sends nothing without a durable claim.
//
// Drives the real entry point (scanAlertRules in worker/handlers/cron.js)
// over the D1 shim with every migration applied. Transports are stubbed at
// fetch: no message leaves the harness. Synthetic users, wallets and
// destinations only.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import { scanAlertRules, claimKey, knownRejection, d1Meter, writeApprovalCursor } from "../worker/handlers/cron.js";
import { send as sendEmail } from "../worker/lib/email.js";
import { getMe, send as sendTelegram } from "../worker/lib/telegram.js";
import { send as sendWebhook } from "../worker/lib/webhook.js";
import { etherscanCall } from "../worker/lib/providers.js";
import { MAIL_SETTINGS } from "./lib/mailbox.mjs";
import { REASON } from "../worker/lib/alert-delivery.js";
import { TIER_RANK, getSubscription, onPlanSql } from "../worker/lib/tiers.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 600)));
}

const WALLET = "0x00000000000000000000000000000000000c1a1m".replace("m", "0");
const HOOK = "https://hooks.example.com/alerts";
const NOW = Date.now();

/** A rule that fires: last reference 700, newest versioned score 800. */
async function world({ rules = ["r1"], channels = ["webhook", "telegram"], tier = "plus" } = {}) {
  const db = new D1(path.join(root, "migrations"));
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), TELEGRAM_BOT_TOKEN: "synthetic-bot-token" };
  await db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)").bind("u1", WALLET, NOW, NOW).run();
  await db.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('u1', ?, 'active', ?, ?)").bind(tier, NOW, NOW).run();
  const kinds = [];
  for (const kind of channels) {
    const id = "ch_" + kind;
    kinds.push(kind);
    await db.prepare(`INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at)
      VALUES (?, 'u1', ?, ?, 1, ?)`).bind(id, kind, kind === "webhook" ? HOOK : "424242", NOW).run();
    if (kind === "webhook") await db.prepare("UPDATE alert_channels SET secret = ? WHERE id = ?").bind("synthetic-signing-secret", id).run();
  }
  for (const id of rules) {
    await db.prepare(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, cooldown_secs, last_value, created_at, updated_at)
      VALUES (?, 'u1', ?, 'score_change', ?, ?, 3600, ?, ?, ?)`).bind(id, WALLET, JSON.stringify({ delta: 50, direction: "either" }),
      JSON.stringify(kinds), JSON.stringify({ score: 700 }), NOW, NOW).run();
  }
  await db.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, ?, ?, ?)")
    .bind(WALLET, 800, JSON.stringify({ model: "2026.12", coverage: 1 }), NOW - 60000).run();
  return { db, env };
}

const timeout = () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); };
const answer = () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { headers: { "content-type": "application/json" } });

/** Stub transports. `mode` per host: ok | http500 | throw. Counts requests. */
function transports(mode = {}) {
  const sent = { webhook: 0, telegram: 0, other: 0 };
  const fetch = async (url) => {
    const u = String(url);
    let host = "";
    try { host = new URL(u).hostname.toLowerCase(); } catch { host = ""; }
    // The host is telegram.org itself, not a string that merely contains that name.
    const telegram = host === "telegram.org" || host.endsWith(".telegram.org");
    const kind = u.startsWith(HOOK) ? "webhook" : telegram ? "telegram" : "other";
    if (kind === "other") throw new Error("no network in this test");
    sent[kind]++;
    const m = mode[kind] || "ok";
    if (m === "throw") throw new Error("connection reset after write");
    if (m === "http500") return new Response("synthetic receiver error", { status: 500 });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { sent, fetch };
}

async function tick(env, t) {
  const real = globalThis.fetch;
  globalThis.fetch = t.fetch;
  try { return await scanAlertRules(env, { waitUntil() {} }); } finally { globalThis.fetch = real; }
}
const rule = (db, id = "r1") => db.prepare("SELECT last_fired_at FROM alert_rules WHERE id = ?").bind(id).first();
const deliveries = (db) => db.prepare("SELECT id, channel_id, status, error_message, claimed_at, event_id FROM alert_deliveries ORDER BY channel_id").all().then((r) => r.results);

/** Make one SQL statement shape fail, the rest pass through. */
function failing(db, match) {
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    const st = prepare(sql);
    if (!match(sql)) return st;
    const wrap = (s) => ({ ...s, bind: (...a) => wrap(s.bind(...a)), run: async () => { throw new Error("synthetic D1 failure"); } });
    return wrap(st);
  };
}

// 1. baseline: two channels, both claimed, both sent once, cooldown starts
{
  const { db, env } = await world();
  const t = transports();
  const scan = await tick(env, t);
  const rows = await deliveries(db);
  check("baseline: the rule fires and each channel is sent exactly once", scan.fired === 1 && t.sent.webhook === 1 && t.sent.telegram === 1, { scan, sent: t.sent });
  check("baseline: each send has a claimed row now 'sent', keyed by the claim key", rows.length === 2 && rows.every((r) => r.status === "sent" && r.claimed_at && r.id.startsWith("alc_")), rows);
  check("baseline: the cooldown starts (last_fired_at set)", (await rule(db)).last_fired_at != null);
  const again = await tick(env, t);
  check("baseline: a second tick inside the cooldown sends nothing", t.sent.webhook === 1 && t.sent.telegram === 1 && again.fired === 0, { again, sent: t.sent });
}

// 2. failed claim insert: zero sends, no cooldown, the rule stays due
{
  const { db, env } = await world();
  const original = db.prepare.bind(db);
  failing(db, (sql) => /INSERT INTO alert_deliveries[\s\S]*'sending'/.test(sql));
  const t = transports();
  const scan = await tick(env, t);
  check("failed insert: zero sends on any channel", t.sent.webhook === 0 && t.sent.telegram === 0, t.sent);
  check("failed insert: no successful cooldown (last_fired_at stays null)", (await rule(db)).last_fired_at === null);
  const ref = await db.prepare("SELECT last_value FROM alert_rules WHERE id = 'r1'").first();
  check("failed insert: the rule's reference is not advanced (the event is not lost)", JSON.parse(ref.last_value).score === 700, ref);
  db.prepare = original;
  const retry = await tick(env, t);
  check("failed insert: once D1 recovers, the next tick sends the deferred event", t.sent.webhook === 1 && t.sent.telegram === 1 && retry.deferred === 0, { retry, sent: t.sent });
  check("failed insert: the tick reports the rule as deferred", scan.deferred === 1, scan);
}

// 3. rejected claim on one channel: that channel sends nothing; the other is not suppressed
{
  const { db, env } = await world();
  const r = { id: "r1", last_fired_at: null, last_value: '{"score":700}' };
  await db.prepare(`INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, claimed_at)
    VALUES (?, 'r1', 'ch_webhook', 'u1', ?, 'sending', '{}', ?)`).bind(claimKey(r, { id: "ch_webhook" }), NOW, NOW).run();
  const t = transports();
  const scan = await tick(env, t);
  check("rejected claim: the held channel (webhook) is not sent", t.sent.webhook === 0, t.sent);
  check("rejected claim: a different channel (telegram) is still sent", t.sent.telegram === 1, t.sent);
  check("rejected claim: no cooldown while a channel is unclaimed", (await rule(db)).last_fired_at === null && scan.deferred === 1, scan);
  await tick(env, t);
  check("rejected claim: the next tick does not send telegram a second time", t.sent.telegram === 1 && t.sent.webhook === 0, t.sent);
}

// 4. two overlapping ticks: one effect per channel
{
  const { db, env } = await world();
  const t = transports();
  const real = globalThis.fetch;
  globalThis.fetch = t.fetch;
  let a, b;
  try { [a, b] = await Promise.all([scanAlertRules(env, { waitUntil() {} }), scanAlertRules(env, { waitUntil() {} })]); }
  finally { globalThis.fetch = real; }
  const rows = await deliveries(db);
  check("overlapping ticks: each channel is sent exactly once", t.sent.webhook === 1 && t.sent.telegram === 1, { sent: t.sent, a, b });
  check("overlapping ticks: one claimed row per channel", rows.length === 2, rows);
}

// 5. interruption immediately after claim (row left 'sending', no outcome)
{
  const { db, env } = await world({ channels: ["webhook"] });
  const r = { id: "r1", last_fired_at: null, last_value: '{"score":700}' };
  await db.prepare(`INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, claimed_at)
    VALUES (?, 'r1', 'ch_webhook', 'u1', ?, 'sending', '{}', ?)`).bind(claimKey(r, { id: "ch_webhook" }), NOW - 1000, NOW - 1000).run();
  const t = transports();
  await tick(env, t);
  await tick(env, t);
  const rows = await deliveries(db);
  check("interrupted claim: no automatic resend across two later ticks", t.sent.webhook === 0, t.sent);
  check("interrupted claim: the claim stays 'sending' (uncertain) for reconciliation", rows.length === 1 && rows[0].status === "sending", rows);
  check("interrupted claim: no successful cooldown", (await rule(db)).last_fired_at === null);
}

// 5b. …and once the lease of a live send is over, that event is given up, not the rule
{
  const { db, env } = await world({ channels: ["webhook"] });
  const at = Date.now() - 11 * 60_000;
  await db.prepare(`INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, claimed_at)
    VALUES (?, 'r1', 'ch_webhook', 'u1', ?, 'sending', '{}', ?)`).bind(claimKey({ id: "r1", last_fired_at: null, last_value: '{"score":700}' }, { id: "ch_webhook" }), at, at).run();
  const t = transports();
  const scan = await tick(env, t);
  const [row] = (await db.prepare("SELECT status, reason, error_message FROM alert_deliveries").all()).results;
  check("interrupted claim after its lease: still not resent, and marked outcome_unknown", t.sent.webhook === 0 && row.status === "sending" && row.reason === "outcome_unknown", [t.sent, row]);
  check("interrupted claim after its lease: the cooldown starts", scan.deferred === 0 && (await rule(db)).last_fired_at != null, scan);
  await db.prepare("UPDATE alert_rules SET last_fired_at = ?, last_value = ? WHERE id = 'r1'").bind(Date.now() - 2 * 3600_000, JSON.stringify({ score: 700 })).run();
  await tick(env, t);
  check("…so the next event of that rule is sent, once", t.sent.webhook === 1 && (await deliveries(db)).length === 2, [t.sent, await deliveries(db)]);
}

// 6. send accepted then the response is lost: outcome unknown, no blind retry
{
  const { db, env } = await world();
  const t = transports({ webhook: "throw" });
  const scan = await tick(env, t);
  const rows = await deliveries(db);
  const hook = rows.find((r) => r.channel_id === "ch_webhook");
  check("lost response: the webhook row is 'sending' marked outcome_unknown, not 'failed'", hook?.status === "sending" && /^outcome_unknown:/.test(hook.error_message), rows);
  check("lost response: the other channel is sent and recorded 'sent'", rows.find((r) => r.channel_id === "ch_telegram")?.status === "sent");
  const why = await db.prepare("SELECT reason FROM alert_deliveries WHERE channel_id = 'ch_webhook'").first();
  check("lost response: the account's list can say that delivery was not confirmed", why.reason === "outcome_unknown", why);
  const before = t.sent.webhook;
  await tick(env, t);
  check("lost response: no automatic retry of the uncertain send", t.sent.webhook === before, t.sent);
  check("lost response: a claimed channel with an unknown outcome still counts as claimed (cooldown starts)", scan.deferred === 0 && (await rule(db)).last_fired_at != null, scan);
}

// 7. known rejection is distinct from unknown
{
  const { db, env } = await world({ channels: ["webhook"] });
  const t = transports({ webhook: "http500" });
  await tick(env, t);
  const rows = await deliveries(db);
  check("known rejection (HTTP 500): the row is 'failed' with the status, not outcome_unknown", rows[0]?.status === "failed" && /^http_500/.test(rows[0].error_message), rows);
  check("knownRejection: HTTP status, provider error and pre-send refusal are known; a timeout is not",
    knownRejection({ ok: false, status: 503 }) && knownRejection({ ok: false, error: "gmail_send_failed: 400 x" })
      && knownRejection({ ok: false, error: "unsafe_url:private_host" }) && !knownRejection({ ok: false, error: "timeout" })
      && !knownRejection({ ok: false, error: "network connection lost" }));

  // A mail is two requests: signing in to Gmail, then the message. Only when
  // the second one breaks can the message have left.
  const real = globalThis.fetch, asked = [];
  const mail = async (signIn, message) => {
    asked.length = 0;
    globalThis.fetch = async (url, init) => { asked.push(init.signal instanceof AbortSignal); return (/oauth2/.test(url) ? signIn : message)(); };
    try { return await sendEmail({ ...MAIL_SETTINGS }, { to: "a@example.test", subject: "s", text: "t" }); } catch (e) { return { threw: e.message }; } finally { globalThis.fetch = real; }
  };
  const lost = () => { throw new Error("network connection lost"); }, token = () => Response.json({ access_token: "t", expires_in: 3600 });
  const before = [await mail(() => new Response("denied", { status: 401 }), token), await mail(lost, token)];
  check("mail: when Gmail does not let us in, nothing was sent, and that is known", before.every((r) => r.ok === false && knownRejection(r)), before);
  check("mail: when the connection breaks while the message is sent, the outcome is unknown", (await mail(token, lost)).threw === "network connection lost");
  check("mail: both requests have a time limit", (await mail(token, () => Response.json({ id: "m" }))).ok && asked.length === 2 && asked.every(Boolean), asked);
  const limited = [];
  globalThis.fetch = async (url, init) => { limited.push(init?.signal instanceof AbortSignal); return Response.json({ ok: true, result: {} }); };
  try { await sendTelegram({ TELEGRAM_BOT_TOKEN: "fixture" }, { chatId: "1", text: "x" }); await getMe({ TELEGRAM_BOT_TOKEN: "fixture" }); } finally { globalThis.fetch = real; }
  check("Telegram: a message and the question for the bot's name have a time limit", limited.join() === "true,true", limited);

  // An endpoint that never answers: only the request's own signal ends it.
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    const over = setTimeout(() => reject(new Error("still waiting")), 1000);
    init.signal?.addEventListener("abort", () => { clearTimeout(over); reject(init.signal.reason); });
  });
  let hung;
  try { hung = await sendWebhook({}, { url: HOOK, secret: "synthetic-signing-secret", payload: {}, deliveryId: "d", timeoutMs: 20 }); } finally { globalThis.fetch = real; }
  check("webhook: the request ends when its time is over", hung.ok === false && hung.error === "timeout", hung);
}

// 8. completion write fails after a successful send: uncertain, no second effect
{
  const { db, env } = await world({ channels: ["webhook"] });
  failing(db, (sql) => /UPDATE alert_deliveries SET status = \?/.test(sql));
  const t = transports();
  await tick(env, t);
  await tick(env, t);
  const rows = await deliveries(db);
  check("failed completion write: the claim stays 'sending' (recoverable), not reported as failed", rows.length === 1 && rows[0].status === "sending", rows);
  check("failed completion write: no second effect on later ticks", t.sent.webhook === 1, t.sent);
}

// 9. other eligible rules keep progressing when one rule is deferred
{
  const { db, env } = await world({ rules: ["r1", "r2"], channels: ["webhook"] });
  const held = { id: "r1", last_fired_at: null, last_value: '{"score":700}' };
  await db.prepare(`INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json, claimed_at)
    VALUES (?, 'r1', 'ch_webhook', 'u1', ?, 'sending', '{}', ?)`).bind(claimKey(held, { id: "ch_webhook" }), NOW, NOW).run();
  const t = transports();
  const scan = await tick(env, t);
  check("other rules progress: r2 sends while r1 is deferred", t.sent.webhook === 1 && scan.deferred === 1 && (await rule(db, "r2")).last_fired_at != null, { scan, sent: t.sent });
}

// 10. the claim key is deterministic per (rule, channel, cooldown anchor, reference)
{
  const a = claimKey({ id: "r1", last_fired_at: null }, { id: "c" });
  check("claim key: same rule, channel and anchor give the same key", a === claimKey({ id: "r1", last_fired_at: 0 }, { id: "c" }));
  check("claim key: a new cooldown anchor or another channel gives a new key",
    a !== claimKey({ id: "r1", last_fired_at: 5 }, { id: "c" }) && a !== claimKey({ id: "r1", last_fired_at: null }, { id: "d" }));
  check("claim key: another reference gives a new key", a !== claimKey({ id: "r1", last_fired_at: null, last_value: '{"score":700}' }, { id: "c" }));
  check("claim key carries no destination or wallet", !/hooks|0x/.test(a));
}

// 11. lost cooldown write after a known outcome: no resend, and the rule is not stuck
{
  const { db, env } = await world({ channels: ["webhook"] });
  const prepare = db.prepare.bind(db);
  failing(db, (sql) => /UPDATE alert_rules SET[^;]*last_fired_at = \?/.test(sql));
  const t = transports();
  await tick(env, t);
  check("lost cooldown write: the first tick sent once and the anchor did not move", t.sent.webhook === 1 && (await rule(db)).last_fired_at === null, t.sent);
  db.prepare = prepare;
  // Keep the condition true so the rule is due again (a threshold that stays breached).
  await db.prepare("UPDATE alert_rules SET last_value = ? WHERE id = 'r1'").bind(JSON.stringify({ score: 700 })).run();
  const scan = await tick(env, t);
  check("lost cooldown write: the next tick finds the finished claim and does not resend", t.sent.webhook === 1, t.sent);
  check("lost cooldown write: a finished claim is not a deferral; the cooldown now starts", scan.deferred === 0 && (await rule(db)).last_fired_at != null, scan);
}

// 12. a 1,099-rule burst under an explicit synthetic D1 call budget
{
  const DAY = 86400_000;
  const db = new D1(path.join(root, "migrations"));
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV() };
  await db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u1', ?, ?, ?)").bind(WALLET, NOW, NOW).run();
  await db.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('u1', 'plus', 'active', ?, ?)").bind(NOW, NOW).run();
  await db.prepare(`INSERT INTO alert_channels (id, user_id, kind, destination, secret, is_verified, created_at)
    VALUES ('ch_webhook', 'u1', 'webhook', ?, 'synthetic-signing-secret', 1, ?)`).bind(HOOK, NOW).run();
  const RULES = 1099, WALLETS = 100;
  const wallet = (i) => "0x" + (0xb000 + (i % WALLETS)).toString(16).padStart(40, "0");
  for (let w = 0; w < WALLETS; w++) {
    await db.prepare("INSERT INTO health_scores (wallet, score, source_json, computed_at) VALUES (?, 800, ?, ?)")
      .bind(wallet(w), JSON.stringify({ model: "2026.12", coverage: 1 }), NOW - 60000).run();
  }
  for (let i = 0; i < RULES; i++) {
    await db.prepare(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, cooldown_secs, last_value, created_at, updated_at)
      VALUES (?, 'u1', ?, 'score_change', ?, '["webhook"]', 86400, ?, ?, ?)`)
      .bind("r" + String(i).padStart(5, "0"), wallet(i), JSON.stringify({ delta: 50, direction: "either" }), JSON.stringify({ score: 700 }), NOW - DAY, NOW - DAY).run();
  }
  const BUDGET = 600;
  const t = transports();
  const ticks = [], cursors = [];
  const real = globalThis.fetch;
  globalThis.fetch = t.fetch;
  try {
    for (let k = 0; k < 30; k++) {
      const r = await scanAlertRules(env, { waitUntil() {} }, { d1Budget: BUDGET });
      ticks.push(r);
      const cp = await db.prepare("SELECT cursor FROM job_checkpoints WHERE job = 'alert-scan' AND partition_key = 'rules'").first();
      cursors.push(cp ? cp.cursor : "");
      const left = await db.prepare("SELECT COUNT(*) AS n FROM alert_rules WHERE last_fired_at IS NULL").first();
      if (!r.capped || left.n === 0) break;
    }
  } finally { globalThis.fetch = real; }
  const fired = await db.prepare("SELECT COUNT(*) AS n FROM alert_rules WHERE last_fired_at IS NOT NULL").first();
  const claims = await db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT rule_id) AS r FROM alert_deliveries WHERE status = 'sent'").first();
  check("burst: every budgeted tick stays within its D1 budget", ticks.every((r) => r.d1_calls <= BUDGET && r.d1_budget === BUDGET),
    ticks.map((r) => r.d1_calls));
  check("burst: capped ticks stop on the D1 budget and carry work over", ticks.slice(0, -1).every((r) => r.capped && r.stopped_on === "d1_budget" && r.outcome === "aborted"),
    ticks.map((r) => [r.capped, r.stopped_on]));
  check("burst: the checkpoint write is reserved: every capped tick stores a cursor, advancing (one wrap at most)",
    cursors.every((c) => c) && cursors.filter((c, i) => i > 0 && c <= cursors[i - 1]).length <= 1, cursors);
  const maxTicks = Math.ceil(RULES * 8 / (BUDGET - 10)) + 1;
  check(`burst: eventual coverage: all ${RULES} rules fired within ${maxTicks} ticks`, fired.n === RULES && ticks.length <= maxTicks, { fired: fired.n, ticks: ticks.length });
  check("burst: each rule sent exactly once (no double send across ticks)", t.sent.webhook === RULES && claims.n === RULES && claims.r === RULES, { sent: t.sent.webhook, claims });
  check("burst: the oldest waiting age is reported, ≥ 1 day while never-evaluated rules remain",
    ticks.slice(0, -1).every((r) => r.waiting && r.waiting.not_evaluated_this_tick > 0 && r.waiting.oldest_waiting_ms >= DAY), ticks.map((r) => r.waiting));
  check("burst: once every rule has been evaluated, the oldest waiting age drops below a day",
    ticks.at(-1).waiting.oldest_waiting_ms < DAY, ticks.at(-1).waiting);
  // A budget below one rule's allowance does nothing, within budget.
  const tiny = await scanAlertRules(env, { waitUntil() {} }, { d1Budget: 8 });
  check("burst: a budget too small for one rule makes no send and stays within budget", tiny.d1_calls <= 8 && tiny.capped && tiny.processed === 0, tiny);
  const free = await scanAlertRules(env, { waitUntil() {} }, {});
  check("unbudgeted tick: no d1_budget field, calls still counted", free.d1_budget === undefined && free.d1_calls > 0, free);
  const m = d1Meter("not-a-number");
  check("d1Meter: an unparsable budget is unbounded, not zero", m.limit === Infinity && d1Meter("0").limit === 0 && d1Meter(undefined).limit === Infinity);
}

// 13. budget runs out between channels: the rest are deferred, then finished once
{
  const { db, env } = await world();
  await db.prepare(`INSERT INTO alert_channels (id, user_id, kind, destination, secret, is_verified, created_at)
    VALUES ('ch_webhook2', 'u1', 'webhook', ?, 'synthetic-signing-secret-2', 1, ?)`).bind(HOOK + "/two", NOW).run();
  const t = transports();
  const real = globalThis.fetch;
  globalThis.fetch = t.fetch;
  let a, b;
  try {
    a = await scanAlertRules(env, { waitUntil() {} }, { d1Budget: 15 });
    b = await scanAlertRules(env, { waitUntil() {} }, {});
  } finally { globalThis.fetch = real; }
  const total = t.sent.webhook + t.sent.telegram;
  check("budget edge: the first tick stays within budget and defers the channel it cannot afford",
    a.d1_calls <= 14 && a.deferred === 1 && total >= 1, { a, sent: t.sent });
  check("budget edge: the next tick finishes the deferred channel; three channels, three sends, no repeat",
    total === 3 && (await deliveries(db)).filter((r) => r.status === "sent").length === 3 && b.deferred === 0, { b, sent: t.sent });
}

// 13b. every message says when the reading was made, and an event links to the wallet's score
{
  const { db, env } = await world({ channels: ["webhook", "telegram"] });
  Object.assign(env, MAIL_SETTINGS);
  await db.prepare("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('ch_email', 'u1', 'email', 'reader@example.test', 1, ?)").bind(NOW).run();
  await db.prepare("UPDATE alert_rules SET channels_json = '[\"webhook\",\"telegram\",\"email\"]'").run();
  const said = {};
  await tick(env, { fetch: async (url, init) => {
    const u = String(url);
    if (u.includes("oauth2")) return Response.json({ access_token: "t", expires_in: 3600 });
    if (u.startsWith(HOOK)) said.webhook = JSON.parse(init.body);
    else if (new URL(u).hostname === "api.telegram.org") said.telegram = JSON.parse(init.body).text;
    else said.email = Buffer.from(JSON.parse(init.body).raw, "base64url").toString("utf8");
    return answer();
  } });
  const minute = /Checked:? (\d{4}-\d\d-\d\d \d\d:\d\d) UTC/, times = [said.email, said.telegram].map((text) => Date.parse((minute.exec(text)?.[1] || "").replace(" ", "T") + "Z"));
  check("messages: mail and Telegram name the time of the reading", times.every((t) => Math.abs(t - Date.now()) < 120_000), said);
  check("messages: the event for an endpoint links to the score of the wallet", said.webhook.dashboard_url === "https://defiscoring.com/dashboard/score/?wallet=" + WALLET, said.webhook);
}

// 14. a rule needs a paid plan and a webhook Plus. The query that asks for many
//     accounts at once gives the same answer as the lookup for one account.
{
  const { db, env } = await world({ rules: [] });
  const realNow = Date.now, wrong = [];
  let on = 0, off = 0;
  const compare = async (state) => {
    const rank = TIER_RANK[(await getSubscription(env, "u1")).tier];
    for (const min of ["pro", "plus"]) {
      const { ok } = await db.prepare(`SELECT ${onPlanSql("users.id", min)} AS ok FROM users`).first();
      if (!!ok !== rank >= TIER_RANK[min]) wrong.push([state, min, ok]);
      if (ok) on++; else off++;
    }
  };
  Date.now = () => NOW;
  try {
    for (const tier of Object.keys(TIER_RANK)) for (const status of ["active", "past_due", "canceled", "trialing", "incomplete"])
      for (const end of [null, 0, NOW - 1, NOW, NOW + 1]) for (const cancel of [0, 1]) {
        await db.prepare("UPDATE subscriptions SET tier = ?, status = ?, current_period_end = ?, cancel_at_period_end = ?").bind(tier, status, end, cancel).run();
        await compare([tier, status, end && end - NOW, cancel]);
      }
    await db.prepare("DELETE FROM subscriptions").run();
    await compare("no row");
  } finally { Date.now = realNow; }
  check("plan: the query and getSubscription agree on every state of a subscription", on > 50 && off > 50 && on + off === 402 && !wrong.length, { on, off, wrong });
}

// 15. a plan that is over: the rules wait, and go on when there is a plan again
{
  const { db, env } = await world();
  const t = transports();
  const state = () => db.prepare("SELECT last_value, last_fired_at, updated_at FROM alert_rules").first().then(JSON.stringify);
  const before = await state();
  await db.prepare("UPDATE subscriptions SET status = 'canceled'").run();
  const scan = await tick(env, t);
  check("plan over: nothing is checked, sent or recorded, and the rule stays as it was",
    scan.processed === 0 && t.sent.webhook + t.sent.telegram === 0 && (await deliveries(db)).length === 0 && (await state()) === before, { scan, sent: t.sent });
  check("plan over: its rules are not counted as waiting", scan.waiting.not_evaluated_this_tick === 0, scan.waiting);
  await db.prepare("UPDATE subscriptions SET status = 'active'").run();
  await tick(env, t);
  check("plan over: with a plan again the rule sends to each channel once", t.sent.webhook === 1 && t.sent.telegram === 1, t.sent);
}

// 16. from Plus to Pro: a webhook that is still there gets no alerts, and the list says why
{
  const { db, env } = await world({ tier: "pro" });
  const t = transports();
  const scan = await tick(env, t);
  const hook = (await deliveries(db)).find((r) => r.channel_id === "ch_webhook");
  check("webhook without Plus: no request, and a row with its reason", t.sent.webhook === 0 && hook?.status === "suppressed" && hook.error_message === REASON.WEBHOOK_NOT_IN_PLAN, { sent: t.sent, hook });
  check("webhook without Plus: the other channel is sent, and the cooldown starts", t.sent.telegram === 1 && scan.deferred === 0 && (await rule(db)).last_fired_at != null, { scan, sent: t.sent });
}

// 17. endpoints that answer late or not at all hold up nobody else
{
  const { db, env } = await world({ channels: ["webhook"] });
  for (let i = 2; i <= 7; i++) {
    await db.prepare(`INSERT INTO alert_channels (id, user_id, kind, destination, secret, is_verified, created_at)
      VALUES (?, 'u1', 'webhook', ?, 'synthetic-signing-secret', 1, ?)`).bind("ch_webhook" + i, HOOK + "/" + i, NOW).run();
  }
  // Every request waits until five are open, so that sending one by one shows.
  let open = 0, most = 0, all = 0, five;
  const waiting = new Promise((r) => { five = r; }), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  await tick(env, { fetch: async () => {
    all++; most = Math.max(most, ++open);
    if (open >= 5) five();
    await Promise.race([waiting, sleep(400)]);
    await sleep(20);
    open--;
    return answer();
  } });
  check("channels of one rule are sent to side by side, five at a time", all === 7 && most === 5 && (await deliveries(db)).every((r) => r.status === "sent"), { all, most });
}
{
  const { db, env } = await world({ rules: ["r1", "r2", "r3"], channels: ["webhook"] });
  let silent = true, asked = 0;
  const t = { fetch: async () => { asked++; return silent ? timeout() : answer(); } };
  const first = await tick(env, t);
  check("no answer: the endpoint is asked once in a run, and its other rules stay due",
    asked === 1 && first.fired === 3 && first.deferred === 2 && (await rule(db, "r1")).last_fired_at != null && (await rule(db, "r3")).last_fired_at === null, { asked, first });
  silent = false;
  const second = await tick(env, t);
  check("no answer: the next run asks it again and sends the others, each once",
    asked === 3 && second.deferred === 0 && (await deliveries(db)).map((r) => r.status).sort().join() === "sending,sent,sent", { asked, second });
}
{
  const { db, env } = await world({ rules: ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"], channels: ["webhook"] });
  const realNow = Date.now;
  let ahead = 0, asked = 0, scan;
  Date.now = () => realNow() + ahead;
  try { scan = await tick(env, { fetch: async () => { asked++; ahead += 4500; return answer(); } }); } finally { Date.now = realNow; }
  check("late answers: an endpoint gets 20 seconds of a run, then its other rules stay due", asked === 5 && scan.deferred === 3 && (await deliveries(db)).length === 5, { asked, scan });
}
{
  // New approvals are read once, so one that cannot be sent now is not found again.
  const { db, env } = await world({ channels: ["webhook"] });
  env.ETHERSCAN_API_KEY = "synthetic";
  await db.prepare(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, created_at, updated_at)
    VALUES ('r2', 'u1', ?, 'approval_change', '{}', '["webhook"]', ?, ?)`).bind(WALLET, NOW, NOW).run();
  await writeApprovalCursor(env, "ethereum", WALLET, 100);
  const pad = (a) => "0x" + a.slice(2).padStart(64, "0");
  const grant = { address: "0x" + "aa".repeat(20), topics: ["0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925", pad(WALLET), pad("0x" + "bb".repeat(20))], data: "0x" + "f".repeat(64), blockNumber: "0x65" };
  let asked = 0;
  const scan = await tick(env, { fetch: async (url) => {
    const u = new URL(String(url)), q = u.searchParams;
    if (u.hostname !== "api.etherscan.io") { asked++; return timeout(); }
    if (q.get("action") === "eth_blockNumber") return Response.json({ jsonrpc: "2.0", id: 1, result: "0x70" });
    return Response.json({ status: "1", message: "OK", result: q.get("module") === "logs" && q.get("chainid") === "1" ? [grant] : [] });
  } });
  const row = await db.prepare("SELECT status, error_message FROM alert_deliveries WHERE rule_id = 'r2'").first();
  check("no answer: a new approval for that endpoint is recorded as not sent", asked === 1 && scan.fired === 2 && scan.deferred === 0 && row?.status === "failed" && row.error_message === "endpoint_slow", { asked, scan, row });
}

// 18. a run that takes long ends, and the next one goes on from there
{
  const ids = Array.from({ length: 60 }, (_, i) => "r" + String(i).padStart(2, "0"));
  const { db, env } = await world({ rules: ids, channels: ["telegram"] });
  const realNow = Date.now;
  let ahead = 0, sent = 0, first, before, second;
  const t = { fetch: async () => { sent++; ahead += 5000; return answer(); } };
  Date.now = () => realNow() + ahead;
  try { first = await tick(env, t); before = sent; second = await tick(env, t); } finally { Date.now = realNow; }
  check("long run: it ends after four minutes and says so", before === 48 && first.capped && first.stopped_on === "time" && first.outcome === "aborted" && first.resume_after === "r47", { before, first });
  check("long run: the next one sends the rest, and nothing twice", sent === 60 && !second.capped && (await deliveries(db)).length === 60, { sent, second });
}

// 19. an endpoint that does not answer, and another channel that has the alert:
//     the cooldown starts, whichever way the reading moves after that
{
  const { db, env } = await world({ rules: ["r1", "r2"] });
  const score = (n) => db.prepare("UPDATE health_scores SET score = ?").bind(n).run();
  let telegram = 0;
  const t = { fetch: async (url) => { if (String(url).startsWith(HOOK)) return timeout(); telegram++; return answer(); } };
  const first = await tick(env, t);
  const held = (await db.prepare("SELECT status, error_message FROM alert_deliveries WHERE rule_id = 'r2' AND channel_id = 'ch_webhook'").all()).results;
  check("slow endpoint: the other channel has the alert, so the rule is not due again", first.deferred === 0 && telegram === 2 && (await rule(db, "r2")).last_fired_at != null, { first, telegram });
  check("slow endpoint: its own line says that nothing was sent there", held.length === 1 && held[0].status === "failed" && held[0].error_message === "endpoint_slow", held);
  for (const n of [700, 800, 700, 800]) { await score(n); await tick(env, t); }
  check("slow endpoint: a reading that moves around the limit does not repeat the alert in the cooldown", telegram === 2, telegram);
  await db.prepare("UPDATE alert_rules SET last_fired_at = last_fired_at - 3700000, last_value = ?").bind(JSON.stringify({ score: 700 })).run();
  await tick(env, t);
  check("slow endpoint: after the cooldown the next event is sent to the other channel", telegram === 4, telegram);
}

// 20. a new rule is deferred on one channel, and the next run has no reading:
//     the event is still the same one for the channel that has it
{
  const { db, env } = await world({ channels: ["telegram"] });
  const price = { price: 1 }, token = "0x" + "aa".repeat(20);
  await db.prepare("DELETE FROM alert_rules").run();
  await db.prepare(`INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES ('ch_two', 'u1', 'telegram', '434343', 1, ?)`).bind(NOW).run();
  await db.prepare(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, created_at, updated_at)
    VALUES ('r1', 'u1', ?, 'price', ?, '["telegram"]', ?, ?)`).bind(WALLET, JSON.stringify({ token, threshold: 2 }), NOW, NOW).run();
  const prepare = db.prepare.bind(db), chats = [];
  const t = { fetch: async (url, init) => {
    if (new URL(url).hostname === "api.telegram.org") { chats.push(JSON.parse(init.body).chat_id); return answer(); }
    if (!String(url).includes("llama.fi") || price.price == null) throw new Error("no network in this test");
    return Response.json({ coins: { ["ethereum:" + token]: { price: price.price } } });
  } };
  const run = () => { env.DEFI_CACHE = new KV(); return tick(env, t); }; // no price from the cache
  let refused = false;
  db.prepare = (sql) => {
    const st = prepare(sql);
    if (!/INSERT INTO alert_deliveries[\s\S]*'sending'/.test(sql)) return st;
    return { bind: (...a) => (a[2] === "ch_two" && !refused ? { run: async () => { refused = true; throw new Error("synthetic D1 failure"); } } : st.bind(...a)) };
  };
  const first = await run();
  db.prepare = prepare;
  price.price = null;
  await run();
  check("no reading: a reference that was empty stays empty", (await db.prepare("SELECT last_value FROM alert_rules").first()).last_value === null);
  price.price = 1;
  await run();
  check("no reading in between: each channel has the event once", refused && first.deferred === 1 && chats.sort().join() === "424242,434343", { first, chats });
}

/* ---------- new token approvals ----------
 * They are read from the chain once, so each one has to survive a cooldown, a
 * stop, a lost write and a second rule for the same wallet. */
const TOKEN = "0x" + "aa".repeat(20), SPENDER = (n) => "0x" + String(n).repeat(40);
const word = (a) => "0x" + a.slice(2).padStart(64, "0");
/** A wallet with approval rules for Telegram; `chain` answers what `approve` wrote. */
async function approvalWorld({ owners = 1, between = 0 } = {}) {
  const { db, env } = await world({ rules: [] });
  env.ETHERSCAN_API_KEY = "synthetic";
  await db.prepare("DELETE FROM alert_channels").run();
  const rules = [];
  const add = async (id, user, kind, params, last) => {
    await db.prepare(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, cooldown_secs, last_value, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, '["telegram"]', 3600, ?, ?, ?)`).bind(id, user, WALLET, kind, JSON.stringify(params), last, NOW, NOW).run();
  };
  for (let i = 1; i <= owners; i++) {
    const user = "u" + i;
    if (i > 1) {
      await db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)").bind(user, "0x" + String(i).repeat(40), NOW, NOW).run();
      await db.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, 'plus', 'active', ?, ?)").bind(user, NOW, NOW).run();
    }
    await db.prepare("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES (?, ?, 'telegram', ?, 1, ?)").bind("ch" + i, user, String(i), NOW).run();
    rules.push(`a${i}`);
    await add(`a${i}`, user, "approval_change", {}, '{"approvals":[]}');
  }
  // Rules in between that never fire: the reading is the one they have.
  for (let i = 0; i < between; i++) await add("a1x" + String(i).padStart(3, "0"), "u1", "score_change", { delta: 50 }, JSON.stringify({ score: 800 }));
  await writeApprovalCursor(env, "ethereum", WALLET, 100);
  const logs = [], sent = [];
  let tip = 100, reads = 0;
  const w = {
    db, env, sent,
    approve: (n, amount = "f") => { tip += 10; logs.push({ block: tip, address: TOKEN, topics: ["0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925", word(WALLET), word(SPENDER(n))], data: "0x" + amount.repeat(64), blockNumber: "0x" + tip.toString(16) }); },
    reads: () => reads,
    // Who was told of which spenders, as "chat:spenders".
    said: () => sent.splice(0).map((m) => m.chat_id + ":" + [...new Set((m.text.match(/0x(\d)\1{39}(?= may spend)/g) || []).map((a) => a[2]))].join("")).join(" "),
    later: (ms) => db.prepare("UPDATE alert_rules SET last_fired_at = last_fired_at - ?").bind(ms).run(),
    onSend: null,
  };
  w.run = () => tick(env, { fetch: async (url, init) => {
    if (String(url).includes("etherscan") && !(init?.signal instanceof AbortSignal)) w.unlimited = true;
    const u = new URL(String(url)), q = u.searchParams;
    if (u.hostname === "api.telegram.org") { sent.push(JSON.parse(init.body)); w.onSend?.(); return answer(); }
    if (u.hostname !== "api.etherscan.io") throw new Error("no network in this test");
    if (q.get("action") === "eth_blockNumber") return Response.json({ jsonrpc: "2.0", id: 1, result: "0x" + tip.toString(16) });
    reads++;
    const found = q.get("chainid") === "1" ? logs.filter((l) => l.block >= Number(q.get("fromBlock")) && l.block <= Number(q.get("toBlock"))) : [];
    return Response.json({ status: "1", message: "OK", result: found });
  } });
  return w;
}
const HOUR = 3600_000;

// 21. an approval found during the cooldown is sent when it is over
{
  const w = await approvalWorld();
  w.approve(1); await w.run();
  const first = w.said();
  w.approve(2); await w.run();
  w.approve(3); await w.run();
  const quiet = w.said();
  w.approve(3, "0"); await w.run(); // taken back while it waits
  await w.later(HOUR); await w.run();
  const then = w.said();
  await w.later(HOUR); await w.run();
  check("approvals: one found during the cooldown is sent after it, one that is gone by then is not, and nothing twice",
    first === "1:1" && quiet === "" && then === "1:2" && w.said() === "", { first, quiet, then });
}

// 22. two accounts watch one wallet, with more than a page of rules in between
{
  const w = await approvalWorld({ owners: 2, between: 120 });
  w.approve(1); await w.run();
  check("approvals: everybody who watches the wallet is told, from one read of the chain", w.said() === "1:1 2:1" && w.reads() === 1, w.reads());
  w.approve(2);
  await w.later(HOUR); await w.run();
  check("approvals: and the next one is read from where the last one ended", w.said() === "1:2 2:2");
  const real = globalThis.fetch;
  let asked = 0, limit;
  globalThis.fetch = async (url, init) => { asked++; limit = init?.signal; return Response.json({ status: "1", message: "OK", result: [] }); };
  try { await etherscanCall({ chainId: 1 }, w.env, { module: "logs" }); } finally { globalThis.fetch = real; }
  check("chain reads: those of a scheduled run have a time limit, others do not", !w.unlimited && asked === 1 && !limit, [w.unlimited, asked]);
}

// 23. a run that ends on time before the rule for approvals had its turn
{
  const w = await approvalWorld();
  await w.db.prepare(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, last_value, created_at, updated_at)
    VALUES ('a0', 'u1', ?, 'score_change', '{"delta":50}', '["telegram"]', '{"score":700}', ?, ?)`).bind(WALLET, NOW, NOW).run();
  const realNow = Date.now;
  let ahead = 0;
  Date.now = () => realNow() + ahead;
  w.onSend = () => { ahead += 5 * 60_000; w.onSend = null; };
  w.approve(1);
  let first, second, stopped;
  try { stopped = await w.run(); first = w.said(); await w.run(); second = w.said(); } finally { Date.now = realNow; }
  check("approvals: a run that stops before their rule leaves them for the next one", stopped.stopped_on === "time" && first === "1:" && second === "1:1", { stopped, first, second });
}

// 24. lost writes: the approval is sent once, and so is the next one
{
  const w = await approvalWorld({ owners: 2 }), prepare = w.db.prepare.bind(w.db);
  failing(w.db, (sql) => /UPDATE alert_rules SET[^;]*last_fired_at = \?/.test(sql));
  w.approve(1); await w.run();
  w.db.prepare = prepare;
  const first = w.said();
  await w.run();
  const again = w.said();
  w.approve(2); await w.run();
  check("approvals: after a lost cooldown write the next approval is sent too", first === "1:1 2:1" && again === "" && w.said() === "1:2 2:2", { first, again });
}
{
  const w = await approvalWorld({ owners: 2 }), prepare = w.db.prepare.bind(w.db);
  let refused = 0;
  w.db.prepare = (sql) => {
    const st = prepare(sql);
    if (!/INSERT INTO alert_deliveries[\s\S]*'sending'/.test(sql)) return st;
    return { bind: (...a) => (a[1] === "a1" && !refused++ ? { run: async () => { throw new Error("synthetic D1 failure"); } } : st.bind(...a)) };
  };
  w.approve(1); const scan = await w.run();
  const first = w.said();
  await w.db.prepare("UPDATE alert_rules SET last_fired_at = last_fired_at - ? WHERE id = 'a2'").bind(HOUR).run(); // its cooldown is over
  await w.run();
  const second = w.said();
  await w.later(HOUR); await w.run();
  check("approvals: one that could not be claimed is read again, and the other account is not told twice",
    scan.deferred === 1 && first === "2:1" && second === "1:1" && w.said() === "", { scan, first, second });
}

// 25. a budget of database calls holds for approvals as well
{
  const w = await approvalWorld({ owners: 2 });
  w.approve(1);
  const scans = [], run = w.run;
  for (const budget of [14, 14, 14, 32, 32, 60]) { w.env.ALERT_SCAN_D1_BUDGET = budget; scans.push(await run()); }
  check("approvals: every run stays within its budget, and each account is told once",
    scans.every((s) => s.d1_calls <= s.d1_budget) && w.said().split(" ").sort().join() === "1:1,2:1", scans.map((s) => [s.d1_calls, s.processed]));
}

{
  // Whatever the budget is, and wherever the run stops, both accounts are told once.
  const lost = [];
  let between = 0;
  for (let budget = 15; budget <= 30; budget++) {
    const w = await approvalWorld({ owners: 2 }), run = w.run;
    w.approve(1);
    for (let i = 0; i < 5; i++) {
      w.env.ALERT_SCAN_D1_BUDGET = budget;
      const scan = await run();
      if (scan.capped && scan.processed === 1) between++;
    }
    w.env.ALERT_SCAN_D1_BUDGET = 60; // the smallest ones do not even pay for a message
    await run();
    const said = w.said().split(" ").sort().join();
    if (said !== "1:1,2:1") lost.push([budget, said]);
  }
  check("approvals: a run that stops between two accounts takes nothing from the second one", between > 0 && !lost.length, [between, lost]);
}

// 26. more wallets than one run can read from the chain take turns
{
  const w = await approvalWorld();
  const wallets = Array.from({ length: 10 }, (_, i) => "0x" + (0xc0 + i).toString(16).repeat(20));
  await w.db.prepare("DELETE FROM alert_rules").run();
  for (const [i, wallet] of wallets.entries()) {
    await w.db.prepare(`INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, created_at, updated_at)
      VALUES (?, 'u1', ?, 'approval_change', '{}', '["telegram"]', ?, ?)`).bind("w" + i, wallet, NOW, NOW).run();
    for (const chain of ["ethereum", "arbitrum", "base", "optimism", "polygon"]) await writeApprovalCursor(w.env, chain, wallet, 100);
  }
  const read = new Set(), firsts = [];
  const run = () => tick(w.env, { fetch: async (url) => {
    const q = new URL(String(url)).searchParams;
    if (q.get("action") === "eth_blockNumber") return Response.json({ jsonrpc: "2.0", id: 1, result: "0x" + (200 + firsts.length * 10).toString(16) });
    const wallet = "0x" + q.get("topic1").slice(-40);
    if (firsts.at(-1) === null) firsts[firsts.length - 1] = wallet;
    read.add(wallet);
    return Response.json({ status: "1", message: "OK", result: [] });
  } });
  const seen = [];
  for (let i = 0; i < 4; i++) { firsts.push(null); await run(); seen.push(read.size); }
  check("more wallets than the reads of one run last for: the next run begins with the ones that went without",
    seen[0] < 10 && seen.at(-1) === 10 && new Set(firsts).size > 1, { seen, firsts });
}

/* ---------- quiet hours for wallet alerts (#228) ---------- */
{
  const RealDate = Date;
  const T = (h, m = 0, d = 0) => RealDate.UTC(2026, 11, 1 + d, h, m);
  const tickAt = async (env, t, ms) => {
    globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [ms])); } static now() { return ms; } };
    try { return await tick(env, t); } finally { globalThis.Date = RealDate; }
  };
  const quietWorld = async (prefs, o) => {
    const w = await world(o);
    await w.db.prepare("INSERT INTO alert_preferences (user_id, prefs_json, version, updated_at) VALUES ('u1', ?, 1, 1)").bind(JSON.stringify(prefs)).run();
    return w;
  };
  const NIGHT = { timezone: "UTC", quiet_start: "22:00", quiet_end: "07:00" };
  const rows = (db) => db.prepare("SELECT * FROM alert_deliveries ORDER BY channel_id, fired_at, id").all().then((r) => r.results);
  const again = (db, score = 700) => db.prepare("UPDATE alert_rules SET last_value = ?").bind(JSON.stringify({ score })).run();
  /** Records each body, as transports() counts. */
  const recording = (mode) => { const t = transports(mode), bodies = []; const f = t.fetch; t.bodies = bodies; t.fetch = async (u, i) => { bodies.push({ url: String(u), body: JSON.parse(i.body), headers: i.headers }); return f(u, i); }; return t; };
  {
    const { db, env } = await quietWorld(NIGHT, { rules: ["r1", "r2"] });
    const t = recording();
    await tickAt(env, t, T(23));
    let r = await rows(db);
    check("quiet hours: nothing is sent, and each alert is recorded as held until 07:00", t.sent.webhook + t.sent.telegram === 0 && r.length === 4 && r.every((x) => x.status === "deferred" && x.reason === "quiet_period" && x.until_at === T(7, 0, 1) && x.fired_at === T(23)), r);
    check("quiet hours: a held alert starts the cooldown", (await rule(db)).last_fired_at === T(23));
    await again(db); await tickAt(env, t, T(23, 5));
    check("quiet hours: the next tick holds no second copy", (await rows(db)).length === 4);
    await again(db); await tickAt(env, t, T(1, 0, 1));
    await tickAt(env, t, T(6, 59, 1));
    check("06:59: still nothing sent", t.sent.webhook + t.sent.telegram === 0 && (await rows(db)).length === 8);
    const out = await tickAt(env, t, T(7, 0, 1));
    r = await rows(db);
    const hook = t.bodies.find((b) => b.url.startsWith(HOOK)), tg = t.bodies.find((b) => !b.url.startsWith(HOOK));
    check("07:00: one message on each channel, with all four alerts", t.sent.webhook === 1 && t.sent.telegram === 1 && out.held.messages === 2 && hook.body.event === "alert.digest" && hook.body.alerts.length === 4 && r.every((x) => x.status === "sent" && x.reason === "digest" && x.delivered_at === T(7, 0, 1)), { sent: t.sent, out, r });
    check("…each with its own time, and a note that the values are from then", hook.body.alerts.map((a) => a.fired_at).join() === [T(23), T(23), T(1, 0, 1), T(1, 0, 1)].join() && tg.body.text.includes("2026-12-01 23:00 UTC") && tg.body.text.includes("2026-12-02 01:00 UTC") && /may have changed since/.test(tg.body.text), [hook.body, tg.body]);
    await tickAt(env, t, T(7, 5, 1));
    check("the message is sent once", t.sent.webhook === 1 && t.sent.telegram === 1);
    await again(db); await tickAt(env, t, T(12, 0, 1));
    check("by day alerts go out at once, as before", t.sent.webhook === 3 && t.sent.telegram === 3, t.sent);
  }
  {
    const { db, env } = await quietWorld({ ...NIGHT, channels: { ch_webhook: { quiet: false } } });
    const t = transports(); await tickAt(env, t, T(23));
    check("a channel set to never be quiet is sent at once; the other is held", t.sent.webhook === 1 && t.sent.telegram === 0 && (await rows(db)).map((r) => r.status).join() === "deferred,sent", await rows(db));
  }
  {
    const { env } = await quietWorld({ ...NIGHT, bypass_severity: "warning" });
    const t = transports(); await tickAt(env, t, T(23));
    check("an alert as severe as the user's own exception is sent at once", t.sent.webhook === 1 && t.sent.telegram === 1, t.sent);
    const c = await quietWorld({ ...NIGHT, bypass_severity: "critical" });
    const u = transports(); await tickAt(c.env, u, T(23));
    check("…and a lesser one is held", u.sent.webhook + u.sent.telegram === 0, u.sent);
  }
  {
    const { db, env } = await world();
    db.db.exec("DROP TABLE alert_preferences");
    const t = transports(); await tickAt(env, t, T(23));
    check("without the preferences table alerts are sent as before", t.sent.webhook === 1 && t.sent.telegram === 1, t.sent);
  }
  const held = async (o = {}) => { const w = await quietWorld(NIGHT, { rules: ["r1", "r2"], channels: ["webhook"], ...o }); await tickAt(w.env, transports(), T(23)); await w.db.prepare("UPDATE alert_rules SET last_value = NULL").run(); await w.db.prepare("DELETE FROM health_scores").run(); return w; };
  {
    const { db, env } = await held();
    const t = transports();
    const outs = await Promise.all(Array.from({ length: 6 }, () => tickAt(env, t, T(7, 0, 1))));
    check("six overlapping ticks send the held alerts once", t.sent.webhook === 1 && (await rows(db)).every((r) => r.status === "sent"), { sent: t.sent, outs });
  }
  {
    const { db, env } = await held();
    const t = transports({ webhook: "throw" });
    for (const m of [0, 5, 30]) await tickAt(env, t, T(7, m, 1));
    const r = await rows(db);
    check("an answer that is lost: not sent again, and all alerts of the message say so", t.sent.webhook === 1 && r.length === 2 && r.every((x) => x.status === "sending" && x.reason === "outcome_unknown" && x.message_id === r[0].message_id), { sent: t.sent, r });
  }
  {
    const { db, env } = await held();
    const t = transports({ webhook: "http500" }); await tickAt(env, t, T(7, 0, 1)); await tickAt(env, t, T(7, 5, 1));
    check("a refusal is a known failure on every alert", t.sent.webhook === 1 && (await rows(db)).every((r) => r.status === "failed" && /http_500/.test(r.error_message)), await rows(db));
  }
  {
    const { db, env } = await held();
    let busy = true, sent = 0;
    const t = { fetch: async () => { if (busy) return new Response("busy", { status: 503 }); sent++; return new Response("ok"); } };
    await tickAt(env, t, T(7, 0, 1));
    check("an endpoint that is busy: the held alerts wait", (await rows(db)).every((r) => r.status === "deferred"), await rows(db));
    busy = false; await tickAt(env, t, T(7, 5, 1)); await tickAt(env, t, T(7, 20, 1)); await tickAt(env, t, T(7, 40, 1));
    check("…and arrive once, a quarter of an hour later", sent === 1 && (await rows(db)).every((r) => r.status === "sent"), [sent, await rows(db)]);
  }
  for (const [name, tier, status, now] of [["the plan ended", "plus", "canceled", "deferred"], ["the plan has no webhooks any more", "pro", "active", "suppressed"]]) {
    const { db, env } = await held(), t = transports();
    await db.prepare("UPDATE subscriptions SET tier = ?, status = ?").bind(tier, status).run();
    await tickAt(env, t, T(7, 0, 1));
    check(`held, then ${name}: not sent`, t.sent.webhook === 0 && (await rows(db)).every((r) => r.status === now), await rows(db));
  }
  for (const [name, sql, want] of [
    ["the channel is no longer verified", "UPDATE alert_channels SET is_verified = 0", "recipient_removed"],
    ["the channel was deleted", "DELETE FROM alert_channels", "recipient_removed"],
    ["the rule stopped using it", "UPDATE alert_rules SET channels_json = '[\"email\"]'", "recipient_removed"],
  ]) {
    const { db, env } = await held(); db.db.exec("PRAGMA foreign_keys = ON"); db.db.exec(sql);
    const t = transports(); await tickAt(env, t, T(7, 0, 1));
    check(`held, then ${name}: not sent, and recorded`, t.sent.webhook === 0 && (await rows(db)).every((r) => r.status === "suppressed" && r.reason === want), await rows(db));
  }
  {
    const { db, env } = await held(); db.db.exec("UPDATE users SET suspended_at = 1");
    const t = transports(); await tickAt(env, t, T(7, 0, 1));
    check("a suspended account receives no held alert", t.sent.webhook === 0 && (await rows(db)).every((r) => r.status === "deferred"));
    db.db.exec("UPDATE users SET suspended_at = NULL"); await tickAt(env, t, T(8, 0, 3));
    check("…and after two days it is too late to send it", t.sent.webhook === 0 && (await rows(db)).every((r) => r.reason === "expired"), await rows(db));
  }
  {
    const { db, env } = await held(), t = transports();
    await db.prepare("UPDATE alert_preferences SET prefs_json = ?").bind(JSON.stringify({ ...NIGHT, quiet_end: "09:00" })).run();
    await tickAt(env, t, T(7, 0, 1));
    check("quiet hours made longer meanwhile: the held alerts wait for the new end", t.sent.webhook === 0 && (await rows(db)).every((r) => r.status === "deferred" && r.until_at === T(9, 0, 1)), await rows(db));
    await tickAt(env, t, T(9, 0, 1));
    check("…and then go out once", t.sent.webhook === 1 && (await rows(db)).every((r) => r.status === "sent"));
    const w = await held(); await w.db.prepare("UPDATE alert_preferences SET prefs_json = ?").bind(JSON.stringify({ timezone: "UTC", quiet_start: "00:00", quiet_end: "23:59" })).run();
    for (const d of [1, 2, 3]) await tickAt(w.env, t, T(8, 0, d));
    check("…but not for ever: two days after the alert it is recorded as expired", t.sent.webhook === 1 && (await rows(w.db)).every((r) => r.reason === "expired"), await rows(w.db));
  }
  {
    const w = await quietWorld(NIGHT, { rules: ["r1"] }), t = transports();
    await tickAt(w.env, t, T(23)); w.db.db.exec("UPDATE alert_deliveries SET payload_json = 'not json' WHERE channel_id = 'ch_telegram'");
    await tickAt(w.env, t, T(7, 0, 1));
    check("one channel with a damaged row does not hold up the others", t.sent.webhook === 1 && t.sent.telegram === 0 && (await rows(w.db)).map((r) => r.status).sort().join() === "deferred,sent", await rows(w.db));
  }
  {
    const { heldMessage } = await import("../worker/lib/held-alerts.js");
    const many = Array.from({ length: 80 }, (_, i) => ({ rule_id: "r", kind: "score_change", wallet_address: WALLET, reason: "x", snapshot: { note: "<b>&", i }, fired_at: T(23) }));
    const m = heldMessage(many);
    check("80 held alerts: 50 listed, the rest counted, and within Telegram's limit", m.webhook.alerts.length === 50 && m.webhook.omitted === 30 && /30 more are listed/.test(m.text) && m.telegram.length <= 4096 && /more are listed/.test(m.telegram) && !/<b>&"/.test(m.html), { tg: m.telegram.length });
  }
  {
    const w = await quietWorld(NIGHT, { rules: Array.from({ length: 30 }, (_, i) => "r" + i), channels: ["webhook"] });
    const t = transports(); let over = 0;
    const budgeted = async (ms) => { globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [ms])); } static now() { return ms; } }; const f = globalThis.fetch; globalThis.fetch = t.fetch; try { const o = await scanAlertRules(w.env, { waitUntil() {} }, { d1Budget: 40 }); if (o.d1_calls > 40) over++; } finally { globalThis.fetch = f; globalThis.Date = RealDate; } };
    for (let i = 0; i < 12; i++) await budgeted(T(23, 5 * i % 60, 0));
    await budgeted(T(7, 0, 1)); await budgeted(T(7, 5, 1));
    check("a D1 budget is kept, and 30 held alerts still arrive as one message", over === 0 && t.sent.webhook === 1 && (await rows(w.db)).filter((r) => r.status === "sent").length === 30, { over, sent: t.sent, n: (await rows(w.db)).length });
  }
}
// 27. The scan itself must not lose an alert. A simulated chain: `chain.hf`
// gives each wallet's Aave health factor per chain, `chain.logs` its approvals.
const hex = (n) => BigInt(n).toString(16).padStart(64, "0");
const NODES = Object.fromEntries([1, 10, 42161, 8453, 137].map((id) => [`RPC_URL_${id}`, `https://node-${id}.invalid/`]));
function onChain(t, chain) {
  const at = (u) => (/node-42161\./.test(u) ? "arbitrum" : /node-1\./.test(u) ? "ethereum" : "other");
  chain.reads = [];
  return { sent: t.sent, fetch: async (url, init) => {
    const u = String(url);
    if (u.startsWith(HOOK)) { chain.bodies?.push(JSON.parse(init.body)); return t.fetch(url, init); }
    if (/action=eth_blockNumber/.test(u)) return Response.json({ jsonrpc: "2.0", id: 1, result: "0x" + (chain.tip || 1000).toString(16) });
    if (/action=getLogs/.test(u)) {
      const q = new URL(u).searchParams, n = (k) => Number(q.get(k));
      return Response.json({ status: "1", result: q.get("chainid") === "1" ? (chain.logs || []).filter((l) => Number(l.blockNumber) >= n("fromBlock") && Number(l.blockNumber) <= n("toBlock")) : [] });
    }
    let b = {}; try { b = JSON.parse(init.body); } catch { throw new Error("down"); }
    const answer = (result) => Response.json({ jsonrpc: "2.0", id: 1, status: "1", result });
    if (chain.down?.includes(at(u))) throw new Error("down");
    if (b.method !== "eth_call") throw new Error("down");
    const data = b.params[0].data;
    if (chain.cometDown && !data.startsWith("0xbf92857c")) throw new Error("down");
    const wallet = "0x" + data.slice(-40), hf = chain.hf?.[at(u)];
    const v = typeof hf === "function" ? hf(wallet) : hf;
    if (!data.startsWith("0xbf92857c") || v == null) return answer("0x" + "0".repeat(512));
    chain.reads.push(`${at(u)}:${wallet}`);
    return answer("0x" + hex(1000) + hex(500) + hex(0) + hex(0) + hex(0) + hex(BigInt(Math.round(v * 1000)) * 10n ** 15n));
  } };
}
const setRules = (db, kind, params) => db.prepare("UPDATE alert_rules SET kind = ?, params_json = ?, last_value = NULL").bind(kind, JSON.stringify(params)).run();
const last = (db, id = "r1") => db.prepare("SELECT last_value FROM alert_rules WHERE id = ?").bind(id).first().then((r) => JSON.parse(r.last_value));
const live = async (opts) => {
  const w = await world({ channels: ["webhook"], ...opts });
  Object.assign(w.env, { ...NODES, ETHERSCAN_API_KEY: "k", ALERT_LIVE_BUDGET: "1000" });
  await w.db.prepare("DELETE FROM health_scores").run();
  return w;
};
const grant = (block, { spender = "22", amount = "f".repeat(64) } = {}) => ({ address: "0x" + "11".repeat(20), data: "0x" + amount, blockNumber: "0x" + block.toString(16),
  topics: ["0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925", "0x" + WALLET.slice(2).padStart(64, "0"), "0x" + spender.repeat(20).padStart(64, "0")] });

{
  const { db, env } = await live();
  await setRules(db, "liquidation_risk", { threshold: 1.1 });
  const chain = { hf: { ethereum: 3, arbitrum: 1.02 }, down: ["arbitrum"] }, t = onChain(transports(), chain);
  await tick(env, t);
  check("one chain down: nothing is sent, and the healthy figure is not taken as the whole", t.sent.webhook === 0 && (await last(db)) === null, await last(db));
  chain.down = [];
  await tick(env, t);
  check("one chain down: once it answers, the risk there is sent on the next tick", t.sent.webhook === 1, [t.sent, chain.reads]);
}
{
  const { db, env } = await live();
  await setRules(db, "liquidation_risk", { threshold: 1.1 });
  const t = onChain(transports(), { hf: { ethereum: 1.02 }, down: ["arbitrum"] });
  await tick(env, t);
  check("one chain down: a figure already past the limit is still sent", t.sent.webhook === 1, t.sent);
}
{
  const { db, env } = await live();
  await setRules(db, "liquidation_risk", { threshold: 1.1 });
  await tick(env, onChain(transports(), { cometDown: true }));
  check("Compound unreadable: not remembered as 'no positions'", (await env.DEFI_CACHE.get("hfpos:v1:" + WALLET.toLowerCase())) == null);
}
{
  // 12 wallets, each needing one live read; the tick can pay for 5.
  const ids = Array.from({ length: 12 }, (_, i) => "r" + String(i).padStart(2, "0"));
  const { db, env } = await live({ rules: ids });
  await setRules(db, "liquidation_risk", { threshold: 1.1 });
  const w = (i) => "0x" + String(i + 1).padStart(40, "0");
  for (const [i, id] of ids.entries()) {
    await db.prepare("UPDATE alert_rules SET wallet_address = ? WHERE id = ?").bind(w(i), id).run();
    await env.DEFI_CACHE.put("hfpos:v1:" + w(i), JSON.stringify({ positions: [{ chain: "ethereum", protocol: "aave-v3" }] }));
  }
  env.ALERT_LIVE_BUDGET = "5";
  const chain = { hf: { ethereum: 1.02 } }, t = onChain(transports(), chain);
  const first = await tick(env, t);
  check("read allowance: the tick reports the rules it could not read", first.live_read_refused === 7 && first.waiting.not_evaluated_this_tick === 7, first);
  await tick(env, t); await tick(env, t);
  check("read allowance: every wallet is read and alerted within three ticks", new Set(chain.reads).size === 12 && t.sent.webhook === 12, [t.sent, new Set(chain.reads).size]);
}
{
  // The first wallet has never been looked up and needs more than a whole tick's allowance.
  const { db, env } = await live({ rules: ["r1", "r2"] });
  await setRules(db, "liquidation_risk", { threshold: 1.1 });
  const other = "0x" + "9".repeat(40);
  await db.prepare("UPDATE alert_rules SET wallet_address = ? WHERE id = 'r2'").bind(other).run();
  await env.DEFI_CACHE.put("hfpos:v1:" + other, JSON.stringify({ positions: [{ chain: "ethereum", protocol: "compound-v3" }, { chain: "ethereum", protocol: "aave-v3" }] }));
  env.ALERT_LIVE_BUDGET = "5";
  const t = onChain(transports(), { hf: { ethereum: 1.02 } });
  await tick(env, t); await tick(env, t);
  check("read allowance: a wallet that needs too much does not hold up the next one", t.sent.webhook === 1, t.sent);
}
{
  const { db, env } = await live();
  await setRules(db, "health_factor", { threshold: 1.5, direction: "below" });
  const chain = { hf: { ethereum: 1.4 } }, t = onChain(transports(), chain);
  await tick(env, t); chain.hf.ethereum = 1.8; await tick(env, t); chain.hf.ethereum = 1.2; await tick(env, t);
  check("crossed again inside the cooldown: not sent yet", t.sent.webhook === 1, t.sent);
  await db.prepare("UPDATE alert_rules SET last_fired_at = last_fired_at - 7200000").run();
  await tick(env, t); await tick(env, t);
  check("crossed again inside the cooldown: sent once when it ends", t.sent.webhook === 2, [t.sent, await last(db)]);
}
{
  const { db, env } = await world({ channels: ["webhook", "telegram"] });
  await setRules(db, "health_factor", { threshold: 1.5, direction: "below" });
  Object.assign(env, { ...NODES, ALERT_LIVE_BUDGET: "1000" });
  const chain = { hf: { ethereum: 1.4 } }, base = transports(), oc = onChain(base, chain);
  const t = { sent: base.sent, fetch: (u, i) => (/telegram/.test(String(u)) ? base.fetch(u, i) : oc.fetch(u, i)) };
  db.db.exec("CREATE TRIGGER no_tg BEFORE INSERT ON alert_deliveries WHEN NEW.channel_id = 'ch_telegram' BEGIN SELECT RAISE(ABORT, 'd1'); END");
  await tick(env, t); await tick(env, t);
  check("half-claimed event: the claimed channel is not sent again", base.sent.webhook === 1 && base.sent.telegram === 0, base.sent);
  db.db.exec("DROP TRIGGER no_tg");
  chain.hf.ethereum = 1.8; await tick(env, t); chain.hf.ethereum = 1.1; await tick(env, t);
  check("half-claimed event, then recovery: the next event reaches both channels", base.sent.webhook === 2 && base.sent.telegram === 1, base.sent);
}
{
  // 101 rules: the two approval rules on one wallet fall on different pages.
  const ids = Array.from({ length: 101 }, (_, i) => "r" + String(i).padStart(3, "0"));
  const { db, env } = await live({ rules: ids });
  await db.prepare("UPDATE alert_rules SET kind = 'approval_change', params_json = '{}', last_value = NULL WHERE id IN ('r000', 'r100')").run();
  const chain = { tip: 1000, logs: [] }, t = onChain(transports(), chain);
  await tick(env, t);
  chain.tip = 1010; chain.logs = [grant(1008)];
  await tick(env, t); await tick(env, t);
  check("approval: two rules on different pages both report it, once each", t.sent.webhook === 2, t.sent);
}
{
  const { db, env } = await live();
  await setRules(db, "approval_change", {});
  const chain = { tip: 1000, logs: [], bodies: [] }, t = onChain(transports(), chain);
  await tick(env, t);
  chain.tip = 1010; chain.logs = [grant(1008, { amount: "1".padStart(64, "0") })]; await tick(env, t);
  chain.tip = 1020; chain.logs.push(grant(1015)); await tick(env, t);
  chain.tip = 1030; await tick(env, t);
  check("approval inside the cooldown: not sent yet", t.sent.webhook === 1, t.sent);
  await db.prepare("UPDATE alert_rules SET last_fired_at = last_fired_at - 7200000").run();
  await tick(env, t); await tick(env, t);
  check("approval inside the cooldown: the unlimited one, to the same spender, is sent when it ends", t.sent.webhook === 2 && JSON.stringify(chain.bodies.at(-1)).includes('"unlimited":true'), [t.sent, chain.bodies.at(-1)]);
}
check("an email that never left (no sign-in token) is a known failure", knownRejection({ ok: false, error: "gmail_token_failed: 503" }));

// 21. An approval is not lost when the stored score cannot be read, nor when one
//     answer of the explorer does not hold all events.
{
  // Two rules on one wallet, on two pages; the score cannot be read for the second page.
  const ids = Array.from({ length: 101 }, (_, i) => "r" + String(i).padStart(3, "0"));
  const { db, env } = await live({ rules: ids });
  await db.prepare("UPDATE alert_rules SET kind = 'approval_change', params_json = '{}', last_value = NULL WHERE id IN ('r000', 'r100')").run();
  const chain = { tip: 1000, logs: [] }, t = onChain(transports(), chain);
  await tick(env, t);
  chain.tip = 1010; chain.logs = [grant(1008)];
  let reads = 0;
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => { if (/FROM health_scores/.test(sql) && ++reads === 2) throw new Error("synthetic D1 failure"); return prepare(sql); };
  await tick(env, t); await tick(env, t);
  check("approval: a failed read of the score does not take it from a rule on a later page", reads >= 2 && t.sent.webhook === 2, [t.sent, reads]);
}
{
  const { db, env } = await live();
  await setRules(db, "approval_change", {});
  const chain = { tip: 1000, logs: [], bodies: [] }, t = onChain(transports(), chain);
  await tick(env, t);
  // 1,000 events that others wrote come before the member's own approval.
  const spender = (i) => i.toString(16).padStart(2, "0");
  chain.tip = 1100;
  chain.logs = [...Array.from({ length: 1000 }, (_, i) => ({ ...grant(1001 + Math.floor(i / 50), { spender: spender(i % 100) }) })), grant(1050, { spender: "ee" })];
  const page = { sent: t.sent, fetch: async (url, init) => {
    const res = await t.fetch(url, init);
    if (!/action=getLogs/.test(String(url))) return res;
    const body = await res.json();
    return Response.json({ ...body, result: body.result.slice(0, 1000) }); // the explorer's limit for one answer
  } };
  await tick(env, page);
  for (let i = 0; i < 2; i++) { await db.prepare("UPDATE alert_rules SET last_fired_at = last_fired_at - 7200000").run(); await tick(env, page); }
  check("approval: one behind a full answer of the explorer is read by the next run", JSON.stringify(chain.bodies).includes("0x" + "ee".repeat(20)), [t.sent, await last(db)]);
}

// 22. A refusal that may pass does not end the alert when nobody has it
for (const [what, busy] of [["no access to the mail provider", "token"], ["too many requests", "send"]]) {
  const { db, env } = await world({ channels: ["telegram"] });
  Object.assign(env, MAIL_SETTINGS);
  await db.prepare("UPDATE alert_channels SET kind = 'email', destination = 'reader@example.test'").run();
  await db.prepare("UPDATE alert_rules SET channels_json = '[\"email\"]'").run();
  let down = true, mails = 0;
  const t = { fetch: async (url) => {
    if (String(url).includes("oauth2")) return down && busy === "token" ? new Response("busy", { status: 503 }) : Response.json({ access_token: "t", expires_in: 3600 });
    if (down) return new Response("rate", { status: 429 });
    mails++; return Response.json({ id: "x" });
  } };
  const first = await tick(env, t);
  check(`${what}: the rule stays due, and the try is in the log`, first.deferred === 1 && (await rule(db)).last_fired_at === null && (await deliveries(db)).map((r) => r.status).join() === "failed", first);
  down = false; await tick(env, t); await tick(env, t);
  check(`${what}: the next run sends it, once`, mails === 1 && (await deliveries(db)).map((r) => r.status).sort().join() === "failed,sent", mails);
}
{
  const { db, env } = await world({ channels: ["webhook"] });
  let asked = 0;
  const t = { fetch: async () => { asked++; return new Response("busy", { status: 503 }); } };
  for (let i = 0; i < 15; i++) await tick(env, t);
  check("busy for more than an hour: it is given up, and the cooldown starts", asked === 12 && (await rule(db)).last_fired_at != null && (await deliveries(db)).length === 12, asked);
}
{
  const { db, env } = await world();
  let telegrams = 0;
  await tick(env, { fetch: async (url) => (String(url).includes("telegram") ? (telegrams++, answer()) : new Response("busy", { status: 503 })) });
  check("busy, but another channel has it: the cooldown starts", telegrams === 1 && (await rule(db)).last_fired_at != null);
}
for (const status of [502, 504, 524]) {
  const { db, env } = await world({ channels: ["webhook"] });
  await tick(env, { fetch: async () => new Response("timeout", { status }) });
  const [row] = (await db.prepare("SELECT status, reason FROM alert_deliveries").all()).results;
  check(`HTTP ${status} from a gateway: the endpoint may have it, so the outcome is unknown`, row.status === "sending" && row.reason === REASON.OUTCOME_UNKNOWN, row);
}

// 23. Whether an alert may still be sent is asked again with every claim
for (const [what, sql] of [
  ["account suspended", "UPDATE users SET suspended_at = 1"], ["plan ended", "UPDATE subscriptions SET status = 'canceled'"],
  ["channels no longer confirmed", "UPDATE alert_channels SET is_verified = 0"], ["channels removed", "DELETE FROM alert_channels"],
]) {
  const { db, env } = await world({ channels: ["telegram"] });
  for (let i = 0; i < 9; i++) await db.prepare("INSERT INTO alert_channels (id, user_id, kind, destination, is_verified, created_at) VALUES (?, 'u1', 'telegram', ?, 1, 1)").bind("t" + i, String(100 + i)).run();
  let after = 0, changed = false;
  await tick(env, { fetch: async () => {
    if (changed) after++;
    else { await db.prepare(sql).run(); changed = true; }
    await new Promise((r) => setTimeout(r, 20));
    return answer();
  } });
  // Up to four others hold their claim, and are on their way, when it changes.
  check(`${what} while a rule is being sent: no claim is made after that`, changed && after <= 4, after);
}
for (const [what, sql, again] of [
  ["rule switched off", "UPDATE alert_rules SET is_active = 0 WHERE id = 'r2'", "UPDATE alert_rules SET is_active = 1"],
  ["plan ended", "UPDATE subscriptions SET status = 'canceled'", "UPDATE subscriptions SET status = 'active'"],
  ["account suspended", "UPDATE users SET suspended_at = 1", "UPDATE users SET suspended_at = NULL"],
  ["another kind of channel chosen", "UPDATE alert_rules SET channels_json = '[\"webhook\"]' WHERE id = 'r2'", "UPDATE alert_rules SET channels_json = '[\"telegram\"]'"],
]) {
  const { db, env } = await world({ rules: ["r1", "r2"], channels: ["telegram"] });
  let sends = 0;
  const t = { fetch: async () => { if (++sends === 1) await db.prepare(sql).run(); return answer(); } };
  await tick(env, t);
  const rows = await deliveries(db);
  check(`${what} before the turn of the rule: nothing is sent or recorded, and it stays due`, sends === 1 && rows.length === 1 && (await rule(db, "r2")).last_fired_at === null, [sends, rows]);
  await db.prepare(again).run(); await tick(env, t);
  check(`${what}, then back: it is sent once`, sends === 2, sends);
}

// 24. The share of a run belongs to an account and a host
{
  const { db, env } = await world({ rules: ["r1", "r2", "r3"], channels: ["webhook"] });
  for (let i = 0; i < 4; i++) await db.prepare("INSERT INTO alert_channels (id, user_id, kind, destination, secret, is_verified, created_at) VALUES (?, 'u1', 'webhook', ?, 's', 1, 1)").bind("w" + i, HOOK + "?" + i).run();
  await db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u2', ?, 1, 1)").bind("0x" + "2".repeat(40)).run();
  await db.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('u2', 'plus', 'active', 1, 1)").run();
  await db.prepare("INSERT INTO alert_channels (id, user_id, kind, destination, secret, is_verified, created_at) VALUES ('other', 'u2', 'webhook', ?, 's', 1, 1)").bind(HOOK + "/u2").run();
  await db.prepare("UPDATE alert_rules SET user_id = 'u2' WHERE id = 'r3'").run();
  let asked = 0, other = 0;
  const t = { fetch: async (url) => { if (String(url).endsWith("/u2")) { other++; return answer(); } asked++; return timeout(); } };
  await tick(env, t);
  check("no answer: other addresses on that host are not asked by the next rule", asked === 5, asked);
  check("no answer: another account's endpoint on the same host still gets its alert", other === 1, other);
}

// 25. What the owner reads of a failed connection has no address in it
{
  const { db, env } = await world({ channels: ["telegram"] });
  await tick(env, { fetch: async (url) => { throw new TypeError("Invalid URL: " + url); } });
  const [row] = await deliveries(db);
  check("connection error: the stored text names no address and no key", /^outcome_unknown:/.test(row.error_message) && !/synthetic-bot-token|https?:/.test(row.error_message), row);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
