// #124 — a wallet score computed while its inputs failed is labelled partial
// and is not stored, so the cron's score_change rule never fires on an outage.
//
// Before: with Etherscan and the price feeds down (account age served from its
// 7-day cache), failed reads became neutral "nothing found" pillars. The wallet
// scored 593 instead of 543, the row was persisted, and score_change fired
// (+50), then again on recovery (−50).
//
// The real worker; provider HTTP only is stubbed. Synthetic values.
import { D1 } from "./d1.mjs";
import worker from "../worker/index.js";
import { evaluateRule } from "../worker/lib/alerts.js";
import { failedInputs, markFailedInputs, hasFailedInputs, unreadInputs } from "../worker/lib/score-inputs.js";
import { findVocabularyViolations } from "../worker/lib/data-status.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 400)));
}

// ---- pure rules -------------------------------------------------------------------------
{
  const none = failedInputs({ portfolio: { success: true, chains: [{ chain: "ethereum", errors: null }] },
    defiByChain: [{ chain: "ethereum", protocols: [{ protocol: "aave-v3" }] }], pillars: { governance: { real: true } } });
  check("no failures → empty list", none.length === 0, none);
  const some = failedInputs({
    portfolio: { success: true, chains: [{ chain: "ethereum", errors: [{ source: "native", message: "https://key.example/secret" }] }] },
    defiByChain: [{ chain: "base", error: "boom" }, { chain: "ethereum", protocols: [{ protocol: "spark", error: "rpc 503" }, { protocol: "spark", error: "again" }] }],
    pillars: { governance: { real: false, error: "x" }, account_age: { real: false, rationale: "First-tx lookup failed on every Tier-1 chain — neutral score." } },
  });
  check("every recorded failure class is listed once", JSON.stringify(some.map((x) => x.input + ":" + (x.chain || "") + ":" + x.source)) ===
    JSON.stringify(["portfolio:ethereum:native", "defi:base:scan", "defi:ethereum:spark", "governance::snapshot", "account_age::first_tx"]), some);
  check("no provider message, URL or key is carried", !/secret|https?:|boom|503/.test(JSON.stringify(some)));
  const scored = markFailedInputs({ scored: true, score: 600 }, some);
  const abst = markFailedInputs({ scored: false, reason: "data_unavailable" }, some);
  const clean = markFailedInputs({ scored: true, score: 600 }, []);
  check("scored with failures → status partial with inputs_failed", scored.status === "partial" && hasFailedInputs(scored), scored);
  check("scored, nothing failed → status observed, no inputs_failed", clean.status === "observed" && !("inputs_failed" in clean), clean);
  // The status is the documented mapping (docs/data-status.md, fromWalletReason), not a guess:
  // the release gate requires a withheld output to carry a non-usable status (#119, #124).
  check("abstention keeps scored/reason and takes the documented status (data_unavailable → unavailable)",
    abst.status === "unavailable" && abst.scored === false && abst.reason === "data_unavailable" && hasFailedInputs(abst), abst);
  const empty = markFailedInputs({ scored: false, reason: "no_onchain_history" }, []);
  check("no_onchain_history → insufficient, with no inputs_failed", empty.status === "insufficient" && !("inputs_failed" in empty), empty);
  // #73 (owner decision 2026-12-16): a full pricing outage is a failed input.
  const pf = (tokens) => failedInputs({ portfolio: { success: true, chains: [{ chain: "ethereum", errors: null, tokens }] } });
  const nat = (st) => ({ contract: "native", priceStatus: st }), tok = (st) => ({ contract: "0x" + "a".repeat(40), priceStatus: st });
  check("pricing: every holding unpriced → pricing failed (all_unpriced)",
    JSON.stringify(pf([nat("unpriced"), tok("unpriced")])) === JSON.stringify([{ input: "pricing", chain: null, source: "all_unpriced" }]), pf([nat("unpriced"), tok("unpriced")]));
  check("pricing: every native unpriced, a token priced → pricing failed (native_prices)",
    JSON.stringify(pf([nat("unpriced"), tok("priced")])) === JSON.stringify([{ input: "pricing", chain: null, source: "native_prices" }]), pf([nat("unpriced"), tok("priced")]));
  check("pricing: one unpriced token among priced holdings is not a failure", pf([nat("priced"), tok("unpriced")]).length === 0, pf([nat("priced"), tok("unpriced")]));
  check("pricing: one chain's native unpriced while another's is priced is not a failure",
    failedInputs({ portfolio: { chains: [{ chain: "ethereum", tokens: [nat("priced")] }, { chain: "polygon", tokens: [nat("unpriced")] }] } }).length === 0);
  check("pricing: no holdings is not a pricing failure", pf([]).length === 0);
  check("an empty governance pillar is not a failure", failedInputs({ pillars: { governance: { real: false, rationale: "No Snapshot votes" } } }).length === 0);
  // Position reads that got no answer: not failures (the score keeps its status
  // and its row), but named, so a page never says "nothing found" about them.
  const row = (protocol, extra) => ({ protocol, hasPosition: false, deployed: true, ...extra });
  const unread = unreadInputs([
    { chain: "ethereum", protocols: [row("aave-v3", { unread: true }), row("spark"), row("compound-v3", { unread: true }), row("compound-v3", { unread: true }), row("uniswap-v3-lp", { lpCountUnread: true })] },
    { chain: "base", protocols: [row("morpho-blue", { unknown: true, reason: "market_discovery_failed" }), row("aave-v3", { error: "rpc 503", unread: true })] },
    { chain: "polygon", protocols: [row("morpho-blue", { unknown: true, reason: "chain_not_scanned" })] },
  ]);
  check("unread position reads are listed once each, without failures and without Morpho's documented limit",
    JSON.stringify(unread) === JSON.stringify([{ input: "defi", chain: "ethereum", source: "aave-v3" }, { input: "defi", chain: "ethereum", source: "compound-v3" },
      { input: "defi", chain: "ethereum", source: "uniswap-v3-lp" }, { input: "defi", chain: "base", source: "morpho-blue" }]), unread);
  check("reads that answered, or no scan at all, name nothing", unreadInputs([{ chain: "ethereum", protocols: [row("aave-v3"), row("uniswap-v3-lp", { lpCount: 0 })] }, null, {}]).length === 0 && unreadInputs(undefined).length === 0);
}

