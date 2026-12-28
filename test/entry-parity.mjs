/* Byte parity of the routes moved out of worker/index.js (#532).
 *
 * Drives the real Worker entry for every route whose handler was defined in the
 * entry file: watchlist, votes, issue reports, telemetry, wallet profile,
 * on-chain summary, protocol score, exposure, contract review, health score,
 * chatbot, and account export and deletion. For each request it compares the
 * status, the headers, the body bytes, the outgoing calls and model prompts,
 * the cache entries with their lifetimes, and the table rows left behind with
 * test/fixtures/entry-parity.json.
 *
 * The fixture was recorded with the handlers still in the entry file. Record it
 * again only for an intended change to one of these routes, or to the scoring
 * model behind them, and read the diff:
 *   node test/entry-parity.mjs --record
 *
 * The site-wide security headers are left out: the entry file adds them to every
 * response, and test/ covers them elsewhere.
 *
 * Synthetic data. The clock and the event ids are fixed; nothing reaches the
 * network.
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { SECURITY_HEADERS } from "../worker/lib/edge-headers.js";
import { buildSessionCookie, signSessionToken } from "../worker/lib/auth.js";

const FIXTURE = new URL("./fixtures/entry-parity.json", import.meta.url);
const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const ORIGIN = "https://defiscoring.com";
const W1 = "0x" + "a1".repeat(20), W2 = "0x" + "B2".repeat(20);
const HASH = createHash("sha256").update("synthetic wallet").digest("hex");
const ADMIN = "synthetic-admin-token";

const RealDate = globalThis.Date, realFetch = globalThis.fetch, realUuid = crypto.randomUUID, realWarn = console.warn, realError = console.error;
globalThis.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [NOW])); }
  static now() { return NOW; }
};
let ids = 0;
crypto.randomUUID = () => "00000000-0000-4000-8000-" + String(++ids).padStart(12, "0");
console.warn = console.error = () => {};
let github = { status: 201, body: { number: 7, html_url: "https://github.com/example-owner/example-repo/issues/7" } };
let sent = [];
let upstream = null; // (URL) => { status, body } for the scoring routes
globalThis.fetch = async (url, init = {}) => {
  sent.push({ url: String(url), method: init.method, headers: init.headers, body: init.body });
  const a = upstream ? upstream(new URL(String(url))) : github;
  if (a instanceof Error) throw a;
  return new Response(typeof a.body === "string" ? a.body : JSON.stringify(a.body), { status: a.status || 200 });
};

const db = new D1(new URL("../migrations", import.meta.url).pathname);
const brokenDb = { prepare() { throw new Error("synthetic D1 failure"); }, batch() { throw new Error("synthetic D1 failure"); } };
const base = { HEALTH_DB: db, ALLOWED_ORIGINS: ORIGIN, GITHUB_TOKEN: "synthetic", GITHUB_REPO_OWNER: "example-owner", GITHUB_REPO_NAME: "example-repo", INTEL_SALT: "synthetic-salt", ADMIN_TOKEN: ADMIN };
const sha = (v) => createHash("sha256").update(v).digest("hex").slice(0, 16);
// The scan's own scope report comes from the scoring engine and has its own
// suite (test/risk-scan-scope.mjs), so a change to it is not a route change.
const unscoped = (text) => {
  if (!text.includes('"scan_scope":')) return text;
  const o = JSON.parse(text);
  o.scan_scope = "see test/risk-scan-scope.mjs";
  return JSON.stringify(o);
};
// Cache entries by key, without the rate-limit counters: value digest and lifetime.
const cacheOf = (kv) => [...kv.m].filter(([k]) => !k.startsWith("rl:")).map(([k, v]) => [k, sha(unscoped(v)), kv.exp.has(k) ? (kv.exp.get(k) - NOW) / 1000 : null]);
const TABLES = { chatbot_leads: "email", health_scores: "wallet, computed_at", users: "id", watchlists: "wallet, item", community_votes: "wallet, protocol_slug", intel_events: "id", intel_daily_aggregates: "date, chain" };

const SITE_WIDE = new Set(Object.keys(SECURITY_HEADERS).map((k) => k.toLowerCase()));

const out = [];
async function hit(name, method, path, { body, env = {}, headers = {}, rows } = {}) {
  sent = [];
  const init = { method, headers: { origin: ORIGIN, ...headers } };
  if (body !== undefined) { init.body = typeof body === "string" ? body : JSON.stringify(body); init.headers["content-type"] = "application/json"; }
  // A fresh limiter store per request, so no case depends on the one before it.
  const full = { ...base, DEFI_CACHE: new KV(), ...env }, prompts = [];
  if (full.reply !== undefined) full.AI = { async run(model, input) { prompts.push(sha(JSON.stringify([model, input]))); if (full.reply instanceof Error) throw full.reply; return full.reply; } };
  const res = await worker.fetch(new Request(ORIGIN + path, init), full, { waitUntil() {} });
  const rec = { name, request: `${method} ${path}`, status: res.status, headers: Object.fromEntries([...res.headers].filter(([k]) => !SITE_WIDE.has(k)).sort()), body: unscoped(await res.text()) };
  if (sent.length) rec.sent = sent;
  // The contracts that a scan asks are public ones (worker/lib/defi-protocols.js), not wallets.
  if (sent.some((r) => /[?&]to=0x/.test(r.url))) rec.contracts = "identity-hygiene: public-contract";
  if (prompts.length) rec.prompts = prompts;
  for (const b of ["DEFI_CACHE", "PROFILE_CACHE"]) if (full[b] && cacheOf(full[b]).length) rec[b] = cacheOf(full[b]);
  if (rows) rec.rows = (await db.prepare(`SELECT * FROM ${rows} ORDER BY ${TABLES[rows]}`).all()).results;
  out.push(rec);
}

try {
  // Watchlist
  const wl = "/api/watchlist/", item = { item: "aave-v3", kind: "protocol", label: "Aave", alert_threshold: 60 };
  await hit("watchlist: empty list", "GET", wl + W1);
  await hit("watchlist: replace, with clipped and defaulted fields", "PUT", wl + W2 + "/", { body: { items: [item, { item: "0xtoken", kind: "token", label: "L".repeat(130), added_at: 5 }] }, rows: "watchlists" });
  await hit("watchlist: read back, newest first", "GET", wl + W2);
  await hit("watchlist: bad address", "GET", wl + "nope");
  await hit("watchlist: bad address on write", "PUT", wl + "nope", { body: { items: [] } });
  await hit("watchlist: bad address on delete", "DELETE", wl + "nope");
  await hit("watchlist: not JSON", "PUT", wl + W1, { body: "{" });
  await hit("watchlist: no items array", "PUT", wl + W1, { body: {} });
  await hit("watchlist: more than 100 items", "PUT", wl + W1, { body: { items: Array(101).fill(item) } });
  await hit("watchlist: item without a name", "PUT", wl + W1, { body: { items: [{ kind: "token" }] } });
  await hit("watchlist: unknown kind", "PUT", wl + W1, { body: { items: [{ item: "x", kind: "nft" }] } });
  await hit("watchlist: delete", "DELETE", wl + W2, { rows: "watchlists" });
  await hit("watchlist: other method falls through", "POST", wl + W1, { body: {} });
  for (const m of ["GET", "PUT", "DELETE"]) {
    const o = m === "PUT" ? { body: { items: [] } } : {};
    await hit(`watchlist: ${m} without a database`, m, wl + W1, { ...o, env: { HEALTH_DB: undefined } });
    await hit(`watchlist: ${m} database failure`, m, wl + W1, { ...o, env: { HEALTH_DB: brokenDb } });
  }

  // Votes
  const v = "/api/votes/aave-v3";
  await hit("votes: none yet", "GET", v);
  await hit("votes: up, with a trimmed comment", "POST", v, { body: { wallet: W1, vote: 1, comment: "  " + "c".repeat(300) }, rows: "community_votes" });
  await hit("votes: down from a second wallet", "POST", v, { body: { wallet: W2, vote: -1 } });
  await hit("votes: change of mind updates the row", "POST", v, { body: { wallet: W2, vote: "1" }, rows: "community_votes" });
  await hit("votes: with my vote", "GET", v + "/?wallet=" + W1);
  await hit("votes: an invalid wallet is ignored on read", "GET", v + "?wallet=nope");
  const seed = db.prepare("INSERT INTO community_votes (wallet, protocol_slug, vote, comment, created_at, updated_at) VALUES (?, 'quorum', ?, NULL, 1, 1)");
  for (let i = 0; i < 25; i++) await seed.bind("0x" + String(i).padStart(40, "0"), i < 18 ? 1 : -1).run();
  await hit("votes: 25 votes at 72% are verified", "GET", "/api/votes/quorum");
  await hit("votes: retract", "DELETE", v + "?wallet=" + W1);
  for (const [m, o] of [["GET", {}], ["POST", { body: { wallet: W1, vote: 1 } }], ["DELETE", {}]]) {
    await hit(`votes: ${m} bad slug`, m, "/api/votes/Bad_Slug", o);
    await hit(`votes: ${m} without a database`, m, v + "?wallet=" + W1, { ...o, env: { HEALTH_DB: undefined } });
    await hit(`votes: ${m} database failure`, m, v + "?wallet=" + W1, { ...o, env: { HEALTH_DB: brokenDb } });
  }
  await hit("votes: not JSON", "POST", v, { body: "{" });
  await hit("votes: no wallet", "POST", v, { body: { vote: 1 } });
  await hit("votes: vote out of range", "POST", v, { body: { wallet: W1, vote: 2 } });
  await hit("votes: retract without a wallet", "DELETE", v);
  await hit("votes: other method falls through", "PUT", v, { body: {} });

  // Issue reports
  const ri = "/api/report-issue", report = { title: "Bug", body: "ping @octocat", labels: ["bug", "P1"], page: ORIGIN + "/dashboard/?q=1" };
  await hit("report: created", "POST", ri, { body: report, headers: { "user-agent": "Synthetic/1.0" } });
  await hit("report: empty title", "POST", ri, { body: { body: "x" } });
  await hit("report: not JSON", "POST", ri, { body: "{" });
  await hit("report: token not configured", "POST", ri, { body: report, env: { GITHUB_TOKEN: undefined } });
  await hit("report: repository not configured", "POST", ri, { body: report, env: { GITHUB_REPO_NAME: undefined } });
  github = { status: 403, body: { message: "upstream detail" } };
  await hit("report: GitHub refuses", "POST", ri, { body: report });

  // Telemetry
  const ev = "/api/intel/event", event = { eventType: "score_render", hashedWallet: HASH, deFiScore: 700.4, riskProfile: "Moderate", chain: "Base", metadata: { unlimitedApprovals: 3 } };
  const auth = { authorization: "Bearer " + ADMIN };
  await hit("telemetry: event stored under the keyed hash", "POST", ev, { body: event, rows: "intel_events" });
  await hit("telemetry: same wallet again, out-of-range score and unknown profile dropped", "POST", ev, { body: { ...event, deFiScore: 9000, riskProfile: "Reckless", metadata: [1] }, rows: "intel_events" });
  await hit("telemetry: second chain, oversized metadata dropped", "POST", ev, { body: { eventType: "approvals_scan", hashedWallet: HASH.toUpperCase(), riskProfile: "Aggressive", metadata: { x: "y".repeat(2100) } }, rows: "intel_daily_aggregates" });
  await hit("telemetry: a profile the site offers now keeps its name", "POST", ev, { body: { ...event, eventType: "profiler_run", deFiScore: undefined, riskProfile: "Balanced" }, rows: "intel_events" });
  await hit("telemetry: and so does the fourth one", "POST", ev, { body: { ...event, eventType: "profiler_run", deFiScore: undefined, riskProfile: "Degen" }, rows: "intel_events" });
  await hit("telemetry: unknown event", "POST", ev, { body: { ...event, eventType: "click" } });
  await hit("telemetry: not a hash", "POST", ev, { body: { ...event, hashedWallet: "abc" } });
  await hit("telemetry: not JSON", "POST", ev, { body: "{" });
  await hit("telemetry: no salt", "POST", ev, { body: event, env: { INTEL_SALT: undefined } });
  await hit("telemetry: no database", "POST", ev, { body: event, env: { HEALTH_DB: undefined } });
  await hit("telemetry: database failure", "POST", ev, { body: event, env: { HEALTH_DB: brokenDb } });
  for (const p of ["/api/intel/summary", "/api/intel/export"]) {
    await hit(`${p}: with the token`, "GET", p, { headers: auth });
    await hit(`${p}: one day`, "GET", p + "?days=1", { headers: auth });
    await hit(`${p}: window clamped`, "GET", p + "?days=9999", { headers: auth });
    await hit(`${p}: no token`, "GET", p);
    await hit(`${p}: wrong token, same length`, "GET", p, { headers: { authorization: "Bearer " + "x".repeat(ADMIN.length) } });
    await hit(`${p}: wrong length`, "GET", p, { headers: { authorization: "Bearer x" } });
    await hit(`${p}: token not configured`, "GET", p, { headers: auth, env: { ADMIN_TOKEN: undefined } });
    await hit(`${p}: no database`, "GET", p, { headers: auth, env: { HEALTH_DB: undefined } });
    await hit(`${p}: other method`, "POST", p, { headers: auth, body: {} });
  }

  // ---- scoring, model and account routes ----
  const scan = { ETHERSCAN_API_KEY: "synthetic", PROTOCOL_CATALOG_URL: "https://catalog.example/protocols.json" };
  const C1 = "0x" + "c1".repeat(20), IMPL = "0x" + "c2".repeat(20), DAY = 86400, secs = NOW / 1000;
  const protocol = { name: "Synthetic Lend", category: "Lending", url: "https://lend.example", address: "ethereum:" + C1, audits: "2", mcap: 4e8,
    tvl: Array.from({ length: 9 }, (_, i) => ({ date: secs - (8 - i) * DAY, totalLiquidityUSD: 1e9 + i * 1e6 })), currentChainTvls: { Ethereum: 1e9 } };
  const source = "pragma solidity ^0.8.0;\ncontract Vault {\n  function setFee(uint f) external onlyOwner { fee = f; }\n  function pause() external { paused = true; }\n}\n";
  const verified = { SourceCode: source, ContractName: "Vault", CompilerVersion: "v0.8.20", OptimizationUsed: "1", Proxy: "0", Implementation: "", LicenseType: "MIT" };
  let world = {};
  const ok = (result) => ({ body: { status: "1", message: "OK", result } });
  upstream = (u) => {
    if (u.hostname === "api.llama.fi") return world.llama || { body: protocol };
    if (u.hostname === "catalog.example") return world.catalog || { body: { protocols: [{ slug: "synthetic-lend", name: "Synthetic Lend", category: "Lending", contracts: [{ chain_id: 1, address: C1, label: "Vault" }] }] } };
    if (u.hostname === "api.coingecko.com") return world.gecko || { body: { [C1]: { usd: 2 } } };
    if (u.hostname === "api.etherscan.io") {
      const q = u.searchParams, a = q.get("action");
      if (world.etherscan) return world.etherscan;
      if (a === "getsourcecode") return ok([world.source ? world.source(q.get("address")) : verified]);
      if (a === "txlist") return ok(q.get("sort") === "asc" ? [{ timeStamp: String(secs - 900 * DAY) }] : [{ to: C1, timeStamp: String(secs - DAY) }, { to: W2, timeStamp: String(secs - 30 * DAY) }]);
      if (a === "tokentx") return ok([{ contractAddress: C1, tokenSymbol: "SYN", tokenName: "Synthetic", tokenDecimal: "18", timeStamp: String(secs - 2 * DAY) }]);
      if (a === "eth_call") return { body: { result: "0x" + (5n * 10n ** 18n).toString(16) } };
    }
    return { status: 503, body: {} };
  };
  const down = { status: 500, body: {} }, dead = new Error("synthetic outage");

  // Wallet profile
  const profile = { wallet: W1, alignmentScore: 64, recentActivity: "synthetic" }, pr = "/api/profile";
  const reply = { response: '```json\n{"riskProfile":"Moderate","summary":"s","recommendations":[{"project":"p","reason":"r","riskLevel":"Low"}]}\n```' };
  const PROFILE_CACHE = new KV();
  await hit("profile: answer is cached", "POST", pr, { body: profile, env: { reply, PROFILE_CACHE } });
  await hit("profile: from the cache", "POST", "/", { body: profile, env: { reply, PROFILE_CACHE } });
  await hit("profile: model answers prose", "POST", "/profile", { body: profile, env: { reply: { response: "hello" }, PROFILE_CACHE: new KV() } });
  await hit("profile: model fails", "POST", pr, { body: profile, env: { reply: dead } });
  await hit("profile: the field older pages send", "POST", pr, { body: { wallet: W1, deFiScore: 64, recentActivity: "synthetic" }, env: { reply, PROFILE_CACHE } });
  await hit("profile: alignment above 100", "POST", pr, { body: { ...profile, alignmentScore: 640 }, env: { reply } });
  await hit("profile: missing score", "POST", pr, { body: { wallet: W1 } });
  await hit("profile: not JSON", "POST", pr, { body: "{" });

  // On-chain summary
  await hit("onchain: holdings with prices", "GET", "/onchain/" + W1, { env: scan });
  world = { gecko: down };
  await hit("onchain: no prices", "GET", "/onchain/" + W1, { env: scan });
  world = { etherscan: down };
  await hit("onchain: reader down on every chain", "GET", "/onchain/" + W1, { env: scan });
  await hit("onchain: no key", "GET", "/onchain/" + W1);
  await hit("onchain: bad address", "GET", "/onchain/nope");

  // Protocol score
  const sc = "/api/score/synthetic-lend", KVS = new KV();
  world = {};
  await hit("protocol score: observed and cached", "GET", sc, { env: { ...scan, DEFI_CACHE: KVS } });
  await hit("protocol score: from the cache", "GET", sc, { env: { ...scan, DEFI_CACHE: KVS } });
  KVS.m.delete("score:v2:synthetic-lend");
  for (const [name, llama] of [["HTTP 500", down], ["unreachable", dead], ["not JSON", { body: "" }], ["unreadable body", { body: "[]" }]]) {
    world = { llama };
    await hit(`protocol score: ${name}, last good served as stale`, "GET", sc, { env: { ...scan, DEFI_CACHE: KVS } });
    await hit(`protocol score: ${name}, nothing stored`, "GET", sc, { env: scan });
  }
  const KVA = new KV();
  await hit("protocol score: outage stored as an abstention", "GET", sc, { env: { ...scan, DEFI_CACHE: KVA } });
  await hit("protocol score: the abstention is replayed", "GET", sc, { env: { ...scan, DEFI_CACHE: KVA } });
  world = { llama: { status: 404, body: {} } };
  await hit("protocol score: unknown protocol", "GET", sc, { env: scan });
  world = { etherscan: down };
  await hit("protocol score: contract facts missing", "GET", sc, { env: scan });
  world = { llama: { body: { name: "Bare" } } };
  await hit("protocol score: too little evidence, withheld", "GET", sc, { env: scan });
  await hit("protocol score: bad slug", "GET", "/api/score/a_b");

  // Exposure
  const ex = "/api/exposure", KVE = new KV();
  world = {};
  await hit("exposure: one known protocol, scored", "POST", ex, { body: { wallet: W1 }, env: { ...scan, DEFI_CACHE: KVE } });
  await hit("exposure: from the cache", "POST", ex, { body: { wallet: W1 }, env: { ...scan, DEFI_CACHE: KVE } });
  world = { llama: down };
  await hit("exposure: score unavailable stays unscored", "POST", ex, { body: { wallet: W1 }, env: scan });
  world = { llama: { status: 404, body: {} } };
  await hit("exposure: protocol not in the feed", "POST", ex, { body: { wallet: W1 }, env: scan });
  world = { etherscan: down };
  await hit("exposure: chains unreadable", "POST", ex, { body: { wallet: W1 }, env: scan });
  world = { catalog: down };
  await hit("exposure: catalog down", "POST", ex, { body: { wallet: W1 }, env: scan });
  world = { catalog: { body: {} } };
  await hit("exposure: catalog malformed", "POST", ex, { body: { wallet: W1 }, env: scan });
  await hit("exposure: bad wallet", "POST", ex, { body: { wallet: "nope" } });
  await hit("exposure: not JSON", "POST", ex, { body: "{" });

  // Contract review
  const au = "/api/audit", KVR = new KV(), verdict = { response: '{"safetyScore":40,"summary":"s","tags":["#Pausable"]}' };
  world = {};
  await hit("review: single file, cached", "POST", au, { body: { address: C1 }, env: { ...scan, reply: verdict, DEFI_CACHE: KVR } });
  await hit("review: from the cache", "POST", au, { body: { address: C1 }, env: { ...scan, reply: verdict, DEFI_CACHE: KVR } });
  world = { source: (a) => (a === C1 ? { ...verified, Proxy: "1", Implementation: IMPL } : { ...verified, SourceCode: "{" + JSON.stringify({ sources: { "a.sol": { content: source }, "b.sol": { content: source.repeat(40) } } }) + "}" }) };
  await hit("review: proxy with a multi-file implementation, truncated", "POST", au, { body: { address: C1, chain_id: 137 }, env: { ...scan, reply: verdict, AUDIT_MAX_SOURCE_CHARS: "900" } });
  world = { source: () => ({ ...verified, SourceCode: JSON.stringify({ sources: { "a.sol": { content: source } } }) }) };
  await hit("review: model answers prose, not cached", "POST", au, { body: { address: C1 }, env: { ...scan, reply: { response: "no" } } });
  const KVN = new KV();
  for (const response of ["null", "[]"]) await hit(`review: model answers ${response}, not cached`, "POST", au, { body: { address: C1 }, env: { ...scan, reply: { response }, DEFI_CACHE: KVN } });
  await hit("review: model fails", "POST", au, { body: { address: C1 }, env: { ...scan, reply: dead } });
  world = { source: () => ({ SourceCode: "" }) };
  await hit("review: unverified source", "POST", au, { body: { address: C1 }, env: { ...scan, reply: verdict } });
  world = { etherscan: down };
  await hit("review: reader down", "POST", au, { body: { address: C1 }, env: { ...scan, reply: verdict } });
  await hit("review: unsupported chain", "POST", au, { body: { address: C1, chain_id: 10 } });
  await hit("review: bad address", "POST", au, { body: { address: "x" } });
  await hit("review: not JSON", "POST", au, { body: "{" });

  // Health score and history
  const hs = "/api/health-score", KVH = new KV();
  const score = db.prepare("INSERT INTO health_scores (wallet, score, loan_reliability, liquidity_provision, governance, account_age, computed_at, source_json) VALUES (?, ?, 1, 2, 3, 4, ?, ?)");
  await score.bind(W1, 700, NOW - 3 * DAY * 1000, '{"model":"synthetic-model"}').run();
  await score.bind(W1, 690, NOW - 5 * DAY * 1000, "{broken").run();
  await score.bind(W1, 600, NOW - 60 * DAY * 1000, null).run();
  world = { etherscan: down };
  await hit("health score: sources down, withheld with history", "POST", hs, { body: { wallet: W1, history_limit: 2 }, env: { ...scan, DEFI_CACHE: KVH }, rows: "health_scores" });
  await hit("health score: from the cache", "POST", hs, { body: { wallet: W1 }, env: { ...scan, DEFI_CACHE: KVH } });
  await hit("health score: bad wallet", "POST", hs, { body: { wallet: "x" } });
  await hit("health score: not JSON", "POST", hs, { body: "{" });

  // One signed-in Pro account with a row in the tables the routes read.
  const U = "user-parity", KEY = "synthetic-session-key";
  await db.prepare("INSERT INTO users (id, primary_wallet, is_admin, created_at, last_login_at) VALUES (?, ?, 0, 1, 1)").bind(U, W1).run();
  await db.prepare("INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, is_primary, connected_at, last_seen_at) VALUES (?, ?, '', '', 1, 1, 1)").bind(U, W1).run();
  await db.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, 'pro', 'active', 1, 1)").bind(U).run();
  await db.prepare("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES ('session-parity', ?, ?, ?, ?, ?)").bind(U, W1, NOW, NOW + DAY * 1000, NOW).run();
  const signedIn = { headers: { cookie: buildSessionCookie(signSessionToken("session-parity", KEY)).split(";")[0] }, env: { SESSION_HMAC_KEY: KEY } };
  const hh = `${hs}/${W1}/history`;
  await hit("history: signed out, default window", "GET", hh);
  await hit("history: signed out, window clamped", "GET", hh + "?days=90");
  await hit("history: signed in, plan window", "GET", hh + "?days=90", signedIn);
  await hit("history: bad wallet", "GET", hs + "/nope/history");
  await hit("history: no database", "GET", hh, { env: { HEALTH_DB: undefined } });

  // Chatbot
  const cc = "/api/chatbot/consent", cm = "/api/chatbot/message", email = "reader@example.com", KVC = new KV();
  await hit("chatbot: consent stored", "POST", cc, { body: { email: " Reader@Example.com ", consent: true }, rows: "chatbot_leads" });
  await hit("chatbot: consent again counts a session", "POST", cc, { body: { email, consent: true }, rows: "chatbot_leads" });
  const lead = "lead@example.test", choose = (name, address, body) => hit(name, "POST", cc, { body: { email: address, ...body }, rows: "chatbot_leads" });
  await choose("chatbot: updates wanted", lead, { marketing: true });
  await choose("chatbot: updates refused by a new address", "quiet@example.test", { marketing: false });
  await choose("chatbot: an older page leaves a subscription alone", lead, { consent: true });
  await choose("chatbot: updates refused later", lead, { marketing: false });
  await choose("chatbot: a yes does not undo the opt-out", lead, { marketing: true });
  await choose("chatbot: an older page does not undo it either", lead, { consent: true });
  await hit("chatbot: updates neither true nor false", "POST", cc, { body: { email, consent: true, marketing: "yes" } });
  await hit("chatbot: bad email", "POST", cc, { body: { email: "x", consent: true } });
  await hit("chatbot: consent not explicit", "POST", cc, { body: { email, consent: "yes" } });
  await hit("chatbot: consent, not JSON", "POST", cc, { body: "{" });
  await hit("chatbot: consent, no database", "POST", cc, { body: { email, consent: true }, env: { HEALTH_DB: undefined } });
  const say = (message, more) => ({ sessionId: "session-01", message, email, ...more });
  await hit("chatbot: first turn", "POST", cm, { body: say("hi"), env: { reply: { response: " What are your goals? " }, DEFI_CACHE: KVC } });
  await hit("chatbot: second turn carries the first", "POST", cm, { body: say("growth"), env: { reply: { result: "Next?" }, DEFI_CACHE: KVC } });
  await hit("chatbot: final report, transcript cleared", "POST", cm, { body: say("done"), rows: "chatbot_leads", env: { DEFI_CACHE: KVC,
    reply: { response: 'Here: {"riskProfile":"Aggressive","summary":"A long enough summary.","recommendations":[{"project":"p","reason":"r","riskLevel":"?"}]}' } } });
  await hit("chatbot: invalid report is only text", "POST", cm, { body: say("done"), env: { reply: { response: '{"riskProfile":"Wild","summary":"A long enough summary."}' } } });
  await hit("chatbot: a report with a message id", "POST", cm, { body: say("done", { messageId: "message-01" }), env: { DEFI_CACHE: KVC,
    reply: { response: '{"riskProfile":"Moderate","summary":"A long enough summary.","recommendations":[{"project":"p","reason":"r","riskLevel":"medium"}]}' } } });
  await hit("chatbot: the same message sent again gets the same answer without the model", "POST", cm, { body: say("done", { messageId: "message-01" }), env: { DEFI_CACHE: KVC, reply: dead } });
  const KVL = new KV();
  await KVL.put("chatbot:session-01", JSON.stringify(Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "t" + i }))));
  await hit("chatbot: long transcript trimmed", "POST", cm, { body: say("more"), env: { reply: { response: "ok" }, DEFI_CACHE: KVL } });
  await hit("chatbot: empty answer", "POST", cm, { body: say("hi"), env: { reply: { response: "" } } });
  await hit("chatbot: model fails", "POST", cm, { body: say("hi"), env: { reply: dead } });
  await hit("chatbot: no model", "POST", cm, { body: say("hi") });
  await hit("chatbot: no cache", "POST", cm, { body: say("hi"), env: { reply: {}, DEFI_CACHE: undefined } });
  await hit("chatbot: bad session", "POST", cm, { body: say("hi", { sessionId: "x" }), env: { reply: {} } });
  await hit("chatbot: no message", "POST", cm, { body: say(""), env: { reply: {} } });
  await hit("chatbot: message too long", "POST", cm, { body: say("m".repeat(1501)), env: { reply: {} } });

  // Account export and deletion. The event is stored under the wallet's keyed hash.
  const ae = "/api/account/export", ad = "/api/account/delete";
  await hit("account: event for the wallet", "POST", ev, { body: { eventType: "score_render", hashedWallet: createHash("sha256").update(W1).digest("hex") } });
  await hit("account: vote for the wallet", "POST", v, { body: { wallet: W1, vote: 1 } });
  await hit("account: list for the wallet", "PUT", wl + W1, { body: { items: [item] } });
  await hit("export: by address", "GET", `${ae}?address=${W1}`);
  await hit("export: by address, no salt", "GET", `${ae}?address=${W1}`, { env: { INTEL_SALT: undefined } });
  await hit("export: by address, database failure", "GET", `${ae}?address=${W1}`, { env: { HEALTH_DB: brokenDb } });
  await hit("export: by address, no database", "GET", `${ae}?address=${W1}`, { env: { HEALTH_DB: undefined } });
  await hit("export: bad address", "GET", ae + "?address=x");
  await hit("export: signed out", "GET", ae);
  await hit("export: signed in", "GET", ae, signedIn);
  await hit("delete: signed out", "POST", ad, { rows: "users" });
  // The account tables answer, then every delete fails: the user row must stay.
  const partial = { prepare: (sql) => (/^DELETE FROM (?!asset_|subject_|alert_preferences)/.test(sql) ? brokenDb.prepare() : db.prepare(sql)), batch: (x) => db.batch(x) };
  await hit("delete: failed deletes are reported", "POST", ad, { ...signedIn, env: { ...signedIn.env, HEALTH_DB: partial }, rows: "users" });
  await hit("delete: risk data fails first, nothing else is touched", "POST", ad, { ...signedIn, env: { ...signedIn.env, HEALTH_DB: { prepare: (sql) => db.prepare(sql), batch() { throw new Error("synthetic"); } } }, rows: "users" });
  await hit("delete: signed in erases the account", "POST", ad, { ...signedIn, rows: "users" });
  await hit("delete: the wallet has no rows left", "GET", `${ae}?address=${W1}`);
  await hit("delete: the session is gone", "GET", ae, signedIn);
} finally {
  globalThis.Date = RealDate; globalThis.fetch = realFetch; crypto.randomUUID = realUuid; console.warn = realWarn; console.error = realError;
}

const text = "[\n" + out.map((r) => JSON.stringify(r)).join(",\n") + "\n]\n";
if (process.argv.includes("--record")) {
  fs.writeFileSync(FIXTURE, text);
  console.log(`recorded ${out.length} answers`);
  process.exit(0);
}
const golden = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + String(detail).slice(0, 600))); };
check("the fixture has one answer per request, in order", golden.map((g) => g.name).join("|") === out.map((r) => r.name).join("|"), `${golden.length} recorded, ${out.length} sent`);
out.forEach((r, i) => check(r.name, JSON.stringify(r) === JSON.stringify(golden[i]), `now ${JSON.stringify(r)}\nrecorded ${JSON.stringify(golden[i])}`));
// Who may get product updates, in words: recording the fixture again must not
// turn a refusal, or no answer, into a subscription unnoticed.
const UPDATES = [
  ["chatbot: consent stored", "reader@example.com", 1, "an older page subscribes nobody"],
  ["chatbot: updates wanted", "lead@example.test", 0, "a yes subscribes the address"],
  ["chatbot: updates refused by a new address", "quiet@example.test", 1, "a no is stored as opted out"],
  ["chatbot: an older page leaves a subscription alone", "lead@example.test", 0, "an older page keeps a yes"],
  ["chatbot: updates refused later", "lead@example.test", 1, "a later no opts the address out"],
  ["chatbot: a yes does not undo the opt-out", "lead@example.test", 1, "a later yes does not undo an opt-out"],
  ["chatbot: an older page does not undo it either", "lead@example.test", 1, "an older page does not undo an opt-out"],
];
const consents = out.filter((r) => r.request === "POST /api/chatbot/consent" && r.status === 200);
for (const [name, address, optOut, says] of UPDATES) {
  const row = (out.find((r) => r.name === name)?.rows || []).find((r) => r.email === address);
  check(`product updates: ${says}`, row?.marketing_opt_out === optOut, JSON.stringify(row));
}
check("product updates: the answer never says what was stored", consents.length === 8 && new Set(consents.map((r) => r.body)).size === 1, consents.map((r) => r.body).join(" "));
const total = out.length + 1 + UPDATES.length + 1;
console.log(`${total - failed}/${total} passed`);
if (failed) process.exit(1);
