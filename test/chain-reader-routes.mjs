// The portfolio, gas and on-chain routes through the chain reader (#1722, parts 3 to 5). The real routes, reader,
// registry and adapters; fetch is a stand-in. The golden was recorded with this change absent. Synthetic data only.
//   node --no-warnings test/chain-reader-routes.mjs
import fs from "node:fs";
import { addManaged, approvedRecord, seedRegistry } from "./lib/chain-reader-registry.mjs";
import { addNodes, askRoute, createRoutesWorld, fixtureChains, freshCache, PATHS, ROUTE_CASES, ROUTE_ENV, TIER1, WALLET } from "./lib/chain-reader-routes-world.mjs";
import { handleGas } from "../worker/handlers/gas.js";
import { handleOnchain } from "../worker/handlers/onchain.js";
import { handleOnchainSnapshot } from "../worker/handlers/onchain-snapshot.js";
import { handlePortfolio } from "../worker/handlers/portfolio.js";
import { EXPLORER_RETRY } from "../worker/lib/providers.js";

let pass = 0, total = 0;
const check = (name, ok, detail) => { total++; if (ok) pass++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail)?.slice(0, 1100)}`}`); };
EXPLORER_RETRY.wait = async () => {};
console.warn = () => {};
const GOLDEN = JSON.parse(fs.readFileSync(new URL("./fixtures/chain-reader/routes-golden.json", import.meta.url), "utf8"));
const IDS = TIER1.map((c) => c.id), chains = fixtureChains(), GAS = ["ethereum", "arbitrum", "polygon"];
const uses = { external_rpc: "publish", managed_provider: "publish" };
const portfolio = approvedRecord({ family: "portfolio", uses });
// The proposed record gives `gas` no source. A test value, not a decision.
const gas = structuredClone(portfolio);
for (const row of gas.rows) if (row.family === "gas") { row.approved = true; Object.assign(row.uses, uses); }
const dbs = {
  portfolio: await addManaged(await seedRegistry({ chains, family: "portfolio" }), { chains, keys: ROUTE_ENV, family: "portfolio" }),
  gas: await seedRegistry({ chains, family: "gas", capabilities: ["latest_block"] }),
};
const familyOf = (route) => (route === "gas" ? "gas" : "portfolio");
const flags = (route, mode, list = IDS) => ({ CHAIN_READER_MODE: mode, CHAIN_READER_FAMILIES: familyOf(route), CHAIN_READER_CHAINS: list.join(",") });
const json = (data) => Response.json(data);
const isNode = (h) => h.host.endsWith(".node.test.invalid");
/** The requests of the present path. Prices are left out: the isolate remembers them between two checks. */
const present = (requests) => requests.filter((x) => !x.includes(".node.") && !x.endsWith(" price"));
const WIDE = { limits: { maxShadowReads: 2000, shadowMs: 20_000 } };

/** One request. `through: "worker"` takes the real route, which passes no reader option; else the handler gets the test record. */
async function ask(route, { mode, set = ROUTE_CASES.all_up, node = {}, env = {}, options = {}, through = "handler", list } = {}) {
  const world = createRoutesWorld({ chains }), lines = [], full = { ...ROUTE_ENV, HEALTH_DB: dbs[familyOf(route)], ...(mode ? flags(route, mode, list) : {}), ...env };
  Object.assign(world.state, set);
  addNodes(world, full, node);
  const o = { record: route === "gas" ? gas : portfolio, log: (l) => lines.push(l), ...options }, request = new Request("https://x.test" + PATHS[route]);
  const run = { gas: (e) => handleGas(e, json, o), portfolio: (e) => handlePortfolio(request, e, {}, { readerOptions: o }),
    snapshot: (e) => handleOnchainSnapshot(request, e, {}, o), history: (e) => handleOnchain(WALLET, e, o) }[route];
  const r = await askRoute(PATHS[route], { world, env: full, run: through === "worker" ? null : run });
  return { ...r, json: JSON.parse(r.body), hits: world.hits, requests: world.hits.map((h) => h.host + " " + h.method), lines };
}
/** The answer without what the reader adds. */
const plain = (body) => { const j = JSON.parse(body); delete j.input_sources; if (Array.isArray(j.chains)) for (const c of j.chains) { delete c.source; delete c.unverified_source; } return JSON.stringify(j); };
const same = (r, key) => plain(r.body) === plain(GOLDEN[key].body);
/** The same, whatever the order in which two parallel reads of a chain failed. */
const sorted = (body) => { const j = JSON.parse(plain(body)); if (Array.isArray(j.chains)) for (const c of j.chains) c.errors?.sort((a, b) => (a.source < b.source ? 1 : -1)); for (const c of j.chainSummaries || []) c.error = !!c.error; return JSON.stringify(j); };
const from = (r, input) => (r.json.input_sources || []).filter((s) => s.input === input);
const effective = (r, input) => from(r, input).map((s) => s.source.effective).join();

