// #551 — unavailable inputs never produce a score, on any score route.
//
// One table of upstream failures is driven through the three routes that
// answer with a score: GET /api/wallet-score, the legacy POST
// /api/health-score and GET /api/score/{slug}. The wallet half (#173) and the
// protocol half (#119) were fixed separately; this suite keeps them from
// drifting apart again. Before the fixes, with every upstream failing, the
// legacy route answered 575 · Poor and stored it with no model, an empty
// protocol body was a cached 15 · red, and a null TVL map or a JSON null body
// was an HTTP 500.
//
// Boots the real worker/index.js. Only third-party HTTP is stubbed; every
// subject is synthetic. The KV shim honours expirationTtl against a clock the
// test moves (the shared test/d1.mjs shim ignores TTL), so "recovers once any
// abstention TTL has passed" is measured, not assumed.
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

// --- clock + TTL-aware KV ------------------------------------------------------
let clock = Date.parse("2026-12-13T12:00:00Z");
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
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
// What "unavailable" looks like on the wire. Applied to EVERY upstream of the
// route under test: Etherscan, RPC, price feeds and Snapshot for the wallet
// routes, DeFiLlama (and Etherscan) for the protocol route.
const FAULTS = {
  "empty object": () => J({}),
  "array": () => J([]),
  "JSON null": () => J(null),
  "non-JSON body": () => new Response("<html>bad gateway</html>", { status: 200, headers: { "content-type": "text/html" } }),
  "HTTP 500": () => J({ error: "down" }, 500),
  "timeout": () => { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; },
};
// Kinds where nothing parseable came back at all: the wallet engine must say
// data_unavailable. (A well-formed but empty 200 is read by the wallet readers
// as an empty answer, so those kinds abstain with no_onchain_history; either
// way there is no number. Read-path classification is tracked under #119.)
const UNREADABLE = ["JSON null", "non-JSON body", "HTTP 500", "timeout"];

const DAY = 86400;
const nowSec = () => Math.floor(Date.now() / 1000);
const CONTRACT = "0x00000000000000000000000000000000000c0de1";
const hist = (vals) => vals.map((v, i) => ({ date: nowSec() - (vals.length - 1 - i) * DAY, totalLiquidityUSD: v }));
const HEALTHY_PROTOCOL = {
  name: "Fixture Healthy", category: "Lending", address: "ethereum:" + CONTRACT,
  audits: "2", mcap: 750_000_000,
  currentChainTvls: { Ethereum: 1_500_000_000 },
  tvl: hist([1.4e9, 1.4e9, 1.42e9, 1.43e9, 1.45e9, 1.46e9, 1.48e9, 1.5e9]),
};
// DeFiLlama bodies by slug. A slug not listed answers the healthy body.
const PROTOCOLS = {
  "null-tvl-map": { name: "Null Map", currentChainTvls: null, tvl: 123 },
  "name-and-audits": { name: "Thin", audits: "2" },
  "no-contract": { ...HEALTHY_PROTOCOL, name: "No Contract", address: null },
  "tvl-zero": { name: "Zero", audits: "0", currentChainTvls: { Ethereum: 0 }, tvl: hist([0, 0, 0, 0, 0, 0, 0, 0]) },
  "tvl-unknown": { name: "Unknown", audits: "0" },
};

