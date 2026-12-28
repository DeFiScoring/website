// Lending and wallet score through the chain reader on all eleven chains (#1722, part 1): the six tier-2
// chains are BNB Chain, Avalanche, Gnosis, Linea, Scroll and zkSync. The golden answers were recorded on the
// main branch. The committed record permits none of the six, so the checks approve them in a test record.
// Simulated chains only: nothing here says that a real node or provider serves one of them.
//   node --no-warnings test/chain-reader-tier2.mjs
import fs from "node:fs";
import { CHAINS } from "../worker/lib/chains.js";
import { AAVE_V3_POOLS, COMPOUND_V3_MARKETS } from "../worker/lib/defi-protocols.js";
import { handleDeFi } from "../worker/handlers/defi.js";
import { READER_MIN_BUDGET, scoreAndPersistWallet } from "../worker/handlers/wallet-score.js";
import { walletAdditive } from "../worker/lib/legacy-additive.js";
import { scoreFreshness } from "../worker/lib/score-freshness.js";
import { EXPLORER_RETRY } from "../worker/lib/providers.js";
import { READER_LIMITS } from "../worker/lib/chain/reader.js";
import { withScoringBudget } from "../worker/lib/scoring-fetch.js";
import { addManaged, approvedRecord, bindingOf, seedRegistry } from "./lib/chain-reader-registry.mjs";
import { ALL_CHAINS_ENV, createWorld, fixtureChains, stableBody, TIER1, WALLET } from "./lib/chain-reader-world.mjs";
import { askScore, createScoreWorld, SCORE_CASES, SCORE_ENV } from "./lib/chain-reader-score-world.mjs";

let pass = 0, total = 0;
const check = (name, ok, detail) => { total++; if (ok) pass++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail)?.slice(0, 1200)}`}`); };
EXPLORER_RETRY.wait = async () => {};
console.warn = () => {};
const GOLDEN = JSON.parse(fs.readFileSync(new URL("./fixtures/chain-reader/all-chains-golden.json", import.meta.url), "utf8").replace(/<market:(\w+)>/g, (_, chain) => COMPOUND_V3_MARKETS[chain][0].address));
const IDS = CHAINS.map((c) => c.id), ONE = TIER1.map((c) => c.id), TWO = IDS.filter((id) => !ONE.includes(id)), chains = fixtureChains(CHAINS);
const ENV = { ...SCORE_ENV, ...ALL_CHAINS_ENV }, OUTAGE = { publicRpc: "down", etherscan: "down" };

/** The committed proposal with this family approved on every chain. A test value, not a decision. */
function everyChain(family, uses) {
  const r = approvedRecord({ family, uses });
  for (const row of r.rows) if (row.family === family) { row.approved = true; Object.assign(row.uses, uses); }
  return r;
}
const EVENTS = { capabilities: ["latest_block", "state_at_block", "logs"], logRow: { earliest_block: 0 } }; // for the Morpho borrow events
const FAMILIES = {
  lending: { record: everyChain("lending", { external_rpc: "publish" }), db: await seedRegistry({ chains, ...EVENTS }) },
  wallet_score: { record: everyChain("wallet_score", { external_rpc: "publish", managed_provider: "publish" }), db: await addManaged(await seedRegistry({ chains, family: "wallet_score", ...EVENTS }), { chains, keys: SCORE_ENV }) },
};
const isNode = (h) => h.host.endsWith(".node.test.invalid");