/* ---------- off ---------- */
{
  const bad = [];
  for (const route of Object.keys(PATHS)) for (const [name, set] of Object.entries(ROUTE_CASES)) {
    const ways = { "no variable": {}, "mode off": flags(route, "off"), "another family": { ...flags(route, "on"), CHAIN_READER_FAMILIES: "lending" }, "a tier-2 chain only": flags(route, "on", ["bnb"]) };
    for (const [way, env] of Object.entries(ways)) for (const through of ["worker", "handler"]) {
      const r = await ask(route, { set, env, through }), g = GOLDEN[`${route}:${name}`];
      if (r.body !== g.body || r.status !== g.status || r.type !== g.type || present(r.requests).join() !== present(g.requests).join() || r.hits.some(isNode)) bad.push([route, name, way, through, r.body.slice(0, 300)]);
    }
  }
  check(`off, in 4 ways: ${Object.keys(PATHS).join(", ")} answer the golden bytes with the golden requests, through the Worker too`, bad.length === 0, bad);
  check("golden: every route holds a real answer, so equal bytes mean something", JSON.parse(GOLDEN["portfolio:all_up"].body).totalTokens === 10 && JSON.parse(GOLDEN["snapshot:all_up"].body).snapshots.every((s) => s.txCount === 42 && s.latestBlock === 20)
    && JSON.parse(GOLDEN["history:all_up"].body).data.chains.ethereum.tokens[0].balance === 7 && JSON.parse(GOLDEN["gas:all_up"].body).chains.every((c) => c.gwei > 1));
  const proposed = {};
  for (const route of Object.keys(PATHS)) proposed[route] = await ask(route, { mode: "on", options: { record: undefined } });
  check("on with the committed record, which nobody approved: today's answers; it gives gas no source, so no node is asked for a fee",
    Object.keys(PATHS).every((r) => proposed[r].body === GOLDEN[`${r}:all_up`].body) && !proposed.gas.hits.some(isNode), Object.entries(proposed).map(([k, r]) => [k, r.body.slice(0, 200)]));
}