// ---- end to end through /api/wallet-score -----------------------------------------------------
let clock = Date.parse("2026-12-09T12:00:00Z");
const realNow = Date.now;
Date.now = () => clock;
class TtlKV {
  constructor() { this.m = new Map(); }
  async get(k, type) { const e = this.m.get(k); if (!e) return null; if (e.exp != null && clock >= e.exp) { this.m.delete(k); return null; } return type === "json" ? JSON.parse(e.v) : e.v; }
  async put(k, v, o = {}) { this.m.set(k, { v: String(v), exp: o.expirationTtl ? clock + o.expirationTtl * 1000 : null }); }
  async delete(k) { this.m.delete(k); }
  async list() { return { keys: [...this.m.keys()].map((name) => ({ name })) }; }
}
const W = "0x00000000000000000000000000000000000000c2";
const down = new Set();
let contractsAnswer = false;   // eth_call through the explorer; the default stub has no answer for it
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input) => {
  const u = String(input?.url || input);
  let url; try { url = new URL(u); } catch { return J({}); }
  const host = url.hostname;
  if (down.has(host)) return J({ error: "down" }, 503);
  if (host === "api.etherscan.io") {
    const q = url.searchParams, a = q.get("action"), addr = (q.get("address") || "").toLowerCase();
    if (a === "txlist" && addr === W) return J({ status: "1", message: "OK", result: [{ to: "0x" + "1".repeat(40), timeStamp: String(Math.floor(clock / 1000) - 400 * 86400), isError: "0" }] });
    if (q.get("module") === "proxy" && contractsAnswer) return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    if (a === "balance" && addr === W) return J({ status: "1", message: "OK", result: "1000000000000000000" });
    if (q.get("module") === "account") return J({ status: "0", message: "No transactions found", result: [] });
    return J({ status: "0", message: "No records found", result: [] });
  }
  if (host === "api.coingecko.com" && url.pathname.endsWith("/simple/price")) {
    const ids = (url.searchParams.get("ids") || "").split(","), vs = url.searchParams.get("vs_currencies") || "usd";
    return J(Object.fromEntries(ids.filter((id) => id === "ethereum").map((id) => [id, { [vs]: 3000 }])));
  }
  if (host === "hub.snapshot.org") return J({ data: { votes: [] } });
  return J({});
};
const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new TtlKV(), ETHERSCAN_API_KEY: "stub",
  ALLOWED_ORIGINS: "https://defiscoring.com", SESSION_HMAC_KEY: "k" };
