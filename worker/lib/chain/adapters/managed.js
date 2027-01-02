// worker/lib/chain/adapters/managed.js
// ----------------------------------------------------------------------------
// Moralis and Etherscan v2 behind the typed read-only interface (#1717, #205).
// They give what a plain node cannot: the tokens an address holds, and its
// first transaction.
//
//   etherscan  identifyNetwork, getHead(latest), getBlock by number,
//              getFeeData (the gas price only), indexFirstTransaction
//   moralis    indexTokenHoldings
//
// Everything else answers `unsupported`. That includes contract reads and
// balances at a block: nothing recorded shows that the explorer reads the block
// it is asked for, and not the head.
//
// An index answer names the head read just before it, with finality `latest`.
// Moralis's answer names no block, so its adapter is given a `head` to read.
// It does not say that the index had reached that block, so it is never
// `at_block`, and no published value may rest on it.
//
// The requests are those of lib/providers.js, sent with the `fetch` of the caller,
// so they count against its allowance and, by default, the scoring budget. Errors carry a code and never a provider's text, which can hold a URL
// or a key. Contract: docs/data-contracts/managed-adapter.md.
// ----------------------------------------------------------------------------

import { CHAINS } from "../../chains.js";
import { etherscanCall, explorerRefusal, isTxTime, moralisTokens } from "../../providers.js";
import { scoringFetch } from "../../scoring-fetch.js";
import { ChainError, defineAdapter } from "../interface.js";

const KEY_OF = Object.freeze({ etherscan: "ETHERSCAN_API_KEY", moralis: "MORALIS_KEY" });
export const MANAGED_PROVIDERS = Object.freeze(Object.keys(KEY_OF));
/** The key these requests are sent with, or null. */
export const managedKey = (env, provider) => (Object.hasOwn(KEY_OF, provider) && env?.[KEY_OF[provider]]) || null;

const REVERIFY_MS = 600_000;
const identities = new Map(); // chain and genesis hash → when the explorer last showed that block

const isHash = (s) => typeof s === "string" && /^0x[0-9a-f]{64}$/i.test(s);
const isAddr = (s) => typeof s === "string" && /^0x[0-9a-f]{40}$/i.test(s);
const lower = (s) => s.toLowerCase();
const malformed = (what) => new ChainError("malformed", what);
/** A block number or time, given as hex or as decimal digits. */
function whole(v, what) {
  const n = typeof v === "string" && /^(0x[0-9a-f]+|[0-9]+)$/i.test(v) ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < 0) throw malformed(what);
  return n;
}

/** A provider's failure as one of the closed codes. Its text stays here. */
export function managedError(error) {
  if (error instanceof ChainError) return error;
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return new ChainError("timeout", "timeout");
  const refusal = explorerRefusal(error), text = String(error?.message || "");
  if (refusal === "plan") return new ChainError("unsupported", "plan");
  if (refusal) return new ChainError("rate_limited", refusal);
  if (text.startsWith("moralis: token list missing")) return new ChainError("malformed", "token_list");
  const status = /^(?:etherscan|moralis) http (\d{3})$/.exec(text)?.[1];
  if (status === "429") return new ChainError("rate_limited", "http_429");
  return new ChainError("unavailable", status ? `http_${status}` : text === "subrequest_budget_exhausted" ? text : "refused");
}

/**
 * The tokens in Moralis's answer: [{ token, amount, symbol, name, logo, decimals }].
 * `amount` is in base units. `decimals` is null when they are not given, never a
 * guess. One row that cannot be read fails the list, which would else look whole.
 */
function holdingsOf(rows) {
  const seen = new Set();
  return rows.map((t) => {
    if (!isAddr(t?.token_address)) throw malformed("token_address");
    const token = lower(t.token_address);
    if (seen.has(token)) throw malformed("token_twice");
    seen.add(token);
    if (typeof t.balance !== "string" || !/^[0-9]+$/.test(t.balance)) throw malformed("token_balance");
    const d = typeof t.decimals === "string" && /^[0-9]+$/.test(t.decimals) ? Number(t.decimals) : t.decimals;
    return {
      token, amount: BigInt(t.balance).toString(), symbol: t.symbol || null, name: t.name || null, logo: t.logo || t.thumbnail || null,
      decimals: Number.isInteger(d) && d >= 0 && d <= 255 ? d : null,
    };
  }).filter((t) => t.amount !== "0");
}

/**
 * createManagedAdapter(env, { provider, chain, endpointId, head, fetch, timeoutMs, clock }) → adapter
 *   provider  "etherscan" | "moralis"
 *   chain     the registry's chain row: id, expected_network_id, expected_genesis_hash
 *   head      for moralis: () => the envelope of a getHead(latest) from a source of this chain
 *   fetch     sends every request; a caller with an allowance counts them here
 *   acquire   (signal) => the release function of one request, or throws an EgressError: the limits of the registry row
 */
