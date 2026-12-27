// The score world of chain-reader-score-world.mjs with what the portfolio, gas and on-chain routes read
// besides: a fee, a transaction count, a head and a transfer history (#1722). Present sources and fixture
// nodes give the same facts, so a routed read must give the number the present path gives. Synthetic only.
import { KV } from "../d1.mjs";
import worker from "../../worker/index.js";
import { handleRpc } from "../sim/rpc-shim.mjs";
import { CLOCK, createScoreWorld, fixtureChains, SCORE_ENV, TIER1, WALLET } from "./chain-reader-score-world.mjs";
import { bindingOf } from "./chain-reader-registry.mjs";

export { fixtureChains, TIER1, WALLET };
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const hex = (n) => "0x" + BigInt(n).toString(16), word = (n) => "0x" + n.toString(16).padStart(64, "0");
export const HELD = "0x" + "c1".repeat(20), SOLD = "0x" + "c3".repeat(20);
const GAS_URL = { ETH_RPC_URL: "ethereum", ARB_RPC_URL: "arbitrum", POLY_RPC_URL: "polygon" };
export const ROUTE_ENV = Object.freeze({ ...SCORE_ENV, ...Object.fromEntries(Object.entries(GAS_URL).map(([k, id]) => [k, `https://${id}.public.test.invalid/`])), ENVIRONMENT: "production" });
export const feeOf = (chainId) => hex(BigInt(TIER1.findIndex((c) => c.id === chainId) + 1) * 1_510_000_000n);

/**
 * createRoutesWorld({ chains }) → the score world, and in `state`:
 *   fee, tip   what a node answers for a fee (a JSON-RPC body without its id); undefined = the chain's
 */
export function createRoutesWorld({ chains = fixtureChains() } = {}) {
  const w = createScoreWorld({ chains }), { state, hits } = w;
  async function fetch(input, init) {
    const u = new URL(String(input?.url ?? input)), q = u.searchParams, body = init?.body ? JSON.parse(init.body) : null;
    const host = u.hostname.match(/^([\w-]+)\.(node|public)\.test\.invalid$/), own = host?.[2] === "node" ? state.node[host[1]] : null;
    const id = own ? own.chain.id : host?.[1], note = (method) => hits.push({ host: u.hostname, method });
    if (host && ["eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_getTransactionCount", "eth_blockNumber"].includes(body?.method)) {
      note(body.method);
      if (own ? own.down : state.publicRpc === "down") return J({}, 503);
      const say = (r) => J({ jsonrpc: "2.0", id: body.id, ...r });
      if (body.method === "eth_getTransactionCount") return say({ result: "0x2a" });
      if (body.method === "eth_blockNumber") return own ? J(handleRpc(own.endpoint, body)) : say({ result: hex(chains.get(id).head.number) });
      const set = own && state[body.method === "eth_gasPrice" ? "fee" : "tip"];
      return say(set || { result: body.method === "eth_gasPrice" ? feeOf(id) : hex(30_000_000) });
    }
    if (u.hostname === "api.etherscan.io" && state.etherscan !== "down" && state.transfers) {
      const action = q.get("action"), at = String(CLOCK / 1000 - 90 * 86400);
      if (action === "txlist" && q.get("sort") === "desc") { note(action); return J({ status: "1", message: "OK", result: [{ to: HELD, timeStamp: at }] }); }
      if (action === "tokentx") { note(action); return J({ status: "1", message: "OK", result: [HELD, SOLD].map((a) => ({ contractAddress: a, tokenSymbol: "SYN", tokenName: "Synthetic", tokenDecimal: "6" })) }); }
      if (action === "eth_call" && [HELD, SOLD].includes(q.get("to"))) { note(action); return J({ jsonrpc: "2.0", id: 1, result: word(q.get("to") === HELD ? 7_000_000 : 0) }); }
    }
    if (own && !own.down && body?.method === "eth_call" && [HELD, SOLD].includes(body.params[0].to) && state.transfers) {
      note(body.method);
      return J({ jsonrpc: "2.0", id: body.id, result: word(state.held ?? (body.params[0].to === HELD ? 7_000_000 : 0)) });
    }
    return w.fetch(input, init);
  }
  return { ...w, fetch };
}

export const PATHS = Object.freeze({
  portfolio: `/api/portfolio?address=${WALLET}`,
  snapshot: `/api/onchain/snapshot?wallet=${WALLET}&chains=ethereum,base,polygon`,
  history: `/onchain/${WALLET}`,
  gas: "/api/gas",
});
export const ROUTE_CASES = Object.freeze({ all_up: { transfers: true }, outage: { publicRpc: "down", etherscan: "down", moralis: "down" } });

/** Put both fixture nodes of every tier-1 chain behind their bindings. */
export function addNodes(world, env, set = {}) {
  for (const c of TIER1) for (const p of ["fx-a", "fx-b"]) {
    env[bindingOf(`${p}:${c.id}`)] = world.addNode(`${p}-${c.id}`, c.id);
    Object.assign(world.state.node[`${p}-${c.id}`], set);
  }
}

const RealDate = Date;
class FixedDate extends RealDate {
  constructor(...a) { if (a.length) super(...a); else super(CLOCK); }
  static now() { return CLOCK; }
}
/** One request under the fixed clock: through the Worker, or through `run(env)` when given. */
export async function askRoute(path, { world, env, run = null }) {
  const real = globalThis.fetch;
  globalThis.fetch = world.fetch; globalThis.Date = FixedDate;
  try {
    const res = await (run ? run(env) : worker.fetch(new Request("https://x.test" + path), env, { waitUntil() {} }));
    return { status: res.status, type: res.headers.get("content-type"), body: await res.text() };
  } finally { globalThis.fetch = real; globalThis.Date = RealDate; }
}
export const freshCache = () => new KV({ now: () => 0 });
