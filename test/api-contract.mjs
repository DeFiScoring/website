// api.md is executable: every documented request is replayed against the real
// router and its documented response is checked against what comes back.
//
// The page used to document GET /v1/score/uniswap-v3, /v1/ai-assessment/… and
// /v1/health/…, none of which the worker has ever routed, with response
// bodies no handler produces. Prose review did not catch that, so the
// examples are now data the test reads.
//
// Format (defined here, used in api.md):
//
//   ```http                       <- a documented request: "METHOD /path?query"
//   GET /api/score/aave-v3           on the first line, optional "Name: value"
//   ```                              header lines after it
//
//   ```json                       <- its documented response, which must be the
//   // 200                           very next fenced block; the first line is
//   { "success": true, ... }         "// <status>" and the rest is JSON once
//   ```                              whole-line // comments are dropped
//
// An anonymous 429 cannot be produced by one request, so its status line must
// say which limit it shows ("// 429 — per-IP limit" or "// 429 — per-address
// limit"). The test then drives the real limiter into that state on a fresh
// KV — many requests from one IP for distinct addresses, or many IPs for one
// address — and replays the documented request. The body is the limiter's own.
// A keyed 429 is replayed against a fresh database where the documented key
// belongs to a Plus account whose daily budget has been spent.
//
// A "// <status>" json block with no ```http request in front of it is an
// error, and the per-IP, per-address and daily-budget 429s must all be shown.
//
// A request may carry a body: after the header lines, a blank line, then the
// body, as in an HTTP message.
//
// /api/v1 examples (§9, #157, #166) are replayed through the same router
// against the synthetic world in test/lib/v1-world.mjs, rebuilt for each
// request with a fresh KV, at that world's fixed clock, so no example depends
// on another's writes. A "// 503 — storage unavailable" example is replayed
// with a database whose every read throws. On top of the checks below, the
// fields an integrator branches on (V1_EXACT: status, error code, resolution,
// rank status and the like) must equal the real value wherever the example
// shows them, every V1_ROUTES row needs an example, and the cache headers the
// page promises (no-store on a 503, a day for a snapshot-addressed read) are
// checked.
//
// For each pair the test asserts the status, that every key the docs show
// exists in the real response at the same depth with the same JSON type, and
// that `success`, `error`, `scored` and `reason` match exactly (they are what
// an integrator branches on). Separately, every route the page mentions anywhere — prose,
// endpoint headings, curl/fetch URLs — must match a request that was
// executed, so a route cannot be described without being exercised.
//
// Only third-party HTTP is stubbed (DeFiLlama, Etherscan, price feeds,
// Snapshot); routing, rate limiting, API-key auth and the score engine are real.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { formatAlertWebhook } from "../worker/lib/alerts.js";
import { hashKey, QUOTA_KEY } from "../worker/lib/api-keys.js";
import { consumeQuota, tierLimit } from "../worker/lib/tiers.js";
import { V1_ROUTES } from "../worker/handlers/v1/index.js";
import { buildV1World, NOW as V1_NOW } from "./lib/v1-world.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "https://defiscoring.com";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const apiDocs = fs.readFileSync(path.join(root, "api.md"), "utf8");

// --- parse ------------------------------------------------------------------
const blocks = [...apiDocs.matchAll(/^```([\w-]*)[^\n]*\n([\s\S]*?)^```[ \t]*$/gm)]
  .map((m) => ({ lang: m[1], body: m[2], index: m.index }));
const stripComments = (s) => s.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");

