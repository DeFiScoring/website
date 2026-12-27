// #119 — data-status vocabulary and protocol-score abstention.
//
// Boots the real worker/index.js; only DeFiLlama and Etherscan are stubbed.
// Before #119 a name-only DeFiLlama body scored 15/100 "red" (an unknown 7-day
// TVL change earned the full 50 stability points), a malformed body did the
// same, a JSON null body was an HTTP 500, and every one of those was cached for
// six hours with no status. Each fixture below pins the replacement behaviour.
//
// The KV shim here honours expirationTtl against a controllable clock — the
// shared test/d1.mjs shim ignores TTL (#82) — so the cache budget for scores
// and the last-observed (stale) copy is tested, not assumed. A withheld score
// uses a separate five-minute, numeric-free cache (owner policy #551).
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import worker from "../worker/index.js";
import {
  STATUS, STATUSES, STATUS_VERSION, statusValue, isStatus, findVocabularyViolations, fromWalletReason,
} from "../worker/lib/data-status.js";
import {
  readLlamaInputs, scoreComponents, contractInputs, composeProtocolScore, COMPONENT_WEIGHTS, MIN_COVERAGE,
} from "../worker/lib/protocol-score.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// --- clock + TTL-aware KV ----------------------------------------------------
let clock = Math.floor(Date.now() / 60000) * 60000; // starts at the reading: a fixed past date would make every history an old one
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

// --- upstream fixtures ---------------------------------------------------------
const DAY = 86400;
const sec = () => Math.floor(clock / 1000);
const CONTRACT = "0x00000000000000000000000000000000000c0de1";
const hist = (vals) => vals.map((v, i) => ({ date: sec() - (vals.length - 1 - i) * DAY, totalLiquidityUSD: v }));
const HEALTHY = {
  name: "Fixture Healthy", category: "Lending", address: "ethereum:" + CONTRACT,
  audits: "2", mcap: 750_000_000,
  currentChainTvls: { Ethereum: 1_500_000_000 },
  tvl: hist([1.4e9, 1.4e9, 1.42e9, 1.43e9, 1.45e9, 1.46e9, 1.48e9, 1.5e9]),
};
const FIXTURES = {
  "name-only": { kind: "json", body: { name: "Fixture Protocol" } },
  "malformed-array": { kind: "json", body: [] },
  "malformed-string": { kind: "json", body: "oops" },
  "malformed-null": { kind: "json", body: null },
  "non-json": { kind: "text", body: "<html>gateway</html>" },
  "http-500": { kind: "status", status: 500 },
  "timeout": { kind: "throw" },
  "tvl-zero": { kind: "json", body: { name: "Zero", audits: "0", currentChainTvls: { Ethereum: 0 }, tvl: hist([0, 0, 0, 0, 0, 0, 0, 0]) } },
  "one-point": { kind: "json", body: { name: "One", audits: "1", mcap: 5e6, currentChainTvls: { Ethereum: 1e6 }, tvl: hist([1e6]) } },
  "no-contract": { kind: "json", body: { ...HEALTHY, name: "No Contract", address: null } },
  "healthy": { kind: "json", body: HEALTHY },
  "flaky": { kind: "json", body: HEALTHY },
  "etherscan-down": { kind: "json", body: { ...HEALTHY, name: "Etherscan Down" } },
  // Healthy but for the dates of its history points, which no Date can hold.
  "history-date-out-of-range": { kind: "json", body: { ...HEALTHY, name: "Bad Dates", tvl: HEALTHY.tvl.map((p) => ({ ...p, date: 9e13 })) } },
};
let flakyDown = false;
let etherscanDown = false;
const fetchLog = [];
globalThis.fetch = async (input) => {
  const u = String(input?.url || input);
  fetchLog.push(u);
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
  if (u.startsWith("https://api.llama.fi/protocol/")) {
    const slug = decodeURIComponent(u.split("/protocol/")[1]);
    const f = FIXTURES[slug];
    if (!f) return J({ message: "Protocol not found" }, 404);
    if (slug === "flaky" && flakyDown) return J({ error: "down" }, 503);
    if (f.kind === "throw") throw new Error("The operation was aborted due to timeout");
    if (f.kind === "status") return J({ error: "boom" }, f.status);
    if (f.kind === "text") return new Response(f.body, { status: 200, headers: { "content-type": "text/html" } });
    return J(f.body);
  }
  if (u.startsWith("https://api.etherscan.io/v2/api")) {
    if (etherscanDown) return J({ status: "0", message: "NOTOK", result: "Max rate limit reached" });
    const action = new URL(u).searchParams.get("action");
    if (action === "txlist") return J({ status: "1", message: "OK", result: [{ timeStamp: String(sec() - 1000 * DAY) }] });
    if (action === "getsourcecode") return J({ status: "1", message: "OK", result: [{ SourceCode: "contract X {}", Proxy: "0", ContractName: "X" }] });
  }
  return J({});
};