function setUp(make, family, { mode, set = {}, nodes = () => ({}), only = IDS, options = {} }) {
  const world = make({ chains }), lines = [], env = { ...ENV, HEALTH_DB: FAMILIES[family].db };
  Object.assign(world.state, set);
  for (const id of IDS) for (const p of ["fx-a", "fx-b"]) {
    const { endpoint = {}, ...rest } = nodes(p, id);
    env[bindingOf(`${p}:${id}`)] = world.addNode(`${p}-${id}`, id, endpoint);
    Object.assign(world.state.node[`${p}-${id}`], rest);
  }
  if (mode) Object.assign(env, { CHAIN_READER_MODE: mode, CHAIN_READER_FAMILIES: family, CHAIN_READER_CHAINS: only.join(","), ENVIRONMENT: "production" });
  return { world, lines, env, options: { record: FAMILIES[family].record, log: (l) => lines.push(l), ...options } };
}
async function lending(opts = {}) {
  const { world, lines, env, options } = setUp(createWorld, "lending", opts), real = globalThis.fetch;
  globalThis.fetch = world.fetch;
  try {
    const res = await handleDeFi(new Request(`https://x.test/api/defi?wallet=${WALLET}`), env, {}, options), body = stableBody(await res.text());
    return { body, json: JSON.parse(body), hits: world.hits, lines };
  } finally { globalThis.fetch = real; }
}
async function score({ budget = null, ...opts } = {}) {
  const { world, lines, env, options } = setUp(createScoreWorld, "wallet_score", opts);
  await env.HEALTH_DB.prepare("DELETE FROM health_scores").run();
  let persisted;
  const serve = async (_request, e, _headers, readerOptions) => {
    const run = () => scoreAndPersistWallet(e, "https://x.test", WALLET, { allChains: true }, readerOptions);
    const r = budget ? await withScoringBudget(budget, run) : await run();
    persisted = r.persisted;
    return Response.json(walletAdditive({ ...r.result, ...scoreFreshness(r.result.timestamp) }));
  };
  const r = await askScore(serve, { world, env, options });
  return { body: r.body, json: JSON.parse(r.body), hits: world.hits, lines, persisted };
}
const numbers = (r) => { const j = structuredClone(r.json); for (const c of j.chains) { delete c.source; delete c.unverified_source; } return JSON.stringify(j); };
/** A score without what the reader adds and without whether it was stored; failed inputs in a fixed order. */
const plain = (body) => { const j = JSON.parse(body); delete j.input_sources; delete j.scan_scope.persisted; j.inputs_failed?.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)); return JSON.stringify(j); };
const sameLending = (r, name = "all_up") => numbers(r) === GOLDEN.lending[name].body;
const sameScore = (r, name = "all_up") => plain(r.body) === plain(GOLDEN.wallet_score[name].body);
const sourceOf = (r) => Object.fromEntries(r.json.chains.map((c) => [c.chain, c.source]));
const from = (r, input) => (r.json.input_sources || []).filter((s) => s.input === input);
const reasons = (r) => [...new Set(r.lines.map((l) => `${l.event} ${l.reason}`))];
const legacyState = (hits) => hits.filter((h) => !isNode(h) && (h.method === "balance" || h.method === "eth_call" || (h.host.includes(".public.") && h.method !== "batch:eth_getLogs" && h.method !== "eth_getLogs")));

/* ---------- the golden and the reader off ---------- */
{
  const l = JSON.parse(GOLDEN.lending.all_up.body), w = JSON.parse(GOLDEN.wallet_score.all_up.body), aave = l.chains.filter((c) => TWO.includes(c.chain) && AAVE_V3_POOLS[c.chain]);
  check("golden: eleven chains, a debt and a health factor on each tier-2 chain with Aave, and a score over all eleven", l.chains.map((c) => c.chain).join() === IDS.join() && aave.length === 4 && aave.every((c) => c.debtUsd > 0 && c.protocols[0].healthFactor === 2.0625) && w.pillars.portfolio_health.activeChains === 11 && w.scan_scope.chains.length === 11, aave.map((c) => [c.chain, c.debtUsd]));
  const ways = { "no variable": {}, "mode off": { mode: "off" }, "an unknown chain only": { mode: "on", only: ["nowhere"] } }, bad = [];
  for (const [way, opts] of Object.entries(ways)) {
    for (const [name, set] of Object.entries({ all_up: {}, outage: OUTAGE })) { const r = await lending({ set, ...opts }); if (r.body !== GOLDEN.lending[name].body || r.hits.some(isNode)) bad.push(["lending", name, way]); }
    for (const [name, set] of Object.entries(SCORE_CASES)) { const r = await score({ set, ...opts }); if (!sameScore(r, name) || "input_sources" in r.json || r.hits.some(isNode)) bad.push(["score", name, way]); }
  }
  check(`off: lending and score equal the golden on eleven chains in ${Object.keys(ways).length} ways of being off, and no node is asked`, bad.length === 0, bad);
}