const contracts = [];
const malformed = [];
blocks.forEach((b, i) => {
  if (b.lang !== "http") return;
  // Head and optional body are separated by the first blank line.
  const raw = b.body.replace(/^\s*\n/, "");
  const split = raw.search(/\n[ \t]*\n/);
  const head = split < 0 ? raw : raw.slice(0, split);
  const reqBody = split < 0 ? "" : raw.slice(split).trim();
  const lines = head.split("\n").map((l) => l.trim()).filter(Boolean);
  const reqLine = /^(GET|POST|PUT|PATCH|DELETE)\s+(\/\S*)$/.exec(lines[0] || "");
  const next = blocks[i + 1];
  const statusLine = next && next.lang === "json" ? /^\s*\/\/\s*(\d{3})\b([^\n]*)/.exec(next.body) : null;
  if (!reqLine || !statusLine) {
    malformed.push({ request: lines[0], hasRequestLine: !!reqLine, followedByJsonStatus: !!statusLine });
    return;
  }
  const headers = {};
  for (const l of lines.slice(1)) {
    const h = /^([A-Za-z-]+):\s*(.+)$/.exec(l);
    if (h) headers[h[1]] = h[2];
  }
  let response = null;
  try { response = JSON.parse(stripComments(next.body)); } catch (e) { response = { __parse_error: e.message }; }
  contracts.push({ method: reqLine[1], target: reqLine[2], headers, body: reqBody || undefined, status: Number(statusLine[1]), label: statusLine[2].trim(), response });
});

// A response example with a status line but no request in front of it is
// never replayed, so nothing would notice if it drifted from the code. The
// ambiguous anonymous 429 example was one: a bare json block that the parser
// skipped. Every status-bearing example must be paired with its request.
const orphans = blocks
  .filter((b, i) => b.lang === "json" && /^\s*\/\/\s*\d{3}\b/.test(b.body) && blocks[i - 1]?.lang !== "http")
  .map((b) => b.body.split("\n")[0].trim());

check("api.md documents its requests as ```http blocks", contracts.length >= 5, contracts.length);
check("every // <status> response example follows the ```http request it answers", orphans.length === 0, orphans);
check("every ```http block is a request line followed by a // <status> json response",
  malformed.length === 0, malformed);
for (const c of contracts) {
  check(`documented response for ${c.method} ${c.target} is valid JSON`, !c.response.__parse_error, c.response);
}

// --- coverage the page must keep ---------------------------------------------
const has = (pred) => contracts.some(pred);
check("documents a successful protocol score request",
  has((c) => c.method === "GET" && c.target.startsWith("/api/score/") && c.status === 200), null);
check("documents a protocol score error response",
  has((c) => c.target.startsWith("/api/score/") && c.status >= 400), null);
check("documents the wallet score with ?address=",
  has((c) => /^\/api\/wallet-score\?(.*&)?address=/.test(c.target) && c.status === 200), null);
check("documents the wallet score with the ?wallet= alias",
  has((c) => /^\/api\/wallet-score\?(.*&)?wallet=/.test(c.target) && c.status === 200), null);
check("documents a wallet score error response",
  has((c) => c.target.startsWith("/api/wallet-score") && c.status >= 400), null);
// Integrators branch on the exact error string, and each limit sends its own.
check("documents the anonymous per-IP 429",
  has((c) => c.status === 429 && !c.headers.Authorization && /\bper-IP\b/i.test(c.label)), null);
check("documents the anonymous per-address 429",
  has((c) => c.status === 429 && !c.headers.Authorization && /\bper-address\b/i.test(c.label)), null);
check("documents the keyed daily-budget 429",
  has((c) => c.status === 429 && c.headers.Authorization && c.response.error === "api_quota_exceeded"), null);

// --- third-party stubs -----------------------------------------------------
// One protocol DeFiLlama knows (aave-v3), every other slug is a DeFiLlama 404.
const PROTOCOL_CONTRACT = "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2";
const DAY = 86400;
const nowSec = () => Math.floor(Date.now() / 1000);
const llamaProtocol = {
  name: "Aave V3", category: "Lending", url: "https://aave.com",
  logo: "https://icons.llama.fi/aave-v3.png",
  address: "ethereum:" + PROTOCOL_CONTRACT,
  audits: "2", mcap: 4200000000,
  currentChainTvls: { Ethereum: 21000000000, Arbitrum: 1500000000, Base: 900000000 },
  tvl: Array.from({ length: 8 }, (_, i) => ({ date: nowSec() - (7 - i) * DAY, totalLiquidityUSD: 23000000000 + i * 50000000 })),
};