const env = {
  HEALTH_DB: new D1(path.join(root, "migrations")),
  DEFI_CACHE: new TtlKV(),
  ETHERSCAN_API_KEY: "stub",
  ALLOWED_ORIGINS: "https://defiscoring.com",
  SESSION_HMAC_KEY: "k",
};
const ctx = { waitUntil() {}, passThroughOnException() {} };
async function get(slug) {
  const res = await worker.fetch(new Request("https://defiscoring.com/api/score/" + slug), env, ctx);
  let body = null;
  try { body = await res.json(); } catch {}
  return { status: res.status, body };
}
const cacheKeys = () => [...env.DEFI_CACHE.m.keys()].filter((k) => k.startsWith("score:"));
const vocabOk = (b) => findVocabularyViolations(b).length === 0;

// --- 1. vocabulary module ---------------------------------------------------------
check("vocabulary has exactly the nine #119 words",
  JSON.stringify([...STATUSES].sort()) === JSON.stringify(
    ["conflicting", "demo", "insufficient", "observed", "observed_zero", "partial", "stale", "unavailable", "unpriced"]),
  STATUSES);
check("STATUS and STATUSES are frozen", Object.isFrozen(STATUS) && Object.isFrozen(STATUSES));
check("status_version is exposed", STATUS_VERSION === "1");
let threw = false;
try { statusValue("missing", 1); } catch { threw = true; }
check("statusValue rejects a word outside the vocabulary", threw);
threw = false;
try { statusValue(STATUS.UNAVAILABLE); } catch { threw = true; }
check("a non-observed status must carry a reason", threw);
check("an unavailable value object never carries a value",
  statusValue(STATUS.UNAVAILABLE, 42, { reason: "x" }).value === null);
// #119/#416: `partial` states its coverage; statusValue cannot build one without it.
threw = false;
try { statusValue(STATUS.PARTIAL, 640, { reason: "some_inputs_missing" }); } catch { threw = true; }
check("statusValue refuses partial without a coverage", threw);
threw = false;
try { statusValue(STATUS.PARTIAL, 640, { reason: "x", coverage: 1 }); } catch { threw = true; }
check("statusValue refuses partial with coverage 1 (that is observed)", threw);
{
  const v = statusValue(STATUS.PARTIAL, 640, { reason: "some_inputs_missing", coverage: 0.75, as_of: "2026-12-09T12:00:00.000Z", source: "worker" });
  check("statusValue carries a partial value's coverage", v.coverage === 0.75 && v.value === 640 && v.status === "partial", v);
}
check("findVocabularyViolations names the offending path",
  JSON.stringify(findVocabularyViolations({ a: { status: "ok" }, b: [{ fx_status: "guess" }] })) ===
  JSON.stringify([{ path: "a.status", value: "ok" }, { path: "b[0].fx_status", value: "guess" }]));
check("wallet-score reasons map onto the vocabulary",
  fromWalletReason("data_unavailable") === "unavailable" && fromWalletReason("no_onchain_history") === "insufficient");
check("component weights sum to 1",
  Math.abs(Object.values(COMPONENT_WEIGHTS).reduce((a, b) => a + b, 0) - 1) < 1e-9, COMPONENT_WEIGHTS);