const WEI_PER_USD = 400000000000000n; // ETH at 2500
let fault = null;         // a FAULTS key: every upstream fails that way
let walletMode = "healthy"; // "healthy" | "empty" (every source answers "nothing")
globalThis.fetch = async (input, init) => {
  const u = String(input?.url || input);
  let host = "";
  try { host = new URL(u).hostname; } catch { /* not a URL */ }
  const on = (d) => host === d || host.endsWith("." + d);
  if (fault) return FAULTS[fault]();
  if (u.startsWith("https://api.llama.fi/protocol/")) {
    const slug = decodeURIComponent(u.split("/protocol/")[1]);
    return J(PROTOCOLS[slug] || HEALTHY_PROTOCOL);
  }
  if (u.startsWith("https://api.etherscan.io/v2/api")) {
    const q = new URL(u).searchParams;
    const action = q.get("action");
    const eth = q.get("chainid") === "1";
    const address = (q.get("address") || "").toLowerCase();
    if (action === "getsourcecode") return J({ status: "1", message: "OK", result: [{ SourceCode: "contract X {}", Proxy: "0", ContractName: "X" }] });
    if (address === CONTRACT && action === "txlist") return J({ status: "1", message: "OK", result: [{ timeStamp: String(nowSec() - 1000 * DAY) }] });
    const healthy = walletMode === "healthy" && eth;
    if (action === "balance") return J({ status: "1", message: "OK", result: healthy ? String(3000n * WEI_PER_USD) : "0" });
    if (action === "txlist") {
      return healthy ? J({ status: "1", message: "OK", result: [{ timeStamp: String(nowSec() - 700 * DAY) }] })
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
    return J({ data: { votes: walletMode === "healthy"
      ? Array.from({ length: 4 }, (_, i) => ({ id: "v" + i, created: nowSec() - DAY * (10 + i), space: { id: "s" + i } })) : [] } });
  }
  if (init && typeof init.body === "string" && init.body.includes("jsonrpc")) {
    const body = JSON.parse(init.body);
    const one = (r) => ({ jsonrpc: "2.0", id: r.id, result: "0x" + "0".repeat(64 * 6) });
    return J(Array.isArray(body) ? body.map(one) : one(body));
  }
  return J({});
};

// --- the three routes ----------------------------------------------------------
const env = { HEALTH_DB: new D1(path.join(root, "migrations")), DEFI_CACHE: new TtlKV(), ETHERSCAN_API_KEY: "stub",
  ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k" };
let n = 0, ip = 0;
const addr = () => "0x" + (0xc1040000 + ++n).toString(16).padStart(40, "0"); // synthetic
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
const protocol = (slug) => call(new Request(ORIGIN + "/api/score/" + slug));
const badge = (w) => call(new Request(ORIGIN + "/badge/" + w + ".svg"));

const rowsOf = async (w) => (await env.HEALTH_DB.prepare("SELECT * FROM health_scores WHERE wallet = ? ORDER BY id").bind(w).all()).results || [];
const rowCount = async () => (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM health_scores").all()).results[0].n;
const raw = (k) => env.DEFI_CACHE.m.get(k)?.v ?? null;
// Every unexpired cache entry a score route owns, parsed.
const scoreEntries = () => [...env.DEFI_CACHE.m.entries()]
  .filter(([k, e]) => (k.startsWith("health:") || k.startsWith("score:")) && !(e.exp != null && clock >= e.exp))
  .map(([k, e]) => ({ k, v: JSON.parse(e.v) }));
const numeric = (v) => typeof v === "number";
const noWalletNumber = (r) => r.status === 200 && r.body && r.body.scored === false && r.body.score === null && r.body.score_band === "unscored";
const noProtocolNumber = (r) => r.status !== 500 && r.body && r.body.score === null && (r.body.band ?? null) === null &&
  ["unavailable", "insufficient"].includes(r.body.status) && typeof r.body.reason === "string" && r.body.reason.length > 0;

// --- 1. one failure table, three routes ---------------------------------------------
let slugN = 0;
for (const kind of Object.keys(FAULTS)) {
  fault = kind;
  const a = addr(), b = addr(), slug = "fixture-" + (++slugN);
  const before = await rowCount();
  const G = await walletGet(a);
  const P = await walletPost(b);
  const S = await protocol(slug);
  check(`${kind}: GET /api/wallet-score returns no number and no band`, noWalletNumber(G), G.body || G.text);
  check(`${kind}: POST /api/health-score returns no number and no band (was 575 · poor)`, noWalletNumber(P) && P.body.persisted === false, P.body || P.text);
  check(`${kind}: both wallet routes give the same reason`,
    typeof G.body.reason === "string" && G.body.reason === P.body.reason &&
    ["data_unavailable", "no_onchain_history"].includes(G.body.reason), [G.body.reason, P.body.reason]);
  if (UNREADABLE.includes(kind)) {
    check(`${kind}: the wallet reason is data_unavailable`, G.body.reason === "data_unavailable", G.body.reason);
  }
  check(`${kind}: health_scores row count unchanged`, (await rowCount()) === before, { before, after: await rowCount() });
  const svg = await badge(b);
  check(`${kind}: the badge reads as unscanned`, svg.status === 200 && /aria-label="[^"]*no scan yet"/.test(svg.text), svg.text.slice(0, 300));
  check(`${kind}: GET /api/score/{slug} returns no number and no band, and is never HTTP 500`, noProtocolNumber(S), { status: S.status, body: S.body || S.text });
}
fault = null;
{
  const S = await protocol("null-tvl-map");
  check("null currentChainTvls: no number, no band, not HTTP 500 (was 'Cannot convert undefined or null to object')",
    noProtocolNumber(S) && S.status === 200, { status: S.status, body: S.body || S.text });
}
{
  const bad = scoreEntries().filter(({ v }) => numeric(v.score) || numeric(v.raw_h_s) || (typeof v.band === "string" && v.band));
  check("after every failure kind, no cache entry under health:* or score:* holds a number or a band", bad.length === 0, bad.map((e) => e.k));
  const labelled = scoreEntries().every(({ v }) => v.scored === false && typeof v.reason === "string");
  check("what the legacy wallet route did cache is a labelled abstention (scored:false, reason)", labelled, scoreEntries().map((e) => e.k));
  check("the protocol route wrote nothing to the cache for any failure kind", env.DEFI_CACHE.puts.every((p) => !p.k.startsWith("score:")),
    env.DEFI_CACHE.puts.filter((p) => p.k.startsWith("score:")));
  check("GET /api/wallet-score wrote no score entry of its own", scoreEntries().every(({ k }) => k.startsWith("health:v2:")), scoreEntries().map((e) => e.k));
}

// --- 2. partial inputs and an observed zero (protocol route) --------------------------
// The threshold is read from the response (`min_coverage`), not pinned here:
// its value is provisional (docs/data-status.md, "Open decisions").
{
  const thin = await protocol("name-and-audits");
  const min = thin.body.min_coverage;
  check("the response states its minimum coverage", numeric(min) && min > 0 && min <= 1, min);
  check("partial, below the minimum coverage: withheld (was 35 · red), coverage stated",
    thin.status === 200 && thin.body.score === null && thin.body.band === null && thin.body.status === "insufficient" &&
    thin.body.coverage > 0 && thin.body.coverage < min, thin.body);
  const part = await protocol("no-contract");
  check("partial, at or above the minimum coverage: a score labelled partial with its coverage and a reason",
    part.status === 200 && numeric(part.body.score) && part.body.status === "partial" && typeof part.body.reason === "string" &&
    part.body.coverage >= min && part.body.coverage < 1, part.body);
  const full = await protocol("fixture-full");
  check("full inputs: a score labelled observed with coverage 1",
    numeric(full.body.score) && ["green", "yellow", "red"].includes(full.body.band) && full.body.status === "observed" && full.body.coverage === 1, full.body);
  for (const [name, r] of [["withheld", thin], ["partial", part], ["full", full]]) {
    check(`${name}: a number is present exactly when coverage reaches the minimum, and 'observed' only at coverage 1`,
      numeric(r.body.coverage) && numeric(r.body.score) === (r.body.coverage >= r.body.min_coverage) &&
      (r.body.status === "observed") === (r.body.coverage === 1), { score: r.body.score, coverage: r.body.coverage, status: r.body.status });
  }

  const zero = await protocol("tvl-zero");
  const unknown = await protocol("tvl-unknown");
  const tvlOf = (r) => r.body.inputs?.tvl_usd || {};
  check("observed zero TVL is observed_zero with value 0",
    tvlOf(zero).status === "observed_zero" && tvlOf(zero).value === 0 && zero.body.pillars.liveness.tvl_usd === 0, zero.body.pillars.liveness);
  check("unknown TVL is unavailable with value null, so the two are distinguishable in the response",
    tvlOf(unknown).status === "unavailable" && tvlOf(unknown).value === null && unknown.body.pillars.liveness.tvl_usd === null,
    unknown.body.pillars.liveness);
  check("neither earns the 50 stability points an unknown 7-day change used to get",
    zero.body.pillars.liveness.stability_component === null && unknown.body.pillars.liveness.stability_component === null,
    [zero.body.pillars.liveness.stability_component, unknown.body.pillars.liveness.stability_component]);
}
{
  // The wallet counterpart of an observed zero: every source answers, and
  // answers "nothing". Abstains too, with a different reason than an outage.
  walletMode = "empty";
  const a = addr(), b = addr();
  const G = await walletGet(a), P = await walletPost(b);
  walletMode = "healthy";
  check("a verified-empty wallet abstains on both routes as no_onchain_history, distinct from data_unavailable",
    noWalletNumber(G) && noWalletNumber(P) && G.body.reason === "no_onchain_history" && P.body.reason === "no_onchain_history", [G.body, P.body]);
}

// --- 3. prior state is untouched by a request made during an outage ---------------------
{
  const w = addr(), w2 = addr(), slug = "fixture-prior";
  const P0 = await walletPost(w), G0 = await walletGet(w2), S0 = await protocol(slug);
  check("healthy upstreams: all three routes return a number",
    numeric(P0.body.score) && P0.body.persisted === true && numeric(G0.body.score) && numeric(S0.body.score), [P0.body.score, G0.body.score, S0.body.score]);
  const snap = async () => JSON.stringify({ health: raw("health:v2:" + w), score: raw("score:v2:" + slug), rows: [await rowsOf(w), await rowsOf(w2)] });
  const before = await snap();
  const count = await rowCount();
  check("healthy upstreams: one history row each, a cached wallet score and a cached protocol score",
    (await rowsOf(w)).length === 1 && (await rowsOf(w2)).length === 1 && numeric(JSON.parse(raw("health:v2:" + w))?.score) &&
    numeric(JSON.parse(raw("score:v2:" + slug))?.score), before.slice(0, 300));

  fault = "timeout";
  const P1 = await walletPost(w), G1 = await walletGet(w2), S1 = await protocol(slug);
  check("outage, inside the cache budget: the cached scores replay, marked cached",
    P1.body.cached === true && P1.body.score === P0.body.score && S1.body.cached === true && S1.body.score === S0.body.score, [P1.body, S1.body]);
  check("outage: GET /api/wallet-score (no score cache) abstains instead of repeating the stored number", noWalletNumber(G1), G1.body);
  check("outage: the cached scores and the history rows are byte-identical to before", (await snap()) === before);
  check("outage: no history row added", (await rowCount()) === count);

  clock += 6 * 3600 * 1000 + 1000; // both score caches have expired
  const P2 = await walletPost(w), S2 = await protocol(slug);
  check("outage, after the cached scores expire: no number from either route",
    noWalletNumber(P2) && S2.status === 502 && noProtocolNumber(S2), [P2.body, S2.body]);
  const after = JSON.parse(await snap());
  check("outage: the history rows are still byte-identical, and none was added",
    JSON.stringify(after.rows) === JSON.stringify(JSON.parse(before).rows) && (await rowCount()) === count);
  const heldNow = scoreEntries().filter(({ k }) => k === "health:v2:" + w || k === "score:v2:" + slug);
  check("outage: nothing with a number was written in place of the expired entries",
    heldNow.every(({ k, v }) => k.startsWith("health:") && v.scored === false && v.score === null), heldNow);
  fault = null;
}

// --- 4. entries cached under the old key prefixes are never replayed --------------------
{
  const w = addr(), slug = "fixture-old-key";
  await env.DEFI_CACHE.put("health:v1:" + w, JSON.stringify({ success: true, wallet: w, score: 575, score_band: "poor", pillars: {} }));
  await env.DEFI_CACHE.put("score:v1:" + slug, JSON.stringify({ success: true, score: 15, band: "red" }));
  fault = "timeout";
  const P = await walletPost(w), S = await protocol(slug);
  fault = null;
  check("a health:v1: number cached before the fix is not replayed", noWalletNumber(P) && P.body.cached === false, P.body);
  check("a score:v1: number cached before the fix is not replayed", noProtocolNumber(S) && S.body.cached !== true, S.body);
}

// --- 5. recovery ----------------------------------------------------------------------
{
  const w = addr(), w2 = addr(), slug = "fixture-recover";
  fault = "HTTP 500";
  const P0 = await walletPost(w), G0 = await walletGet(w2), S0 = await protocol(slug);
  check("recovery: starts from three answers without a number", noWalletNumber(P0) && noWalletNumber(G0) && noProtocolNumber(S0), [P0.body, G0.body, S0.body]);
  const held = env.DEFI_CACHE.puts.filter((p) => p.k === "health:v2:" + w).pop();
  check("recovery: the only abstention held back is the legacy wallet route's, and briefly (at most 5 minutes)",
    held && held.ttl > 0 && held.ttl <= 300 && raw("score:v2:" + slug) === null, held);

  fault = null; // upstreams answer again
  const S1 = await protocol(slug);
  check("recovery: the protocol route returns a number on the next valid reading", numeric(S1.body.score) && S1.body.cached === false, S1.body);
  const G1 = await walletGet(w2);
  check("recovery: GET /api/wallet-score returns a number on the next valid reading", numeric(G1.body.score) && G1.body.scored !== false, G1.body);
  const P1 = await walletPost(w);
  check("recovery: inside its TTL the held abstention replays labelled, still without a number",
    P1.body.cached === true && noWalletNumber(P1) && typeof P1.body.reason === "string", P1.body);
  clock += (held ? held.ttl : 0) * 1000 + 1000;
  const P2 = await walletPost(w);
  check("recovery: once the abstention TTL has passed, POST /api/health-score returns a number",
    numeric(P2.body.score) && P2.body.cached === false && P2.body.persisted === true, P2.body);
}

// --- 6. every stored row names its model ---------------------------------------------------
{
  const all = (await env.HEALTH_DB.prepare("SELECT source_json FROM health_scores").all()).results || [];
  check("every history row written by either wallet route carries the model identifier",
    all.length >= 4 && all.every((r) => { try { return JSON.parse(r.source_json).model === SCORE_MODEL_VERSION; } catch { return false; } }),
    all.map((r) => r.source_json.slice(0, 80)));
  // The writer the legacy route used stored rows with no model. It must have
  // no caller left: every INSERT goes through the wallet-score handler.
  const index = fs.readFileSync(path.join(root, "worker/index.js"), "utf8");
  const callers = [...index.matchAll(/^.*\bpersistScore\(.*$/gm)].map((m) => m[0].trim()).filter((l) => !/^async function persistScore\(/.test(l));
  check("the unversioned legacy writer has no caller", callers.length === 0, callers);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
