// #124 — a wallet score computed while its inputs failed is labelled partial
// and is not stored, so the cron's score_change rule never fires on an outage.
//
// Before: with Etherscan and the price feeds down (account age served from its
// 30-day cache), failed reads became neutral "nothing found" pillars. The wallet
// scored 593 instead of 543, the row was persisted, and score_change fired
// (+50), then again on recovery (−50).
//
// The page half: the engine gives a failed read and an empty one the same
// neutral 50, and the dashboard's scripts must not give them the same words.
//
// The real worker; provider HTTP only is stubbed. Synthetic values.
import fs from "node:fs";
import vm from "node:vm";
import { D1 } from "./d1.mjs";
import worker from "../worker/index.js";
import { evaluateRule } from "../worker/lib/alerts.js";
import { failedInputs, markFailedInputs, hasFailedInputs, unreadInputs } from "../worker/lib/score-inputs.js";
import { PILLAR_INPUTS, pillarAccountAge, pillarGovernance, pillarLiquidityProvision, pillarLoanReliability, pillarPortfolioHealth } from "../worker/lib/score.js";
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
  // Position reads that got no answer. Between them, the two lists name each one
  // once, so a page never says "nothing found" about a market nobody could read.
  const row = (protocol, extra) => ({ protocol, hasPosition: false, deployed: true, ...extra });
  const scan = [
    { chain: "ethereum", protocols: [row("aave-v3", { readFailed: true }), row("spark"), row("compound-v3", { readFailed: true }), row("compound-v3", { readFailed: true }), row("uniswap-v3-lp", { lpCountUnread: true })] },
    { chain: "base", protocols: [row("morpho-blue", { unknown: true, reason: "market_discovery_failed" }), row("aave-v3", { error: "rpc 503", readFailed: true }), row("uniswap-v3-lp", { lpCountFailed: true, lpCountUnread: true })] },
    { chain: "polygon", protocols: [row("morpho-blue", { unknown: true, reason: "chain_not_scanned" })] },
  ];
  const named = [...failedInputs({ defiByChain: scan }), ...unreadInputs(scan)].map((x) => [x.input, x.chain, x.source.split(":")[0]].join("/")).sort();
  check("unread position reads are named once each, and Morpho's documented limit is not one of them",
    named.join() === "defi/base/aave-v3,defi/base/morpho-blue,defi/base/uniswap-v3-lp,defi/ethereum/aave-v3,defi/ethereum/compound-v3,defi/ethereum/uniswap-v3-lp", named);
  check("a read the score already counts as failed is not listed again", !unreadInputs(scan).some((x) => x.chain === "base" && x.source !== "morpho-blue"), unreadInputs(scan));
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

// ---- position reads that got no answer --------------------------------------------------------
// Balances, history and logs answer as above; only the contract reads change. Nobody knows then
// whether this wallet has loans or liquidity, and the answer has to say so.
let unanswered, s3;   // no contract read answered, and every one answered zero
{
  const others = globalThis.fetch;
  let contracts = null;
  globalThis.fetch = async (input) => /[?&]module=proxy(&|$)/.test(String(input?.url || input)) ? J(contracts) : others(input);
  const named = (s) => [...new Set([].concat(s.inputs_failed || [], s.inputs_unread || []).map((x) => x.input + ":" + x.source.split(":")[0]))].sort().join();
  const refused = "Max calls per sec rate limit reached (5/sec)";
  for (const [how, answer] of [["not at all", { error: "down" }], ["with the explorer's rate limit message", { status: "0", message: "NOTOK", result: refused }]]) {
    contracts = answer;
    clock += 60e3;
    const s = unanswered = await score();
    check(`contract reads answer ${how}: the lending protocols and the liquidity read are named, by class only`,
      named(s) === "defi:aave-v3,defi:compound-v3,defi:spark,defi:uniswap-v3-lp" && !/https?:|stub|rate limit/.test(JSON.stringify([s.inputs_failed, s.inputs_unread])), [s.inputs_failed, s.inputs_unread]);
    check(`contract reads answer ${how}: both pillars stay neutral`, ["loan_reliability", "liquidity_provision"].every((k) => s.pillars[k].real === false && s.pillars[k].value === 50), s.pillars);
  }
  check("inputs_unread is served, not stored", !JSON.stringify((await env.HEALTH_DB.prepare("SELECT * FROM health_scores WHERE wallet = ?").bind(W).all()).results).includes("inputs_unread"));
  contracts = { jsonrpc: "2.0", id: 1, result: "0x" + "0".repeat(64 * 6) };
  clock += 60e3;
  s3 = await score();
  check("every contract read answers zero: nothing is named, and the score is the one from before",
    named(s3) === "" && !("inputs_unread" in s3) && s3.status === "observed" && s3.score === s0.score && s3.coverage === s0.coverage, { failed: s3.inputs_failed, unread: s3.inputs_unread, score: [s0.score, s3.score] });
  globalThis.fetch = others;
}

