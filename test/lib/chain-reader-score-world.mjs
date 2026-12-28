// The lending world of chain-reader-world.mjs with what a wallet score reads besides: native and token
// balances, the first transaction, prices and votes (#1719). The managed providers and the fixture nodes
// give the same facts, so a routed read must give the number the present path gives. Synthetic only.
import { CHAINS } from "../../worker/lib/chains.js";
import { createWorld, fixtureChains, LEGACY_ENV, TIER1, WALLET } from "./chain-reader-world.mjs";

export { fixtureChains, TIER1, WALLET };
export const CLOCK = 1_790_000_000_000;
export const SCORE_ENV = Object.freeze({ ...LEGACY_ENV, MORALIS_KEY: "synthetic-index-key", ETHERSCAN_API_KEY: "synthetic-explorer-key" });
const TOKEN = "0x" + "c1".repeat(20), hex = (n) => "0x" + BigInt(n).toString(16);
const balanceOf = (c) => BigInt(CHAINS.indexOf(c) + 1) * 1_234_567_890_123_456_789n;
const firstTxOf = (c) => ({ blockNumber: "12", timeStamp: String(CLOCK / 1000 - (400 + 100 * CHAINS.indexOf(c)) * 86400) });
const holdings = () => [{ token_address: TOKEN, symbol: "SYN", name: "Synthetic", logo: null, thumbnail: null, decimals: 6, balance: "2500000000" }];
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

/**
 * createScoreWorld({ chains }) → the lending world, and in `state`:
 *   moralis   "ok" | "down" | "holdings_down" | "no_decimals"
 *   history   "ok" | "down" | "none" (no transactions) | "routed_down" (only the read that starts at a head fails)
 *   tokens    "unread" = the transfer list names two tokens, and only the balance of the first can be read
 *   nodeBalance  what a node answers for a balance; undefined = the wallet's
 */
export function createScoreWorld({ chains = fixtureChains() } = {}) {
  const w = createWorld({ chains }), { state, hits } = w;
  Object.assign(state, { moralis: "ok", history: "ok" });
  async function fetch(input, init) {
    const u = new URL(String(input?.url ?? input)), q = u.searchParams, body = init?.body ? JSON.parse(init.body) : null;
    const note = (method) => hits.push({ host: u.hostname, method });
    if (u.hostname === "deep-index.moralis.io") {
      const chain = CHAINS.find((c) => c.moralis === q.get("chain")), list = u.pathname.endsWith("/erc20");
      note(list ? "erc20" : "balance");
      if (state.moralis === "down" || (list && state.moralis === "holdings_down")) return J({}, 503);
      return J(list ? (state.moralis === "no_decimals" ? holdings().map((t) => ({ ...t, decimals: null })) : holdings()) : { balance: balanceOf(chain).toString() });
    }
    if (u.hostname === "api.etherscan.io" && state.etherscan !== "down") {
      const chain = CHAINS.find((c) => String(c.chainId) === q.get("chainid")), sim = chains.get(chain.id), action = q.get("action");
      if (action === "txlist") {
        note(action);
        if (state.history === "down") return J({ status: "0", message: "NOTOK", result: "Invalid API Key" });
        return state.history === "none" ? J({ status: "0", message: "No transactions found", result: [] }) : J({ status: "1", message: "OK", result: [firstTxOf(chain)] });
      }
      if (action === "tokentx" && state.tokens === "unread") { note(action); return J({ status: "1", message: "OK", result: [TOKEN, "0x" + "c2".repeat(20)].map((a) => ({ contractAddress: a, tokenSymbol: "SYN", tokenName: "Synthetic", tokenDecimal: "6" })) }); }
      if (action === "tokentx") { note(action); return J({ status: "0", message: "No token transfers found", result: [] }); }
      if (action === "balance") { note(action); return J({ status: "1", message: "OK", result: balanceOf(chain).toString() }); }
      if (action === "eth_blockNumber") { note(action); return J({ jsonrpc: "2.0", id: 1, result: hex(sim.head.number) }); }
      if (action === "eth_getBlockByNumber") {
        note(action);
        const b = sim.blockByNumber(Number(q.get("tag")));
        return J({ jsonrpc: "2.0", id: 1, result: { number: hex(b.number), hash: b.hash, parentHash: b.parentHash, timestamp: hex(b.timestamp) } });
      }
    }
    if (u.hostname === "api.coingecko.com") {
      note("price");
      if (u.pathname.endsWith("/simple/price")) return J(Object.fromEntries((q.get("ids") || "").split(",").map((id) => [id, { usd: 2 }])));
      return J(Object.fromEntries((q.get("contract_addresses") || "").toLowerCase().split(",").map((a) => [a, { usd: 1 }])));
    }
    if (u.hostname === "hub.snapshot.org") { note("votes"); return J({ data: { votes: [] } }); }
    const asked = body?.method === "eth_call" ? body.params[0].to : q.get("action") === "eth_call" ? q.get("to") : null;
    if (state.tokens === "unread" && asked?.startsWith("0xc")) {
      note("eth_call");
      return asked === TOKEN ? J({ jsonrpc: "2.0", id: body?.id ?? 1, result: "0x" + "5".padStart(64, "0") }) : J({}, 503);
    }
    const node = u.hostname.match(/^([\w-]+)\.(node|public)\.test\.invalid$/);
    if (node && body?.method === "eth_getBalance") {
      const own = node[2] === "node" ? state.node[node[1]] : null, chain = own ? own.chain : CHAINS.find((c) => c.id === node[1]);
      note(body.method);
      if (own ? own.down : state.publicRpc === "down") return J({}, 503);
      return J({ jsonrpc: "2.0", id: body.id, result: (own && state.nodeBalance) ?? hex(balanceOf(chain)) });
    }
    return w.fetch(input, init);
  }
  return { ...w, fetch };
}

/** The four situations of the golden answers, by what is down. */
export const SCORE_CASES = Object.freeze({
  all_up: {},
  no_node: { publicRpc: "down" },
  history_down: { history: "down" },
  outage: { publicRpc: "down", etherscan: "down", moralis: "down" },
});

const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(CLOCK); }
  static now() { return CLOCK; }
}
/** One served score: `run` is handleWalletScore of the code under test. */
export async function askScore(run, { world, env, options, query = "" }) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = world.fetch; globalThis.Date = FixedDate;
  try {
    const res = await run(new Request(`https://x.test/api/wallet-score?wallet=${WALLET}${query}`), env, {}, options);
    return { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
  } finally { globalThis.fetch = realFetch; globalThis.Date = RealDate; }
}
