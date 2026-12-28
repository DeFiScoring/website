// #173 — the legacy POST /api/health-score can no longer invent a score.
//
// Before: this route ran its own four-pillar model with no abstention gate.
// An address with no activity got 520 · Poor, an address scanned while every
// source was down got 575 · Poor from four neutral placeholders, a Snapshot
// GraphQL error read as zero votes, and each result was persisted with no
// model id — and the public badge displayed it. GET /api/wallet-score
// answered the same inputs with scored:false. Now the legacy route runs the
// same engine; these fixtures pin parity, persistence and the cache bump.
import fs from "node:fs";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { SCORE_MODEL_VERSION } from "../worker/lib/score.js";

const ORIGIN = "https://defiscoring.com";
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const ETH_USD = 2500;
const WEI_PER_USD = 400000000000000n;
// mode: "empty" (every source answers "nothing"), "down" (every upstream fails),
// "snapshot-error" (empty wallet, Snapshot answers a GraphQL error body), "healthy"
let mode = "empty";
const HEALTHY_USD = 3000;
const nowSec = () => Math.floor(Date.now() / 1000);

globalThis.fetch = async (input, init) => {
  const u = String(input?.url || input);
  let host = "";
  try { host = new URL(u).hostname; } catch { /* not a URL */ }
  const on = (d) => host === d || host.endsWith("." + d);
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (mode === "down") {
    if (on("snapshot.org") || on("etherscan.io") || on("coingecko.com") || on("llama.fi")) return J({ error: "down" }, 500);
    throw new TypeError("fetch failed");
  }
  if (u.startsWith("https://api.etherscan.io/v2/api")) {
    const q = new URL(u).searchParams;
    const action = q.get("action");
    const eth = q.get("chainid") === "1";
    if (action === "balance") {
      return J({ status: "1", message: "OK", result: (mode === "healthy" || mode === "partial") && eth ? String(BigInt(HEALTHY_USD) * WEI_PER_USD) : "0" });
    }
    if (action === "txlist") {
      if ((mode === "healthy" || mode === "partial") && eth) return J({ status: "1", message: "OK", result: [{ timeStamp: String(nowSec() - 86400 * 700) }] });
      return J({ status: "0", message: "No transactions found", result: [] });
    }
    if (action === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    return J({ status: "0", message: "No records found", result: [] });
  }
  if (on("coingecko.com")) {
    const q = new URL(u).searchParams;
    const ids = (q.get("ids") || "").split(",");
    const out = {};
    if (ids.includes("ethereum")) out.ethereum = { usd: ETH_USD };
    return J(out);
  }
  if (on("llama.fi")) return J({ coins: {} });
  if (on("snapshot.org")) {
    if (mode === "partial") return J({ error: "down" }, 503);
    if (mode === "snapshot-error") return J({ errors: [{ message: "Too many requests" }] });
    if (mode === "healthy") return J({ data: { votes: Array.from({ length: 4 }, (_, i) => ({ id: "v" + i, created: nowSec() - 86400 * (10 + i), space: { id: "s" + i } })) } });
    return J({ data: { votes: [] } });
  }
  if (init && typeof init.body === "string" && init.body.includes("jsonrpc")) {
    const body = JSON.parse(init.body);
    const one = (r) => ({ jsonrpc: "2.0", id: r.id, result: "0x" + "0".repeat(64 * 6) });
    return J(Array.isArray(body) ? body.map(one) : one(body));
  }
  return J({});
};

const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ETHERSCAN_API_KEY: "stub",
  ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: "k" };
// Record every KV put (key, ttl) and every SQL statement prepared, so the
// abstention TTL (#551: 120 s for a wallet) and the absence of any INSERT can be
// asserted directly, not only through a row count the schema also guards.
const puts = [];
{ const put = env.DEFI_CACHE.put.bind(env.DEFI_CACHE);
  env.DEFI_CACHE.put = (k, v, o) => { puts.push({ k, ttl: o?.expirationTtl ?? null, v }); return put(k, v, o); }; }