// ---- what the dashboard says about each pillar -----------------------------------------------
// The page's own scripts, given one answer of the route. `said` is everything
// the card, the home page and the notice line print about it.
const js = (f) => fs.readFileSync(new URL("../assets/js/" + f, import.meta.url), "utf8");
function scripts(fetch) {
  const box = { console: { warn() {}, log() {}, error() {} }, URL, Date, Math, JSON, Promise, Error, setTimeout, clearTimeout, encodeURIComponent,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, addEventListener() {}, dispatchEvent() {}, CustomEvent: class {},
    document: { addEventListener() {}, dispatchEvent() {}, getElementById: () => null, querySelectorAll: () => [], readyState: "loading" }, fetch };
  box.window = box;
  for (const f of ["score-bands.js", "score-credential.js", "score-breakdown.js", "defi-onchain.js", "dashboard.js", "score-lookup.js"]) vm.runInNewContext(js(f), box);
  return box;
}
async function page(answer) {
  const box = scripts(async () => ({ ok: true, status: 200, json: async () => structuredClone(answer) }));
  const data = await box.DefiAPI.getScore(W);
  const [loan, portfolio, liquidity, governance, age] = data.factors.map((f) => ({ ...f,
    state: box.DefiBands.sourceFor(f.real, f.value != null, f.failed).label,
    next: box.DefiScoreBreakdown.improveFor(f.name, f.real, f.value != null, f.failed) }));
  const plain = (html) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return { data, loan, portfolio, liquidity, governance, age, states: [loan, portfolio, liquidity, governance, age].map((f) => f.state).join(" | "),
    legend: plain(box.DefiCredential.coverageHtml(data.factors, data.coverage, data.scored !== false)), cards: plain(box.DefiCredential.contributionHtml(data.factors)),
    headline: data.scored === false ? box.DefiCredential.unscoredHeadline(data) : null };
}
const NONE = "no activity found", UNREAD = "could not be read, estimated", READ = "observed";
const failedRead = (source) => [{ input: "defi", chain: "arbitrum", source }];

// Nothing failed: the wallet simply has no loans and no liquidity.
const quiet = await page(s3);
check("no failed read: a pillar without activity says so, and nothing is called unread or estimated",
  quiet.states === [NONE, READ, NONE, READ, READ].join(" | ") && !/could not be read|estimated/i.test(quiet.legend + quiet.cards + quiet.data.notice), quiet);
check("no failed read: the reader is told the neutral 50 and what would move it",
  quiet.loan.value === 50 && /held at a neutral 50/.test(quiet.cards) && /^Without a loan or lending on one of these protocols/.test(quiet.loan.next) && /^Without a live Uniswap V3 position/.test(quiet.liquidity.next) &&
  /No activity found: loan reliability and liquidity provision\. Held at a neutral 50/.test(quiet.data.notice) && /3 of 5 pillars on live data · no activity found in loan reliability and liquidity provision/.test(quiet.legend), quiet);
check("the engine's sentence follows the note without repeating the neutral score", /No Uniswap V3 LP positions found; Base is not checked yet\.$/.test(quiet.liquidity.detail) && !/neutral score/.test(quiet.cards), quiet.cards);