/* ---------- a chain that may not use the reader ---------- */
{
  const l = await lending({ mode: "on", only: ONE }), s = await score({ mode: "on", only: ONE });
  const asked = (r, ids) => r.hits.filter((h) => isNode(h) && ids.some((id) => h.host.endsWith(`-${id}.node.test.invalid`))).length;
  check("on, a tier-2 chain that is not in CHAIN_READER_CHAINS keeps the present path: same numbers, no source, no request to its nodes",
    sameLending(l) && sameScore(s) && TWO.every((id) => !sourceOf(l)[id]) && ONE.every((id) => sourceOf(l)[id]) && s.json.input_sources.every((x) => ONE.includes(x.chain)) && asked(l, TWO) + asked(s, TWO) === 0 && asked(l, ONE) > 0, sourceOf(l));
  const committed = approvedRecord({ uses: { external_rpc: "publish" } }), c = await lending({ mode: "on", options: { record: committed } });
  check("on, all eleven listed, with the rows of the committed proposal: the six chains it gives no source stay on the present path", sameLending(c) && TWO.every((id) => !sourceOf(c)[id]) && ONE.every((id) => sourceOf(c)[id].effective === `fx-a:${id}`) && asked(c, TWO) === 0, sourceOf(c));
  const none = await lending({ mode: "on", only: TWO, options: { record: undefined } });
  check("on, only the six chains listed, with the committed record as it is: nothing is routed and nothing is compared", none.body === GOLDEN.lending.all_up.body && !none.hits.some(isNode) && none.lines.length === 0, none.lines.slice(0, 3));
}

/* ---------- on ---------- */
{
  const l = await lending({ mode: "on" }), src = sourceOf(l), has = (id) => AAVE_V3_POOLS[id];
  check("lending on: the same numbers on eleven chains, from each chain's own node", sameLending(l) && IDS.filter(has).every((id) => src[id].effective === `fx-a:${id}`) && legacyState(l.hits).length === 0 && l.lines.length === 0, [src, l.lines.slice(0, 3)]);
  check("lending on: Linea and zkSync have no lending protocol that is read, and their source says none", IDS.filter((id) => !has(id)).join() === "linea,zksync" && ["linea", "zksync"].every((id) => src[id].effective === "none"), src);
  const s = await score({ mode: "on" }), names = (input) => from(s, input).map((x) => x.source.effective).join();
  check("score on: the same score over eleven chains; every balance and token list names its endpoint", sameScore(s) && names("native_balance") === IDS.map((id) => `fx-a:${id}`).join() && names("token_balances") === IDS.map((id) => `moralis:${id}`).join() && legacyState(s.hits).length === 0, [names("native_balance"), names("token_balances")]);
  check("score on: the wallet's age is still read on the five tier-1 chains only", from(s, "account_age").map((x) => x.chain).join() === ONE.join());
  const blocks = s.json.input_sources.filter((x) => ["native_balance", "lending"].includes(x.input) && x.block);
  check("score on: each chain is read at one block, its own", IDS.every((id) => { const b = new Set(blocks.filter((x) => x.chain === id).map((x) => x.block.hash)); return b.size === 1 && b.has(chains.get(id).head.hash); }), blocks.slice(0, 2));
  const wrong = await lending({ mode: "on", nodes: (p, id) => (p === "fx-a" && TWO.includes(id) ? { endpoint: { wrongNetwork: true } } : {}) });
  check("lending on: a tier-2 primary on another network is never used; the standby gives the same numbers", sameLending(wrong) && TWO.filter(has).every((id) => sourceOf(wrong)[id].effective === `fx-b:${id}`) && !wrong.hits.some((h) => h.method === "eth_call" && TWO.some((id) => h.host === `fx-a-${id}.node.test.invalid`)), sourceOf(wrong));
}