// The documented unscored example: no history, balance, positions or votes.
const EMPTY_WALLET = "0x00000000000000000000000000000000000000e1";

const realFetch = globalThis.fetch;
const unexpected = [];
globalThis.fetch = async (input, init) => {
  const u = String(input?.url || input);
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (new URL(u).origin === "https://api.llama.fi" && new URL(u).pathname.startsWith("/protocol/")) {
    return u.endsWith("/aave-v3") ? J(llamaProtocol) : J({ message: "Protocol not found" }, 404);
  }
  if (new URL(u).origin === "https://api.etherscan.io" && new URL(u).pathname === "/v2/api") {
    const q = new URL(u).searchParams;
    const action = q.get("action");
    const address = (q.get("address") || "").toLowerCase();
    if (address === EMPTY_WALLET || (q.get("data") || "").toLowerCase().includes(EMPTY_WALLET.slice(2))) {
      if (action === "txlist") return J({ status: "0", message: "No transactions found", result: [] });
      if (action === "balance") return J({ status: "1", message: "OK", result: "0" });
    }
    if (action === "getsourcecode") {
      return J({ status: "1", message: "OK", result: [{
        SourceCode: "contract InitializableImmutableAdminUpgradeabilityProxy {}",
        Proxy: "1", Implementation: "0x5faab9e1adbddad0a08734be8a52185fd6558e14",
        ContractName: "InitializableImmutableAdminUpgradeabilityProxy" }] });
    }
    if (action === "txlist") {
      // The protocol contract and the wallet both have history on Ethereum only.
      if (q.get("chainid") !== "1") return J({ status: "0", message: "No transactions found", result: [] });
      const age = address === PROTOCOL_CONTRACT ? 1300 : 900;
      return J({ status: "1", message: "OK", result: [{ timeStamp: String(nowSec() - DAY * age) }] });
    }
    if (action === "balance") {
      return J({ status: "1", message: "OK", result: q.get("chainid") === "1" ? "1500000000000000000" : "0" });
    }
    if (action === "tokentx") return J({ status: "0", message: "No token transfers found", result: [] });
    if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    return J({ status: "0", message: "NOTOK", result: "unsupported in stub" });
  }
  if (new Set(["api.coingecko.com", "pro-api.coingecko.com"]).has(new URL(u).hostname)) return J({});
  if (new Set(["api.llama.fi", "coins.llama.fi"]).has(new URL(u).hostname)) {
    const keys = decodeURIComponent(u.split("/current/")[1] || "").split(",");
    const coins = {};
    for (const k of keys) if (k === "coingecko:ethereum") coins[k] = { price: 3000, symbol: "ETH" };
    return J({ coins });
  }
  if (new URL(u).hostname.endsWith(".reservoir.tools")) {
    // /api/nfts (#123): the documented holder answers; the empty wallet's
    // provider is down, which must read as unavailable, not zero.
    if (u.includes(EMPTY_WALLET)) return J({ error: "down" }, 503);
    return J({ collections: [{ ownership: { tokenCount: "2" }, collection: {
      id: "0x" + "c".repeat(40), name: "Example Collection", floorAskPrice: { amount: { decimal: 0.5 } } } }] });
  }
  if (new URL(u).hostname === "hub.snapshot.org") {
    const voter = String(JSON.parse(init?.body || "{}")?.variables?.voter || "").toLowerCase();
    if (voter === EMPTY_WALLET) return J({ data: { votes: [] } });
    return J({ data: { votes: [
      { id: "v1", created: nowSec() - 40 * DAY, space: { id: "aave.eth" } },
      { id: "v2", created: nowSec() - 90 * DAY, space: { id: "uniswap" } },
    ] } });
  }
  unexpected.push(u);
  return J({});
};

