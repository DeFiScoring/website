/* Moralis and Etherscan behind the chain interface (#1717).
 *
 * The real worker code; only `fetch` is a stand-in. The payloads are synthetic, in the shapes that
 * lib/providers.js reads today. The refusals are the texts of the explorer's documentation.
 */
import { D1 } from "./d1.mjs";
import { runConformance } from "./chain-conformance.mjs";
import { approvedRecord, NOW } from "./lib/chain-reader-registry.mjs";
import { CHAINS } from "../worker/lib/chains.js";
import { OPERATIONS, RETRYABLE } from "../worker/lib/chain/interface.js";
import { createManagedAdapter, managedError } from "../worker/lib/chain/adapters/managed.js";
import { chainReader } from "../worker/lib/chain/reader.js";
import { fingerprint } from "../worker/lib/chain/credentials.js";
import { apply, approve, propose } from "../worker/lib/chain/routing-policy.js";
import { loadRegistry } from "../worker/lib/provider-registry.js";
import { getErc20Balances, getFirstTxTimestamp, getLatestBlockNumber } from "../worker/lib/providers.js";
import { meteredFetch, withScoringBudget } from "../worker/lib/scoring-fetch.js";
import { handleGas } from "../worker/handlers/gas.js";

const results = [];
const check = (name, ok, detail) => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  →  " + JSON.stringify(detail)?.slice(0, 900)}`); };

const KEYS = { ETHERSCAN_API_KEY: "synthetic-explorer-key", MORALIS_KEY: "synthetic-index-key" };
const WALLET = "0x" + "11".repeat(20), TOKEN_A = "0x" + "aa".repeat(20), TOKEN_B = "0x" + "bb".repeat(20), TOKEN_C = "0x" + "cc".repeat(20);
const hashOf = (chainId, n) => "0x" + (chainId * 1_000_000 + n).toString(16).padStart(64, "0");
const HEAD = 500, FIRST = { blockNumber: "321", timeStamp: "1600000000" };
const HOLDINGS = [
  { token_address: TOKEN_A, symbol: "AAA", name: "Token A", logo: null, thumbnail: null, decimals: 6, balance: "2500000" },
  { token_address: TOKEN_B.toUpperCase().replace("0X", "0x"), symbol: "BBB", name: "Token B", logo: null, thumbnail: null, decimals: "18", balance: "1000000000000000000" },
  { token_address: TOKEN_C, symbol: "CCC", name: "Token C", logo: null, thumbnail: null, decimals: 18, balance: "0" },
];