// --- 2. pure model -----------------------------------------------------------------
{
  const r = readLlamaInputs({ name: "x" });
  const s = composeProtocolScore({ ...r.inputs, ...contractInputs({ primary: null, ageDays: null, source: null }) });
  check("model: unknown 7-day change is unavailable and earns no points (was 50)",
    s.pillars.liveness.components.tvl_stability.status === "unavailable" &&
    s.pillars.liveness.components.tvl_stability.points === null, s.pillars.liveness);
  check("model: name-only input withholds the score", s.score === null && s.band === null && s.status === "insufficient", s);
}
for (const bad of [[], "x", null, 7]) {
  check("model: body " + JSON.stringify(bad) + " is not a protocol", readLlamaInputs(bad).ok === false);
}
{
  // The date of the last history point is upstream data. `new Date(x * 1000)
  // .toISOString()` throws RangeError above 8.64e12 seconds, which the router
  // answered as HTTP 500; a millisecond timestamp did not throw but dated an
  // observed input to the year 58920.
  const now = new Date(clock), s0 = sec();
  const withLast = (date) => ({ name: "x", audits: "2", currentChainTvls: { Ethereum: 5 },
    tvl: [{ date: s0 - 7 * DAY, totalLiquidityUSD: 5 }, { date, totalLiquidityUSD: 6 }] });
  for (const [name, date] of [["9e13", 9e13], ["1e20", 1e20], ["one past the Date range", 8.64e12 + 1], ["microseconds", s0 * 1e6],
    ["milliseconds", s0 * 1e3], ["two days ahead", s0 + 2 * DAY], ["a string", "2026-12-09"], ["zero", 0], ["negative", -DAY]]) {
    let r = null, err = null;
    try { r = readLlamaInputs(withLast(date), { now }); } catch (e) { err = String(e); }
    const chg = r?.inputs?.tvl_change_7d_pct;
    check(`model: a last history date that is ${name} does not throw, and as_of is the time of the reading`,
      !err && r.ok && chg.status === "observed" && chg.value === 20 && chg.as_of === now.toISOString(), err || chg);
  }
  const kept = readLlamaInputs(withLast(s0 - 3600), { now }).inputs.tvl_change_7d_pct;
  check("model: a readable seconds date is kept as the as_of of the 7-day change",
    kept.as_of === new Date((s0 - 3600) * 1000).toISOString() && kept.value === 20, kept);

  // #119: two history points are a 7-day change only if they are seven days apart and recent.
  const pair = (from, to) => readLlamaInputs({ name: "x", audits: "2", mcap: 5, currentChainTvls: { Ethereum: 5 },
    tvl: [{ date: s0 - from, totalLiquidityUSD: 5 }, { date: s0 - to, totalLiquidityUSD: 5 }] }, { now });
  for (const [name, from, to, reason] of [
    ["one day apart", DAY, 0, "tvl_history_too_short"], ["one second under six days apart", 6 * DAY - 1, 0, "tvl_history_too_short"],
    ["six days apart", 6 * DAY, 0, undefined], ["seven days apart", 7 * DAY, 0, undefined], ["eight days apart", 8 * DAY, 0, undefined],
    ["one second over eight days apart", 8 * DAY + 1, 0, "tvl_history_has_gaps"],
    ["seven days apart, ending seven days ago", 14 * DAY, 7 * DAY, undefined], ["seven days apart, ending a second earlier", 14 * DAY + 1, 7 * DAY + 1, "tvl_history_ended"],
    ["seven days apart, ending 400 days ago", 407 * DAY, 400 * DAY, "tvl_history_ended"], ["in reverse order", 0, 7 * DAY, "tvl_history_too_short"]]) {
    const { inputs } = pair(from, to), chg = inputs.tvl_change_7d_pct, c = scoreComponents({ ...inputs, ...contractInputs({ primary: null }) }).tvl_stability;
    check(`model: two flat history points ${name}: ${reason ? `no 7-day change (${reason}) and no points` : "an observed 7-day change of 0"}`,
      reason ? chg.status === "insufficient" && chg.value === null && chg.reason === reason && c.points === null : chg.status === "observed_zero" && c.points === 50, [chg, c]);
  }
}