// The same wallet, one lending protocol did not answer.
for (const source of ["aave-v3", "aave-v3:read", "spark", "compound-v3", "compound-v3:price", "compound-v3:collateral", "morpho-blue"]) {
  const p = await page({ ...s3, status: "partial", inputs_failed: failedRead(source) });
  check(`failed ${source}: loan reliability could not be read, liquidity still has no activity`, p.states === [UNREAD, READ, NONE, READ, READ].join(" | "), p.states);
}
const lend = await page({ ...s3, status: "partial", inputs_failed: failedRead("aave-v3") });
check("failed lending read: no reader says that no loans were found", !/No Aave|No activity found: loan|no activity found in loan/i.test(lend.legend + lend.cards + lend.data.notice) && lend.loan.detail === "", lend);
check("failed lending read: the note, the notice, the legend and the advice agree",
  /Could not be read, so this is estimated at a neutral 50\./.test(lend.cards) && /Could not be read: loan reliability\. Estimated at a neutral 50/.test(lend.data.notice) &&
  /loan reliability could not be read and is estimated/.test(lend.legend) && /^Nothing on your side/.test(lend.loan.next), lend);
check("the state changes no number", lend.data.score === quiet.data.score && lend.data.coverage === quiet.data.coverage && lend.loan.value === quiet.loan.value && lend.loan.weight === quiet.loan.weight, null);

// A loan that was found but not read to the end. The engine calls both of these a reading.
const loanPillar = (chain, protocol) => ({ weight: 0.35, ...pillarLoanReliability([{ chain, protocols: [{ hasPosition: true, healthFactor: null, ...protocol }] }]) });
const borrower = loanPillar("ethereum", { protocol: "compound-v3", borrowUsd: 4000, borrowAmount: 4000, collateralRead: false });
const debt = await page({ ...s3, status: "partial", coverage: 0.85, inputs_failed: failedRead("compound-v3:collateral"), pillars: { ...s3.pillars, loan_reliability: borrower } });
check("a debt whose cover could not be read is not a reading: the pillar says so and leaves the live data", borrower.real === true && borrower.value === 50 &&
  debt.states === [UNREAD, READ, NONE, READ, READ].join(" | ") && debt.data.coverage === quiet.data.coverage && /^50% live data .*loan reliability could not be read and is estimated/.test(debt.legend) &&
  /Could not be read: loan reliability\./.test(debt.data.notice) && !/Partly read/.test(debt.data.notice) && debt.loan.detail === "Compound V3 borrower, but the collateral backing the debt could not be read.", debt);
const supplier = loanPillar("ethereum", { protocol: "aave-v3", collateralUsd: 5000, debtUsd: 0 });
const half = await page({ ...s3, status: "partial", coverage: 0.85, inputs_failed: [{ input: "defi", chain: "base", source: "aave-v3:read" }], pillars: { ...s3.pillars, loan_reliability: supplier } });
check("a loan read on one chain and not on another is a reading, and the notice says that it is not all of it", supplier.value === 80 &&
  half.states === [READ, READ, NONE, READ, READ].join(" | ") && half.data.coverage === 0.85 && half.data.factors.map((f) => f.partly).join() === "true,false,false,false,false" &&
  /Partly read: loan reliability\. Some sources did not answer, so the real value can differ\./.test(half.data.notice) && !/Partly read/.test(quiet.data.notice + lend.data.notice), half);

// The other reads, each against its own pillar.
const states = async (extra) => (await page({ ...s3, ...extra })).states;
check("failed liquidity positions mark liquidity provision only", await states({ inputs_failed: failedRead("uniswap-v3-lp:positions") }) === [NONE, READ, UNREAD, READ, READ].join(" | "));
check("a failed chain scan marks loans and liquidity", await states({ inputs_failed: failedRead("scan") }) === [UNREAD, READ, UNREAD, READ, READ].join(" | "));
check("a read this page does not know leaves no pillar without activity", !(await states({ inputs_failed: [{ input: "something_new", chain: null, source: "x" }] })).includes(NONE));
const poor = { ...s3.pillars, portfolio_health: { real: false, value: 50, weight: 0.25, rationale: "No portfolio value detected — neutral score." } };
check("an empty portfolio has no activity; one whose balances or prices failed could not be read",
  (await page({ ...s3, pillars: poor })).portfolio.state === NONE &&
  (await page({ ...s3, pillars: poor, inputs_failed: [{ input: "portfolio", chain: "base", source: "tokens" }] })).portfolio.state === UNREAD &&
  (await page({ ...s3, pillars: poor, inputs_failed: [{ input: "pricing", chain: null, source: "all_unpriced" }] })).states === [NONE, UNREAD, NONE, READ, READ].join(" | "));