/* ---------- the stand-in ---------- */
// Every chain answers something else, so an adapter that asks the wrong one gives a wrong value.
const PER_CHAIN = { 1: { head: 500, first: 321, price: 1_500_000_000, moralis: "eth" }, 8453: { head: 700, first: 42, price: 6_000_000, moralis: "base" }, 137: { head: 900, first: 77, price: 30_000_000_000, moralis: "polygon" } };
const ofChain = (chainId) => PER_CHAIN[chainId] || PER_CHAIN[1];
const holdingsFor = (name) => { const i = Object.values(PER_CHAIN).findIndex((c) => c.moralis === name); if (i < 0) throw new Error("unexpected chain " + name); return HOLDINGS.map((t) => (t.balance === "0" ? t : { ...t, balance: String(BigInt(t.balance) * BigInt(i + 1)) })); };
let sent = [], say = {};
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (input, init = {}) => {
  if (init.method === "POST") return J({ jsonrpc: "2.0", id: 1, result: "0x" + ofChain({ "ethereum-rpc.publicnode.com": 1, "polygon-bor-rpc.publicnode.com": 137 }[new URL(String(input)).hostname]).price.toString(16) });   // /api/gas
  const url = new URL(String(input)), q = Object.fromEntries(url.searchParams);
  const kind = url.hostname === "deep-index.moralis.io" ? "holdings" : q.action === "eth_getBlockByNumber" && q.tag === "0x0" ? "genesis" : q.action;
  sent.push(kind);
  if (init.signal?.aborted) throw init.signal.reason;
  if (Object.hasOwn(say, kind)) { const a = say[kind]; return typeof a === "function" ? a(q) : J(a); }
  const chainId = Number(q.chainid), rpc = (result) => J({ jsonrpc: "2.0", id: 1, result });
  switch (kind) {
    case "holdings": return J(holdingsFor(q.chain));
    case "eth_blockNumber": return rpc("0x" + ofChain(chainId).head.toString(16));
    case "genesis": case "eth_getBlockByNumber": {
      const n = Number(q.tag);
      return rpc(n > ofChain(chainId).head ? null : { number: q.tag, hash: hashOf(chainId, n), parentHash: hashOf(chainId, Math.max(n - 1, 0)), timestamp: "0x" + (1_700_000_000 + n).toString(16) });
    }
    case "eth_gasPrice": return rpc("0x" + ofChain(chainId).price.toString(16));
    case "txlist": return J({ status: "1", message: "OK", result: [{ ...FIRST, blockNumber: String(ofChain(chainId).first), timeStamp: String(1_600_000_000 + chainId) }] });
    default: throw new Error("unexpected request " + kind);
  }
};
const rowOf = (id) => { const c = CHAINS.find((x) => x.id === id); return { id, expected_network_id: "eip155:" + c.chainId, expected_genesis_hash: hashOf(c.chainId, 0) }; };
const HEAD_OK = (id) => async () => { const { chainId } = CHAINS.find((c) => c.id === id), { head } = ofChain(chainId); return { ok: true, value: { number: head, hash: hashOf(chainId, head) }, finality: "latest" }; };
const make = (provider, id = "ethereum", { env = KEYS, verified = new Map(), ...more } = {}) => createManagedAdapter(env, { provider, chain: rowOf(id), verified, ...(provider === "moralis" ? { head: HEAD_OK(id) } : {}), ...more });
const world = (answers = {}) => { sent = []; say = answers; };
const failed = (r, code, detail) => !r.ok && !("value" in r) && r.error.code === code && (detail === undefined || r.error.detail === detail);

/* ---------- the same as today's functions, on three chains ---------- */
const answers = new Set(), gas = (await handleGas({}, (x) => x)).chains;
for (const id of ["ethereum", "base", "polygon"]) {
  world();
  const chain = CHAINS.find((c) => c.id === id), own = ofChain(chain.chainId), at = { number: own.head, hash: hashOf(chain.chainId, own.head) };
  const first = await make("etherscan", id).indexFirstTransaction({ address: WALLET }), today = await getFirstTxTimestamp(chain, KEYS, WALLET);
  check(`${id}: the first transaction is the one of the present function, at the head read before it`,
    first.ok && first.value.timestamp * 1000 === today.firstTxAt && first.value.blockNumber === own.first && first.finality === "latest" && JSON.stringify(first.block) === JSON.stringify(at), first);
  const held = await make("moralis", id).indexTokenHoldings({ address: WALLET }), present = await getErc20Balances(chain, KEYS, WALLET);
  const amounts = (held.value || []).map((t) => [t.token, t.symbol, t.decimals, Number(t.amount) / 10 ** t.decimals]).sort();
  check(`${id}: the tokens are those of the present function, in base units`, held.ok && held.value.every((t) => /^[0-9]+$/.test(t.amount)) && amounts.length === 2
    && JSON.stringify(amounts) === JSON.stringify(present.map((t) => [t.contract, t.symbol, t.decimals, t.amount]).sort()) && held.finality === "latest" && held.block.hash === at.hash, { held, present });
  // The present function builds the same address, so equal answers alone do not show which chain was asked.
  const asked = holdingsFor(own.moralis).filter((t) => t.balance !== "0").map((t) => t.balance).sort();
  check(`${id}: both asked Moralis for this chain`, JSON.stringify(held.value.map((t) => t.amount).sort()) === JSON.stringify(asked), { held, asked });
  const head = await make("etherscan", id).getHead({ tag: "latest" }), newest = await getLatestBlockNumber(chain, KEYS);
  check(`${id}: the head is the newest block of the present function`, head.ok && head.value.number === newest && newest === own.head && head.value.hash === at.hash, { head, newest });
  const price = await make("etherscan", id).getFeeData({}), today2 = gas.find((c) => c.chain === id);
  check(`${id}: the fee is ${today2 ? "the one /api/gas gives for the same answer of a node" : "the chain's own"}`, price.ok && price.value.gasPrice === String(own.price) && (!today2 || Math.round(Number(price.value.gasPrice) / 1e7) / 100 === today2.gwei), { price, today2 });
  for (const [k, v] of Object.entries({ first, held, head, price })) answers.add(k + JSON.stringify(v.value));
}
check("each of the four reads gave three different answers on the three chains", answers.size === 12, [...answers]);