/* ---------- on ---------- */
{
  const all = {};
  for (const route of Object.keys(PATHS)) all[route] = await ask(route, { mode: "on" });
  check("on: every route gives today's values", Object.keys(PATHS).every((r) => same(all[r], `${r}:all_up`)), Object.entries(all).map(([k, r]) => [k, r.body.slice(0, 400)]));
  const { portfolio: p, snapshot: s, history: h, gas: g } = all, ends = (prefix, ids) => ids.map((id) => `${prefix}:${id}`).join();
  check("on, portfolio: balances come from the nodes and token lists from the index, each named with block and trace",
    effective(p, "native_balance") === ends("fx-a", IDS) && effective(p, "token_balances") === ends("moralis", IDS) && p.json.input_sources.every((x) => x.read_status === "complete" && x.block.hash.length === 66 && /^sha256:/.test(x.trace)), p.json.input_sources);
  check("on, snapshot: balance, transaction count and block number come from the nodes", ["native_balance", "transaction_count", "latest_block"].every((i) => effective(s, i) === ends("fx-a", ["ethereum", "base", "polygon"])) && s.hits.every((x) => isNode(x) || x.method === "price"), s.requests);
  check("on, /onchain: the token balances come from the nodes, the transaction lists still from Etherscan", effective(h, "token_balances") === ends("fx-a", GAS) && !h.requests.includes("api.etherscan.io eth_call") && h.requests.filter((x) => x === "api.etherscan.io txlist").length === 3, h.requests);
  check("on, gas: each row names its source, and no present URL is asked", g.json.chains.every((c) => c.source.requested === "chain_reader" && c.source.effective === `fx-a:${c.chain}` && !("unverified_source" in c)) && g.hits.every(isNode), g.json.chains);
  const one = await ask("gas", { mode: "on", list: ["polygon"] }), tier2 = await ask("portfolio", { mode: "on", list: ["base"] });
  check("on for one chain: only that chain has a source, and the others use the present path", one.json.chains.map((c) => c.source?.effective ?? null).join() === ",,fx-a:polygon" && same(one, "gas:all_up")
    && tier2.json.input_sources.every((x) => x.chain === "base") && same(tier2, "portfolio:all_up") && tier2.hits.filter(isNode).every((x) => x.host.endsWith("-base.node.test.invalid")), [one.json.chains, tier2.json.input_sources]);
  const lie = { portfolio: await ask("portfolio", { mode: "on", set: { ...ROUTE_CASES.all_up, nodeBalance: "0x0" } }), history: await ask("history", { mode: "on", set: { ...ROUTE_CASES.all_up, held: 9_000_000 } }), gas: await ask("gas", { mode: "on", set: { fee: { result: "0x77359400" } } }) };
  check("on: what the reader reads is what is served", lie.portfolio.json.totalTokens === 5 && lie.history.json.data.chains.ethereum.tokens[0].balance === 9 && lie.gas.json.chains.every((c) => c.gwei === 2), [lie.portfolio.json.totalTokens, lie.gas.json.chains]);
}

/* ---------- failures ---------- */
{
  const down = {}, dead = {};
  for (const route of Object.keys(PATHS)) {
    down[route] = await ask(route, { mode: "on", node: { down: true } });
    dead[route] = await ask(route, { mode: "on", node: { down: true }, set: ROUTE_CASES.outage });
  }
  check("on, no node answers: today's values from the present path, which is named with the reason", Object.keys(PATHS).every((r) => same(down[r], `${r}:all_up`))
    && [...["native_balance"].flatMap((i) => from(down.portfolio, i)), ...from(down.snapshot, "transaction_count"), ...from(down.history, "token_balances"), ...down.gas.json.chains].every((x) => /^legacy_/.test(x.source.effective) && x.source.reason === "unavailable"), [down.gas.json.chains, from(down.snapshot, "transaction_count")]);
  check("on, nobody answers: today's failures. A fee is null with an error, a balance is no zero", Object.keys(PATHS).every((r) => sorted(dead[r].body) === sorted(GOLDEN[`${r}:outage`].body)) && dead.gas.json.chains.every((c) => c.gwei === null && c.error && c.source.effective === "none")
    && dead.snapshot.json.snapshots.every((s) => s.nativeAmount === null && s.error) && from(dead.portfolio, "native_balance").every((x) => x.read_status === "failed"), [dead.gas.json.chains  ]);
  const noIndex = await ask("portfolio", { mode: "on", set: { ...ROUTE_CASES.all_up, moralis: "down" } }), offline = await ask("portfolio", { set: { ...ROUTE_CASES.all_up, moralis: "down" } });
  check("on, the indexer is down: the explorer's list is named recent_only, as without the reader", noIndex.json.chains.every((c) => c.token_list === "recent_only") && offline.json.chains.every((c) => c.token_list === "recent_only")
    && from(noIndex, "token_balances").every((x) => x.source.effective === "legacy_etherscan"), [noIndex.json.chains.map((c) => [c.token_list, c.errors]), from(noIndex, "token_balances")]);
  const bad = [];
  for (const [name, set] of Object.entries({ empty: { fee: { result: "0x" } }, missing: { fee: {} }, null: { fee: { result: null } }, number: { fee: { result: 5 } }, text: { fee: { result: "cheap" } }, refused: { fee: { error: { code: -32601 } } }, "broken tip": { tip: { result: "0x" } } })) {
    const r = await ask("gas", { mode: "on", set }), none = await ask("gas", { mode: "on", set: { ...set, publicRpc: "down" } });
    if (!same(r, "gas:all_up") || !r.json.chains.every((c) => c.source.effective === "legacy_public" && c.unverified_source) || !none.json.chains.every((c) => c.gwei === null && c.real === false && c.error)) bad.push([name, r.json.chains, none.json.chains]);
  }
  check("on: a fee that a node leaves out or gives in another form is never 0: the present path answers, and without it the fee is null with an error", bad.length === 0, bad);
  const noTip = await ask("gas", { mode: "on", set: { tip: { error: { code: -32601 } } } });
  check("on: a node without the priority fee still gives the gas price", noTip.json.chains.every((c) => c.source.effective === `fx-a:${c.chain}` && c.gwei > 0), noTip.json.chains);
}