const silent = await page(unanswered);
check("no contract read answered: loans and liquidity could not be read", silent.states === [UNREAD, READ, UNREAD, READ, READ].join(" | "), silent.states);
check("inputs_unread alone is enough to say so, for the pillar it names",
  await states({ inputs_unread: [{ input: "defi", chain: "ethereum", source: "aave-v3" }] }) === [UNREAD, READ, NONE, READ, READ].join(" | ") &&
  await states({ inputs_unread: [{ input: "defi", chain: "ethereum", source: "uniswap-v3-lp" }] }) === [NONE, READ, UNREAD, READ, READ].join(" | "));

// Governance and account age: a neutral value only ever means a failed read.
const govDown = { ...s3.pillars, governance: { real: false, value: 50, weight: 0.10, error: "http_503", rationale: "Snapshot API unavailable — neutral score." } };
const gov = await page({ ...s3, pillars: govDown, inputs_failed: [{ input: "governance", chain: null, source: "snapshot" }] });
check("governance could not be read: said as such, and the pillars without activity keep their own words",
  gov.states === [NONE, READ, NONE, UNREAD, READ].join(" | ") && /Could not be read: governance\./.test(gov.data.notice) && /votes could not be read/.test(gov.governance.next), gov);
check("zero votes is a reading, not a missing one", quiet.governance.state === READ && quiet.governance.value !== 50, quiet.governance);
check("governance and account age are unread even when no entry names them",
  await states({ pillars: { ...govDown, account_age: { real: false, value: 50, weight: 0.15, rationale: "No Etherscan key — neutral score." } } }) === [NONE, READ, NONE, UNREAD, UNREAD].join(" | "));

// No score at all: the headline follows the engine's reason.
const unscored = { ...s3, scored: false, score: null, coverage: undefined, pillars: { ...poor, account_age: { real: true, value: 20, weight: 0.15, rationale: "No transaction history found." } } };
const nothing = await page({ ...unscored, reason: "no_onchain_history", explanation: "x" });
check("unscored, everything answered: no on-chain activity was found", /no on-chain activity was found for this wallet/.test(nothing.headline) && /5 of 5 pillars read · no activity to measure yet/.test(nothing.legend), nothing);
const partly = await page({ ...unscored, reason: "no_onchain_history", explanation: "x", inputs_failed: failedRead("aave-v3") });
check("unscored with a failed read: the headline is limited to the sources that answered", /found in the sources that answered/.test(partly.headline) && /4 of 5 pillars read · loan reliability could not be read/.test(partly.legend) && !/to measure/.test(partly.legend), partly);
const silentReason = await page({ ...unscored, explanation: "x" });
check("unscored without a reason: no cause is claimed", silentReason.headline === "No score yet for this wallet. This is not a zero.", silentReason.headline);
const outage = await page({ ...unscored, reason: "data_unavailable", explanation: "x", pillars: { ...poor, governance: govDown.governance, account_age: { real: false, value: 50, weight: 0.15, rationale: "x" } } });
check("unscored because nothing answered: every pillar is unread and the headline blames the sources", outage.states === Array(5).fill(UNREAD).join(" | ") &&
  /our sources did not answer/.test(outage.headline) && /0 of 5 pillars read/.test(outage.legend) && !/to measure/.test(outage.legend), outage);

// A new scan is a new request, and only a stored score has a card to share.
for (const [name, fresh, cache] of [["a scan", true, "reload"], ["opening the page", undefined, undefined]]) {
  const asked = [];
  const box = scripts(async (url, init) => { asked.push([url, init && init.cache]); return { ok: true, status: 200, json: async () => structuredClone(s3) }; });
  await box.DefiAPI.getScore(W, fresh);
  check(`${name} ${fresh ? "does not take the copy the browser keeps" : "may use the copy the browser keeps"}`, asked.length === 1 && asked[0][0] === "/api/wallet-score?wallet=" + W && asked[0][1] === cache, asked);
}
const kept = async (extra) => { const { data } = await page({ ...s3, ...extra }); return [data.saved, data.incomplete].join(); };
check("the page knows whether the score was stored, and whether that is because a source did not answer", await kept({}) === "true,false" &&
  await kept({ scan_scope: { ...s3.scan_scope, persisted: false }, inputs_failed: failedRead("aave-v3") }) === "false,true" && await kept({ scan_scope: { ...s3.scan_scope, persisted: false } }) === "false,false", [await kept({}), s3.scan_scope]);