/* ---------- the conformance kit ---------- */
world();
const fixture = { network: { networkId: "eip155:1", genesisHash: hashOf(1, 0) }, head: { number: HEAD, hash: hashOf(1, HEAD) }, block: { number: 7, hash: hashOf(1, 7), parentHash: hashOf(1, 6), byHash: false } };
const broken = async () => { throw new Error("socket hang up"); };
const main = make("etherscan"), kit = await runConformance({ name: "etherscan", adapter: main, fixture });
world({ genesis: broken, eth_blockNumber: broken, eth_getBlockByNumber: broken });
kit.push(...(await runConformance({ name: "etherscan, no answer", adapter: { ...make("etherscan") }, fixture, failing: make("etherscan") })).filter((r) => r.name.includes("failing transport")));
check(`the conformance kit passes (${kit.length} checks)`, kit.length > 10 && kit.every((r) => r.ok), kit.filter((r) => !r.ok));

/* ---------- what a provider cannot do ---------- */
world();
const requests = { getBalanceAt: { address: WALLET, block: 7 }, getNonceAt: { address: WALLET, block: 7 }, callAt: { to: TOKEN_A, data: "0x", block: 7 }, getLogs: { fromBlock: 1, toBlock: 2 }, indexTransfers: { address: WALLET } };
const pinnedReads = await Promise.all(["etherscan", "moralis"].flatMap((p) => Object.entries(requests).map(([op, r]) => make(p)[op](r))));
check("a read pinned to a block, and any other the provider cannot do, is unsupported and sends nothing", pinnedReads.every((r) => failed(r, "unsupported")) && sent.length === 0, { pinnedReads, sent });
check("a finalized head is unsupported: the explorer is not asked for one", failed(await make("etherscan").getHead({ tag: "finalized" }), "unsupported", "finalized_tag") && sent.length === 0);
check("Moralis has only the token list", Object.keys(OPERATIONS).filter((op) => make("moralis").supports(op)).join() === "indexTokenHoldings");
check("Alchemy and unknown providers get no adapter", ["alchemy", "toString", undefined].every((p) => { try { make(p); return false; } catch (e) { return e instanceof TypeError; } }));
check("a chain without a recorded genesis block gets no adapter", (() => { try { createManagedAdapter(KEYS, { provider: "etherscan", chain: { ...rowOf("ethereum"), expected_genesis_hash: null } }); return false; } catch (e) { return e instanceof TypeError; } })());

const fee = await make("etherscan").getFeeData({}), oddFees = [];
for (const result of [null, "0x", 5, "", "1500000000"]) { world({ eth_gasPrice: { jsonrpc: "2.0", id: 1, result } }); oddFees.push(await make("etherscan").getFeeData({})); }
check("the explorer's fee is its gas price at the head, without a priority fee; one that is missing or malformed is an error, never 0", fee.ok && fee.value.gasPrice === "1500000000" && fee.value.maxPriorityFeePerGas === null && fee.block.number === HEAD && oddFees.every((r) => !r.ok && !("value" in r)), { fee, oddFees });

/* ---------- a missing key ---------- */
world();
const keyless = [await make("etherscan", "ethereum", { env: {} }).getHead({ tag: "latest" }), await make("etherscan", "ethereum", { env: {} }).indexFirstTransaction({ address: WALLET }), await make("moralis", "ethereum", { env: { ETHERSCAN_API_KEY: "synthetic" } }).indexTokenHoldings({ address: WALLET })];
check("a missing key is unavailable, and makes no request", keyless.every((r) => failed(r, "unavailable", "no_credential")) && sent.length === 0, { keyless, sent });

