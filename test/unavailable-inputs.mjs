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
//
// The protocol score has a second reader: POST /api/exposure takes `score` and
// `band` from the same cache entry and flags a row high_risk below 60. It is
// driven here too, so the old key prefix cannot come back through it.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import worker from "../worker/index.js";
import { cacheProtocolAbstention, readProtocolAbstention } from "../worker/lib/protocol-abstention.js";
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
  // Healthy but for the dates of its history points, which no Date can hold.
  "history-date-out-of-range": { ...HEALTHY_PROTOCOL, name: "Bad Dates", tvl: HEALTHY_PROTOCOL.tvl.map((p) => ({ ...p, date: 9e13 })) },
};
// The exposure scanner's catalog: which contract belongs to which protocol.
// A wallet in TOUCHED has one explorer transaction to the contract it maps to.
const CATALOG_URL = "https://catalog.example/protocols.json";
const exposed = (i) => "0x" + (0xe4905000 + i).toString(16).padStart(40, "0"); // synthetic
const CATALOG = { protocols: ["fixture-old-key", "name-and-audits", "fixture-exposed"].map((slug, i) => (
  { slug, name: slug, category: "Lending", contracts: [{ chain_id: 1, address: exposed(i), label: "Pool" }] })) };
const contractOf = (slug) => CATALOG.protocols.find((p) => p.slug === slug).contracts[0].address;
const TOUCHED = new Map();

const WEI_PER_USD = 400000000000000n; // ETH at 2500
let fault = null;         // a FAULTS key: every upstream fails that way
let llamaFault = null;    // a FAULTS key: only DeFiLlama's protocol endpoint fails
let explorerFault = null; // a FAULTS key: only the explorer (Etherscan) fails
let walletMode = "healthy"; // "healthy" | "empty" (every source answers "nothing")
globalThis.fetch = async (input, init) => {
  const u = String(input?.url || input);
  let host = "";
  try { host = new URL(u).hostname; } catch { /* not a URL */ }
  const on = (d) => host === d || host.endsWith("." + d);
  if (fault) return FAULTS[fault]();
  if (u === CATALOG_URL) return J(CATALOG);
  if (u.startsWith("https://api.llama.fi/protocol/")) {
    if (llamaFault) return FAULTS[llamaFault]();
    const slug = decodeURIComponent(u.split("/protocol/")[1]);
    return J(PROTOCOLS[slug] || HEALTHY_PROTOCOL);
  }
  if (u.startsWith("https://api.etherscan.io/v2/api")) {
    if (explorerFault) return FAULTS[explorerFault]();
    const q = new URL(u).searchParams;
    const action = q.get("action");
    const eth = q.get("chainid") === "1";
    const address = (q.get("address") || "").toLowerCase();
    if (TOUCHED.has(address) && (action === "txlist" || action === "tokentx")) {
      return eth && action === "txlist"
        ? J({ status: "1", message: "OK", result: [{ to: TOUCHED.get(address), timeStamp: String(nowSec() - DAY) }] })
        : J({ status: "0", message: "No transactions found", result: [] });
    }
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
  ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k", PROTOCOL_CATALOG_URL: CATALOG_URL };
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
// One exposure scan of a fresh synthetic wallet whose only transaction went to
// that protocol's catalogued contract. Returns the response and its only row.
const exposureOf = async (slug) => {
  const w = addr();
  TOUCHED.set(w, contractOf(slug));
  const r = await call(new Request(ORIGIN + "/api/exposure", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ wallet: w }) }));
  const rows = r.body?.exposures || [];
  return { ...r, rows, row: rows.length === 1 && rows[0].slug === slug ? rows[0] : null };
};
const unscoredRow = (e) => e.status === 200 && e.row && e.row.score === null && e.row.band === null && e.row.high_risk === false &&
  e.body.summary.unscored === 1 && e.body.summary.high_risk === 0 && e.body.summary.chain_errors === null;

