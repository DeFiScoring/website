// #124 — one causal fixture: a provider outage followed from the source to
// every place its data lands, for one wallet, on one clock.
//
//   source failure (DeFiLlama, Reservoir, wallet RPC; then Etherscan)
//     → protocol score cache / last-good copy → GET /api/score
//     → exposure index (POST /api/exposure) → risk badge
//     → NFT reader (GET /api/nfts)
//     → wallet score (GET /api/wallet-score) → persisted row → alert evaluation
//     → RWA Asset Risk Score (client) → report snapshot → JSON / CSV / PDF / HTML
//
// Each failure kind (timeout, HTTP error, malformed body) is run through the
// same timeline; then partial, verified-empty (observed_zero) and conflicting
// sources. Stale evidence must keep its own time and source and must never
// introduce holdings. Only provider HTTP/RPC is stubbed: the worker, the
// browser modules and the snapshot library are the real files.
//
// Found by this fixture, fixed in their own PRs and merged here:
//   - a partial wallet scan exported as complete, or as "no holdings, $0"
//     (assets/js/rwa-report-snapshot.js, #120);
//   - an outage changing the wallet score, which was stored, so score_change
//     fired on the outage and again on recovery (worker/lib/score-inputs.js).
// Without those two fixes, 5 of the checks here fail.
//
// Release evidence (#83, #106): the outputs are also collected, as received, into a
// release-evidence/1 bundle and judged by scripts/release-gates.mjs (#314): the
// no_fabrication gate and the data_status, genuine_zero, freshness (at each value's own
// time, with the worker/lib/freshness.js budgets), withheld and export_reproducible
// contracts. CAUSAL_EVIDENCE_OUT=<file> writes the bundle. Gates owned elsewhere
// (control_plane, provenance, top-25, workflows, restore) are left without evidence and
// must not read as passing. On the first run this found four #119 gaps in real
// outputs, fixed in their own PRs: exposure rows without source (#362); an NFT
// response without reason, coverage, as_of or source (#281); a partial holdings scan
// without coverage and a module as_of that was a bare date (#390).
//
// Synthetic names and values only.
import fs from "node:fs";
import vm from "node:vm";
import { D1 } from "./d1.mjs";
import worker from "../worker/index.js";
import { evaluateRule } from "../worker/lib/alerts.js";
import { reconcile, findVocabularyViolations, fromWalletReason } from "../worker/lib/data-status.js";
import { DATASETS } from "../worker/lib/freshness.js";
import { evaluate, contentHash, BUNDLE_SCHEMA } from "../scripts/release-gates.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 500)));
}

// ---- one clock for the worker, the KV and the browser modules ---------------------------
const T0 = Date.parse("2026-12-09T12:00:00Z");
let clock = T0;
// `new Date()` must follow the clock too, or the outputs carry the real time.
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [clock])); }
  static now() { return clock; }
};
const HOUR = 3600e3, DAY = 24 * HOUR;
class TtlKV {
  constructor() { this.m = new Map(); }
  async get(k, type) {
    const e = this.m.get(k);
    if (!e) return null;
    if (e.exp != null && clock >= e.exp) { this.m.delete(k); return null; }
    return type === "json" ? JSON.parse(e.v) : e.v;
  }
  async put(k, v, o = {}) { this.m.set(k, { v: String(v), exp: o.expirationTtl ? clock + o.expirationTtl * 1000 : null }); }
  async delete(k) { this.m.delete(k); }
  async list() { return { keys: [...this.m.keys()].map((name) => ({ name })) }; }
}

// ---- the wallet and what the sources say about it --------------------------------------
const W = "0x00000000000000000000000000000000000000c1";
const LEND = "0x" + "e7".repeat(20);                    // the protocol contract the wallet used
const TOKEN = "0x7712c34205737192402172409a8f7ccef8aa2aec"; // an RWA token address the client scans
const SLUG = "causal-lend", RWA_SLUG = "causal-fund";
const sec = () => Math.floor(clock / 1000);
const tvlHist = (v) => Array.from({ length: 8 }, (_, i) => ({ date: sec() - (7 - i) * 86400, totalLiquidityUSD: v * (0.96 + i * 0.005) }));
let lendTvl = 1.5e9;
const COL = { ownership: { tokenCount: "3" }, collection: { id: "0x" + "d".repeat(40), name: "Causal Col", floorAskPrice: { amount: { decimal: 0.2 } } } };
const fac = (rating) => ({ rating, as_of: "2026-10-01", review_by: "2027-06-01", source: "fixture://doc/" + rating });
const EVIDENCE = { schema: "rwa-evidence/1", dataset_version: "fixture", max_age_days: 365, assets: [{
  id: "ast_causal", name: "Causal Fund", issuer: "Causal Issuer", match: { tokens: [TOKEN], llama_slugs: [RWA_SLUG] },
  factors: { issuer: fac("strong"), nav: fac("adequate"), redemption: fac("strong"), custody: fac("adequate"), oracle: fac("strong") } }] };