/* ---------- failures ---------- */
const refusal = (text) => ({ status: "0", message: "NOTOK", result: text });
const firstTx = async (answer) => { world({ txlist: answer }); return make("etherscan").indexFirstTransaction({ address: WALLET }); };
const tokens = async (answer) => { world({ holdings: answer }); return make("moralis").indexTokenHoldings({ address: WALLET }); };
const status = (n) => () => new Response("", { status: n });
const mapped = [
  ["too many calls this second", await firstTx(refusal("Max rate limit reached")), "rate_limited", "busy"],
  ["the calls of the day are used up", await firstTx(refusal("Max daily rate limit reached. 100000 (100%) of 100000 day/limit")), "rate_limited", "spent"],
  ["the plan leaves the chain out", await firstTx(refusal("Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage.")), "unsupported", "plan"],
  ["a wrong key", await firstTx(refusal("Invalid API Key")), "unavailable", "refused"],
  ["HTTP 429 from the explorer", await firstTx(status(429)), "rate_limited", "busy"],
  ["HTTP 503 from the explorer", await firstTx(status(503)), "unavailable", "http_503"],
  ["HTTP 429 from Moralis", await tokens(status(429)), "rate_limited", "http_429"],
  ["HTTP 401 from Moralis", await tokens(status(401)), "unavailable", "http_401"],
];
check(`${mapped.length} provider failures map to the closed codes`, mapped.every(([, r, code, detail]) => failed(r, code, detail)), mapped.filter(([, r, c, d]) => !failed(r, c, d)));
check("a rate limit is retryable, so the router may ask another source", mapped.filter(([, r]) => r.error.code === "rate_limited").length === 4 && RETRYABLE.includes("rate_limited"));
world({ eth_blockNumber: refusal("Max rate limit reached") });
check("a refusal in a successful answer to a block request is an error, never a value", failed(await make("etherscan").getHead({ tag: "latest" }), "rate_limited", "busy"));
const texts = [await tokens({ message: "Something went wrong" }), await tokens({ result: HOLDINGS, cursor: "next" }), await firstTx({ status: "1", message: "OK", result: "text" })];
check("an answer that is no list, or one page of a list, is malformed", texts.every((r) => failed(r, "malformed")), texts);
world({ txlist: () => new Promise(() => {}) });
check("a provider that never answers is a timeout", failed(await make("etherscan", "ethereum", { timeoutMs: 30 }).indexFirstTransaction({ address: WALLET }), "timeout"));

/* ---------- values that cannot be read ---------- */
const noDecimals = await tokens([{ ...HOLDINGS[0], decimals: null }, { ...HOLDINGS[1], decimals: "many" }]);
check("a token whose decimals are unknown gets none, not a default", noDecimals.ok && noDecimals.value.every((t) => t.decimals === null), noDecimals);
const badRows = [];
for (const bad of [{ balance: null }, { balance: "0x" }, { balance: "-1" }, { token_address: "" }, { token_address: TOKEN_B }]) badRows.push(await tokens([HOLDINGS[1], { ...HOLDINGS[0], ...bad }]));
check("one row that cannot be read, or a token listed twice, fails the whole list", badRows.every((r) => failed(r, "malformed")), badRows);
const none = await firstTx({ status: "0", message: "No transactions found", result: [] });
check("an address without transactions is a confirmed absence", none.ok && none.value.none === true, none);
const times = [];
for (const bad of [{ timeStamp: undefined }, { timeStamp: "0" }, { timeStamp: String(4_000_000_000_000) }, { blockNumber: undefined }]) times.push(await firstTx({ status: "1", message: "OK", result: [{ ...FIRST, ...bad }] }));
check("a first transaction without a possible time or a block is malformed, never no history", times.every((r) => failed(r, "malformed")), times);
const long = await tokens([{ ...HOLDINGS[0], balance: "123456789012345678901234567890" }]);
check("a large amount keeps every digit", long.value?.[0].amount === "123456789012345678901234567890", long);
world();
check("an address that is none is refused before any request", failed(await make("moralis").indexTokenHoldings({ address: "0x12/../x?" }), "malformed") && failed(await make("etherscan").indexFirstTransaction({ address: "x" }), "malformed") && sent.length === 0, sent);

