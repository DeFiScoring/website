// #590 — state stored before the legacy-route fix, carried across it.
//
// Until #173 / #551 the legacy POST /api/health-score answered a total
// upstream outage with 575 · Poor, stored it as a history row with no model
// id, and cached the response under health:v1:. The suites for that fix start
// from an empty database. This one starts from what was already there:
// test/fixtures/legacy-outage-row.json holds the row and the cache entry
// exactly as main wrote them at 39e1c61, and both are inserted before the
// first request.
//
// What must hold, and does:
//   - during an outage neither wallet route returns a number, the old cache
//     entry is not served, and no row is written;
//   - the stored row is byte-identical afterwards (nothing edits or deletes
//     history), and the history endpoint still lists it with model: null;
//   - a later successful scan adds a versioned row and the badge shows that.
//
// What does not hold yet is listed in KNOWN_GAPS: the badge, the share card
// and the share page read the newest row whatever it is, so until that later
// scan they still present the 575. Which stored rows to hold back, and what
// to show in their place, is an owner decision recorded in #590 and in
// docs/data-status.md. Each gap is a strict expected failure: when a reader
// stops presenting the number, this suite fails until its entry is removed.
//
// Boots the real worker/index.js. Only third-party HTTP is stubbed; the
// wallet is synthetic. The KV shim honours expirationTtl against a clock the
// test moves, as in test/unavailable-inputs.mjs.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import worker from "../worker/index.js";
import { SCORE_MODEL_VERSION } from "../worker/lib/score.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "https://defiscoring.com";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 700)));
}

// reader → tracking issue. Remove an entry when that reader no longer
// presents the carried row's number as the wallet's current score.
const KNOWN_GAPS = {
  badge: "#590",
  card: "#590",
  share: "#590",
};
const gaps = { xfail: 0, xpass: 0 };
function knownGap(id, name, cond, detail) {
  const issue = KNOWN_GAPS[id];
  if (!issue) return check(name, cond, detail);
  if (cond) { gaps.xpass++; check(name + ` — listed as expected failure ${issue} but now passes; remove it from KNOWN_GAPS`, false, detail); }
  else { gaps.xfail++; console.log(`XFAIL ${name}  [${issue}]  →  ${String(JSON.stringify(detail)).slice(0, 200)}`); }
}

// --- clock + TTL-aware KV ------------------------------------------------------
let clock = Date.now();
class TtlKV {
  constructor() { this.m = new Map(); this.puts = []; }
  async get(k, type) {
    const e = this.m.get(k);
    if (!e) return null;
    if (e.exp != null && clock >= e.exp) { this.m.delete(k); return null; }
    return type === "json" ? JSON.parse(e.v) : e.v;
  }
  async put(k, v, opts = {}) {
    const ttl = opts.expirationTtl;
    this.puts.push({ k, ttl });
    this.m.set(k, { v: String(v), exp: ttl ? clock + ttl * 1000 : null });
  }
  async delete(k) { this.m.delete(k); }
  async list() { return { keys: [...this.m.keys()].map((name) => ({ name })) }; }
}