// --- execute ---------------------------------------------------------------
const env = {
  HEALTH_DB: new D1("./migrations"),
  DEFI_CACHE: new KV(),
  ETHERSCAN_API_KEY: "stub",
  ALLOWED_ORIGINS: ORIGIN,
  SESSION_HMAC_KEY: "k",
};

const jsonType = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
// Every key the docs show must exist in the real body at the same path with the
// same JSON type. A documented null matches anything: it is how the page shows
// a field that is null for some inputs. A documented {} or [] must be empty in
// the real body too, so an empty example cannot vacuously pass.
function shapeMismatches(doc, real, at = "") {
  const out = [];
  // Arrays are checked element by element against the real elements at the
  // same index, so an empty container nested in an array element is held to
  // the same rule as one in an object.
  if (jsonType(doc) === "array" && jsonType(real) === "array") {
    doc.forEach((dv, i) => {
      const p = `${at}[${i}]`;
      if (i >= real.length) { out.push(`missing ${p}`); return; }
      out.push(...shapeMismatches({ _: dv }, { _: real[i] }, p).map((m) => m.replace(`${p}._`, p)));
    });
    return out;
  }
  if (jsonType(doc) !== "object" || jsonType(real) !== "object") return out;
  for (const [k, dv] of Object.entries(doc)) {
    const p = at ? `${at}.${k}` : k;
    if (!(k in real)) { out.push(`missing ${p}`); continue; }
    const rv = real[k];
    if (dv !== null && rv !== null && jsonType(dv) !== jsonType(rv)) {
      out.push(`${p}: documented ${jsonType(dv)}, real ${jsonType(rv)}`);
      continue;
    }
    // An empty documented container is a claim that it is empty, not a
    // wildcard: "pillars": {} used to pass against a real body carrying all
    // five pillar objects. Show the real entries, or document it truly empty.
    const docLen = dv === null ? null : jsonType(dv) === "array" ? dv.length : jsonType(dv) === "object" ? Object.keys(dv).length : null;
    const realLen = jsonType(rv) === "array" ? rv.length : jsonType(rv) === "object" ? Object.keys(rv).length : null;
    if (docLen === 0 && realLen > 0) {
      out.push(`${p}: documented empty ${jsonType(dv)}, real has ${realLen} entr${realLen === 1 ? "y" : "ies"}`);
      continue;
    }
    out.push(...shapeMismatches(dv, rv, p));
  }
  return out;
}

// Fill one anonymous rate-limit bucket for the documented request's route.
async function exhaustLimit(c, kind, runEnv) {
  for (let i = 1; i <= 200; i++) {
    const u = new URL(ORIGIN + c.target);
    const headers = { ...c.headers };
    if (kind === "ip") {
      // Same (anonymous) IP, a different, cheap-to-reject address each time,
      // so only the IP bucket fills.
      for (const k of ["address", "wallet"]) if (u.searchParams.has(k)) u.searchParams.set(k, "0xbad" + i);
    } else {
      // Same address from a different IP each time, so only its bucket fills.
      headers["CF-Connecting-IP"] = `198.51.100.${i}`;
    }
    const r = await worker.fetch(new Request(u, { method: c.method, headers }), runEnv, { waitUntil() {} });
    await r.text();
    if (r.status === 429) return true;
  }
  return false;
}

// Storage that cannot be read: a v1 read must answer a typed 503, never empty.
const BROKEN_DB = { prepare() { throw new Error("D1 unavailable (fixture)"); }, batch() { throw new Error("D1 unavailable (fixture)"); } };
const isV1 = (c) => c.target === "/api/v1" || c.target.startsWith("/api/v1/") || c.target.startsWith("/api/v1?");
// Fields an integrator branches on: where an /api/v1 example shows one, the
// real response must carry the same value at the same path. Separately, a
// documented null must be null in the real response, and a documented value
// must not be.
const V1_EXACT = new Set(["status", "code", "resolution", "rank", "rank_status", "measure", "schema_version",
  "state", "recorded", "marker", "decision", "metric", "reason", "by", "subject_id", "snapshot_id", "cap_status", "value", "unit"]);
