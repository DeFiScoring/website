// #124 — a wallet score computed while its inputs failed is labelled partial
// and is not stored, so the cron's score_change rule never fires on an outage.
//
// Before: with Etherscan and the price feeds down (account age served from its
// 30-day cache), failed reads became neutral "nothing found" pillars. The wallet
// scored 593 instead of 543, the row was persisted, and score_change fired
// (+50), then again on recovery (−50).
//
// The real worker; provider HTTP only is stubbed. Synthetic values.
import { D1 } from "./d1.mjs";
import worker from "../worker/index.js";
import { evaluateRule } from "../worker/lib/alerts.js";
import { failedInputs, markFailedInputs, hasFailedInputs } from "../worker/lib/score-inputs.js";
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
    pillars: { governance: { real: false, error: "x" }, account_age: { real: false, value: 50, chainsQueried: 5, rationale: "No chain gave this wallet's transaction history. The age is unknown — neutral score." } },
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
let lending = "empty";   // how the lending pools answer: "empty" (no position), "error", "refused" (the explorer's refusal, a text longer
// than one word of an answer), "short" (one word where six belong),
// "morpho" (only Morpho's discovery fails), "many" (nine Morpho markets, all repaid) or "bare" (a Compound debt with no collateral)
const J = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input) => {
  const u = String(input?.url || input);
  let url; try { url = new URL(u); } catch { return J({}); }
  const host = url.hostname;
  if (down.has(host)) return J({ error: "down" }, 503);
  if (host === "api.etherscan.io") {
    const q = url.searchParams, a = q.get("action"), addr = (q.get("address") || "").toLowerCase();
    if (a === "txlist" && addr === W) return J({ status: "1", message: "OK", result: [{ to: "0x" + "1".repeat(40), timeStamp: String(Math.floor(clock / 1000) - 400 * 86400), isError: "0" }] });
    if (a === "balance" && addr === W) return J({ status: "1", message: "OK", result: "1000000000000000000" });
    // The lending pools answer, with no position. An unanswered call is a failed input, not an empty one.
    if (a === "eth_call" && lending === "error") return J({ jsonrpc: "2.0", id: 1, error: { message: "rate limited" } });
    if (a === "eth_call" && lending === "refused") return J({ status: "0", message: "NOTOK", result: "Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage." });
    if (a === "getLogs" && lending === "morpho") return J({ status: "0", message: "NOTOK", result: "Max rate limit reached" });
    if (a === "getLogs" && lending === "many" && q.get("chainid") === "1") return J({ status: "1", message: "OK", result: Array.from({ length: 9 }, (_, i) => ({ topics: [q.get("topic0"), "0x" + String(i + 1).repeat(64), q.get("topic2")] })) });
    if (a === "eth_call" && lending === "short") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64) });
    if (a === "eth_call" && lending === "bare" && q.get("chainid") === "1") {   // a debt of 5 at price 1, two empty collateral slots
      const w = (v) => BigInt(v).toString(16).padStart(64, "0"), hex = { "0xdc4abafd": w(2n ** 256n - 5_000000n), "0x374c49b4": w(5_000000), "0xe7dad6bd": w(7), "0x41976e09": w(10n ** 8n), "0xa46fe83b": w(2),
        "0xc8c7fe6b": w(0) + w(8) + w(9) + w(10n ** 18n) + w(8n * 10n ** 17n) + w(8n * 10n ** 17n) + w(0) }[q.get("data").slice(0, 10)];
      if (hex) return J({ jsonrpc: "2.0", id: 1, result: "0x" + hex });
    }
    if (a === "eth_call") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
    if (q.get("module") === "account") return J({ status: "0", message: "No transactions found", result: [] });
    return J({ status: "0", message: "No records found", result: [] });
  }
  if (host === "api.coingecko.com" && url.pathname.endsWith("/simple/price")) {
    const ids = (url.searchParams.get("ids") || "").split(","), vs = url.searchParams.get("vs_currencies") || "usd";
    return J(Object.fromEntries(ids.filter((id) => id === "ethereum").map((id) => [id, { [vs]: 3000 }])));
  }
  if (host === "hub.snapshot.org") return J({ data: { votes: [] } });
  if (host === "node.test.invalid") return J({ jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) });
  return J({});
};
const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new TtlKV(), ETHERSCAN_API_KEY: "stub",
  ALLOWED_ORIGINS: "https://defiscoring.com", SESSION_HMAC_KEY: "k" };
let ip = 0;
async function score() {
  for (const k of [...env.DEFI_CACHE.m.keys()]) if (!k.startsWith("age:")) env.DEFI_CACHE.m.delete(k);   // keep only the 30-day age cache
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

// Lending reads only: everything else answers. A failed read must not be scored, stored or served as "no debt" (#124).
const defi = async () => (await worker.fetch(new Request(`https://defiscoring.com/api/defi?wallet=${W}&tier=1`, { headers: { "CF-Connecting-IP": "198.51.100." + (++ip % 250) } }),
  env, { waitUntil() {}, passThroughOnException() {} })).json();
{
  const before = (await rows()).length, h0 = (await defi()).healthSummary;
  check("lending answered: band no-debt, complete", h0?.band === "no-debt" && h0.complete === true, h0);
  for (const [mode, want] of [["morpho", ["morpho-blue:read"]], ["error", ["aave-v3:read", "spark:read", "compound-v3:read"]],
    ["refused", ["aave-v3:read", "spark:read", "compound-v3:read"]], ["short", ["aave-v3:read", "spark:read"]]]) {
    lending = mode; clock += 60e3;
    const s = await score(), h = (await defi()).healthSummary, got = (s.inputs_failed || []).filter((x) => x.input === "defi" && x.chain === "ethereum").map((x) => x.source);
    check(`lending ${mode}: the score is partial, names the read and is not stored`, s.status === "partial" && want.every((x) => got.includes(x)) && (await rows()).length === before, { status: s.status, got });
    check(`lending ${mode}: /api/defi says unknown, never no-debt`, h?.band === "unknown" && h.complete === false, h);
  }
  // The explorer still refuses, but every chain has a node of the operator's.
  const nodes = Object.fromEntries([1, 10, 42161, 8453, 137].map((id) => [`RPC_URL_${id}`, "https://node.test.invalid"]));
  lending = "refused"; clock += 60e3; Object.assign(env, nodes);
  const sn = await score();
  check("lending refused by the explorer, answered by the operator's nodes: observed and stored", sn.status === "observed" && !sn.inputs_failed && (await rows()).length === before + 1, { status: sn.status, f: sn.inputs_failed });
  for (const k of Object.keys(nodes)) delete env[k];
  lending = "many"; clock += 60e3;
  const many = (await defi()).healthSummary;
  check("more Morpho markets than one scan reads: not complete", many?.complete === false, many);
  lending = "bare"; clock += 60e3;
  const bare = (await defi()).healthSummary;
  check("a debt with no health factor is unknown, never no-debt, though every read answered", bare?.band === "unknown" && bare.complete === true, bare);
  lending = "empty"; clock += 60e3;
  check("lending recovered: observed and stored again", (await score()).status === "observed" && (await rows()).length === before + 2);
}

Date.now = realNow;
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