// The breakdown dialog says what is read and what moves a pillar. Both have to be the engine's.
const told = js("score-breakdown.js").match(/var EXPLAIN_TEMPLATES = (\{[\s\S]*?\n {2}\});/)[1], advice = vm.runInNewContext("(" + told + ")");
check("the breakdown and the first-run step name nothing that no scan reads",
  !/liquidations|liquidation count|repayments|repay on schedule|unpaid|stable-?coin|protocols active|delegation|tally|monthly|in-range|leave it in place/i.test(told + js("onboarding.js").match(/function renderStep2[\s\S]*?ob-score-area/)[0]), told);
const hf = (healthFactor) => loanPillar("ethereum", { protocol: "aave-v3", collateralUsd: 9000, debtUsd: 1000, healthFactor }).value;
const spread = (total, chains, ...shares) => pillarPortfolioHealth({ success: true, portfolioFiat: total, activeChains: chains, chains: [{ tokens: shares.map((share) => ({ valueFiat: share * total })) }] }).value;
const best = spread(10000, 2, 0.4, 0.3, 0.3), near = [spread(10000, 2, 0.41, 0.3, 0.29), spread(9999, 2, 0.4, 0.3, 0.3), spread(10000, 1, 0.4, 0.3, 0.3)];
check("the limits it names are the engine's", /2\.0 or more .* again at 3\.0\. .* counts 80/.test(advice["Loan reliability"].good) && hf(2) > hf(1.99) && hf(3) > hf(2.99) && supplier.value === 80 && /Below 1\.0 .* drops to 0/.test(advice["Loan reliability"].bad) && hf(0.99) === 0 && hf(1) > 0 && supplier.value > hf(1.99) &&
  /above 40% .* \$10,000 .* more than one chain/.test(advice["Portfolio health"].good) && best === 100 && Math.max(...near) < 100 &&
  /above 80% .* less than \$50/.test(advice["Portfolio health"].bad) && spread(10000, 1, 0.8, 0.2) > spread(10000, 1, 0.81, 0.19) && spread(50, 1, 0.4, 0.3, 0.3) > spread(49, 1, 0.4, 0.3, 0.3),
  { hf: [0.99, 1, 1.99, 2].map(hf), best, near, worst: [spread(10000, 1, 0.8, 0.2), spread(10000, 1, 0.81, 0.19), spread(50, 1, 0.4, 0.3, 0.3), spread(49, 1, 0.4, 0.3, 0.3)] });

// Each pillar's inputs stand once, next to the functions that read them. The dialog prints that
// list, and its sentences use no other pillar's words and nothing that no pillar reads.
const PILLARS = { "Loan reliability": ["loan_reliability", pillarLoanReliability], "Portfolio health": ["portfolio_health", pillarPortfolioHealth],
  "Liquidity provision": ["liquidity_provision", pillarLiquidityProvision], "Governance": ["governance", pillarGovernance], "Account age": ["account_age", pillarAccountAge] };
const allWords = Object.values(PILLAR_INPUTS).flatMap((p) => Object.values(p)).flatMap((i) => i.words);
const NOBODY_READS = /liquidations|repay|bad debt|utili[sz]ation|stable-?coin|protocols active|number of protocols|delegat|tally|monthly|activity|\bgaps?\b|\bnfts?\b|\bincome\b|\bprofit/i;
const strangers = (name, templates) => {
  const own = Object.values(PILLAR_INPUTS[PILLARS[name][0]]), { inputs, ...prose } = templates[name], text = Object.values(prose).join(" ").toLowerCase();
  const has = (word) => new RegExp("\\b" + word + "s?\\b").test(text), mine = own.flatMap((i) => i.words);
  return [...inputs.filter((line) => !own.some((i) => i.line === line)), ...own.filter((i) => !inputs.includes(i.line)).map((i) => "missing: " + i.line),
    ...allWords.filter((word) => !mine.includes(word) && has(word)), ...(text.match(NOBODY_READS) || [])];
};
check("every listed input is a field that the pillar's own function works with", Object.keys(PILLAR_INPUTS).sort().join() === Object.values(PILLARS).map(([key]) => key).sort().join() &&
  Object.values(PILLARS).every(([key, fn]) => Object.keys(PILLAR_INPUTS[key]).every((field) => fn.toString().includes(field))));