function exactMismatches(doc, real, at = "") {
  const out = [];
  if (jsonType(doc) === "array" && jsonType(real) === "array") {
    doc.forEach((dv, i) => out.push(...exactMismatches(dv, real[i], `${at}[${i}]`)));
    return out;
  }
  if (jsonType(doc) !== "object" || jsonType(real) !== "object") return out;
  for (const [k, dv] of Object.entries(doc)) {
    const p = at ? `${at}.${k}` : k;
    if (!(k in real)) continue; // reported by shapeMismatches
    // In /api/v1 an unknown value is null with a reason, never a stand-in, so a
    // documented null is a promise, not a wildcard, and so is a documented value.
    if ((dv === null) !== (real[k] === null)) { out.push(`${p}: documented ${JSON.stringify(dv)}, real ${JSON.stringify(real[k])}`); continue; }
    if (V1_EXACT.has(k) && (dv === null || typeof dv !== "object") && dv !== real[k]) out.push(`${p}: documented ${JSON.stringify(dv)}, real ${JSON.stringify(real[k])}`);
    else out.push(...exactMismatches(dv, real[k], p));
  }
  return out;
}

const executed = [];
const v1Results = [];
for (const c of contracts) {
  let runEnv = env;
  const v1 = isV1(c);
  const storageDown = /\bstorage unavailable\b/i.test(c.label);
  if (storageDown) check(`${c.method} ${c.target}: a "storage unavailable" example is an /api/v1 503`, v1 && c.status === 503, c);
  if (v1) {
    const world = await buildV1World();
    runEnv = { ...env, HEALTH_DB: storageDown ? BROKEN_DB : world.db, DEFI_CACHE: new KV() };
  }
  const anon429 = c.status === 429 && !c.headers.Authorization;
  const keyed429 = c.status === 429 && !!c.headers.Authorization;
  if (keyed429) {
    // The documented key belongs to a Plus account whose daily budget is spent:
    // seed exactly that on a fresh database, spending the budget through the
    // same consumeQuota the API path charges, then replay the request.
    runEnv = { ...env, HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV() };
    const raw = c.headers.Authorization.replace(/^Bearer\s+/i, "");
    const t = Date.now();
    await runEnv.HEALTH_DB.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u-quota', '0x00000000000000000000000000000000000000aa', ?, ?)").bind(t, t).run();
    await runEnv.HEALTH_DB.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('u-quota', 'plus', 'active', ?, ?)").bind(t, t).run();
    await runEnv.HEALTH_DB.prepare("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at) VALUES ('k-quota', 'u-quota', 'docs', ?, ?, ?)").bind(raw.slice(0, 15), await hashKey(raw), t).run();
    const limit = tierLimit("plus", QUOTA_KEY);
    const spent = await consumeQuota(runEnv, "u-quota", "plus", QUOTA_KEY, limit);
    check(`${c.method} ${c.target}: the keyed daily budget (${limit}) can be spent`, spent.ok && spent.used === limit, spent);
  }
  if (anon429) {
    const ip = /\bper-IP\b/i.test(c.label), addr = /\bper-address\b/i.test(c.label);
    check(`429 example for ${c.method} ${c.target} names exactly one limit (per-IP or per-address)`,
      ip !== addr, c.label);
    if (ip !== addr) {
      runEnv = { ...env, DEFI_CACHE: new KV() };
      check(`${c.method} ${c.target}: the ${ip ? "per-IP" : "per-address"} limit can be exhausted`,
        await exhaustLimit(c, ip ? "ip" : "address", runEnv), null);
    }
  }
  const realNow = Date.now;
  if (v1) Date.now = () => V1_NOW;
  let res;
  try {
    res = await worker.fetch(
      new Request(ORIGIN + c.target, { method: c.method, headers: c.headers, body: c.body }), runEnv, { waitUntil() {} });
  } finally {
    Date.now = realNow;
  }
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { __non_json: text.slice(0, 80) }; }
  executed.push({ method: c.method, path: c.target.split("?")[0] });

  const label = `${c.method} ${c.target}` + (Object.keys(c.headers).length ? ` (with ${Object.keys(c.headers).join(", ")})` : "");
  check(`${label} → documented status ${c.status}`, res.status === c.status, { real: res.status, body });
  if (c.status === 429) check(`${label} → 429 sends Retry-After as documented`, !!res.headers.get("Retry-After"), null);
  for (const k of ["success", "error", "scored", "reason"]) {
    if (k in c.response) {
      check(`${label} → "${k}" is ${JSON.stringify(c.response[k])} as documented`,
        body[k] === c.response[k], { documented: c.response[k], real: body[k] });
    }
  }
  const miss = shapeMismatches(c.response, body);
  check(`${label} → every documented field is in the real response`, miss.length === 0, miss);
  if (v1) {
    v1Results.push({ c, res, body });
    // Snapshot reads (#179) keep the handler's own body until the envelope
    // ruling. They are still replayed, and a documented status or error matches.
    const pathOnly = c.target.split("?")[0];
    const ownShape = pathOnly === "/api/v1/snapshots" || pathOnly.startsWith("/api/v1/snapshots/");
    if (ownShape) {
      check(`${label} → snapshot read keeps the handler body (string status or error)`,
        (typeof body.status === "string" || typeof body.error === "string") && !("data" in body) && !("meta" in body), body);
    } else {
      check(`${label} → is the v1 envelope (data, meta, status, links)`, ["data", "meta", "status", "links"].every((k) => k in body), Object.keys(body));
    }
    const exact = exactMismatches(c.response, body);
    check(`${label} → every documented status, code, value and null an integrator branches on matches exactly`, exact.length === 0, exact);
    if (c.status >= 400 && !ownShape) check(`${label} → the error is typed (data.error.code)`, typeof body.data?.error?.code === "string", body.data);
  }
}
check("no documented request reached an unstubbed third party", unexpected.length === 0, unexpected);