// Source state. `fail[host]` is a failure kind; `empty` makes every source affirm zero.
const fail = {};
let empty = false;
let nftBaseDown = false;
let evidenceMode = "present";   // "present" | "unknown_issuer" (no record for the held token) | "absent" (404)
const calls = [];
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
function failure(kind, malformedBody) {
  if (kind === "timeout") { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }
  if (kind === "http") return J({ error: "down" }, 503);
  if (kind === "malformed") return new Response(malformedBody, { status: 200, headers: { "content-type": "application/json" } });
  throw new Error("unknown failure kind " + kind);
}
async function source(input, init) {
  const u = String(input?.url || input);
  let url; try { url = new URL(u, "https://defiscoring.com/"); } catch { throw new Error("bad url " + u); }
  const host = url.hostname;
  calls.push(host);
  if (url.pathname.endsWith("/rwa-evidence.json")) {
    if (evidenceMode === "absent") return J({ error: "not found" }, 404);
    if (evidenceMode === "unknown_issuer") return J({ ...EVIDENCE, assets: [] });
    return J(EVIDENCE);
  }
  if (host === "catalog.test") {
    return J({ protocols: [{ slug: SLUG, name: "Causal Lend", category: "Lending", contracts: [{ chain_id: 1, address: LEND, label: "pool" }] }] });
  }
  if (host === "api.llama.fi") {
    if (url.pathname.startsWith("/protocol/")) {
      if (fail.llama) return failure(fail.llama, "null");
      if (decodeURIComponent(url.pathname.slice(10)) !== SLUG) return J({ message: "Protocol not found" }, 404);
      const t = empty ? 0 : lendTvl;
      return J({ name: "Causal Lend", category: "Lending", audits: "2", mcap: 7.5e8, address: "ethereum:" + LEND,
        currentChainTvls: { Ethereum: t }, tvl: tvlHist(t) });
    }
    if (url.pathname === "/protocols") {
      if (fail.llama) return failure(fail.llama, '{"not":"an array"}');
      return J([{ name: "Causal Fund", slug: RWA_SLUG, category: "RWA", tvl: empty ? 0 : 5e8 }]);
    }
  }
  if (host === "reservoir.tools" || host.endsWith(".reservoir.tools")) {
    if (fail.reservoir) return failure(fail.reservoir, '{"collections":"nope"}');
    if (nftBaseDown && host === "api-base.reservoir.tools") return failure("timeout");
    return J({ collections: empty ? [] : [COL] });
  }
  if (host === "api.etherscan.io") {
    if (fail.etherscan) return failure(fail.etherscan, "null");
    const q = url.searchParams, a = q.get("action"), addr = (q.get("address") || "").toLowerCase();
    if (a === "txlist" && addr === W && q.get("chainid") === "1") {
      return J({ status: "1", message: "OK", result: [{ to: LEND, timeStamp: String(sec() - 400 * 86400), isError: "0" }] });
    }
    if (a === "txlist" && addr === LEND) {   // the contract's first transaction (protocol age input)
      return J({ status: "1", message: "OK", result: [{ to: LEND, timeStamp: String(sec() - 900 * 86400), isError: "0" }] });
    }
    if (a === "balance" && addr === W) return J({ status: "1", message: "OK", result: empty ? "0" : "1000000000000000000" });
    if (a === "getsourcecode") return J({ status: "1", message: "OK", result: [{ SourceCode: "contract X {}", Proxy: "0", ContractName: "X" }] });
    if (q.get("action") === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });   // lending pools answer: no position
    if (q.get("module") === "account") return J({ status: "0", message: "No transactions found", result: [] });
    return J({ status: "0", message: "No records found", result: [] });
  }
  if (host === "hub.snapshot.org") {
    if (fail.etherscan) return failure(fail.etherscan, "null");   // the wallet's sources fail together in this fixture
    return J({ data: { votes: [] } });
  }
  if (host === "api.coingecko.com" || host === "coins.llama.fi") {
    if (fail.prices) return failure(fail.prices, "null");
    if (host === "api.coingecko.com" && url.pathname.endsWith("/simple/price")) {
      const ids = (url.searchParams.get("ids") || "").split(","), vs = url.searchParams.get("vs_currencies") || "usd";
      return J(Object.fromEntries(ids.filter((id) => id === "ethereum").map((id) => [id, { [vs]: 3000 }])));
    }
    return J({});
  }
  return J({});
}
globalThis.fetch = source;

// ---- worker ------------------------------------------------------------------------------
const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new TtlKV(), ETHERSCAN_API_KEY: "stub",
  ALLOWED_ORIGINS: "https://defiscoring.com", SESSION_HMAC_KEY: "k", PROTOCOL_CATALOG_URL: "https://catalog.test/protocols.json" };