const prepared = [];
{ const prep = env.HEALTH_DB.prepare.bind(env.HEALTH_DB);
  env.HEALTH_DB.prepare = (sql) => { prepared.push(sql); return prep(sql); }; }
let n = 0;
const addr = () => "0x" + (0xab000 + ++n).toString(16).padStart(40, "0");
let ip = 0;
const call = (req) => {
  req.headers.set("CF-Connecting-IP", "198.51.100." + (++ip % 250));
  return worker.fetch(req, env, { waitUntil() {} });
};
async function legacy(wallet) {
  const res = await call(new Request(ORIGIN + "/api/health-score", {
    method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: JSON.stringify({ wallet }) }));
  return { status: res.status, json: await res.json() };
}
async function current(wallet) {
  const res = await call(new Request(ORIGIN + "/api/wallet-score?wallet=" + wallet));
  return { status: res.status, json: await res.json() };
}
async function rows(wallet) {
  const r = await env.HEALTH_DB.prepare("SELECT score, source_json FROM health_scores WHERE wallet = ?").bind(wallet).all();
  return r.results || [];
}
async function badge(wallet) {
  const res = await call(new Request(ORIGIN + "/badge/" + wallet + ".svg"));
  return res.text();
}

const MOVING = (fs.readFileSync("docs/api-migration.md", "utf8").split("## Moving off `POST /api/health-score`")[1] || "").split("\n## ")[0];
const CASES = [
  ["empty wallet", "empty", false, "no_onchain_history"],
  ["every source failing", "down", false, "data_unavailable"],
  ["Snapshot error body", "snapshot-error", false, "no_onchain_history"],
  ["healthy wallet", "healthy", true, null],
];
for (const [name, m, scored, reason] of CASES) {
  mode = m;
  const a = addr(), b = addr();
  const putsBefore = puts.length, prepBefore = prepared.length;
  const L = await legacy(a);
  const legacyPuts = puts.slice(putsBefore), legacySql = prepared.slice(prepBefore);
  const C = await current(b);
  check(`${name}: legacy route answers 200`, L.status === 200 && L.json.success === true, L);
  // #180: the migration notes name every field that exists on one of the two routes only.
  const only = (x, y) => Object.keys(x).filter((k) => !(k in y));
  const undocumented = [...only(L.json, C.json), ...only(C.json, L.json)].filter((k) => !MOVING.includes("`" + k + "`"));
  check(`${name}: the migration notes name every field the two routes do not share`, MOVING.length > 500 && undocumented.length === 0, undocumented);
  check(`${name}: legacy and /api/wallet-score agree on scored (${scored}) and reason (${reason})`,
    L.json.scored === C.json.scored && (L.json.reason || null) === (C.json.reason || null) &&
    (L.json.scored !== false) === scored && (L.json.reason || null) === reason,
    { legacy: [L.json.scored, L.json.reason, L.json.score], current: [C.json.scored, C.json.reason, C.json.score] });
  // S02-N44: numeric contract on both score surfaces: no NaN/Infinity text, scores are integers in
  // 300..850 or null, coverage and pillar weights in [0, 1], weights summing to 1.
  for (const [route, j] of [["legacy", L.json], ["wallet-score", C.json]]) {
    const bad = [];
    (function walk(v, at) {
      if (typeof v === "number" && !Number.isFinite(v)) bad.push(at);
      else if (typeof v === "string" && /^(NaN|-?Infinity|undefined)$/.test(v)) bad.push(at + "=" + v);
      else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, at + "." + k);
    })(j, route);
    const w = Object.values(j.pillars || {}).map((p) => p.weight);
    check(`${name}: ${route} numbers are finite, score an integer in 300..850 or null, coverage and weights in [0,1] (S02-N44)`,
      bad.length === 0 && (j.score === null || (Number.isInteger(j.score) && j.score >= 300 && j.score <= 850)) &&
      (j.coverage == null || (j.coverage >= 0 && j.coverage <= 1)) && w.every((x) => x >= 0 && x <= 1) &&
      Math.abs(w.reduce((a, b) => a + b, 0) - 1) < 1e-9, { bad, score: j.score, coverage: j.coverage, w });
  }
  if (!scored) {
    check(`${name}: no number (was 520 / 575 · Poor)`, L.json.score === null && L.json.persisted === false, { score: L.json.score });
    check(`${name}: zero rows written`, (await rows(a)).length === 0, await rows(a));
    check(`${name}: no INSERT INTO health_scores was even prepared (the code guard, not the schema, stops it)`,
      !legacySql.some((q) => /INSERT\s+INTO\s+health_scores/i.test(q)), legacySql.filter((q) => /INSERT/i.test(q)));
    const held = legacyPuts.filter((p) => p.k === "health:v2:" + a);
    check(`${name}: the labelled abstention is cached under health:v2 for exactly 120 s (#551) and holds no number or band`,
      held.length === 1 && held[0].ttl === 120 && JSON.parse(held[0].v).score === null && JSON.parse(held[0].v).score_band === "unscored",
      held.map((p) => ({ ttl: p.ttl, v: String(p.v).slice(0, 120) })));
    check(`${name}: badge reads as unscanned`, /no scan yet/.test(await badge(a)));
    // S02-N15: the same shape /api/wallet-score answers with (production-compatible), band "unscored",
    // and every pillar that was not read is labelled real:false (its 50 is the shared placeholder, not a reading).
    const pl = L.json.pillars || {}, pc = C.json.pillars || {};
    check(`${name}: unscored answer keeps the legacy fields and matches /api/wallet-score's pillars and band`,
      ["wallet", "score", "score_band", "pillars", "adjustments", "persisted", "history", "cached"].every((k) => k in L.json) &&
      L.json.score_band === "unscored" && C.json.score_band === "unscored" &&
      JSON.stringify(Object.keys(pl).sort()) === JSON.stringify(Object.keys(pc).sort()) &&
      Object.keys(pl).every((k) => pl[k].value === pc[k].value && pl[k].real === pc[k].real),
      { band: L.json.score_band, legacy: pl, current: pc });
    if (reason === "data_unavailable") {
      check(`${name}: with every source down no pillar claims a reading`, Object.values(pl).every((p) => p.real === false), pl);
    }
  } else {
    check(`${name}: still returns a number and model`, typeof L.json.score === "number" && L.json.model === SCORE_MODEL_VERSION &&
      typeof L.json.coverage === "number", { score: L.json.score, model: L.json.model });
    const r = await rows(a);
    check(`${name}: the persisted row carries the model id`, r.length === 1 && JSON.parse(r[0].source_json).model === SCORE_MODEL_VERSION &&
      JSON.parse(r[0].source_json).source === "health-score", r);
    const h = await call(new Request(`${ORIGIN}/api/health-score/${a}/history`));
    const hist = await h.json();
    const pts = hist.history || hist.points || hist.rows || [];
    check(`${name}: history reports the model, not null`, pts.length >= 1 && pts.every((p) => p.model === SCORE_MODEL_VERSION), hist);
    check(`${name}: legacy field names kept`, ["wallet", "score", "score_band", "pillars", "adjustments", "persisted", "history", "cached"]
      .every((k) => k in L.json), Object.keys(L.json));
  }
}
{
  // One provider fails (Snapshot 503), the rest are healthy: the answer may carry
  // a number, but it is labelled partial with inputs_failed, nothing is stored in
  // D1, and the cached copy keeps the label when it is replayed.
  mode = "partial";
  const a = addr();
  const putsBefore = puts.length, prepBefore = prepared.length;
  const L = await legacy(a);
  const sql = prepared.slice(prepBefore), cached = puts.slice(putsBefore).filter((p) => p.k === "health:v2:" + a);
  check("one provider down: the answer is labelled partial and names the failed input",
    L.json.status === "partial" && Array.isArray(L.json.inputs_failed) && L.json.inputs_failed.length > 0, { status: L.json.status, failed: L.json.inputs_failed });
  check("one provider down: no health_scores row and no INSERT prepared",
    (await rows(a)).length === 0 && !sql.some((q) => /INSERT\s+INTO\s+health_scores/i.test(q)), sql.filter((q) => /INSERT/i.test(q)));
  const v = cached[0] ? JSON.parse(cached[0].v) : null;
  check("one provider down: any cached copy keeps status partial and inputs_failed (it cannot replay as complete)",
    cached.length <= 1 && (!v || (v.status === "partial" && Array.isArray(v.inputs_failed) && v.inputs_failed.length > 0)), v && { status: v.status, failed: v.inputs_failed });
  // Owner decision (#551, 2026-12-16): a partial result is cached for the brief
  // 120 s TTL, like an abstention, not the 1800 s score TTL.
  check("one provider down: the partial copy is cached for exactly 120 s (#551 owner decision)",
    cached.length === 1 && cached[0].ttl === 120, cached.map((p) => p.ttl));
  mode = "healthy";
  const R = await legacy(a);
  check("one provider down, replayed from cache: still partial, still not persisted",
    R.json.status === "partial" && (await rows(a)).length === 0, { status: R.json.status, cached: R.json.cached });
}
{
  mode = "snapshot-error";
  const L = await legacy(addr());
  check("Snapshot error body: governance is real:false on this route", L.json.pillars && L.json.pillars.governance &&
    L.json.pillars.governance.real === false, L.json.pillars && L.json.pillars.governance);
}
{
  // A number cached under the old key before the fix is never served.
  mode = "empty";
  const a = addr();
  await env.DEFI_CACHE.put("health:v1:" + a, JSON.stringify({ success: true, wallet: a, score: 520, score_band: "poor", pillars: {} }));
  const L = await legacy(a);
  check("a health:v1: payload cached before the fix is not replayed", L.json.score === null && L.json.cached === false, L.json);
  const again = await legacy(a);
  check("the abstention replays from health:v2: labelled, still no number", again.json.cached === true && again.json.score === null &&
    again.json.scored === false, again.json);
}
{
  // Every row written by any route after the fix carries a model id.
  const all = (await env.HEALTH_DB.prepare("SELECT source_json FROM health_scores").all()).results || [];
  check("100% of rows written carry a model identifier", all.length > 0 && all.every((r) => {
    try { return typeof JSON.parse(r.source_json).model === "string"; } catch { return false; }
  }), all.length);
}