// --- 3. handler fixtures ---------------------------------------------------------------
{
  const { status, body } = await get("name-only");
  check("name-only: 200 with score null, status insufficient, a reason",
    status === 200 && body.score === null && body.band === null && body.status === "insufficient" && body.reason === "coverage_below_minimum",
    { status, body });
  check("name-only: coverage 0 and status_version present", body.coverage === 0 && body.status_version === STATUS_VERSION, body);
  check("name-only: no pillar shows a number", ["trust", "liveness", "security"].every((p) => body.pillars[p].value === null), body.pillars);
  check("name-only: liveness stability is unavailable, not 50",
    body.pillars.liveness.stability_component === null && body.pillars.liveness.components.tvl_stability.status === "unavailable");
  check("name-only: every status in the payload is in the vocabulary", vocabOk(body), findVocabularyViolations(body));
  check("name-only: each input carries status, as_of and source",
    Object.values(body.inputs).every((v) => isStatus(v.status) && "as_of" in v && "source" in v), body.inputs);
}

for (const slug of ["malformed-array", "malformed-string", "malformed-null", "non-json", "http-500", "timeout"]) {
  const { status, body } = await get(slug);
  check(slug + ": 502 unavailable with a reason and no score",
    status === 502 && body.success === false && body.status === "unavailable" && body.score === null &&
    typeof body.reason === "string" && !("band" in body), { status, body });
  check(slug + ": only a five-minute numeric-free unavailable envelope is cached", env.DEFI_CACHE.puts.some((p) => p.k === "score:abstain:v2:" + slug && p.ttl === 300) && !env.DEFI_CACHE.m.has("score:v2:" + slug), cacheKeys());
}
{
  const { body } = await get("malformed-null");
  check("JSON null body: reason upstream_null_body (was HTTP 500)", body.reason === "upstream_null_body", body);
  const { body: b2 } = await get("timeout");
  check("timeout: reason upstream_unreachable", b2.reason === "upstream_unreachable", b2);
}

{
  const { status, body } = await get("history-date-out-of-range");
  const asOf = Date.parse(body?.inputs?.tvl_change_7d_pct?.as_of);
  check("history dates outside the Date range: 200 with the score the other inputs give, not HTTP 500 'Invalid time value'",
    status === 200 && body.score === 100 && body.status === "observed" && body.pillars.liveness.stability_component === 50, { status, body });
  check("history dates outside the Date range: the 7-day change is dated to the reading, not to the unreadable date",
    Number.isFinite(asOf) && Math.abs(asOf - Date.now()) < 60000, body?.inputs?.tvl_change_7d_pct);
}

{
  const { body } = await get("tvl-zero");
  const tvlIn = body.inputs.tvl_usd;
  check("observed TVL 0 is observed_zero with value 0", tvlIn.status === "observed_zero" && tvlIn.value === 0, tvlIn);
  const { body: unk } = await get("name-only");
  check("observed TVL 0 is distinguishable from unknown TVL",
    unk.inputs.tvl_usd.status === "unavailable" && unk.inputs.tvl_usd.value === null &&
    body.pillars.liveness.components.tvl_ratio.status === "observed_zero" &&
    unk.pillars.liveness.components.tvl_ratio.status === "unavailable");
  check("TVL-zero history gives no stability points (zero base)",
    body.pillars.liveness.components.tvl_stability.status === "insufficient" &&
    body.pillars.liveness.components.tvl_stability.reason === "tvl_history_zero_base", body.pillars.liveness);
  check("TVL-zero: audits 0 observed_zero; thin evidence → score withheld",
    body.inputs.audit_count.status === "observed_zero" && body.score === null && body.status === "insufficient", body);
}

{
  const { body } = await get("one-point");
  check("one-point history: stability insufficient (tvl_history_too_short)",
    body.pillars.liveness.components.tvl_stability.status === "insufficient" &&
    body.pillars.liveness.components.tvl_stability.reason === "tvl_history_too_short");
  check("one-point, no contract: coverage below minimum → withheld",
    body.score === null && body.coverage < MIN_COVERAGE, body);
}