/* ---------- failure ---------- */
{
  const nodes = (_p, id) => (TWO.includes(id) ? { down: true } : {}), l = await lending({ mode: "on", nodes }), s = await score({ mode: "on", nodes });
  check("on, the nodes of the six chains are down: their present path answers, and the five others stay with the reader", sameLending(l) && sameScore(s) && TWO.filter((id) => AAVE_V3_POOLS[id]).every((id) => sourceOf(l)[id].effective.startsWith("legacy_") && sourceOf(l)[id].reason === "unavailable") && ONE.every((id) => sourceOf(l)[id].effective === `fx-a:${id}`), sourceOf(l));
  const bad = [];
  for (const mode of ["on", "shadow"]) {
    const o = await lending({ mode, set: OUTAGE, nodes: () => ({ down: true }) }), aave = o.json.chains.filter((c) => AAVE_V3_POOLS[c.chain]).map((c) => c.protocols[0]);
    if (numbers(o) !== GOLDEN.lending.outage.body || o.json.healthSummary.band !== "unknown" || !aave.every((p) => p.readFailed === true && !("debtUsd" in p))) bad.push([mode, "lending"]);
    const w = await score({ mode, set: SCORE_CASES.outage, nodes: () => ({ down: true }) });
    if (!sameScore(w, "outage") || w.persisted || w.json.scored !== false) bad.push([mode, "score", w.json.scored]);
  }
  check("nobody answers on eleven chains: the debt is unread, never zero, and no score is given or stored", bad.length === 0, bad);
}

/* ---------- shadow ---------- */
{
  const wide = { limits: { maxShadowReads: 2000, shadowMs: 30_000 } }, l = await lending({ mode: "shadow", options: wide }), s = await score({ mode: "shadow", options: wide });
  const seen = (r) => r.lines.filter((x) => x.event === "chain_reader_shadow"), on = (r, id) => seen(r).filter((x) => x.chain === id);
  check("shadow: today's bytes, and every chain is compared and agrees", l.body === GOLDEN.lending.all_up.body && sameScore(s) && IDS.every((id) => on(s, id).length > 0) && IDS.filter((id) => AAVE_V3_POOLS[id]).every((id) => on(l, id).length > 0) && [...seen(l), ...seen(s)].every((x) => x.match === true), [l, s].map((r) => seen(r).filter((x) => x.match !== true).slice(0, 2)));
  const wrong = await lending({ mode: "shadow", options: wide, nodes: (_p, id) => (id === "bnb" ? { callAnswer: () => "0x" + "7".padStart(64, "0").repeat(6) } : {}) });
  check("shadow: a node that answers something else on one chain is a mismatch on that chain only, and changes nothing", wrong.body === GOLDEN.lending.all_up.body && on(wrong, "bnb").some((x) => x.match === false) && seen(wrong).filter((x) => x.match === false).every((x) => x.chain === "bnb"));
}

/* ---------- the limits of one request ---------- */
{
  // The fewest reads with which no read is refused, by halving. A refused read goes the present way, so no number changes.
  const needs = async (run) => { let lo = 1, hi = 2000; while (lo < hi) { const mid = (lo + hi) >> 1, r = await run({ mode: "on", options: { limits: { maxReads: mid } } }); if (r.lines.some((x) => x.reason === "read_limit")) lo = mid + 1; else hi = mid; } return lo; };
  const l = await needs(lending), s = await needs(score);
  check(`a request over eleven chains stays inside the reader's limit of ${READER_LIMITS.maxReads} reads (lending ${l}, score ${s})`, l <= READER_LIMITS.maxReads && s <= READER_LIMITS.maxReads, [l, s]);
  const small = await score({ mode: "on", options: { limits: { maxReads: 40 } } });
  check("on, too few reads for all chains: the same score, and what the present path read says so", sameScore(small) && small.json.input_sources.some((x) => x.source.reason === "read_limit") && small.json.input_sources.every((x) => x.source.reason !== "read_limit" || x.source.effective.startsWith("legacy_")), small.json.input_sources.map((x) => [x.input, x.chain, x.source]));
  const cost = async (opts) => { const budget = { limit: 1e6, used: 0, exhausted: false }; await score({ ...opts, budget }); return budget.used; };
  const used = { off: await cost({}), on: await cost({ mode: "on" }), late: await cost({ mode: "on", nodes: () => ({ callAnswer: () => "0x" }) }) };
  check(`requests for one score over eleven chains: ${used.off} without the reader, ${used.on} on, ${used.late} when the nodes answer nothing useful; all inside READER_MIN_BUDGET (${READER_MIN_BUDGET})`, Object.values(used).every((n) => n <= READER_MIN_BUDGET), used);
}

console.log(`\n${pass}/${total} passed (simulated chains only)`);
process.exit(pass === total ? 0 : 1);