let ip = 0;
async function call(path, init) {
  const req = new Request("https://defiscoring.com" + path, init);
  req.headers.set("CF-Connecting-IP", "198.51.100." + (++ip % 250));
  const res = await worker.fetch(req, env, { waitUntil() {}, passThroughOnException() {} });
  let body = null; try { body = await res.json(); } catch {}
  return { status: res.status, body, cache: res.headers.get("cache-control") };
}
const protocol = () => call("/api/score/" + SLUG);
async function exposure() {
  await env.DEFI_CACHE.delete("exposure:v3:" + W);
  const r = await call("/api/exposure", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ wallet: W }) });
  return { ...r, row: r.body && Array.isArray(r.body.exposures) ? r.body.exposures.find((e) => e.slug === SLUG) || null : null };
}
const nfts = (chains = "ethereum") => call(`/api/nfts?wallet=${W}&chains=${chains}`);
// #760: the default scan scope. A ?chains= filtered scan is no longer persisted, so it can feed
// neither history nor the alert snapshot this test compares; only Ethereum holds data here anyway.
const walletScore = async () => { await env.DEFI_CACHE.m.forEach((_, k) => { if (/score|wallet/i.test(k) && !/^score:(v2|lastgood)/.test(k)) env.DEFI_CACHE.m.delete(k); }); return call(`/api/wallet-score?wallet=${W}`); };
async function scoreRows() {
  const r = await env.HEALTH_DB.prepare("SELECT score FROM health_scores WHERE wallet = ? ORDER BY computed_at").bind(W).all();
  return (r.results || []).map((x) => x.score);
}
// The cron's input for score rules is the last persisted row (worker/handlers/cron.js fetchWalletState).
async function alertTick(rule) {
  const rows = await scoreRows();
  const state = { score: rows.length ? { value: rows[rows.length - 1] } : null, health: null, prices: {}, approvals: [], protocol_events: [] };
  const res = evaluateRule(rule, state);
  rule.last_value = JSON.stringify(res.snapshot || null);
  return res;
}

// ---- badge (assets/js/risk-badge.js) -------------------------------------------------------
const BADGE = fs.readFileSync(new URL("../assets/js/risk-badge.js", import.meta.url), "utf8");
async function badge(apiResult) {
  const el = { attrs: { "data-protocol": SLUG }, className: "", innerHTML: "", title: "",
    getAttribute(k) { return this.attrs[k]; }, setAttribute(k, v) { this.attrs[k] = v; }, hasAttribute() { return true; } };
  const document = { readyState: "complete", head: { appendChild() {} }, body: {},
    createElement() { return {}; }, getElementById() { return null; }, querySelectorAll() { return [el]; } };
  const sandbox = { document, fetch: async () => ({ status: apiResult.status, json: async () => apiResult.body }) };
  sandbox.window = sandbox;
  vm.runInNewContext(BADGE, sandbox);
  await new Promise((r) => setTimeout(r, 5));
  return { text: el.innerHTML.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim(), state: el.attrs["data-status"], aria: el.attrs["aria-label"] || "" };
}

// ---- RWA asset score → report snapshot → four formats ---------------------------------------
const RWA_SRC = fs.readFileSync(new URL("../assets/js/rwa-asset-score.js", import.meta.url), "utf8");
const SNAP_SRC = fs.readFileSync(new URL("../assets/js/rwa-report-snapshot.js", import.meta.url), "utf8");
const GRADES_SRC = fs.readFileSync(new URL("../assets/js/rwa-grade-bands.js", import.meta.url), "utf8");   // #523: shared grade/tier table
const R = (() => { const m = { exports: {} }; const ctx = { module: m }; vm.runInNewContext(GRADES_SRC, ctx); vm.runInNewContext(SNAP_SRC, ctx); return m.exports; })();
let rpc = "up";   // "up" | "down" | "flaky" | "garbage"
const provider = { n: 0, async request({ params }) {
  if (rpc === "down") throw new Error("rpc unreachable");
  if (rpc === "flaky" && this.n++ % 2) throw new Error("rpc dropped");
  if (rpc === "garbage") return "not-hex";
  return params[0].to.toLowerCase() === TOKEN && !empty ? "0x" + (10n ** 18n).toString(16).padStart(64, "0") : "0x" + "0".repeat(64);
} };
async function rwaReport() {
  const el = () => ({ innerHTML: "", addEventListener() {} });
  const els = { "rwa-score-container": el(), "rwa-protocols-list": el(), "rwa-refresh-btn": el() };
  const published = { modules: {}, holdings: null };
  const window = {
    console: { warn() {}, log() {} }, fetch: source,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    dispatchEvent() { return true; },
    document: { readyState: "complete", getElementById: (id) => els[id] || null, addEventListener() {} },
    DefiWallet: { address: W, provider, on() {} },
    DefiRwaReport: { publishModule(k, r) { published.modules[k] = r; }, publishHoldings(h) { published.holdings = h; } },
    Date, Promise, Object, Array, Math, JSON, Number, String, RegExp, Error, Response, isNaN, isFinite, parseInt, BigInt,
  };
  window.window = window;
  vm.runInNewContext(GRADES_SRC, window);
  vm.runInNewContext(RWA_SRC, window);
  await window.DefiRWAScore.render();
  const snap = R.buildSnapshot({ wallet: W, generated_at: new Date(clock).toISOString(), modules: published.modules, holdings: published.holdings });
  return { api: window.DefiRWAScore, published, snap,
    json: JSON.parse(R.toJson(snap)), csv: R.toCsv(snap), pdf: JSON.stringify(R.toPdfModel(snap)), html: R.toHtmlSummary(snap) };
}
const rule = () => ({ kind: "score_change", params: { delta: 50, direction: "either" }, last_value: null });