// --- upstreams -------------------------------------------------------------------
// outage = true: every upstream call times out, the failure the fixture was
// captured under. outage = false: a wallet with a balance, a first transaction
// and votes, so a scan scores.
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const DAY = 86400;
const nowSec = () => Math.floor(Date.now() / 1000);
const WEI_PER_USD = 400000000000000n; // ETH at 2500
let outage = true;
let upstreamCalls = 0;
globalThis.fetch = async (input, init) => {
  upstreamCalls++;
  if (outage) { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }
  const u = String(input?.url || input);
  let host = "";
  try { host = new URL(u).hostname; } catch { /* not a URL */ }
  const on = (d) => host === d || host.endsWith("." + d);
  if (u.startsWith("https://api.etherscan.io/v2/api")) {
    const q = new URL(u).searchParams;
    const action = q.get("action");
    const eth = q.get("chainid") === "1";
    if (action === "balance") return J({ status: "1", message: "OK", result: eth ? String(3000n * WEI_PER_USD) : "0" });
    if (action === "txlist") {
      return eth ? J({ status: "1", message: "OK", result: [{ timeStamp: String(nowSec() - 700 * DAY) }] })
        : J({ status: "0", message: "No transactions found", result: [] });
    }
    if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    return J({ status: "0", message: "No records found", result: [] });
  }
  if (on("coingecko.com")) {
    const ids = (new URL(u).searchParams.get("ids") || "").split(",");
    return J(ids.includes("ethereum") ? { ethereum: { usd: 2500 } } : {});
  }
  if (on("llama.fi")) return J({ coins: {} });
  if (on("snapshot.org")) {
    return J({ data: { votes: Array.from({ length: 4 }, (_, i) => ({ id: "v" + i, created: nowSec() - DAY * (10 + i), space: { id: "s" + i } })) } });
  }
  if (init && typeof init.body === "string" && init.body.includes("jsonrpc")) {
    const body = JSON.parse(init.body);
    const one = (r) => ({ jsonrpc: "2.0", id: r.id, result: "0x" + "0".repeat(64 * 6) });
    return J(Array.isArray(body) ? body.map(one) : one(body));
  }
  return J({});
};

// --- the worker and its routes ---------------------------------------------------
const env = { HEALTH_DB: new D1(path.join(root, "migrations")), DEFI_CACHE: new TtlKV(), ETHERSCAN_API_KEY: "stub",
  ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k" };
let ip = 0;
const call = async (req) => {
  req.headers.set("CF-Connecting-IP", "198.51.100." + (++ip % 250));
  const res = await worker.fetch(req, env, { waitUntil() {} });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, body, text };
};
const walletGet = (w) => call(new Request(ORIGIN + "/api/wallet-score?wallet=" + w));
const walletPost = (w) => call(new Request(ORIGIN + "/api/health-score", {
  method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ wallet: w }) }));
const history = (w) => call(new Request(ORIGIN + "/api/health-score/" + w + "/history"));
const READERS = {
  badge: (w) => call(new Request(ORIGIN + "/badge/" + w + ".svg")),
  card: (w) => call(new Request(ORIGIN + "/card/" + w + ".svg")),
  share: (w) => call(new Request(ORIGIN + "/share/" + w)),
};

const COLS = "wallet, score, loan_reliability, liquidity_provision, governance, account_age, raw_h_s, source_json, computed_at";
const rowsOf = async (w) => (await env.HEALTH_DB.prepare("SELECT * FROM health_scores WHERE wallet = ? ORDER BY id").bind(w).all()).results || [];
const rowCount = async () => (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM health_scores").all()).results[0].n;
const raw = (k) => env.DEFI_CACHE.m.get(k)?.v ?? null;
const numeric = (v) => typeof v === "number";
const noWalletNumber = (r) => r.status === 200 && r.body && r.body.scored === false && r.body.score === null && r.body.score_band === "unscored";
const label = (svg) => (/aria-label="([^"]*)"/.exec(svg) || [])[1] ?? null;

// --- 0. the fixture is the row main wrote ------------------------------------------
const fx = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/legacy-outage-row.json"), "utf8"));
const W = fx.wallet;
const OLD_SCORE = String(fx.row.score);
{
  const src = JSON.parse(fx.row.source_json);
  check("fixture: score 575, the four pillar columns and the raw value at 50",
    fx.row.score === 575 && [fx.row.loan_reliability, fx.row.liquidity_provision, fx.row.governance, fx.row.account_age, fx.row.raw_h_s].every((v) => v === 50), fx.row);
  check("fixture: source_json is the legacy signals blob, every signal real:false, with no model and no coverage",
    Object.keys(src).join() === "aave,univ3,snapshot,account" && Object.values(src).every((s) => s && s.real === false) &&
    !("model" in src) && !("coverage" in src), src);
  const cached = JSON.parse(fx.cache.value);
  check("fixture: the cache entry is under health:v1: and holds the same number as a finished, stored score",
    fx.cache.key === "health:v1:" + W && cached.score === 575 && cached.score_band === "poor" && cached.persisted === true && cached.wallet === W, fx.cache.key);
  check("fixture: the wallet is synthetic (zero-padded) and is the row's wallet", /^0x0{36}[0-9a-f]{4}$/.test(W) && fx.row.wallet === W, W);
}