export function createManagedAdapter(env, { provider, chain, endpointId = `${provider}:${chain?.id}`, head = null, fetch: send = scoringFetch, acquire = null, timeoutMs = 10_000, clock = () => Date.now(), verified = identities } = {}) {
  if (!MANAGED_PROVIDERS.includes(provider)) throw new TypeError("no managed adapter for provider " + provider);
  const config = CHAINS.find((c) => c.id === chain?.id);
  if (!config || chain.expected_network_id !== `eip155:${config.chainId}` || !isHash(chain.expected_genesis_hash)) throw new TypeError("expected identity required");

  /** The endpoint's own limits. A spent one is the source's, and another source may answer. */
  async function slot(signal) {
    if (!acquire) return () => {};
    try { return await acquire(signal); }
    catch (e) { throw e?.code === "timeout" ? new ChainError("timeout", "timeout") : new ChainError("rate_limited", ["rate_exhausted", "concurrency_exhausted", "daily_ceiling"].includes(e?.code) ? e.code : "limit_unreadable"); }
  }

  /**
   * One request within the time limit, with the key in place before anything is sent. It holds its slot until the
   * whole answer was read. `request` sends through the fetch it is given, which ends with the time limit.
   */
  async function ask(name, request) {
    if (!managedKey(env, name)) throw new ChainError("unavailable", "no_credential");
    const limit = new AbortController();
    let timer;
    const late = new Promise((_, no) => { timer = setTimeout(() => { no(new ChainError("timeout", "timeout")); limit.abort(); }, timeoutMs); });
    const held = async () => {
      const release = await slot(limit.signal);
      try {
        if (limit.signal.aborted) throw new ChainError("timeout", "timeout");
        return await request((url, init) => send(url, { ...init, signal: limit.signal }));
      } finally { release(); }
    };
    try { return await Promise.race([held(), late]); }
    catch (e) { throw managedError(e); }
    finally { clearTimeout(timer); }
  }
  const explorer = (params) => ask("etherscan", (via) => etherscanCall(config, env, params, undefined, via));

  async function blockAt(number) {
    const b = await explorer({ module: "proxy", action: "eth_getBlockByNumber", tag: "0x" + number.toString(16), boolean: "false" });
    if (b === null) throw new ChainError("unavailable", "beyond_head");
    if (!isHash(b?.hash) || !isHash(b.parentHash)) throw malformed("block");
    if (whole(b.number, "block") !== number) throw malformed("other_block");
    return { number, hash: b.hash, parentHash: b.parentHash, timestamp: whole(b.timestamp, "block") };
  }

  /** The explorer must show this chain's genesis block before any other answer counts. */
  const identity = `${chain.id}:${lower(chain.expected_genesis_hash)}`;
  async function gate() {
    const at = verified.get(identity);
    if (at != null && clock() - at < REVERIFY_MS) return;
    verified.delete(identity);
    const genesis = await blockAt(0);
    if (lower(genesis.hash) !== lower(chain.expected_genesis_hash)) throw new ChainError("wrong_network", "wrong_genesis");
    verified.set(identity, clock());
  }
  async function headNow() {
    await gate();
    const b = await blockAt(whole(await explorer({ module: "proxy", action: "eth_blockNumber" }), "head"));
    return { number: b.number, hash: b.hash };
  }
  const address = (req) => { if (!isAddr(req.address)) throw malformed("address"); return lower(req.address); };

  const operations = provider === "moralis" ? {
    async indexTokenHoldings(req) {
      const who = address(req);
      if (!config.moralis) throw new ChainError("unsupported", "chain");
      if (!managedKey(env, "moralis")) throw new ChainError("unavailable", "no_credential");
      let h = null;
      try { h = await head?.(); } catch { /* no head; its text is not passed on */ }
      if (!h?.ok || h.finality !== "latest") throw new ChainError("unavailable", "no_head");
      const block = { number: h.value.number, hash: h.value.hash };
      return { value: holdingsOf(await ask("moralis", (via) => moralisTokens(config, env, who, via))), block, finality: "latest" };
    },
  } : {
    async identifyNetwork() {
      await gate();
      return { value: { networkId: chain.expected_network_id, genesisHash: chain.expected_genesis_hash } };
    },
    async getHead({ tag }) {
      if (tag !== "latest") throw new ChainError("unsupported", "finalized_tag");
      const block = await headNow();
      return { value: block, block, finality: "latest" };
    },
    async getBlock(req) {
      if (req.blockHash) throw new ChainError("unsupported", "block_by_hash");
      await gate();
      const b = await blockAt(req.block);
      return { value: b, block: { number: b.number, hash: b.hash }, finality: "at_block" };
    },
    async getFeeData() {
      const block = await headNow(), price = await explorer({ module: "proxy", action: "eth_gasPrice" });
      if (typeof price !== "string" || !/^0x[0-9a-f]+$/i.test(price)) throw malformed("fee");
      return { value: { gasPrice: BigInt(price).toString(), maxPriorityFeePerGas: null }, block, finality: "latest" };
    },
    async indexFirstTransaction(req) {
      const who = address(req), block = await headNow();
      const rows = await explorer({ module: "account", action: "txlist", address: who, startblock: 0, endblock: 99999999, page: 1, offset: 1, sort: "asc" });
      if (!Array.isArray(rows)) throw malformed("transaction_list");
      if (!rows.length) return { value: { none: true }, block, finality: "latest" };
      const blockNumber = whole(rows[0]?.blockNumber, "transaction_block"), timestamp = whole(rows[0].timeStamp, "transaction_time");
      if (blockNumber > block.number) throw new ChainError("unavailable", "beyond_head");   // mined after the head was read
      if (!isTxTime(timestamp * 1000)) throw malformed("transaction_time");
      return { value: { blockNumber, timestamp }, block, finality: "latest" };
    },
  };
  return defineAdapter({ id: endpointId, operations, clock });
}