{
  const { body } = await get("no-contract");
  check("no primary contract: age and security unavailable with reason no_primary_contract",
    body.pillars.trust.components.age.reason === "no_primary_contract" &&
    body.pillars.security.status === "unavailable" && body.pillars.security.real === false, body.pillars);
  check("no primary contract: coverage 0.5 → partial score, labelled",
    body.coverage === 0.5 && typeof body.score === "number" && body.status === "partial" && body.reason === "inputs_missing", body);
  check("no primary contract: score is points actually earned (0.4·50 + 0.3·100 = 50)", body.score === 50, body.score);
}

{
  etherscanDown = true;
  const { body } = await get("etherscan-down");
  etherscanDown = false;
  check("Etherscan down: security unavailable (source_unavailable), not a 0 that reads as risk",
    body.pillars.security.value === null && body.pillars.security.components.source_verified.reason === "source_unavailable", body.pillars.security);
}

{
  const { status, body } = await get("healthy");
  check("healthy: observed, coverage 1, numeric score and band",
    status === 200 && body.status === "observed" && body.coverage === 1 && body.score === 100 && body.band === "green" && !("reason" in body), body);
  check("healthy: legacy breakdown keys kept",
    body.pillars.trust.age_component === 50 && body.pillars.liveness.stability_component === 50 &&
    body.pillars.security.verified === 60 && body.pillars.security.real === true, body.pillars);
  // `model` is only the registered model descriptor that the route adds at
  // serve time (worker/lib/legacy-additive.js, #180); the handler takes no
  // `model` key of its own (test/api-legacy-additive.mjs).
  check("healthy: status_version present, and model is only the registered legacy descriptor",
    body.status_version === "1" && JSON.stringify(body.model) === JSON.stringify({ family_id: "protocol-safety", version: "legacy-2026", superseded_by: null }), body.model);
  check("healthy: vocabulary clean", vocabOk(body), findVocabularyViolations(body));
}

