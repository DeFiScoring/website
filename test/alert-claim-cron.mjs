// #757: the scheduled alert scanner sends nothing without a durable claim.
//
// Drives the real entry point (scanAlertRules in worker/handlers/cron.js)
// over the D1 shim with every migration applied. Transports are stubbed at
// fetch: no message leaves the harness. Synthetic users, wallets and
// destinations only.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import { scanAlertRules, claimKey, knownRejection, d1Meter } from "../worker/handlers/cron.js";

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
async function world({ rules = ["r1"], channels = ["webhook", "telegram"] } = {}) {
  const db = new D1(path.join(root, "migrations"));
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), TELEGRAM_BOT_TOKEN: "synthetic-bot-token" };
  await db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES (?, ?, ?, ?)").bind("u1", WALLET, NOW, NOW).run();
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

// 10. the claim key is deterministic per (rule, channel, cooldown anchor)
{
  const a = claimKey({ id: "r1", last_fired_at: null }, { id: "c" });
  check("claim key: same rule, channel and anchor give the same key", a === claimKey({ id: "r1", last_fired_at: 0 }, { id: "c" }));
  check("claim key: a new cooldown anchor or another channel gives a new key",
    a !== claimKey({ id: "r1", last_fired_at: 5 }, { id: "c" }) && a !== claimKey({ id: "r1", last_fired_at: null }, { id: "d" }));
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
    a = await scanAlertRules(env, { waitUntil() {} }, { d1Budget: 14 });
    b = await scanAlertRules(env, { waitUntil() {} }, {});
  } finally { globalThis.fetch = real; }
  const total = t.sent.webhook + t.sent.telegram;
  check("budget edge: the first tick stays within budget and defers the channel it cannot afford",
    a.d1_calls <= 14 && a.deferred === 1 && total >= 1, { a, sent: t.sent });
  check("budget edge: the next tick finishes the deferred channel; three channels, three sends, no repeat",
    total === 3 && (await deliveries(db)).filter((r) => r.status === "sent").length === 3 && b.deferred === 0, { b, sent: t.sent });
}

// 14. The scan itself must not lose an alert. A simulated chain: `chain.hf`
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

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (failed) process.exit(1);