// ---- release evidence (#83, #106): the real outputs above, in the #314 bundle shape ---------
// Every entry is a payload this fixture actually received from the worker or the browser
// modules; nothing is typed in by hand. The bundle is evaluated by scripts/release-gates.mjs
// at the end, and written out when CAUSAL_EVIDENCE_OUT names a file.
const EV = { no_fabrication: [], data_status: [], genuine_zero: [], freshness: [], withheld: [], exports: [] };
const valueOf = (label, o, value) => ({ label, status: o.status, value: value === undefined ? (o.value ?? null) : value,
  as_of: o.as_of ?? null, source: o.source ?? null, reason: o.reason ?? null,
  ...(typeof o.coverage === "number" ? { coverage: o.coverage } : {}) });
function evidence(kind, entry) { EV[kind].push(entry); }
function freshAt(label, dataset, output) { evidence("freshness", { label, dataset, at: new Date(clock).toISOString(), output }); }
const nftOut = (n) => ({ status: n.body.status, value: n.body.totalNfts, score: null, reason: n.body.reason ?? null,
  as_of: n.body.as_of ?? null, source: n.body.source ?? "reservoir", cached: n.cache !== "no-store",
  ...(typeof n.body.coverage === "number" ? { coverage: n.body.coverage } : {}) });
const exportOut = (j) => ({ status: j.holdings.status, value: j.holdings.total_usd, reason: j.holdings.reason ?? null,
  as_of: j.holdings.as_of ?? null, source: j.holdings.source ?? null, rows: j.holdings.rows,
  ...(typeof j.holdings.coverage === "number" ? { coverage: j.holdings.coverage } : {}) });
function exportEvidence(label, r) {
  // Two independent renderings of the one frozen snapshot, per format.
  const twice = (f) => [f(r.snap), f(r.snap)];
  evidence("exports", { label, snapshot: r.snap, snapshot_hash: contentHash(r.snap), renderings: {
    json: twice(R.toJson), csv: twice(R.toCsv), pdf: twice((x) => JSON.stringify(R.toPdfModel(x))), html: twice(R.toHtmlSummary) } });
}

// =============================================================================================
// T0 · every source answers
// =============================================================================================
const p0 = await protocol();
const e0 = await exposure();
const n0 = await nfts();
const s0 = await walletScore();
const r0 = await rwaReport();
const alert = rule();
const a0 = await alertTick(alert);
check("T0 · protocol observed with a score, as_of and source", p0.status === 200 && p0.body.status === "observed" &&
  typeof p0.body.score === "number" && p0.body.as_of === new Date(T0).toISOString() && !!p0.body.source, p0.body);
check("T0 · exposure row observed with the same score", e0.row && e0.row.status === "observed" && e0.row.score === p0.body.score, e0.row);
check("T0 · NFTs observed: 3 tokens on Ethereum", n0.body.status === "observed" && n0.body.totalNfts === 3, n0.body);
check("T0 · wallet scored and persisted once", s0.body.scored === true && (await scoreRows()).length === 1, s0.body);
check("T0 · alert bootstraps on the observed score without firing", !a0.fire && a0.snapshot && a0.snapshot.score === s0.body.score, a0);
check("T0 · RWA: asset score observed, the wallet holds the token", r0.published.modules.assetRisk.status === "observed" &&
  typeof r0.published.modules.assetRisk.value === "number" && r0.published.holdings.rows.length === 1, r0.published);