// --- 4. cache: key version, TTL, what is written, replay ---------------------------------------
{
  const puts = env.DEFI_CACHE.puts;
  // #124 adds the last-observed copy (score:lastgood:v2:) used for `stale`; still never v1.
  check("cache key is score:v2: (v1 payloads are never replayed)",
    puts.length > 0 && puts.every((p) => p.k.startsWith("score:v2:") || p.k.startsWith("score:lastgood:v2:") || p.k.startsWith("score:abstain:v2:")) &&
    puts.some((p) => p.k.startsWith("score:v2:")) && !puts.some((p) => /^score:(lastgood:)?v1:/.test(p.k)), puts.map((p) => p.k));
  check("a score is cached for 6h", puts.find((p) => p.k === "score:v2:healthy")?.ttl === 21600, puts);
  // #551 owner decision (2026-12-16): a partial score is replayed for 120 s, not 6 h.
  check("a partial score (no primary contract) is cached for exactly 120 s, not 6 h (#551)",
    puts.filter((p) => p.k === "score:v2:no-contract").length > 0 && puts.filter((p) => p.k === "score:v2:no-contract").every((p) => p.ttl === 120),
    puts.filter((p) => p.k.endsWith("no-contract")));
  check("…and its last-good copy keeps its own (longer) TTL",
    (puts.find((p) => p.k === "score:lastgood:v2:no-contract")?.ttl ?? 0) > 120, puts.filter((p) => p.k.endsWith("no-contract")));
  const written = puts.map((p) => p.k.replace(/^score:(lastgood:)?v2:/, ""));
  check("a withheld score is never written to the cache (score or last-observed copy)",
    ["name-only", "tvl-zero", "one-point"].every((slug) => !written.includes(slug)), written);
  check("scored copies carry numbers and statuses; abstentions carry only labelled missing scores",
    cacheKeys().every((k) => { const v = JSON.parse(env.DEFI_CACHE.m.get(k).v); return k.startsWith("score:abstain:v2:") ? v.body.score === null && v.body.band == null && ["unavailable", "insufficient"].includes(v.body.status) : typeof v.score === "number" && isStatus(v.status); }),
    cacheKeys());

  env.DEFI_CACHE.m.set("score:v1:name-only", { v: JSON.stringify({ success: true, score: 15, band: "red" }), exp: null });
  const n = fetchLog.length;
  const { body } = await get("name-only");
  check("a withheld score replays its labelled abstention, and a stale v1 number is ignored",
    fetchLog.length === n && body.cached === true && body.score === null && body.band === null, body);
}
{
  // The owner-selected five-minute abstention budget is measured by the KV clock.
  clock += 301 * 1000;
  const thin = FIXTURES["name-only"];
  FIXTURES["name-only"] = { kind: "json", body: HEALTHY };
  const { body } = await get("name-only");
  FIXTURES["name-only"] = thin;
  check("after the abstention TTL, the next full upstream reading is scored",
    body.cached === false && body.score === 100 && body.status === "observed", body);
  env.DEFI_CACHE.m.delete("score:v2:name-only");
}
{
  const realNow = Date.now;
  Date.now = () => clock;   // the worker's as_of and age follow the test clock
  await get("flaky");
  flakyDown = true;
  const hit = await get("flaky");
  check("healthy then failing: cached score replays with status (cached:true)",
    hit.status === 200 && hit.body.cached === true && hit.body.status === "observed" && typeof hit.body.score === "number", hit.body);
  clock += 21601 * 1000;
  const miss = await get("flaky");
  // #124: past the 6h cache, a failing feed serves the last observed score as
  // `stale` with its age and the failure reason — never as `observed`.
  check("after 6h a failing feed serves the last score as stale, with age and reason, not as observed",
    miss.status === 200 && miss.body.status === "stale" && miss.body.observed_status === "observed" &&
    miss.body.reason === "upstream_http_503" && miss.body.age_seconds === 21601 && typeof miss.body.score === "number", miss.body);
  // The budget is the freshness registry's protocol_catalog withhold (#146),
  // not a separate 7-day default.
  const { withholdSeconds } = await import("../worker/lib/freshness.js");
  const budget = withholdSeconds("protocol_catalog");
  check("the stale budget is the freshness registry's protocol_catalog withhold",
    miss.body.stale_budget_seconds === budget && budget === 3 * 86400, { got: miss.body.stale_budget_seconds, budget });
  clock += (budget - 21601 - 60) * 1000; // one minute inside the budget
  const edge = await get("flaky");
  check("one minute inside the registry budget the last score is still stale",
    edge.status === 200 && edge.body.status === "stale" && edge.body.age_seconds === budget - 60, edge.body);
  clock += 120 * 1000;                   // one minute past: 3 days + 1 min, well under the old 7 days
  const gone = await get("flaky");
  check("past the registry budget (under the old 7-day default) the failure is 502 unavailable, not a replay",
    gone.status === 502 && gone.body.status === "unavailable" && gone.body.score === null, gone.body);
  // A last-good entry stamped in the future is not served (registry invalid-age).
  const lgKey = "score:lastgood:v2:flaky";
  const { cached: _c, ...observed } = hit.body;   // a labelled, observed last-good entry
  env.DEFI_CACHE.m.set(lgKey, { v: JSON.stringify({ ...observed, as_of: new Date(clock + 86400 * 1000).toISOString() }), exp: null });
  const future = await get("flaky");
  check("a last-good score with a future as_of is unavailable, not stale",
    future.status === 502 && future.body.status === "unavailable", future.body);
  flakyDown = false;
  Date.now = realNow;
}
check("request errors unchanged: invalid slug 400", (await get("bad_slug")).status === 400);
check("request errors unchanged: unknown protocol 404", (await get("not-a-fixture")).status === 404);