{
  // The frontends stop asking the legacy route for a number and stop drawing one when it abstains.
  const { readFileSync, readdirSync } = await import("node:fs");
  const dash = readFileSync(new URL("../assets/js/dashboard.js", import.meta.url), "utf8");
  check("dashboard.js no longer falls back to POST /api/health-score", !/\/api\/health-score["'`]/.test(dash));
  const hs = readFileSync(new URL("../assets/js/health-score.js", import.meta.url), "utf8");
  check("health-score.js handles scored:false before drawing a number", /scored\s*===\s*false/.test(hs));
  const ob = readFileSync(new URL("../assets/js/onboarding.js", import.meta.url), "utf8");
  // Owner decision 2026-12-23 (#180): the route is deprecated, so no script of ours may POST to it.
  const dir = new URL("../assets/js/", import.meta.url);
  const posts = (src) => /\/api\/health-score["'`]/.test(src);
  const callers = readdirSync(dir, { recursive: true }).filter((f) => f.endsWith(".js") && posts(readFileSync(new URL(f.replaceAll("\\", "/"), dir), "utf8")));
  check("no browser script posts to the deprecated /api/health-score", callers.length === 0, callers);
  check("the caller check sees a post when there is one", posts('fetch(base + "/api/health-score", { method: "POST" })') && !posts('fetch("/api/health-score/" + w + "/history")'));
  check("both former callers read GET /api/wallet-score", [hs, ob].every((s) => s.includes('/api/wallet-score?wallet=" + encodeURIComponent(wallet)')));
  check("onboarding.js handles scored:false before drawing a number", /scored\s*===\s*false/.test(ob));
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