const named = Object.keys(PILLARS).map((name) => [name, strangers(name, advice)]);
check("the dialog names every input of its pillar and no other", Object.keys(advice).sort().join() === Object.keys(PILLARS).sort().join() && named.every(([, s]) => !s.length), named);
const spoilt = (name, field, text) => strangers(name, { ...advice, [name]: { ...advice[name], [field]: field === "inputs" ? [...advice[name].inputs, text] : advice[name][field] + " " + text } });
check("control: an input of another pillar, or of none, is noticed in the list and in a sentence", spoilt("Governance", "inputs", "Number of delegations").length === 1 &&
  spoilt("Governance", "good", "A high health factor.").length > 0 && spoilt("Account age", "improve", "Monthly activity counts.").length > 0 && spoilt("Loan reliability", "good", "Many Snapshot votes.").length > 0);
check("nobody is told to borrow, invest or vote", Object.values(advice).every((t) => [t.improve, t.improveAbsent].every((s) => !/^(borrow|hold|provide|add|vote|keep|bring|buy|deposit)\b/i.test(s))) && !/by adding|or lend there/i.test(told));

// One line beside the number says what a score was made without, or why there is none.
const lineOf = async (answer) => { const { data } = await page(answer), box = scripts(); return { data, html: box.DefiCredential.incompleteHtml(data), notes: box.DefiCredential.notesOf(data).join(" ") }; };
const plainText = (html) => html.replace(/<[^>]*>/g, "");
const cut = await lineOf({ ...s3, status: "partial", inputs_failed: [...failedRead("aave-v3:read"), ...failedRead("spark"), { input: "pricing", chain: null, source: "all_unpriced" }], inputs_unread: [{ input: "defi", chain: "base", source: "uniswap-v3-lp" }] });
check("incomplete score: what is missing in plain words, once, with a way to try again",
  plainText(cut.html) === "\u25d0 Incomplete. Aave V3 and Spark loans on Arbitrum One; token prices; and Uniswap V3 positions on Base could not be read in full, so the real score can differ. Try again" && !/not be read|Partly read/.test(cut.notes), cut);
check("inputs_unread alone is enough for the line", /Morpho Blue loans on Ethereum could not be read/.test((await lineOf({ ...s3, inputs_unread: [{ input: "defi", chain: "ethereum", source: "morpho-blue" }] })).html));
check("a pillar that was not read is named even when no entry names it", /Governance could not be read/.test((await lineOf({ ...s3, pillars: govDown })).html));
check("a complete score has no such line", (await lineOf(s3)).html === "");
check("what an answer sends is escaped", !/<img/.test((await lineOf({ ...s3, inputs_failed: [{ input: "defi", chain: "<img src=x>", source: "spark" }] })).html));

// Without a score there is no pillar value: neither the neutral 50 nor a reading.
for (const reason of ["no_onchain_history", "data_unavailable"]) {
  const u = await lineOf({ ...unscored, reason, explanation: "Why there is no score." }), box = scripts();
  const rows = box.DefiCredential.contributionHtml(u.data.factors, u.data);
  check(`${reason}: every pillar is "Not scored", with what was found and no number`, (rows.match(/Not scored/g) || []).length === 5 && (rows.match(/data-factor-value=""/g) || []).length === 5 &&
    !/neutral 50| pts|Weighted pillar score|width:/.test(rows) && (reason === "no_onchain_history" ? /No activity found\./ : /Could not be read\./).test(rows), rows);
  check(`${reason}: the line says why, and offers to try again only when that can help`, /Why there is no score\./.test(u.html) && /data-score-again/.test(u.html) === (reason === "data_unavailable") && !/Why there is no score/.test(u.notes), u);
}