// --- 5. risk badge renders an abstention as "Not scored" -----------------------------------------
{
  const src = fs.readFileSync(new URL("../assets/js/risk-badge.js", import.meta.url), "utf8");
  async function badgeFor(payload) {
    const el = { attrs: { "data-protocol": "x" }, className: "", innerHTML: "", title: "",
      getAttribute(k) { return this.attrs[k]; }, setAttribute(k, v) { this.attrs[k] = v; }, hasAttribute() { return true; } };
    const document = {
      readyState: "complete", head: { appendChild() {} }, body: {},
      createElement() { return {}; }, getElementById() { return null; }, querySelectorAll() { return [el]; },
    };
    const sandbox = { document, window: {}, fetch: async () => ({ json: async () => payload }) };
    sandbox.window = sandbox;
    vm.runInNewContext(src, sandbox);
    await new Promise((r) => setTimeout(r, 10));
    return el;
  }
  const { body: thin } = await get("name-only");
  const el = await badgeFor(thin);
  check("badge: withheld score → 'Not scored', no number, no band colour",
    /Not scored/.test(el.innerHTML) && !/__score/.test(el.innerHTML) && el.className.endsWith("--unscored"), el);
  const { body: partial } = await get("no-contract");
  const el2 = await badgeFor(partial);
  check("badge: partial score shows n/a for an unobserved pillar and says partial",
    /Security n\/a/.test(el2.title) && /partial data/.test(el2.title), el2.title);
}

// #194: the types are added when the answer is served, never to a stored entry.
{
  const { withScoreEvidenceTypes } = await import("../worker/lib/evidence-labels.js");
  const { TYPE_NAMES } = await import("../worker/lib/evidence.js");
  const inputs = { ...readLlamaInputs({ currentChainTvls: { Ethereum: 5 }, audits: "2", mcap: 9 }).inputs, ...contractInputs({ primary: { chainId: 1, address: "0x" + "a1".repeat(20) }, ageDays: 4, source: { verified: true, proxy: false } }) };
  const stored = Object.freeze({ score: 80, source: "defillama+etherscan", inputs: Object.freeze(inputs) });
  const out = withScoreEvidenceTypes(stored), t = Object.fromEntries(Object.entries(out.inputs).map(([k, v]) => [k, v.evidence_type]));
  check("evidence types: a score is derived, and each input says what was read (#194)", out.evidence_type === "derived" && JSON.stringify(t) === JSON.stringify({
    tvl_usd: "protocol_aggregate", tvl_change_7d_pct: "protocol_aggregate", audit_count: "protocol_aggregate", mcap_usd: "protocol_aggregate", contract_age_days: "chain_index", contract_source: null }), t);
  check("evidence types: every label is in the taxonomy", [out.evidence_type, ...Object.values(t)].every((x) => x === null || TYPE_NAMES.includes(x)), t);
  check("evidence types: the stored entry is not changed", !("evidence_type" in stored) && Object.values(stored.inputs).every((v) => !("evidence_type" in v)));
  check("evidence types: a withheld score has none", withScoreEvidenceTypes({ score: null, source: "defillama", inputs }).evidence_type === null);
  const none = { score: null, status: "unavailable" };
  check("evidence types: an answer without a source is served as it is", withScoreEvidenceTypes(none) === none);
}

// A failing cache costs a replay, not the answer; a partial score leaves a complete last-good copy alone.
{
  const lg = "score:lastgood:v2:no-contract", kept = { ...JSON.parse(env.DEFI_CACHE.m.get(lg).v), status: "observed", score: 91, as_of: new Date(Date.now() - 1000).toISOString() };
  const again = async (stored) => { env.DEFI_CACHE.m.delete("score:v2:no-contract"); env.DEFI_CACHE.m.set(lg, { v: JSON.stringify(stored), exp: null }); await get("no-contract"); return JSON.parse(env.DEFI_CACHE.m.get(lg).v); };
  check("a partial score does not replace a complete last-good copy", (await again(kept)).score === 91);
  const a1 = await again({ ...kept, status: "partial" }), a2 = await again({ ...kept, as_of: "2020-01-01T00:00:00.000Z" });
  check("…it replaces an earlier partial one, and one too old to use", a1.score !== 91 && a2.score !== 91, [a1.score, a2.score]);
  const kv = env.DEFI_CACHE, down = async () => { throw new Error("KV down"); };
  env.DEFI_CACHE = { get: down, put: down, delete: down };
  const r = await get("healthy").catch((e) => ({ error: e.message }));
  env.DEFI_CACHE = kv;
  check("with the cache down the score is still served", typeof r.body?.score === "number" && r.body.status === "observed", r.error || r.body);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