check("T0 · export: the same module value in JSON, CSV, PDF and HTML", (() => {
  const v = r0.published.modules.assetRisk.value;
  return r0.json.modules.assetRisk.value === v && new RegExp("module,assetRisk," + v + ",observed").test(r0.csv.replace(/"/g, "")) &&
    r0.pdf.includes(String(v)) && r0.html.includes(String(v));
})(), { csv: r0.csv.slice(0, 400) });
const LAST_GOOD_T0 = await env.DEFI_CACHE.get("score:lastgood:v2:" + SLUG, "json");
evidence("data_status", valueOf("T0 protocol score", p0.body, p0.body.score));
evidence("data_status", valueOf("T0 RWA asset module, as exported", r0.json.modules.assetRisk));
freshAt("T0 protocol score", "protocol_catalog", valueOf("T0 protocol score", p0.body, p0.body.score));
exportEvidence("T0 RWA report", r0);

// =============================================================================================
// T1 · the same outage, once per failure kind
// =============================================================================================
for (const kind of ["timeout", "http", "malformed"]) {
  clock = T0 + 7 * HOUR;                                   // past the 6 h score cache and the 300 s NFT cache
  Object.assign(fail, { llama: kind, reservoir: kind });
  rpc = "down";
  const p = await protocol();
  const e = await exposure();
  const b = await badge(p);
  const n = await nfts();
  const r = await rwaReport();
  // Each failure kind must exercise its own upstream response. #551 now
  // permits brief abstention replays, tested separately in unavailable-inputs.
  await env.DEFI_CACHE.delete("score:abstain:v2:causal-unseen");
  const fresh = await call("/api/score/causal-unseen");   // a protocol with no last observed score
  const tag = `T1 ${kind}`;
  const cond = kind === "http" ? "error" : kind;
  check(`${tag} · a protocol with no last observed score is unavailable, not a number`,
    fresh.status === 502 && fresh.body.status === "unavailable" && fresh.body.score === null, fresh.body);
  evidence("no_fabrication", { path: "protocol", condition: cond, output: fresh.body });
  evidence("no_fabrication", { path: "protocol", condition: "stale", output: p.body });
  evidence("no_fabrication", { path: "nft", condition: cond, output: nftOut(n) });
  evidence("no_fabrication", { path: "asset", condition: cond, output: { score: r.published.modules.assetRisk.score ?? null, ...valueOf("asset", r.published.modules.assetRisk) } });
  evidence("no_fabrication", { path: "export", condition: cond, output: exportOut(r.json) });
  evidence("genuine_zero", { label: `nft ${kind}`, path: "nft", upstream: "unreadable", output: nftOut(n) });
  evidence("genuine_zero", { label: `rwa holdings, rpc down (${kind})`, path: "export", upstream: "unreadable", output: exportOut(r.json) });
  evidence("withheld", { label: `protocol without last-good (${kind})`, output: fresh.body });
  evidence("withheld", { label: `RWA asset module (${kind})`, output: { score: r.published.modules.assetRisk.value ?? null,
    status: r.published.modules.assetRisk.status, reason: r.published.modules.assetRisk.reason } });
  evidence("data_status", valueOf(`${tag} protocol stale`, p.body, p.body.score));
  evidence("data_status", valueOf(`${tag} exposure row`, e.row, e.row && e.row.score));
  evidence("data_status", nftOut(n));
  evidence("data_status", exportOut(r.json));
  freshAt(`${tag} protocol stale at 7h`, "protocol_catalog", valueOf("p", p.body, p.body.score));
  if (kind === "timeout") exportEvidence("T1 RWA report (outage)", r);
  check(`${tag} · protocol: stale, T0 score, T0 as_of, T0 source, age 7h, reason names the failure`, p.status === 200 &&
    p.body.status === "stale" && p.body.score === p0.body.score && p.body.as_of === p0.body.as_of &&
    p.body.source === p0.body.source && p.body.age_seconds === 7 * 3600 && /^upstream_/.test(p.body.reason), p.body);
  check(`${tag} · last-good copy not rewritten by the failure`,
    JSON.stringify(await env.DEFI_CACHE.get("score:lastgood:v2:" + SLUG, "json")) === JSON.stringify(LAST_GOOD_T0));
  check(`${tag} · exposure row stale with the T0 score and as_of`, e.row && e.row.status === "stale" &&
    e.row.score === p0.body.score && e.row.as_of === p0.body.as_of, e.row);
  check(`${tag} · badge 'Stale · 7h', aria-label carries the T0 time`, /Stale · 7h/.test(b.text) && b.state === "stale" &&
    b.aria.includes(p0.body.as_of), b);
  check(`${tag} · NFTs unavailable, totals null (not 0), not cacheable`, n.body.status === "unavailable" &&
    n.body.totalNfts === null && n.body.totalFloorEth === null && n.cache === "no-store", n.body);
  check(`${tag} · RWA: no asset score published (the TVL factor has no source)`,
    r.published.modules.assetRisk.status !== "observed" && r.published.modules.assetRisk.value == null, r.published.modules.assetRisk);
  check(`${tag} · RWA: wallet scan unavailable, no rows carried over from T0`,
    r.published.holdings.status === "unavailable" && r.published.holdings.rows.length === 0, r.published.holdings);
  check(`${tag} · export: holdings total null (not $0) and no T0 token row, in JSON and CSV`,
    r.json.holdings.total_usd === null && r.json.holdings.rows.length === 0 &&
    !/causal|0x7712/i.test(r.csv.split("\n").filter((l) => !l.startsWith("#")).slice(1).join("\n").replace(/^module,.*$/gm, "")), r.json.holdings);
  check(`${tag} · export: the T0 module value appears in no format`, (() => {
    const v = String(r0.published.modules.assetRisk.value);
    return r.json.modules.assetRisk.value === null && !new RegExp("module,assetRisk," + v).test(r.csv.replace(/"/g, "")) &&
      !r.html.includes(">" + v + "<");
  })(), r.json.modules.assetRisk);
  check(`${tag} · every status word in every payload is in the vocabulary`,
    [p.body, e.body, n.body, r.json].every((x) => findVocabularyViolations(x).length === 0),
    [p.body, e.body, n.body, r.json].map((x) => findVocabularyViolations(x)).flat().slice(0, 3));
  for (const k of Object.keys(fail)) delete fail[k];
  rpc = "up";
}

// Wallet sources fail too: the wallet score abstains, nothing is persisted, and the alert holds.
{
  clock = T0 + 7 * HOUR + 60e3;
  fail.etherscan = "http"; fail.prices = "http";
  const before = await scoreRows();
  const s = await walletScore();
  const a = await alertTick(alert);
  check("T1 wallet · not an observed score: withheld, or partial with the failed inputs named", (s.body.scored === false && s.body.score === null) ||
    (s.body.status === "partial" && Array.isArray(s.body.inputs_failed) && s.body.inputs_failed.length > 0), s.body);
  check("T1 wallet · no row persisted for the outage (was: a different number stored)", JSON.stringify(await scoreRows()) === JSON.stringify(before), await scoreRows());
  check("T1 wallet · alert does not fire and keeps the T0 snapshot", !a.fire && a.snapshot && a.snapshot.score === s0.body.score, a);
  const stored = JSON.stringify(await scoreRows()) !== JSON.stringify(before);
  // An abstaining wallet score keeps `scored` / `reason` and carries no
  // `status` of its own (main, #551); the published mapping is
  // fromWalletReason() (docs/data-status.md, "Mapping of existing fields").
  const labelled = s.body.scored === false && s.body.status == null ? { ...s.body, status: fromWalletReason(s.body.reason) } : s.body;
  check("T1 wallet · an abstention maps to a vocabulary status through fromWalletReason", s.body.scored !== false ||
    ["unavailable", "insufficient"].includes(labelled.status), { reason: s.body.reason, status: labelled.status });
  if (s.body.score === null) evidence("withheld", { label: "wallet score, wallet sources down", output: { ...labelled, stored } });
  evidence("no_fabrication", { path: "wallet", condition: s.body.status === "partial" ? "partial" : "error", output: { ...labelled, cached: stored } });
  delete fail.etherscan; delete fail.prices;
}

// =============================================================================================
// T2 · beyond the stale budget: the freshness registry withholds protocol_catalog
// after 3 days (#146), so day 4 is unavailable though inside the old 7-day draft budget
// =============================================================================================
{
  clock = T0 + 4 * DAY;
  fail.llama = "http";
  const p = await protocol();
  const e = await exposure();
  const b = await badge(p);
  check("T2 · protocol unavailable (502), no score", p.status === 502 && p.body.status === "unavailable" && p.body.score === null, p.body);
  check("T2 · exposure row unavailable, no score or band", e.row && e.row.status === "unavailable" && e.row.score === null && e.row.band === null, e.row);
  check("T2 · badge 'Unavailable', no number", b.state === "unavailable" && !/\b\d{2,3}\b/.test(b.text), b);
  evidence("withheld", { label: "protocol past the registry budget", output: p.body });
  evidence("withheld", { label: "exposure row past the registry budget", output: e.row });
  evidence("no_fabrication", { path: "protocol", condition: "error", output: p.body });
  // The last observed score is past withhold: an evaluator holding the T0 copy must not call it usable.
  freshAt("T0 last-good copy at day 4", "protocol_catalog", { ...valueOf("lg", LAST_GOOD_T0, LAST_GOOD_T0.score), status: p.body.status, value: null, reason: p.body.reason });
  delete fail.llama;
}

// =============================================================================================
// T3 · recovery: observed again; the alert compares against the last observed score
// =============================================================================================
{
  clock = T0 + 8 * DAY + 60e3;
  const p = await protocol();
  const n = await nfts();
  const s = await walletScore();
  const a = await alertTick(alert);
  const r = await rwaReport();
  check("T3 · protocol observed again with a fresh as_of", p.body.status === "observed" && p.body.as_of === new Date(clock).toISOString(), p.body);
  check("T3 · NFTs observed again", n.body.status === "observed" && n.body.totalNfts === 3, n.body);
  check("T3 · alert compares against the T0 score: unchanged score, no fire", s.body.scored === true && !a.fire &&
    a.snapshot.score === s.body.score && s.body.score === s0.body.score, { s: s.body.score, a });
  check("T3 · RWA module observed again with the T0 value", r.published.modules.assetRisk.status === "observed" &&
    r.published.modules.assetRisk.value === r0.published.modules.assetRisk.value);
}

// =============================================================================================
// Partial: one NFT chain and half the wallet reads fail
// =============================================================================================
{
  nftBaseDown = true; rpc = "flaky"; provider.n = 0;
  const n = await nfts("ethereum,base");
  const r = await rwaReport();
  check("partial · NFTs partial, totals over the answering chain only", n.body.status === "partial" && n.body.totalNfts === 3 &&
    n.body.chains_observed === 1 && n.body.chains_requested === 2, n.body);
  check("partial · RWA scan partial; export keeps partial in every format, never complete",
    r.published.holdings.status === "partial" && r.json.holdings.status === "partial" && r.json.holdings.total_status === "partial" &&
    /holdings,total_usd,[^,]*,partial/.test(r.csv) && !/Wallet scanned: no RWA holdings found/.test(r.html + r.pdf), { x: r.json.holdings });
  check("partial · the export keeps the scan's own provenance: source, ISO as_of, reason and coverage of the reads that answered",
    r.json.holdings.source === "wallet:eth_call" && !Number.isNaN(Date.parse(r.json.holdings.as_of)) &&
    r.json.holdings.reason === "some_calls_failed" && r.json.holdings.coverage === r.published.holdings.coverage &&
    r.json.holdings.coverage > 0 && r.json.holdings.coverage < 1 && r.json.holdings.coverage_basis === "reported", r.json.holdings);
  evidence("no_fabrication", { path: "nft", condition: "partial", output: nftOut(n) });
  evidence("no_fabrication", { path: "export", condition: "partial", output: exportOut(r.json) });
  evidence("data_status", nftOut(n));
  evidence("data_status", exportOut(r.json));
  nftBaseDown = false; rpc = "up";
}

// =============================================================================================
// Garbage RPC answers are a failure, not a zero balance
// =============================================================================================
{
  rpc = "garbage";
  const r = await rwaReport();
  check("malformed RPC · a non-hex balance is not read as zero holdings", r.published.holdings.status !== "observed_zero" &&
    r.json.holdings.total_usd !== 0, r.published.holdings);
  evidence("no_fabrication", { path: "export", condition: "malformed", output: exportOut(r.json) });
  evidence("genuine_zero", { label: "rwa holdings, non-hex RPC answer", path: "export", upstream: "unreadable", output: exportOut(r.json) });
  rpc = "up";
}

// =============================================================================================
// Verified empty: every source affirms zero — zero is reported as an observed zero
// =============================================================================================
{
  clock += 7 * HOUR;
  empty = true;
  const p = await protocol();
  const n = await nfts();
  const r = await rwaReport();
  check("observed_zero · protocol TVL is an observed zero, not unavailable", p.body.inputs && p.body.inputs.tvl_usd &&
    p.body.inputs.tvl_usd.status === "observed_zero", p.body.inputs);
  check("observed_zero · NFTs observed_zero, totals 0, publicly cacheable", n.body.status === "observed_zero" &&
    n.body.totalNfts === 0 && /^public/.test(n.cache), n.body);
  check("observed_zero · RWA scan observed_zero; export total 0 with status observed_zero",
    r.published.holdings.status === "observed_zero" && r.json.holdings.total_usd === 0 && r.json.holdings.status === "observed_zero", r.json.holdings);
  evidence("no_fabrication", { path: "nft", condition: "empty", output: nftOut(n) });
  evidence("no_fabrication", { path: "export", condition: "empty", output: exportOut(r.json) });
  evidence("genuine_zero", { label: "protocol TVL, upstream answered 0", path: "protocol", upstream: "verified_empty",
    output: { status: p.body.inputs.tvl_usd.status, value: p.body.inputs.tvl_usd.value } });
  evidence("genuine_zero", { label: "nft, no collections", path: "nft", upstream: "verified_empty", output: nftOut(n) });
  evidence("genuine_zero", { label: "rwa holdings, zero balance", path: "export", upstream: "verified_empty", output: exportOut(r.json) });
  evidence("data_status", nftOut(n));
  evidence("data_status", exportOut(r.json));
  freshAt("observed-zero NFTs", "nft_floor", nftOut(n));
  empty = false;
}

// =============================================================================================
// RWA unknown issuer, and an absent evidence source: the score is withheld, never a default,
// and the wallet's holding is still listed (identity kept) without a value
// =============================================================================================
for (const mode of ["unknown_issuer", "absent"]) {
  evidenceMode = mode;
  const r = await rwaReport();
  const m = r.json.modules.assetRisk;
  check(`${mode} · RWA asset score withheld: no value, no grade, non-usable status with a reason`,
    m.value === null && !["observed", "partial", "stale"].includes(m.status) && !!m.reason &&
    r.published.modules.assetRisk.grade == null, { m, pub: r.published.modules.assetRisk });
  check(`${mode} · no format shows the T0 module value; composite excludes the module`,
    !new RegExp("module,assetRisk," + r0.published.modules.assetRisk.value).test(r.csv.replace(/"/g, "")) &&
    !(r.json.composite.included_modules || []).includes("assetRisk"), r.json.composite);
  check(`${mode} · the held token is still listed with its contract and quantity, unpriced, no USD value`,
    r.json.holdings.rows.length === 1 && r.json.holdings.rows[0].contract === TOKEN &&
    r.json.holdings.rows[0].quantity_raw === (10n ** 18n).toString() && r.json.holdings.rows[0].value_usd === null, r.json.holdings.rows);
  evidence("withheld", { label: `RWA asset module, evidence ${mode}`, output: { score: m.value, status: m.status, reason: m.reason, grade: r.published.modules.assetRisk.grade ?? null } });
  evidence("no_fabrication", { path: "asset", condition: mode === "absent" ? "error" : "empty", output: { score: m.score ?? null, ...valueOf("asset", m) } });
}
evidenceMode = "present";

// =============================================================================================
// Conflicting sources: abstain everywhere the value would go
// =============================================================================================
{
  const c = reconcile([{ value: 1.5e9, source: "a", as_of: "2026-12-09" }, { value: 1.0e9, source: "b", as_of: "2026-12-09" }], { tolerance: 0.05 });
  const b = await badge({ status: 200, body: { success: true, status: c.status, score: null, reason: c.reason } });
  const snap = R.buildSnapshot({ wallet: W, generated_at: new Date(clock).toISOString(),
    modules: { assetRisk: { status: c.status, value: c.value, reason: c.reason, as_of: "2026-12-09", source: "a,b" } },
    holdings: { status: "observed_zero", rows: [], as_of: "2026-12-09", source: "wallet-scan" } });
  const j = JSON.parse(R.toJson(snap));
  const a = evaluateRule({ kind: "score_change", params: { delta: 50, direction: "either" }, last_value: JSON.stringify({ score: 700 }) },
    { score: c.value == null ? null : { value: c.value } });
  check("conflicting · reconcile abstains (value null, sources_disagree)", c.status === "conflicting" && c.value === null, c);
  check("conflicting · badge 'Sources disagree', no number", /Sources disagree/.test(b.text) && !/\b\d{2,3}\b/.test(b.text), b);
  check("conflicting · export keeps the status and no value; composite excludes it",
    j.modules.assetRisk.status === "conflicting" && j.modules.assetRisk.value === null &&
    !(j.composite.included || []).includes("assetRisk"), j.modules.assetRisk);
  check("conflicting · alert holds the last observed score", !a.fire && a.held === true && a.snapshot.score === 700, a);
  evidence("no_fabrication", { path: "asset", condition: "conflicting", output: { score: j.modules.assetRisk.score ?? null, ...valueOf("asset", j.modules.assetRisk) } });
}

// =============================================================================================
// Release evidence (#83, #106): the outputs above, through the #314 evaluator
// =============================================================================================
{
  const budgets = Object.fromEntries(Object.entries(DATASETS).map(([k, b]) => [k, { stale_after_ms: b.stale_after_ms, withhold_after_ms: b.withhold_after_ms }]));
  const bundle = {
    schema: BUNDLE_SCHEMA,
    $comment: "Generated by test/causal-outage.mjs from real worker and browser-module outputs under stubbed providers. Synthetic wallet and names.",
    candidate: { sha: process.env.GITHUB_SHA || "working-tree", label: "causal-outage fixture" },
    evaluated_at: new Date(clock).toISOString(),
    flags: { risk_snapshots: false, top25_ranking: false, research_views: false },
    gates: { no_fabrication: { cases: EV.no_fabrication } },
    contracts: {
      data_status: { values: EV.data_status },
      genuine_zero: { cases: EV.genuine_zero },
      withheld: { cases: EV.withheld },
      export_reproducible: { exports: EV.exports },
    },
  };
  const report = evaluate(bundle);
  const show = (x) => x && (x.failures || x.reason || x.status);
  check(`evidence · no_fabrication passes on ${EV.no_fabrication.length} real outage outputs (paths: ${[...new Set(EV.no_fabrication.map((c) => c.path))].join(", ")})`,
    report.gates.no_fabrication.status === "pass" && new Set(EV.no_fabrication.map((c) => c.path)).size === 5, show(report.gates.no_fabrication));
  for (const k of ["data_status", "genuine_zero", "withheld", "export_reproducible"]) {
    check(`evidence · contract ${k} passes on the real outputs`, report.contracts[k].status === "pass", show(report.contracts[k]));
  }
  // Freshness is judged at the time each value was served, against the registry's budgets.
  const fr = EV.freshness.map((x) => ({ x, r: evaluate({ schema: BUNDLE_SCHEMA, evaluated_at: x.at,
    contracts: { freshness: { budgets, cases: [{ label: x.label, dataset: x.dataset, output: x.output }] } } }).contracts.freshness }));
  check(`evidence · contract freshness passes for ${fr.length} values at their own time, with the registry budgets`,
    fr.length >= 4 && fr.every(({ r }) => r.status === "pass"), fr.filter(({ r }) => r.status !== "pass").map(({ r }) => r.failures));
  // The gates other sessions own are reported, not faked: they have no evidence here.
  check("evidence · gates without evidence here are not reported as passing", ["control_plane"].every((g) => report.gates[g].status === "error") &&
    ["provenance", "top25_reconciliation", "workflows", "restore_rehearsal"].every((g) => report.gates[g].status === "not_applicable"), report.gates);
  // Negative control: the evaluator sees these fields. Put back one pre-#123 answer (0 NFTs for an
  // outage) and one pre-#120 export (the T0 row under an outage) and the same bundle blocks.
  const bad = JSON.parse(JSON.stringify(bundle));
  const nft = bad.gates.no_fabrication.cases.find((c) => c.path === "nft" && c.condition === "timeout");
  Object.assign(nft.output, { status: "observed", value: 0, as_of: bundle.evaluated_at, source: "reservoir" });
  const ex = bad.gates.no_fabrication.cases.find((c) => c.path === "export" && c.condition === "timeout");
  ex.output.rows = [{ symbol: "CAUSAL", value_usd: 3000 }];
  bad.contracts.genuine_zero.cases.find((c) => c.upstream === "unreadable" && c.path === "nft").output = { status: "observed_zero", value: 0 };
  const badReport = evaluate(bad);
  check("evidence · negative control: a zero for an outage and a carried-over row are blocked",
    badReport.result === "fail" && badReport.gates.no_fabrication.status === "fail" && badReport.contracts.genuine_zero.status === "fail" &&
    badReport.gates.no_fabrication.failures.some((f) => /nft\/timeout/.test(f)) && badReport.gates.no_fabrication.failures.some((f) => /export\/timeout.*valued rows/.test(f)),
    badReport.gates.no_fabrication);
  if (process.env.CAUSAL_EVIDENCE_OUT) {
    fs.writeFileSync(process.env.CAUSAL_EVIDENCE_OUT, JSON.stringify({ ...bundle, freshness_at_time: EV.freshness, budgets }, null, 2) + "\n");
    console.log("wrote " + process.env.CAUSAL_EVIDENCE_OUT);
  }
}

globalThis.Date = RealDate;
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