let ip = 0;
async function score() {
  for (const k of [...env.DEFI_CACHE.m.keys()]) if (!k.startsWith("age:")) env.DEFI_CACHE.m.delete(k);   // keep only the 7-day age cache
  // #760: only a default-scope scan (no ?chains= filter) is written to health_scores.
  const req = new Request(`https://defiscoring.com/api/wallet-score?wallet=${W}`);
  req.headers.set("CF-Connecting-IP", "192.0.2." + (++ip % 250));
  const res = await worker.fetch(req, env, { waitUntil() {}, passThroughOnException() {} });
  return res.json();
}
const rows = async () => ((await env.HEALTH_DB.prepare("SELECT score FROM health_scores WHERE wallet = ? ORDER BY computed_at").bind(W).all()).results || []).map((r) => r.score);
const rule = { kind: "score_change", params: { delta: 50, direction: "either" }, last_value: null };
async function tick() {   // the cron's input for score rules is the last persisted row
  const r = await rows();
  const res = evaluateRule(rule, { score: r.length ? { value: r[r.length - 1] } : null, health: null, prices: {}, approvals: [], protocol_events: [] });
  rule.last_value = JSON.stringify(res.snapshot || null);
  return res;
}

const s0 = await score();
const a0 = await tick();
check("healthy: scored, status observed, no failed inputs, one row", s0.scored === true && s0.status === "observed" &&
  !s0.inputs_failed && (await rows()).length === 1, { scored: s0.scored, status: s0.status, f: s0.inputs_failed, rows: await rows() });
check("healthy: alert bootstraps without firing", !a0.fire && a0.snapshot.score === s0.score, a0);

clock += 60e3;
down.add("api.etherscan.io"); down.add("api.coingecko.com"); down.add("coins.llama.fi");
const s1 = await score();
const a1 = await tick();
check("outage: status partial, inputs_failed names the failed scans (classes only)", s1.status === "partial" &&
  Array.isArray(s1.inputs_failed) && s1.inputs_failed.some((x) => x.input === "portfolio") && !/https?:|ETHERSCAN|stub/.test(JSON.stringify(s1.inputs_failed)),
  { status: s1.status, scored: s1.scored, f: s1.inputs_failed });
check("outage: no row persisted (was: a 593 row written over 543)", (await rows()).length === 1, await rows());
check("outage: score_change does not fire; the last observed score is kept", !a1.fire && a1.snapshot.score === s0.score, a1);
check("outage payload uses only vocabulary words", findVocabularyViolations(s1).length === 0, findVocabularyViolations(s1));

clock += 60e3;
down.clear();
// Prices only: balances and history read fine, every price source fails.
down.add("api.coingecko.com"); down.add("coins.llama.fi");
const sp = await score();
const ap = await tick();
check("pricing outage: status partial, inputs_failed names pricing", sp.status === "partial" &&
  (sp.inputs_failed || []).some((x) => x.input === "pricing"), { status: sp.status, scored: sp.scored, f: sp.inputs_failed });
check("pricing outage: no row persisted, score_change silent", (await rows()).length === 1 && !ap.fire, { rows: await rows(), fire: ap.fire });

clock += 60e3;
down.clear();
const s2 = await score();
const a2 = await tick();
check("recovery: observed again, the same score as before the outage, persisted", s2.status === "observed" && s2.score === s0.score &&
  (await rows()).length === 2, { s2: s2.score, s0: s0.score, rows: await rows() });
check("recovery: score_change silent (no −50 back-fire)", !a2.fire, a2);

// The runs above answer balances, history and logs but no contract read, so
// nobody knows whether this wallet has loans or liquidity. The answer says so.
const sources = (s) => [...new Set((s.inputs_unread || []).map((x) => x.input + ":" + x.source))].sort().join();
check("no contract read answered: the lending protocols and the liquidity read are named in inputs_unread",
  sources(s2) === "defi:aave-v3,defi:compound-v3,defi:spark,defi:uniswap-v3-lp", s2.inputs_unread);
check("inputs_unread carries classes only", !/https?:|stub|No records/.test(JSON.stringify(s2.inputs_unread)), s2.inputs_unread);
check("inputs_unread is served, not stored", !JSON.stringify((await env.HEALTH_DB.prepare("SELECT * FROM health_scores WHERE wallet = ?").bind(W).all()).results).includes("inputs_unread"));
clock += 60e3;
contractsAnswer = true;
const s3 = await score();
check("every contract read answers zero: nothing is named, and the score, status and pillars do not move",
  !("inputs_unread" in s3) && !s3.inputs_failed && s3.score === s2.score && s3.status === s2.status && s3.coverage === s2.coverage &&
  JSON.stringify(s3.pillars.loan_reliability) === JSON.stringify(s2.pillars.loan_reliability) && (await rows()).length === 3,
  { unread: s3.inputs_unread, failed: s3.inputs_failed, score: [s2.score, s3.score], rows: await rows() });

Date.now = realNow;

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
