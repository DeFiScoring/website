// The chain inputs of the wallet score through the chain reader (#1719): balances, tokens, lending and age.
// The real route, reader, registry and adapters; fetch is a stand-in. The golden bytes were recorded with
// this change absent. Synthetic data only.
//   node --no-warnings test/chain-reader-wallet-score.mjs
import fs from "node:fs";
import { KV } from "./d1.mjs";
import { addManaged, approvedRecord, bindingOf, seedRegistry } from "./lib/chain-reader-registry.mjs";
import { askScore, createScoreWorld, fixtureChains, SCORE_CASES, SCORE_ENV, TIER1, WALLET } from "./lib/chain-reader-score-world.mjs";
import { READER_MIN_BUDGET, scoreAndPersistWallet } from "../worker/handlers/wallet-score.js";
import { walletAdditive } from "../worker/lib/legacy-additive.js";
import { scoreFreshness } from "../worker/lib/score-freshness.js";
import { EXPLORER_RETRY } from "../worker/lib/providers.js";
import { rescoreConfig } from "../worker/handlers/rescore.js";
import { READER_LIMITS } from "../worker/lib/chain/reader.js";
import { withScoringBudget } from "../worker/lib/scoring-fetch.js";

let pass = 0, total = 0;
const check = (name, ok, detail) => { total++; if (ok) pass++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail)?.slice(0, 900)}`}`); };
EXPLORER_RETRY.wait = async () => {};
console.warn = () => {};
const GOLDEN = JSON.parse(fs.readFileSync(new URL("./fixtures/chain-reader/wallet-score-golden.json", import.meta.url), "utf8"));
const IDS = TIER1.map((c) => c.id), chains = fixtureChains();
const INPUTS = ["native_balance", "token_balances", "lending", "account_age"];
const FLAGS = { CHAIN_READER_FAMILIES: "wallet_score", CHAIN_READER_CHAINS: IDS.join(","), ENVIRONMENT: "production" };
const record = approvedRecord({ family: "wallet_score", uses: { external_rpc: "publish", managed_provider: "publish" } });
const EVENTS = { capabilities: ["latest_block", "state_at_block", "logs"], logRow: { earliest_block: 0 } };
const database = async (without = null, reads = EVENTS) => addManaged(await seedRegistry({ chains, family: "wallet_score", ...reads }), { chains, keys: SCORE_ENV, without });
const db = await database();
const rows = async (d) => (await d.prepare("SELECT * FROM health_scores").all()).results;
const isNode = (h) => h.host.endsWith(".node.test.invalid");

/** One score as the route serves it. The route passes no reader option; the checks need the test record. */
async function ask({ mode, set = {}, nodes = () => ({}), flags = {}, options = {}, env = {}, d = db, budget = null } = {}) {
  const world = createScoreWorld({ chains }), lines = [], bindings = {};
  Object.assign(world.state, set);
  for (const id of IDS) for (const p of ["fx-a", "fx-b"]) {
    const { endpoint = {}, ...rest } = nodes(p, id);
    bindings[bindingOf(`${p}:${id}`)] = world.addNode(`${p}-${id}`, id, endpoint);
    Object.assign(world.state.node[`${p}-${id}`], rest);
  }
  await d.prepare("DELETE FROM health_scores").run();
  let persisted;
  const serve = async (_request, e, _headers, readerOptions) => {
    const run = () => scoreAndPersistWallet(e, "https://x.test", WALLET, {}, readerOptions);
    const r = budget ? await withScoringBudget(budget, run) : await run();
    persisted = r.persisted;
    return Response.json(walletAdditive({ ...r.result, ...scoreFreshness(r.result.timestamp) }));
  };
  const r = await askScore(serve, { world, env: { ...SCORE_ENV, HEALTH_DB: d, ...bindings, ...(mode ? { ...FLAGS, CHAIN_READER_MODE: mode } : {}), ...flags, ...env },
    options: { record, log: (l) => lines.push(l), ...options } });
  return { body: r.body, json: JSON.parse(r.body), hits: world.hits, lines, persisted, stored: await rows(d) };
}
/** The answer without what the reader adds and without whether it was stored (the golden had no database). */
const plain = (body) => { const j = JSON.parse(body); delete j.input_sources; delete j.scan_scope.persisted; return JSON.stringify(j); };
const same = (r, name) => plain(r.body) === plain(GOLDEN[name].body);
/** The same, whatever the order in which two parallel reads failed. */
const sorted = (body) => { const j = JSON.parse(plain(body)); j.inputs_failed?.sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)); return JSON.stringify(j); };
const from = (r, input) => (r.json.input_sources || []).filter((s) => s.input === input);
const effective = (r, input) => from(r, input).map((s) => s.source.effective);