// --- /api/v1 (§9, #157, #166) -------------------------------------------------
{
  const segs = (p) => p.split("/");
  const fits = (tpl, p) => segs(tpl).length === segs(p).length && segs(tpl).every((s, i) => /^\{.*\}$/.test(s) || s === segs(p)[i]);
  const documented = v1Results.map(({ c }) => ({ method: c.method, path: c.target.split("?")[0] }));
  const undocumented = V1_ROUTES.filter((r) => !documented.some((d) => d.method === r.method && fits(r.path, d.path) &&
    // a literal route (…/snapshots, …/history) is not documented by a broader template's example
    !V1_ROUTES.some((o) => o !== r && o.method === r.method && segs(o.path).length === segs(r.path).length && fits(o.path, d.path) &&
      segs(o.path).filter((s) => !/^\{/.test(s)).length > segs(r.path).filter((s) => !/^\{/.test(s)).length)));
  check("api.md §9 has a replayed example for every V1_ROUTES row", undocumented.length === 0, undocumented.map((r) => `${r.method} ${r.path}`));
  check("api.md §9 documents a 503 with storage unavailable", v1Results.some(({ c }) => c.status === 503 && /storage unavailable/i.test(c.label)), null);
  for (const { c, res } of v1Results.filter(({ c }) => c.status === 503)) {
    check(`${c.method} ${c.target} (503) → cache-control: no-store, as §9 says`, res.headers.get("cache-control") === "no-store", res.headers.get("cache-control"));
  }
  const writes = v1Results.filter(({ c }) => c.method !== "GET" && c.method !== "HEAD");
  check("api.md §9 documents a write (POST /api/v1/corrections)", writes.length > 0, null);
  for (const { c, res } of writes) {
    check(`${c.method} ${c.target} (${res.status}) → cache-control: no-store, as §9 says`, res.headers.get("cache-control") === "no-store", res.headers.get("cache-control"));
  }
  const pinnedReads = v1Results.filter(({ c }) => c.method === "GET" && /[?&]snapshot=/.test(c.target) && c.status === 200);
  check("api.md §9 documents a snapshot-addressed read", pinnedReads.length > 0, null);
  for (const { c, res } of pinnedReads) {
    check(`${c.method} ${c.target} → cached for five minutes, as §9 says`, /\bmax-age=300\b/.test(res.headers.get("cache-control") || ""), res.headers.get("cache-control"));
  }
  for (const { c, res } of v1Results.filter(({ c }) => c.method === "GET" && c.status === 200)) {
    check(`${c.method} ${c.target} → carries an ETag, as §9 says`, !!res.headers.get("etag"), null);
  }
  // No key, cookie or wallet: none of the v1 examples sends one.
  check("no /api/v1 example sends a key or a cookie", v1Results.every(({ c }) => !c.headers.Authorization && !c.headers.Cookie), null);
}

// --- every route the page mentions was executed ------------------------------
// Placeholders ({slug}, <address>, 0x71C7...) match any one path segment.
const mentions = new Map();
const addMention = (method, raw) => {
  const p = raw.split(/[?#]/)[0].replace(/[.,;:]+$/, "");
  if (p.startsWith("/")) mentions.set(`${method} ${p}`, { method, path: p });
};
for (const m of apiDocs.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[^\s`"'<>)\]]*)/g)) addMention(m[1], m[2]);
for (const m of apiDocs.matchAll(/<span class="endpoint">([^<]+)<\/span>/g)) addMention("ANY", m[1]);
for (const m of apiDocs.matchAll(/https:\/\/defiscoring\.com(\/api\/[^\s`"'<>)\]]*)/g)) addMention("GET", m[1]);

const isPlaceholder = (seg) => /^\{.*\}$|^<.*>$|\.\.\./.test(seg);
const matches = (mention, run) => {
  if (mention.method !== "ANY" && mention.method !== run.method) return false;
  const a = mention.path.split("/"), b = run.path.split("/");
  return a.length === b.length && a.every((s, i) => s === b[i] || isPlaceholder(s));
};
check("api.md mentions at least one route", mentions.size > 0, null);
for (const m of mentions.values()) {
  check(`api.md mentions ${m.method} ${m.path}, which a documented request executes`,
    executed.some((r) => matches(m, r)), m);
}

// --- outbound webhook body --------------------------------------------------
// Webhooks are outbound, so there is no request to replay; instead the
// documented body (the json block whose first line is "// alert.fired") is
// checked against what formatAlertWebhook builds for the same rule kind.
const hookBlock = blocks.find((b) => b.lang === "json" && /^\s*\/\/\s*alert\.fired\b/.test(b.body));
check("api.md documents the webhook body as a // alert.fired json block", !!hookBlock, null);
if (hookBlock) {
  let documented = null;
  try { documented = JSON.parse(stripComments(hookBlock.body)); } catch (e) { documented = { __parse_error: e.message }; }
  check("documented webhook body is valid JSON", !documented.__parse_error, documented);
  const rule = documented.rule || {};
  const real = formatAlertWebhook(
    { id: rule.id || "r", kind: rule.kind || "score_change", wallet_address: rule.wallet_address || "0x" },
    { fire: true, reason: documented.reason || "", snapshot: documented.snapshot ?? null });
  const miss = shapeMismatches(documented, real);
  check("every documented webhook field is one the delivery sends", miss.length === 0, miss);
  const undocumented = Object.keys(real).filter((k) => !(k in documented));
  check("the documented webhook body shows every top-level field the delivery sends",
    undocumented.length === 0, undocumented);
  check("documented webhook event name is the one the delivery sends", documented.event === real.event,
    { documented: documented.event, real: real.event });
}

globalThis.fetch = realFetch;
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