/* ---------- shadow ---------- */
{
  const bad = [], cmp = {};
  for (const route of Object.keys(PATHS)) for (const [name, opts] of Object.entries({ match: {}, down: { node: { down: true } }, slow: { node: { delayMs: 300 }, options: { limits: { shadowMs: 50 } } }, lie: { set: { ...ROUTE_CASES.all_up, nodeBalance: "0x1", held: 1, fee: { result: "0x1" } } } })) {
    const r = await ask(route, { mode: "shadow", options: WIDE, ...opts }), seen = present(r.requests).slice(0, present(GOLDEN[`${route}:all_up`].requests).length);
    cmp[`${route}:${name}`] = r.lines.filter((l) => l.event === "chain_reader_shadow");
    const want = present(GOLDEN[`${route}:all_up`].requests);
    if (r.body !== GOLDEN[`${route}:all_up`].body || seen.join() !== want.join()) bad.push([route, name, r.body.slice(0, 200), seen.length, want.length]);
  }
  check("shadow (nodes agree, down, slow, wrong): the bytes are today's, and so are the requests of the present path", bad.length === 0, bad);
  check("shadow: every routed read is compared; agreement and difference are both logged", Object.keys(PATHS).every((r) => cmp[`${r}:match`].length >= 3 && cmp[`${r}:match`].every((l) => l.match === true) && cmp[`${r}:lie`].some((l) => l.match === false)), Object.entries(cmp).map(([k, v]) => [k, v.map((l) => l.match ?? l.reason).join()]));
  check("no log line holds the wallet or an answer", !/0x[0-9a-f]{9,}/i.test(JSON.stringify(cmp)) && !JSON.stringify(cmp).includes(WALLET.slice(2, 20)));
}

/* ---------- the cached fee ---------- */
{
  const CACHE = freshCache(), on = await ask("gas", { mode: "on", env: { CACHE } }), again = await ask("gas", { mode: "on", env: { CACHE } }), off = await ask("gas", { env: { CACHE } });
  check("a cached fee: `on` keeps its own entry, so after switching off the answer has today's bytes at once", on.json.chains[0].source && again.json.cached === true && again.hits.length === 0 && off.body === GOLDEN["gas:all_up"].body, [again.body, off.body]);
}

console.log(`\n${pass}/${total} passed`);
process.exit(pass === total ? 0 : 1);