/* ---------- the network and the block ---------- */
world({ genesis: { jsonrpc: "2.0", id: 1, result: { number: "0x0", hash: hashOf(9, 0), parentHash: hashOf(9, 0), timestamp: "0x1" } } });
const other = make("etherscan");
const wrong = [await other.identifyNetwork({}), await other.getHead({ tag: "latest" }), await other.getBlock({ block: 7 }), await other.indexFirstTransaction({ address: WALLET })];
check("another chain's genesis block refuses every read, and nothing else is asked", wrong.every((r) => failed(r, "wrong_network", "wrong_genesis")) && sent.every((k) => k === "genesis"), { wrong, sent });
world({ eth_getBlockByNumber: { jsonrpc: "2.0", id: 1, result: { number: "0x9", hash: hashOf(1, 9), parentHash: hashOf(1, 8), timestamp: "0x1" } } });
check("an answer with another block than the one asked for is malformed", failed(await make("etherscan").getBlock({ block: 7 }), "malformed", "other_block"));
world();
check("a block above the head is unavailable", failed(await make("etherscan").getBlock({ block: HEAD + 1 }), "unavailable", "beyond_head"));
const heads = [undefined, null, async () => ({ ok: false }), async () => ({ ok: true, value: { number: 1, hash: "0x1" }, finality: "finalized" })];
sent = [];
const headless = await Promise.all(heads.map((head) => make("moralis", "ethereum", { head: head ?? null }).indexTokenHoldings({ address: WALLET })));
check("without a head read just before, the token list is not asked for", headless.every((r) => failed(r, "unavailable", "no_head")) && sent.length === 0, { headless, sent });
{
  let t = 0; const verified = new Map(), again = make("etherscan", "ethereum", { verified, clock: () => t });
  world();
  await again.getBlock({ block: 1 }); await again.getBlock({ block: 2 });
  const once = sent.filter((k) => k === "genesis").length;
  t = 600_000; await again.getBlock({ block: 3 });
  check("the genesis block is asked for once in ten minutes", once === 1 && sent.filter((k) => k === "genesis").length === 2, sent);
}

{
  const verified = new Map();
  world();
  await make("etherscan", "ethereum", { verified }).getBlock({ block: 1 });
  const corrected = createManagedAdapter(KEYS, { provider: "etherscan", chain: { ...rowOf("ethereum"), expected_genesis_hash: hashOf(9, 0) }, verified });
  check("a check against the old genesis hash does not count after the registry's hash was corrected", failed(await corrected.getBlock({ block: 1 }), "wrong_network", "wrong_genesis"));
  world({ txlist: { status: "1", message: "OK", result: [{ ...FIRST, blockNumber: String(HEAD + 1) }] } });
  check("a first transaction above the head that the answer would name is no answer", failed(await make("etherscan").indexFirstTransaction({ address: WALLET }), "unavailable", "beyond_head"));
  world();
  const loud = await make("moralis", "ethereum", { head: () => { throw new Error("LEAKED-TEXT key=" + KEYS.MORALIS_KEY); } }).indexTokenHoldings({ address: WALLET });
  check("a head that fails with a text passes no text on", failed(loud, "unavailable", "no_head") && !["LEAKED-TEXT", KEYS.MORALIS_KEY].some((t) => JSON.stringify(loud).includes(t)), loud);
}

/* ---------- budget and secrets ---------- */
world();
{
  const own = [], mine = (...a) => { own.push(new URL(String(a[0])).hostname); return globalThis.fetch(...a); };
  const two = [await make("etherscan", "ethereum", { fetch: mine }).indexFirstTransaction({ address: WALLET }), await make("moralis", "ethereum", { fetch: mine }).indexTokenHoldings({ address: WALLET })];
  check("every request goes through the fetch of the caller", two.every((r) => r.ok) && own.length === sent.length && own.length === 5, { own, sent });
}
world();
const budget = { used: 0, limit: 2, exhausted: false };
const stopped = await withScoringBudget(budget, () => make("etherscan").indexFirstTransaction({ address: WALLET }));
check("every request counts against the scoring budget, and a spent budget is an error", failed(stopped, "unavailable", "subrequest_budget_exhausted") && budget.used === 2 && sent.length === 2, { stopped, budget });
const leaky = new Error(`etherscan: https://api.etherscan.io/v2/api?apikey=${KEYS.ETHERSCAN_API_KEY} refused`);
const all = JSON.stringify([mapped, texts, badRows, times, keyless, wrong, managedError(leaky), managedError(leaky).message]);
check("no error holds a key, a URL or a provider's text", !Object.values(KEYS).some((k) => all.includes(k)) && !/https?:|Invalid API|upgrade your/i.test(all), all.match(/https?:.{40}/));

