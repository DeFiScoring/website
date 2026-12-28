// One synthetic lending world for the chain-reader checks (#212), on the tier-1 chains or on all eleven (#1722).
//
// The same contract answers are served two ways: by stand-ins for the legacy
// providers (Etherscan, a configured node) and by fixture nodes, whose
// blocks and identity come from the simulator (test/sim). A read that goes
// through the reader must therefore give the number the legacy path gives.
// Every host is a stub; nothing leaves the process. All addresses are patterns.
import { createChain } from "../sim/chain.mjs";
import { createEndpoint } from "../sim/endpoints.mjs";
import { handleRpc } from "../sim/rpc-shim.mjs";
import { CHAINS } from "../../worker/lib/chains.js";
import { AAVE_V3_POOLS, SPARK_POOLS, COMPOUND_V3_MARKETS, MORPHO_BLUE, UNI_V3_POSITION_MANAGER } from "../../worker/lib/defi-protocols.js";
import { BORROW_TOPIC } from "../../worker/lib/morpho.js";

export const WALLET = "0x" + "ab".repeat(20);
export const TIER1 = CHAINS.filter((c) => c.tier === 1);

const w = (v) => BigInt.asUintN(256, BigInt(v)).toString(16).padStart(64, "0");
const words = (...v) => "0x" + v.map(w).join("");
const at = (n) => "0x" + String(n).repeat(40).slice(0, 40);
const FEED_BASE = at(31), FEED_COLL = at(32), COLL = at(41), TOKEN0 = at(51), TOKEN1 = at(52), POOL = at(61), ORACLE = at(71);
const MARKET_ID = "0x" + "4d".repeat(32);

/** The contract answer on `chain` for one call, or null when the call reverts. */
export function contractAnswer(chain, to, data) {
  const t = to.toLowerCase(), sel = data.slice(0, 10), k = BigInt(chain.index + 1);
  const is = (a) => a && a.toLowerCase() === t;
  if (sel === "0xbf92857c" && is(AAVE_V3_POOLS[chain.id])) return words(k * 10_000n * 10n ** 8n, k * 4_000n * 10n ** 8n, k * 3_500n * 10n ** 8n, 8250, 7500, 2_062500000000000000n);
  if (sel === "0xbf92857c" && is(SPARK_POOLS[chain.id])) return words(0, 0, 0, 0, 0, 2n ** 256n - 1n);
  if (is(COMPOUND_V3_MARKETS[chain.id]?.[0].address)) {
    const lends = chain.id === "base";                    // one chain supplies, the others borrow
    switch (sel) {
      case "0xdc4abafd": return words(lends ? 900_000000n : -700_000000n, 0, 0, 0, 0);
      case "0x70a08231": return words(lends ? 950_000000n : 0);
      case "0x374c49b4": return words(lends ? 0 : k * 750_000000n);
      case "0xa46fe83b": return words(1);
      case "0xc8c7fe6b": return words(0, COLL, FEED_COLL, 10n ** 18n, 8n * 10n ** 17n, 85n * 10n ** 16n, 10n ** 24n);
      case "0x2b92a07d": return words(k * 10n ** 18n, 0);
      case "0xe7dad6bd": return words(FEED_BASE);
      case "0x41976e09": return words(BigInt("0x" + data.slice(-40)) === BigInt(FEED_BASE) ? 99_990000n : 2_000_00000000n);
      case "0x042e02cf": return words(0);
      default: return null;
    }
  }
  if (is(MORPHO_BLUE[chain.id])) {
    if (sel === "0x93c52062") return words(0, 500n * 10n ** 6n, 2n * 10n ** 18n);
    if (sel === "0x5c60e39a") return words(10n ** 12n, 10n ** 12n, 10n ** 11n, 10n ** 11n, 1, 0);
    if (sel === "0x2c3c9157") return words(TOKEN1, COLL, ORACLE, at(81), 86n * 10n ** 16n);
  }
  if (is(ORACLE) && sel === "0xa035b1fe") return words(2_000n * 10n ** 24n);
  if (is(UNI_V3_POSITION_MANAGER)) {
    const n = BigInt("0x" + data.slice(-64));
    if (sel === "0x70a08231") return words(2);
    if (sel === "0x2f745c59") return words(1000n + n);
    if (sel === "0x99fbab88") return words(0, 0, TOKEN0, TOKEN1, 3000, -600, 600, n === 1000n ? 10n ** 15n : 0, 0, 0, 0, 0);
  }
  if (sel === "0x1698ee82") return words(POOL);
  if (is(POOL) && sel === "0x3850c7bd") return words(2n ** 96n, 0, 0, 0, 0, 0, 1);
  if (sel === "0x313ce567") return words(6);
  return null;
}

/** The one borrow of the fixture wallet, as a node gives it. Another wallet has none. */
export function borrowLogs({ chain, address, asked }) {
  const owner = "0x" + w(WALLET);
  if (asked.topics?.[0] !== BORROW_TOPIC || (asked.topics[2] && asked.topics[2] !== owner)) return [];
  return [{ address, blockNumber: "0x5", blockHash: chain.blockByNumber(5).value.hash, logIndex: "0x0", topics: [BORROW_TOPIC, MARKET_ID, owner, owner], data: "0x" }];
}

const indexed = (c) => ({ ...c, index: CHAINS.findIndex((x) => x.id === c.id) }); // the tier-1 chains come first
const rpcError = { code: 3, message: "execution reverted" };