/* ---------- off ---------- */
{
  const ways = { "no variable": {}, "mode off": { mode: "off" }, "another family": { mode: "on", flags: { CHAIN_READER_FAMILIES: "lending" } }, "tier-2 chains": { mode: "on", flags: { CHAIN_READER_CHAINS: "bnb,gnosis" } } };
  const bad = [];
  for (const [name, set] of Object.entries(SCORE_CASES)) for (const [way, opts] of Object.entries(ways)) {
    const r = await ask({ set, ...opts });
    if (!same(r, name) || "input_sources" in r.json || r.hits.some(isNode)) bad.push([name, way, r.body.slice(0, 300)]);
  }
  check(`off: the answer equals the golden (${Object.keys(SCORE_CASES).join(", ")}) in ${Object.keys(ways).length} ways of being off, without input_sources and without a node request`, bad.length === 0, bad);
  const g = JSON.parse(GOLDEN.all_up.body);
  check("golden: all five pillars hold a value, so equal bytes mean something", Object.values(g.pillars).every((p) => p.real) && g.pillars.account_age.ageDays === 800 && g.pillars.portfolio_health.activeChains === 5);
  const source = (f) => fs.readFileSync(new URL("../" + f, import.meta.url), "utf8");
  check("the routes pass no reader option", /return handleWalletScore\(request, env, corsHeadersFor\(request, env\)\);/.test(source("worker/index.js")) && !/readerOptions|record:/.test(source("worker/handlers/health-score.js") + source("worker/handlers/rescore.js")));
}

/* ---------- on ---------- */
{
  const r = await ask({ mode: "on" });
  check("on: the same score and pillars, all from the reader", same(r, "all_up"), [r.json.score, r.json.inputs_failed, r.lines.slice(0, 5)]);
  const want = { native_balance: "fx-a", token_balances: "moralis", lending: "fx-a", account_age: "etherscan" };
  check("on: input_sources names the endpoint of each input on each chain", INPUTS.every((i) => effective(r, i).join() === IDS.map((id) => `${want[i]}:${id}`).join()) && r.json.input_sources.length === 20, r.json.input_sources?.map((s) => [s.input, s.chain, s.source]));
  check("on: each input has its block and a trace digest, and a digest holds nothing readable", r.json.input_sources.every((s) => s.read_status === "complete" && s.block?.hash?.length === 66 && /^sha256:[0-9a-f]{64}$/.test(s.trace)), r.json.input_sources?.[0]);
  const state = r.json.input_sources.filter((s) => ["native_balance", "lending"].includes(s.input));
  check("on: a chain's balance and lending are read at one block", IDS.every((id) => new Set(state.filter((s) => s.chain === id).map((s) => s.block.hash)).size === 1));
  check("on: the score is stored as before, without the sources", r.persisted && r.stored.length === 1 && !r.stored[0].source_json.includes("input_sources") && !r.stored[0].source_json.includes("fx-a"), r.stored);
  check("on: no balance, token or lending read went the present way", !r.hits.some((h) => h.method === "balance" || (h.host.endsWith(".public.test.invalid") && h.method !== "eth_getLogs" && h.method !== "batch:eth_getLogs")), r.hits.filter((h) => !isNode(h)).map((h) => h.host + " " + h.method));

  const one = await ask({ mode: "on", flags: { CHAIN_READER_CHAINS: "base" } });
  check("on for one chain: only that chain has sources, the score is the same", same(one, "all_up") && one.json.input_sources.every((s) => s.chain === "base") && one.json.input_sources.length === 4, one.json.input_sources);

  const kv = new KV({ now: () => 0 }), first = await ask({ mode: "on", env: { DEFI_CACHE: kv } }), second = await ask({ mode: "on", env: { DEFI_CACHE: kv } });
  check("on: a remembered first transaction is named as the cache, not as a provider", effective(first, "account_age").every((e) => e.startsWith("etherscan:")) && effective(second, "account_age").every((e) => e === "cache") && from(second, "account_age").every((s) => s.trace === null) && !second.hits.some((h) => h.method === "txlist"), from(second, "account_age"));
}