/* ---------- through the chain reader ---------- */
{
  const db = new D1("./migrations"), run = (sql, ...b) => db.prepare(sql).bind(...b).run();
  await run("UPDATE chains SET expected_genesis_hash = ? WHERE id = 'ethereum'", hashOf(1, 0));
  const caps = { etherscan: ["latest_block", "index_first_tx"], moralis: ["index_token_discovery"] };
  for (const [p, list] of Object.entries(caps)) {
    const id = `${p}:ethereum`;
    await run("UPDATE provider_endpoints SET observed_network_id = 'eip155:1', observed_genesis_hash = ?, last_verified_at = ?, last_verification = 'pass' WHERE id = ?", hashOf(1, 0), NOW, id);
    for (const c of list) await run("INSERT OR REPLACE INTO provider_endpoint_capabilities (endpoint_id, capability, state, verified_at) VALUES (?, ?, 'verified', ?)", id, c, NOW);
    for (const s of ["shadow", "canary"]) await run("UPDATE provider_endpoints SET enrollment_state = ? WHERE id = ?", s, id);
    await run("UPDATE provider_endpoints SET enrollment_state = 'serving', traffic_bps = 10000 WHERE id = ?", id);
  }
  // A revision needs a second source. None is known for these two reads, so a fixture without an address stands in.
  await run("INSERT INTO providers (id, name, kind, owner_class, status, created_at, updated_at) VALUES ('fx-b', 'Fixture', 'https_rpc', 'third_party', 'active', 0, 0)");
  await run("INSERT INTO provider_endpoints (id, provider_id, chain_id, priority, observed_network_id, observed_genesis_hash, last_verified_at, last_verification, created_at, updated_at) VALUES ('fx-b:ethereum', 'fx-b', 'ethereum', 90, 'eip155:1', ?, ?, 'pass', 0, 0)", hashOf(1, 0), NOW);
  for (const c of Object.values(caps).flat()) await run("INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state, verified_at) VALUES ('fx-b:ethereum', ?, 'verified', ?)", c, NOW);
  for (const s of ["shadow", "canary"]) await run("UPDATE provider_endpoints SET enrollment_state = ? WHERE id = 'fx-b:ethereum'", s);
  await run("UPDATE provider_endpoints SET enrollment_state = 'serving', traffic_bps = 10000 WHERE id = 'fx-b:ethereum'");
  const registry = await loadRegistry(db), version = (id) => registry.endpoints.find((e) => e.id === id).version;
  const main = (p) => ({ endpoint_id: `${p}:ethereum`, endpoint_version: version(`${p}:ethereum`), traffic_bps: 10000, standby_rank: null, failure_domain: p });
  const alone = await propose(db, registry, { scope: { env: "production", chainId: "ethereum", capability: "index_first_tx", workload: "wallet_score" }, actor: { id: "u_fixture_a" }, reason: "fixture", idempotencyKey: "managed-alone", now: NOW,
    content: { allocations: [main("etherscan")] } }).then(() => null, (e) => e);
  check("routing: one provider alone cannot make a revision", alone?.code === "invalid_content" && JSON.stringify(alone.detail).includes("no_fallback"), alone);
  for (const [p, list] of Object.entries(caps)) for (const capability of list) {
    const { revision } = await propose(db, registry, { scope: { env: "production", chainId: "ethereum", capability, workload: "wallet_score" }, actor: { id: "u_fixture_a" }, reason: "fixture", idempotencyKey: `managed-${capability}`, now: NOW,
      content: { allocations: [main(p), { endpoint_id: "fx-b:ethereum", endpoint_version: version("fx-b:ethereum"), traffic_bps: 0, standby_rank: 1, failure_domain: "fx-b" }] } });
    await approve(db, { revisionId: revision.id, contentHash: revision.content_hash, actor: { id: "u_fixture_b" }, now: NOW });
    await apply(db, registry, { revisionId: revision.id, actor: { id: "u_fixture_b" }, reason: "fixture", now: NOW });
  }
  const enrol = async (p, name, value) => {
    await run("INSERT INTO chain_credentials (ref, endpoint_id, secret_name, env_class, fingerprint, state, created_by, created_at, verified_at, expires_at) VALUES (?, ?, ?, 'fixture', ?, 'pending_verification', 'fixture', ?, ?, ?)", `cred:FX_${p}`, `${p}:ethereum`, name, fingerprint(value), NOW, NOW, NOW + 86_400_000);
    await run("UPDATE chain_credentials SET state = 'active' WHERE ref = ?", `cred:FX_${p}`);
  };
  const record = approvedRecord({ family: "wallet_score", uses: { managed_provider: "publish" } });
  const env = { ...KEYS, HEALTH_DB: db, ENVIRONMENT: "production", CHAIN_READER_MODE: "on", CHAIN_READER_FAMILIES: "wallet_score", CHAIN_READER_CHAINS: "ethereum" };
  const reader = (more = {}, opts = {}) => chainReader({ ...env, ...more }, { family: "wallet_score", record, now: () => NOW, log: () => {}, ...opts });
  const both = async (r) => [await r.read("ethereum", "indexFirstTransaction", { address: WALLET }), await r.read("ethereum", "indexTokenHoldings", { address: WALLET })];

  world();
  const before = await both(await reader());
  check("reader: without an enrolled credential neither provider is asked", before.every((r) => !r.ok && r.reason === "no_routable_endpoint") && sent.length === 0, { before, sent });
  await enrol("etherscan", "ETHERSCAN_API_KEY", KEYS.ETHERSCAN_API_KEY); await enrol("moralis", "MORALIS_KEY", KEYS.MORALIS_KEY);
  const after = await both(await reader());
  check("reader: with it, both index reads are served and name their endpoint and one block", after.every((r) => r.ok && r.block.number === HEAD && r.finality === "latest") && after.map((r) => r.endpointId).join() === "etherscan:ethereum,moralis:ethereum", after);
  world();
  let left = 100;
  const counted = await both(await reader({}, { fetch: meteredFetch(() => { left -= 1; }) })), used = sent.length;
  check("reader: requests to a managed provider come out of the caller's allowance", counted.every((r) => r.ok) && used > 3 && 100 - left === used, { left, used });
  world(); left = 1;
  const empty = await both(await reader({}, { fetch: meteredFetch(() => { if (left < 1) throw new Error("live_budget"); left -= 1; }) }));
  check("reader: with the allowance spent, no more is asked and the read fails", empty.every((r) => !r.ok) && sent.length <= 1, { empty, sent });
  world();
  const published = await both(await reader({}, { readClass: "published" }));
  check("reader: a published read never reaches a managed provider", published.every((r) => !r.ok) && sent.length === 0, { published, sent });
  const otherKey = await both(await reader({ MORALIS_KEY: "synthetic-other-key" }));
  check("reader: a key that is not the enrolled one is not used", otherKey[0].ok && !otherKey[1].ok && !sent.includes("holdings"), { otherKey, sent });
  world();
  await run("UPDATE chain_credentials SET state = 'revoked', revoked_at = ? WHERE ref = 'cred:FX_moralis'", NOW);
  const revoked = await both(await reader());
  check("reader: a revoked credential stops its provider", revoked[0].ok && !revoked[1].ok && !sent.includes("holdings"), { revoked, sent });
  world();
  const shadow = await reader({}, { record: approvedRecord({ family: "lending" }) });
  check("reader: with the family not approved, `on` is capped at shadow", shadow.mode === "shadow", shadow.mode);
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} checks passed`);
process.exitCode = passed === results.length ? 0 : 1;