/** One simulated chain per network of `list`, so that each has its own genesis and blocks. */
export function fixtureChains(list = TIER1) {
  return new Map(list.map((c) => {
    const chain = createChain({ seed: "chain-reader-" + c.id, networkId: "eip155:" + c.chainId });
    chain.advance(20);
    return [c.id, chain];
  }));
}

/**
 * createWorld({ chains }) → { fetch, state, hits }
 *   state.etherscan / publicRpc   "ok" | "down" | "short" (an answer too short to decode)
 *   state.node[<host label>]                a simulated endpoint, plus { delayMs, callAnswer }
 *   hits                                    [{ host, method, block }] in order; block only for a single contract read
 */
export function createWorld({ chains = fixtureChains() } = {}) {
  const hits = [], node = {}, state = { etherscan: "ok", publicRpc: "ok", node };
  const json = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
  const legacyRpc = (chain, req, mode) => {
    const base = { jsonrpc: "2.0", id: req.id };
    if (req.method === "eth_getLogs") return { ...base, result: [{ topics: [BORROW_TOPIC, MARKET_ID, "0x" + w(WALLET)] }] };
    if (req.method !== "eth_call") return { ...base, error: { code: -32601, message: "method not found" } };
    const v = mode === "short" ? "0x" : contractAnswer(indexed(chain), req.params[0].to, req.params[0].data);
    return v == null ? { ...base, error: rpcError } : { ...base, result: v };
  };
  async function fetchStub(input, init) {
    const u = new URL(String(input?.url ?? input)), body = init?.body ? JSON.parse(init.body) : null;
    hits.push({ host: u.hostname, method: Array.isArray(body) ? `batch:${body[0]?.method}` : body?.method ?? u.searchParams.get("action"), ...(body?.method === "eth_call" ? { block: body.params[1] } : {}) });
    if (u.hostname === "api.etherscan.io") {
      if (state.etherscan === "down") return json({ message: "down" }, 503);
      const q = u.searchParams, chain = CHAINS.find((c) => String(c.chainId) === q.get("chainid"));
      if (q.get("action") === "getLogs") return json({ status: "1", message: "OK", result: [{ topics: [BORROW_TOPIC, MARKET_ID, "0x" + w(WALLET)] }] });
      if (q.get("action") === "eth_call") return json(legacyRpc(chain, { id: 1, method: "eth_call", params: [{ to: q.get("to"), data: q.get("data") }] }, state.etherscan));
    }
    if (u.hostname === "api.coingecko.com") return json({ [TOKEN0]: { usd: 1 }, [TOKEN1]: { usd: 1 } });
    const pub = u.hostname.match(/^(\w+)\.public\.test\.invalid$/);
    if (pub) {
      if (state.publicRpc === "down") return json({}, 503);
      const c = CHAINS.find((x) => x.id === pub[1]);
      return json(Array.isArray(body) ? body.map((r) => legacyRpc(c, r, state.publicRpc)) : legacyRpc(c, body, state.publicRpc));
    }
    const own = u.hostname.match(/^([\w-]+)\.node\.test\.invalid$/);
    if (own && node[own[1]]) {
      const n = node[own[1]], req = body;
      if (n.delayMs) await new Promise((r) => setTimeout(r, n.delayMs));
      if (n.down) return json({}, 503);
      const asked = req.params?.[0], morpho = MORPHO_BLUE[n.chain.id]?.toLowerCase();
      if (req.method === "eth_getLogs" && asked.address === morpho) return json({ jsonrpc: "2.0", id: req.id, result: (n.borrows ?? borrowLogs)({ chain: n.endpoint, address: morpho, asked }) });
      if (req.method !== "eth_call") return json(handleRpc(n.endpoint, req));
      const v = n.callAnswer ? n.callAnswer(req) : contractAnswer(indexed(n.chain), req.params[0].to, req.params[0].data);
      return json(v == null ? { jsonrpc: "2.0", id: req.id, error: rpcError } : { jsonrpc: "2.0", id: req.id, result: v });
    }
    throw new Error("unstubbed request to " + u.hostname);
  }
  /** Put a fixture node for `chainId` behind https://<label>.node.test.invalid/. */
  function addNode(label, chainId, opts = {}) {
    node[label] = { chain: CHAINS.find((c) => c.id === chainId), endpoint: createEndpoint(chains.get(chainId), { id: label, ...opts }) };
    return `https://${label}.node.test.invalid/`;
  }
  return { fetch: fetchStub, state, hits, chains, addNode };
}

/** The served bytes of /api/defi with its clock field blanked. */
export const stableBody = (text) => text.replace(/"updatedAt":"[^"]*"/, '"updatedAt":"<time>"');
const publicEnv = (list) => Object.freeze(Object.fromEntries(list.map((c) => [`RPC_URL_${c.chainId}`, `https://${c.id}.public.test.invalid/`])));
export const PUBLIC_ONLY_ENV = publicEnv(TIER1), ALL_CHAINS_ENV = publicEnv(CHAINS);
export const LEGACY_ENV = Object.freeze({ ...PUBLIC_ONLY_ENV, ETHERSCAN_API_KEY: "fixture" });
/** The three legacy situations. Our nodes alone (no explorer key) must give the bytes of the full set-up. */
export const GOLDEN_CASES = Object.freeze({
  managed: { env: LEGACY_ENV, set: {} },
  nodes_only: { env: PUBLIC_ONLY_ENV, set: {}, golden: "managed" },
  outage: { env: LEGACY_ENV, set: { publicRpc: "down", etherscan: "down" } },
});