/* ---------- fallback ---------- */
{
  const down = await ask({ mode: "on", nodes: () => ({ down: true }) });
  check("on, no node answers: the same score; balances and lending name the present source and the reason", same(down, "all_up") && ["native_balance", "lending"].every((i) => from(down, i).every((s) => s.source.effective.startsWith("legacy_") && s.source.reason === "unavailable" && s.trace === null)), [down.json.score, from(down, "native_balance")]);
  const twoLess = {};
  for (const capability of ["index_first_tx", "index_token_discovery"]) twoLess[capability] = await ask({ mode: "on", d: await database(capability) });
  const a = twoLess.index_first_tx, t = twoLess.index_token_discovery;
  check("on, one index read has no routing revision: that input falls back, and the chain's other inputs stay with the reader",
    same(a, "all_up") && same(t, "all_up") && from(a, "account_age").every((s) => s.source.effective === "legacy_etherscan" && s.source.reason === "no_routing_revision") && from(t, "token_balances").every((s) => s.source.effective === "legacy_moralis")
    && [a, t].every((r) => effective(r, "lending").every((e) => e.startsWith("fx-a:"))), [from(a, "account_age")[0], from(a, "lending")[0], from(t, "token_balances")[0]]);
  const noEvents = await ask({ mode: "on", d: await database(null, {}) });
  check("on, no node declares the Morpho events: only that read of Ethereum's lending falls back, and it is named", same(noEvents, "all_up") && effective(noEvents, "lending").join() === ["legacy_etherscan", ...IDS.slice(1).map((id) => "fx-a:" + id)].join() && from(noEvents, "lending")[0].source.reason === "no_routable_endpoint" && from(noEvents, "native_balance").every((s) => s.read_status === "complete"), from(noEvents, "lending"));
  const bare = await ask({ mode: "on", set: { moralis: "no_decimals" } });
  check("on, a token without decimals: the present path answers, so no second source is hidden", from(bare, "token_balances").every((s) => s.source.reason === "unusable_answer" && s.source.effective.startsWith("legacy_")), from(bare, "token_balances"));
  const lie = await ask({ mode: "on", set: { nodeBalance: "0x0" } });
  check("on: what the reader reads is what is scored", lie.json.pillars.portfolio_health.totalUsd < 12_510 && !same(lie, "all_up"), lie.json.pillars.portfolio_health);
}

/* ---------- a failed input ---------- */
{
  // A node that answers a balance request with something that is no amount (#1719, #1885).
  for (const nodeBalance of ["0x", "0x00", "", 0]) {
    const label = JSON.stringify(nodeBalance);
    const next = await ask({ mode: "on", set: { nodeBalance } });
    check(`on: a node balance of ${label} is not zero: the next source answers, and it is named`, same(next, "all_up") && next.persisted && from(next, "native_balance").length === 5 && from(next, "native_balance").every((s) => s.source.reason === "malformed" && s.source.effective.startsWith("legacy_")), [next.json.pillars.portfolio_health, from(next, "native_balance")[0]]);
    const alone = await ask({ mode: "on", set: { ...SCORE_CASES.outage, nodeBalance } });
    check(`on: a node balance of ${label} with no other source is a failed input, and no score is stored`, IDS.every((id) => alone.json.inputs_failed.some((f) => f.chain === id && f.source === "native")) && !alone.persisted && !alone.stored.length && from(alone, "native_balance").every((s) => s.read_status === "failed" && s.source.effective === "none"), [alone.json.inputs_failed, from(alone, "native_balance")[0]]);
  }
}
{
  const outage = SCORE_CASES.outage, allDown = { nodes: () => ({ down: true }) };
  const bad = [];
  for (const mode of ["on", "shadow"]) {
    const r = await ask({ mode, set: outage, ...allDown });
    if (sorted(r.body) !== sorted(GOLDEN.outage.body) || r.persisted || r.stored.length || r.json.scored !== false) bad.push([mode, r.body.slice(0, 300)]);
    const h = await ask({ mode, set: SCORE_CASES.history_down });
    if (!same(h, "history_down") || h.persisted || h.stored.length || h.json.pillars.account_age.real !== false) bad.push([mode, "history", h.json.pillars.account_age]);
  }
  check("on and shadow: an input that nobody could read is still a failed input, never zero or no history, and the score is not stored", bad.length === 0, bad);
  const h = await ask({ mode: "on", set: SCORE_CASES.history_down });
  check("on: such an input is read_status failed with no source", from(h, "account_age").every((s) => s.read_status === "failed" && s.source.effective === "none" && s.trace === null), from(h, "account_age")[0]);
  const half = await ask({ mode: "on", set: { moralis: "holdings_down", tokens: "unread" } });
  check("on: a token list that broke off after one source had answered is failed too, not mixed", from(half, "token_balances").every((s) => ["failed", "partial"].includes(s.read_status)) && half.json.inputs_failed?.some((f) => f.source === "erc20") && !half.persisted, from(half, "token_balances")[0]);
  const none = await ask({ mode: "on", set: { history: "none" } }), noneOff = await ask({ set: { history: "none" } });
  check("on: a confirmed absence of transactions gives what it gives today", plain(none.body) === plain(noneOff.body) && none.json.pillars.account_age.value === 20, none.json.pillars.account_age);
}