// ---- the public score of any address (/dashboard/score/?wallet=0x…) --------------------------
// The same route through score-lookup.js: what the public view gets to show, and every
// way of not getting a score kept apart, because each needs its own next step.
const publicScore = async (respond, { fresh = false, signal } = {}) => {
  const asked = [];
  const box = scripts(async (url, init) => { asked.push({ url, ...init }); return respond(); });
  return { ...await box.DefiScoreLookup.publicScore(W, fresh, signal), asked };
};
const says = (body, status = 200) => () => ({ ok: status === 200, status, json: async () => structuredClone(body) });
// Deliberately include the bonus amount's digits in a legitimate timestamp.
// The public contract preserves that exact timestamp, not the bonus text.
const partial = { ...s3, timestamp: "2026-12-30T16:37:52.410Z", pillars: govDown, adjustments: [{ name: "aave_safe_lender", delta: 50, reason: "HF > 2.0 (2.41)" }], inputs_failed: [{ input: "governance", chain: null, source: "snapshot" }] };
const pub = await publicScore(says(partial));
check("public score: the number, its date and model, and each pillar's value, weight and state, equal to the reader's own page",
  pub.state === "scored" && pub.score === gov.data.score && pub.coverage === gov.data.coverage && pub.model === s3.model && pub.updated_at === partial.timestamp &&
  JSON.stringify(pub.factors.map((f) => [f.name, f.value, f.weight, f.real, f.failed])) === JSON.stringify(gov.data.factors.map((f) => [f.name, f.value, f.weight, f.real, f.failed])), pub);
const publicOnly = (value) => {
  const { updated_at, ...rest } = value;
  const content = JSON.stringify(rest);
  return updated_at === partial.timestamp &&
    Object.keys(value).sort().join() === "asked,coverage,factors,missing,model,reason,score,state,updated_at" && value.factors.every((f) => Object.keys(f).sort().join() === "bound,failed,name,partly,real,short,value,weight") &&
    !Object.values(partial.pillars).some((p) => content.includes(p.rationale)) && !/2\.41/.test(content);
};
check("public score: nothing that quotes the wallet's holdings is handed on (engine sentences, bonuses, notices)", publicOnly(pub), pub);
check("public score: timestamp collision is accepted only in the exact date; bonus text elsewhere and a changed date fail",
  /2\.41/.test(pub.updated_at) && !publicOnly({ ...pub, missing: partial.adjustments[0].reason }) && !publicOnly({ ...pub, updated_at: partial.adjustments[0].reason }));
check("public score: one request to the public route, with no session of its own", pub.asked.length === 1 && pub.asked[0].url === "/api/wallet-score?wallet=" + W && pub.asked[0].credentials === undefined && pub.asked[0].cache === "default", pub.asked);
check("public score: asking again skips the copy the browser keeps", (await publicScore(says(s3), { fresh: true })).asked[0].cache === "reload");
check("public score: a missing date stays missing", (await publicScore(says({ ...s3, timestamp: undefined }))).updated_at === null);
const none = await publicScore(says({ ...unscored, reason: "no_onchain_history", explanation: "x" }));
check("public score: an address without a score keeps the reason", none.state === "unscored" && none.score === null && none.reason === "no_onchain_history", none);
const held = await publicScore(says({ ...s3, current_score_hold: { reason: "price_feed_stopped", last_verified_at: "2026-12-20T05:00:00.000Z" } }));
check("public score: a paused score hands on no number", held.state === "paused" && !("score" in held) && /paused because a price feed has stopped.*20 Dec 2026/.test(held.explanation), held);
for (const [name, respond, want] of [["429", says({ success: false }, 429), "rate_limited"], ["403", says({ success: false }, 403), "refused"], ["500", says({ success: false }, 500), "unavailable"], ["503", says({ success: false }, 503), "unavailable"],
  ["200 without a result", says({ success: false }), "unavailable"], ["a body that is not JSON", () => ({ ok: true, status: 200, json: async () => { throw new Error("x"); } }), "unavailable"], ["no connection", () => { throw new Error("x"); }, "unavailable"]]) {
  const r = await publicScore(respond);
  check(`public score: ${name} is "${want}" and carries no number`, r.state === want && !("score" in r) && !("factors" in r), r);
}
check("public score: a read given up for a newer one is not reported as a failure", (await publicScore(() => { throw new Error("aborted"); }, { signal: { aborted: true } })).state === "aborted");

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