// --- 1. seed the prior state ------------------------------------------------------
// The row keeps every stored value. Only its time is placed: the history
// endpoint is a seven-day window for an anonymous caller, so the captured
// timestamp would age out of it. Ten minutes ago is inside the 30 minutes the
// old cache entry lived, which is the state an upgrade actually meets.
const seededAt = Date.now() - 10 * 60 * 1000;
{
  const r = fx.row;
  await env.HEALTH_DB.prepare(`INSERT INTO health_scores (${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .bind(r.wallet, r.score, r.loan_reliability, r.liquidity_provision, r.governance, r.account_age, r.raw_h_s, r.source_json, seededAt).run();
  await env.DEFI_CACHE.put(fx.cache.key, fx.cache.value);
}
const seededRow = JSON.stringify(await rowsOf(W));
check("seed: one history row, stored with the fixture's exact source_json, and the old cache entry",
  (await rowCount()) === 1 && JSON.parse(seededRow)[0].source_json === fx.row.source_json && raw(fx.cache.key) === fx.cache.value, seededRow);

// --- 2. an outage after the upgrade ------------------------------------------------
{
  outage = true;
  const P = await walletPost(W);
  check("outage: POST /api/health-score returns no number and no band", noWalletNumber(P), P.body || P.text);
  check("outage: its answer is computed, not the health:v1: entry (cached:false, nothing stored)",
    P.body.cached === false && P.body.persisted === false && P.body.reason === "data_unavailable" && upstreamCalls > 0,
    { cached: P.body.cached, persisted: P.body.persisted, reason: P.body.reason, upstreamCalls });
  check("outage: the stored 575 appears in the answer only as history, never as score, band or raw value",
    P.body.score === null && P.body.raw_h_s == null && Array.isArray(P.body.history) && P.body.history.map((h) => h.score).join() === OLD_SCORE,
    { score: P.body.score, raw_h_s: P.body.raw_h_s, history: P.body.history });

  const G = await walletGet(W);
  check("outage: GET /api/wallet-score returns no number and does not repeat the stored one",
    noWalletNumber(G) && G.body.reason === "data_unavailable", G.body || G.text);

  const P2 = await walletPost(W);
  check("outage: asked again, the route replays its own labelled abstention, still without a number",
    noWalletNumber(P2) && P2.body.cached === true && typeof P2.body.reason === "string", P2.body);

  check("outage: health_scores row count unchanged", (await rowCount()) === 1, await rowCount());
  check("outage: the seeded row is byte-identical", JSON.stringify(await rowsOf(W)) === seededRow, await rowsOf(W));
  check("outage: the health:v1: entry is as seeded, neither rewritten nor deleted",
    raw(fx.cache.key) === fx.cache.value && env.DEFI_CACHE.puts.filter((p) => p.k === fx.cache.key).length === 1,
    env.DEFI_CACHE.puts.map((p) => p.k));
  const written = [...env.DEFI_CACHE.m.entries()].filter(([k]) => k.startsWith("health:") && k !== fx.cache.key).map(([k, e]) => ({ k, v: JSON.parse(e.v) }));
  check("outage: what the route cached is under health:v2: and holds no number",
    written.length === 1 && written[0].k === "health:v2:" + W && written[0].v.scored === false && written[0].v.score === null && !numeric(written[0].v.raw_h_s), written);
}

// --- 3. the audit trail --------------------------------------------------------------
{
  const H = await history(W);
  check("history still lists the carried row, with model: null",
    H.status === 200 && H.body.count === 1 && H.body.history[0].score === 575 && H.body.history[0].model === null &&
    H.body.history[0].computed_at === seededAt, H.body || H.text);
}

// --- 4. known gap: the public readers still present the carried number -----------------
// "Does not present it as current" is either outcome #590 leaves open: the
// number is absent, or it is shown with an explicit unverified label.
const presentsAsCurrent = (text) => text.includes(OLD_SCORE) && !/unverified|not verified/i.test(text);
{
  const blank = "0x" + "0".repeat(36) + "c044"; // synthetic, never scanned
  const shown = {};
  for (const [id, read] of Object.entries(READERS)) {
    const control = await read(blank);
    check(`${id}: for a wallet with no history the response does not contain "${OLD_SCORE}" (so the gap check below reads the score, not layout)`,
      control.status === 200 && !control.text.includes(OLD_SCORE), control.text.slice(0, 300));
    const r = await read(W);
    shown[id] = r;
    check(`${id}: answers HTTP 200 for the carried wallet`, r.status === 200, r.status);
    knownGap(id, `${id}: does not present the carried outage row's ${OLD_SCORE} as the wallet's current score`,
      r.status === 200 && !presentsAsCurrent(r.text), id === "share" ? (/<title>(.*?)<\/title>/.exec(r.text) || [])[1] : label(r.text));
  }
  check("the three readers agree with each other about the carried wallet",
    new Set(Object.values(shown).map((r) => presentsAsCurrent(r.text))).size === 1,
    Object.fromEntries(Object.entries(shown).map(([id, r]) => [id, presentsAsCurrent(r.text)])));
  check("reading the row for display changed nothing", JSON.stringify(await rowsOf(W)) === seededRow && (await rowCount()) === 1, await rowsOf(W));
}

// --- 5. a later successful scan ---------------------------------------------------------
{
  const held = env.DEFI_CACHE.puts.filter((p) => p.k === "health:v2:" + W).pop();
  check("the abstention is held briefly (at most 5 minutes)", held && held.ttl > 0 && held.ttl <= 300, held);
  clock += (held ? held.ttl : 0) * 1000 + 1000;
  outage = false;
  const P = await walletPost(W);
  check("recovery: POST /api/health-score returns a number from a fresh scan and stores it",
    numeric(P.body.score) && P.body.scored !== false && P.body.cached === false && P.body.persisted === true, P.body || P.text);
  const rows = await rowsOf(W);
  check("recovery: one row added, carrying the model; the carried row is still byte-identical",
    rows.length === 2 && JSON.stringify([rows[0]]) === seededRow && JSON.parse(rows[1].source_json).model === SCORE_MODEL_VERSION &&
    rows[1].score === P.body.score, rows.map((r) => [r.score, r.source_json.slice(0, 60)]));
  const B = await READERS.badge(W);
  check("recovery: the badge shows the versioned row with its normal label, not the carried one",
    P.body.score !== fx.row.score && B.status === 200 && (label(B.text) || "").startsWith(`DeFi Score ${P.body.score} `) &&
    !/unavailable|no scan yet|unverified|not verified/i.test(label(B.text)) && !B.text.includes(OLD_SCORE), label(B.text));
  const H = await history(W);
  check("recovery: history lists both rows, the carried one first with model: null",
    H.body.count === 2 && H.body.history[0].score === 575 && H.body.history[0].model === null &&
    H.body.history[1].score === P.body.score && H.body.history[1].model === SCORE_MODEL_VERSION, H.body);
  check("recovery: the health:v1: entry is still untouched", raw(fx.cache.key) === fx.cache.value);
}

console.log(`\ncarry-over: ${gaps.xfail} expected failures (linked), ${gaps.xpass} unexpected passes`);
check("every known gap names a reader that exists and an owning issue",
  Object.entries(KNOWN_GAPS).every(([id, issue]) => id in READERS && /^#\d+$/.test(issue)), KNOWN_GAPS);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