const rowsOf = async (w) => (await env.HEALTH_DB.prepare("SELECT * FROM health_scores WHERE wallet = ? ORDER BY id").bind(w).all()).results || [];
const rowCount = async () => (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM health_scores").all()).results[0].n;
const raw = (k) => env.DEFI_CACHE.m.get(k)?.v ?? null;
// Every unexpired cache entry a score route owns, parsed.
const scoreEntries = () => [...env.DEFI_CACHE.m.entries()]
  .filter(([k, e]) => (k.startsWith("health:") || k.startsWith("score:")) && !(e.exp != null && clock >= e.exp))
  .map(([k, e]) => { const v = JSON.parse(e.v); return { k, v: k.startsWith("score:abstain:v2:") ? v.body : v }; });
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
  const labelled = scoreEntries().every(({ v }) => v.score === null && typeof v.reason === "string" && (v.scored === false || ["insufficient", "unavailable"].includes(v.status)));
  check("what the legacy wallet route did cache is a labelled abstention (scored:false, reason)", labelled, scoreEntries().map((e) => e.k));
  check("protocol abstentions have a separate five-minute cache, never a score or last-good copy",
    env.DEFI_CACHE.puts.filter((p) => p.k.startsWith("score:")).every((p) => p.k.startsWith("score:abstain:v2:") && p.ttl === 300), env.DEFI_CACHE.puts);
  check("GET /api/wallet-score wrote no score entry of its own", scoreEntries().every(({ k }) => k.startsWith("health:v2:") || k.startsWith("score:abstain:v2:")), scoreEntries().map((e) => e.k));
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
  // A readable body with one unreadable field: the dates of the TVL history.
  // This was a RangeError in the model, so HTTP 500 from the router.
  const S = await protocol("history-date-out-of-range");
  check("history dates no Date can hold: never HTTP 500; the other inputs still give their score",
    S.status === 200 && numeric(S.body?.score) && S.body.status === "observed" && S.body.coverage === 1, { status: S.status, body: S.body || S.text });
}
{
  // Only the explorer is down: DeFiLlama answers in full, both Etherscan reads
  // fail. Half the weight is unread, which is exactly the minimum coverage, so
  // the answer is a number. What must hold is that it is labelled.
  const ok = await protocol("fixture-explorer-up");
  const slug = "fixture-explorer-down";
  const key = env.ETHERSCAN_API_KEY;
  for (const kind of ["timeout", "HTTP 500", "non-JSON body", "has no API key"]) {
    if (kind in FAULTS) explorerFault = kind; else delete env.ETHERSCAN_API_KEY;
    const S = await protocol(slug + "-" + kind.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
    explorerFault = null; env.ETHERSCAN_API_KEY = key;
    const P = S.body?.pillars || {};
    check(`explorer ${kind}, DeFiLlama answering: never 'observed'; partial, with its coverage and a reason`,
      S.status === 200 && S.body.status === "partial" && S.body.reason === "inputs_missing" &&
      S.body.coverage < 1 && S.body.coverage >= S.body.min_coverage && numeric(S.body.score), S.body);
    check(`explorer ${kind}: contract age and source are unavailable by name, and the security pillar shows no number`,
      P.trust?.components.age.status === "unavailable" && P.trust.components.age.reason === "contract_age_unavailable" &&
      P.security?.status === "unavailable" && P.security.value === null && P.security.real === false &&
      P.security.components.source_verified.reason === "source_unavailable" && P.security.components.non_proxy.points === null, P);
    check(`explorer ${kind}: the number holds no points for the unread half (below the fully observed ${ok.body.score})`,
      numeric(S.body.score) && S.body.score < ok.body.score && S.body.score === Math.round(0.4 * P.trust.value + 0.3 * P.liveness.value), S.body.score);
  }
  // Decision 8 (docs/data-status.md), settled by the owner on 2026-12-16 (#551):
  // that partial score is cached for 120 s, not the six hours an observed one
  // gets. Within those 120 s it still replays, labelled, after the explorer is
  // back. Pinned so the cache rule cannot change without this check and the
  // document changing.
  explorerFault = "timeout";
  const S0 = await protocol(slug);
  const put = env.DEFI_CACHE.puts.filter((p) => p.k === "score:v2:" + slug).pop();
  const fullPut = env.DEFI_CACHE.puts.filter((p) => p.k === "score:v2:fixture-explorer-up").pop();
  explorerFault = null;
  const S1 = await protocol(slug);
  check("decision 8 (#551): a score computed while the explorer was down is cached for 120 s, an observed one for 6 h",
    put && fullPut && put.ttl === 120 && fullPut.ttl === 21600, { put, fullPut });
  check("decision 8: within those 120 s it replays after the explorer recovers, and the replay still says partial, why, and cached",
    S1.body.cached === true && S1.body.score === S0.body.score && S1.body.status === "partial" && S1.body.reason === "inputs_missing" &&
    S1.body.coverage === S0.body.coverage && S1.body.pillars.security.components.source_verified.reason === "source_unavailable", S1.body);
  clock += (put ? put.ttl : 0) * 1000 + 1000;
  const S2 = await protocol(slug);
  check("once that entry expires, the next reading with the explorer answering is fully observed",
    S2.body.cached === false && S2.body.status === "observed" && S2.body.coverage === 1 && S2.body.score === ok.body.score, S2.body);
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
  check("outage, after the cached scores expire: no number from the wallet route", noWalletNumber(P2), P2.body);
  // #124: inside the protocol_catalog budget of the freshness registry the
  // protocol route serves its last observed score, labelled stale with the
  // failure reason and its original as_of, never as observed.
  check("outage, after the cached scores expire: the protocol route serves only its last observed score, labelled stale",
    S2.status === 200 && S2.body.status === "stale" && S2.body.observed_status === S0.body.status &&
    S2.body.score === S0.body.score && S2.body.as_of === S0.body.as_of && S2.body.cached === true &&
    typeof S2.body.reason === "string" && S2.body.reason.length > 0, S2.body);
  clock += 3 * 86400 * 1000; // past the last observed copy's budget
  const S3 = await protocol(slug);
  check("outage, past the stale budget: no number from the protocol route", S3.status === 502 && noProtocolNumber(S3), S3.body);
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

  // The exposure scanner reads the same cache entry through its own function.
  // Only DeFiLlama is down here: the catalog and the explorer have to answer
  // for the scan to find the protocol at all.
  llamaFault = "timeout";
  const E = await exposureOf(slug);
  check("exposure scan in an outage: the protocol is found, and its row has no score, no band and no high_risk flag (score:v1: held 15 · red)",
    unscoredRow(E), { status: E.status, rows: E.rows, summary: E.body?.summary });
  check("exposure scan: the score:v1: entry is still there, so it was skipped rather than absent",
    JSON.parse(raw("score:v1:" + slug))?.score === 15, raw("score:v1:" + slug));
  llamaFault = null;

  const T = await exposureOf("name-and-audits");
  check("exposure scan: a withheld protocol score reaches the row as unscored, not as a low number", unscoredRow(T), { rows: T.rows, summary: T.body?.summary });

  // Control: the same wiring does carry a number when there is one, and reads
  // it from the current key while the upstream is down.
  const S3 = await protocol("fixture-exposed");
  llamaFault = "timeout";
  const C = await exposureOf("fixture-exposed");
  llamaFault = null;
  check("exposure scan, control: a score cached under score:v2: is what the row shows during the outage",
    numeric(S3.body.score) && C.row && C.row.score === S3.body.score && C.row.band === S3.body.band && C.body.summary.unscored === 0, { rows: C.rows, protocol: S3.body.score });
}

// --- 5. recovery ----------------------------------------------------------------------
{
  const w = addr(), w2 = addr(), slug = "fixture-recover";
  fault = "HTTP 500";
  const P0 = await walletPost(w), G0 = await walletGet(w2), S0 = await protocol(slug);
  check("recovery: starts from three answers without a number", noWalletNumber(P0) && noWalletNumber(G0) && noProtocolNumber(S0), [P0.body, G0.body, S0.body]);
  const held = env.DEFI_CACHE.puts.filter((p) => p.k === "health:v2:" + w).pop();
  check("recovery: wallet and protocol hold brief numeric-free abstentions, without a scored copy",
    held?.ttl === 120 && env.DEFI_CACHE.puts.some((p) => p.k === "score:abstain:v2:" + slug && p.ttl === 300) && raw("score:v2:" + slug) === null, held);

  fault = null; // upstreams answer again
  const S1 = await protocol(slug);
  check("recovery: inside five minutes the protocol replays its unavailable result with HTTP 502 and no number", S1.status === 502 && noProtocolNumber(S1) && S1.body.cached === true, S1.body);
  const G1 = await walletGet(w2);
  check("recovery: GET /api/wallet-score returns a number on the next valid reading", numeric(G1.body.score) && G1.body.scored !== false, G1.body);
  const P1 = await walletPost(w);
  check("recovery: inside its TTL the held abstention replays labelled, still without a number",
    P1.body.cached === true && noWalletNumber(P1) && typeof P1.body.reason === "string", P1.body);
  clock += (held ? held.ttl : 0) * 1000 + 1000;
  const P2 = await walletPost(w);
  check("recovery: once the abstention TTL has passed, POST /api/health-score returns a number",
    numeric(P2.body.score) && P2.body.cached === false && P2.body.persisted === true, P2.body);
  clock += 181 * 1000;
  const S2 = await protocol(slug);
  check("recovery: after the protocol abstention expires, a valid reading scores immediately", numeric(S2.body.score) && S2.body.cached === false, S2.body);
}

// Negative-cache envelopes are bounded and cannot replay a fabricated score.
{
  const body = { score: null, status: "unavailable", reason: "fixture" };
  const key = "score:abstain:v2:cache-guard";
  for (const patch of [{ body: { ...body, score: 15 } }, { body: { ...body, band: "red" } },
    { http_status: 200 }, { stored_at: Date.now() - 300000 }, { stored_at: Date.now() + 60000 }]) {
    await env.DEFI_CACHE.put(key, JSON.stringify({ body, http_status: 502, stored_at: Date.now(), ...patch }));
    check(`negative cache ignores invalid envelope ${JSON.stringify(patch)}`, await readProtocolAbstention(env, "cache-guard") === null);
  }
  let writes = 0;
  await cacheProtocolAbstention({ DEFI_CACHE: { put: () => { writes++; throw new Error("fixture cache failure"); } } }, "x", body, 502);
  check("negative cache write failure is best effort and does not throw", writes === 1);
  check("negative cache read failure is a miss", await readProtocolAbstention({ DEFI_CACHE: { get: () => { throw new Error("fixture cache failure"); } } }, "x") === null);
  await env.DEFI_CACHE.delete(key);
}

// --- 6. every stored row names its model ---------------------------------------------------
{
  const all = (await env.HEALTH_DB.prepare("SELECT source_json FROM health_scores").all()).results || [];
  check("every history row written by either wallet route carries the model identifier",
    all.length >= 4 && all.every((r) => { try { return JSON.parse(r.source_json).model === SCORE_MODEL_VERSION; } catch { return false; } }),
    all.map((r) => r.source_json.slice(0, 80)));
  // The writer the legacy route used stored rows with no model. It must have
  // no caller left: every INSERT goes through the wallet-score handler. Since
  // #532 (2026-12-17) it is not defined either, and no INSERT into
  // health_scores remains in the entry file.
  const index = ["worker/index.js", "worker/handlers/health-score.js"].map((f) => fs.readFileSync(path.join(root, f), "utf8")).join("\n");
  const callers = [...index.matchAll(/^.*\bpersistScore\(.*$/gm)].map((m) => m[0].trim());
  check("the unversioned legacy writer is gone from the entry file and the health-score handler (no definition, no caller)", callers.length === 0, callers);
  check("neither the entry file nor the health-score handler has an INSERT INTO health_scores of its own", !/INSERT INTO health_scores/.test(index));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