/* ---------- shadow ---------- */
{
  const wide = { limits: { maxShadowReads: 2000, shadowMs: 20_000 } };
  const cases = { match: { options: wide }, mismatch: { options: wide, set: { nodeBalance: "0x1" } }, down: { nodes: () => ({ down: true }) }, slow: { nodes: () => ({ delayMs: 300 }), options: { limits: { shadowMs: 50 } } } };
  const bad = [], logs = {};
  for (const [k, opts] of Object.entries(cases)) {
    const r = await ask({ mode: "shadow", ...opts });
    logs[k] = r.lines.filter((l) => l.event === "chain_reader_shadow");
    if (!same(r, "all_up") || "input_sources" in r.json || !r.persisted || r.hits.findIndex(isNode) < r.hits.findLastIndex((h) => h.method === "votes")) bad.push([k, r.body.slice(0, 200)]);
  }
  check(`shadow (${Object.keys(cases).join(", ")}): the answer and the stored score are today's, and nodes are asked after the score`, bad.length === 0, bad);
  const verdicts = (k, input) => logs[k].filter((l) => l.input === input).map((l) => l.match);
  check("shadow: every input is compared, and all agree", INPUTS.every((i) => verdicts("match", i).length >= 5 && verdicts("match", i).every((m) => m === true)), INPUTS.map((i) => [i, verdicts("match", i)]));
  check("shadow: a balance that differs by any amount is a mismatch, and only that input", verdicts("mismatch", "native_balance").every((m) => m === false) && verdicts("mismatch", "lending").every((m) => m === true), verdicts("mismatch", "native_balance"));
  check("no log line holds the wallet or an answer", !JSON.stringify(logs).toLowerCase().includes(WALLET.slice(2, 20)) && !/0x[0-9a-f]{9,}/i.test(JSON.stringify(logs)));
  const proposed = await ask({ mode: "on", options: { record: undefined } });
  check("on with the committed record, which nobody approved: it runs in shadow", same(proposed, "all_up") && !("input_sources" in proposed.json) && proposed.lines.length > 0, proposed.lines.slice(0, 2));
}

/* ---------- the budget of a scheduled rescore ---------- */
{
  const present = rescoreConfig({}).budget, bad = [];
  for (const mode of ["on", "shadow"]) {
    const budget = { limit: present, used: 0, exhausted: false }, r = await ask({ mode, budget });
    if (r.hits.some(isNode) || r.lines.length) bad.push([mode, "reader used"]);
    const off = { limit: present, used: 0, exhausted: false }, o = await ask({ budget: off });
    if (plain(r.body) !== plain(o.body) || budget.used !== off.used || r.persisted !== o.persisted) bad.push([mode, budget, off]);
  }
  check(`a scheduled rescore with the present budget of ${present} requests does not use the reader: same requests, same score`, bad.length === 0, bad);
  const cost = async (opts) => { const budget = { limit: 1e6, used: 0, exhausted: false }; const r = await ask({ ...opts, budget }); return { used: budget.used, r }; };
  const off = await cost({}), on = await cost({ mode: "on" }), shadow = await cost({ mode: "shadow" });
  // The dearest failure: every routed read is made and then refused, and the present path runs after it.
  const late = await cost({ mode: "on", nodes: () => ({ callAnswer: () => "0x" }) });
  check(`requests for one score: ${off.used} without the reader, ${on.used} on, ${shadow.used} shadow, ${late.used} when the nodes answer nothing useful; READER_MIN_BUDGET (${READER_MIN_BUDGET}) covers the most a reader may ask and the present path after it`,
    READER_LIMITS.maxReads * 3 + off.used <= READER_MIN_BUDGET && [on, shadow, late].every((c) => c.used <= READER_MIN_BUDGET) && on.used > present, [off.used, on.used, shadow.used, late.used]);
  const enough = { limit: READER_MIN_BUDGET, used: 0, exhausted: false }, r = await ask({ mode: "on", budget: enough });
  check("a rescore with that budget uses the reader, stays inside it and stores the score", r.hits.some(isNode) && !enough.exhausted && enough.used <= enough.limit && r.persisted, enough);
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
