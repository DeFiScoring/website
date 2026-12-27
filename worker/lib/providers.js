// worker/lib/providers.js
// ----------------------------------------------------------------------------
// Unified read interface across Alchemy / Moralis / Etherscan v2 (+ public
// RPC). Each function takes (chain, env, ...) and returns normalized data, so
// handlers never branch on which provider answered.
//
// Tiering:
//   1. Alchemy   — preferred when ALCHEMY_KEY is set AND the chain has an
//                  Alchemy network (chain.alchemy). Best ERC-20 + NFT shape.
//   2. Moralis   — fallback when MORALIS_KEY is set. Useful for chains
//                  Alchemy doesn't cover (gnosis) and as a redundant backstop.
//   3. Etherscan v2 — last resort, available on every chain in the registry
//                  via a single ETHERSCAN_API_KEY. Slower (sequential
//                  balanceOf eth_call per token) but always works.
//
// This guarantees /api/portfolio works on day one with only the ETHERSCAN_API_KEY
// the project already has, and silently upgrades when richer keys are added.
// ----------------------------------------------------------------------------

import { scoringFetch, scoringBudgetExhausted } from "./scoring-fetch.js";
import { dropSpamTokens } from './spam-filter.js';

const ETHERSCAN_V2 = 'https://api.etherscan.io/v2/api';
const ERC20_BALANCE_OF_SELECTOR = '0x70a08231';
const ERC20_DECIMALS_SELECTOR = '0x313ce567'; // decimals()

function pad32Hex(addr) {
  return addr.toLowerCase().replace(/^0x/, '').padStart(64, '0');
}

function hexToBigIntSafe(hex) {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(hex)) return 0n;
  return hex === '0x' || hex === '0x0' ? 0n : BigInt(hex);
}

// What a provider says about a quantity, or an error when it says none. An
// absent or unreadable one is a failed read. Taken for 0n it would be an
// empty balance that nobody observed.
const isHex = (v) => typeof v === 'string' && /^0x[0-9a-fA-F]*$/.test(v);
function quantity(v, what) {
  if (typeof v === 'string' && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(v)) return BigInt(v);
  if (Number.isSafeInteger(v) && v >= 0) return BigInt(v);
  throw new Error(`no ${what} in the answer`);
}

// A token's decimals (a uint8), or null when the source does not give them.
// They are never guessed: at 18 decimals, $10,000 in USDC reads as $0.
function givenDecimals(v) {
  const n = typeof v === 'string' && /^[0-9]+$/.test(v) ? Number(v) : v;
  return Number.isInteger(n) && n >= 0 && n <= 255 ? n : null;
}

// Convert a BigInt token amount + decimals to a JS number. Anything beyond
// ~Number.MAX_SAFE_INTEGER is acceptable here because portfolio math is for
// display, not on-chain transfers — losing trailing precision on a position
// worth millions of an 18-decimal token has no user-visible impact.
function bigIntToAmount(raw, decimals) {
  if (raw === 0n) return 0;
  const denom = 10n ** BigInt(decimals);
  const whole = Number(raw / denom);
  const frac = Number(raw % denom) / Number(denom);
  return whole + frac;
}

// ----- Alchemy ---------------------------------------------------------------

async function alchemyRpc(chain, env, method, params) {
  if (!chain.alchemy || !env.ALCHEMY_KEY) throw new Error('alchemy unavailable');
  const url = `https://${chain.alchemy}.g.alchemy.com/v2/${env.ALCHEMY_KEY}`;
  const r = await scoringFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!r.ok) throw new Error(`alchemy http ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`alchemy:${method}:${j.error.message}`);
  return j.result;
}

// JSON-RPC batch: one HTTP request carrying N calls. Alchemy supports this and
// it is the difference between a token-metadata sweep costing 1 subrequest and
// costing N. A Cloudflare Worker invocation is capped at 50 subrequests on the
// free plan, and a 5-chain portfolio scan that issued one metadata call per
// token (up to 100 per chain) blew that budget on the first chain, leaving the
// rest of the wallet's chains silently unscanned.
// Exported so protocol readers can amortise per-item reads (e.g. one
// eth_call per Uniswap V3 position) into a single HTTP subrequest.
// With a `reader`, a batch of eth_calls may be answered by it (see ethCall).
export async function alchemyRpcBatch(chain, env, calls, { reader, signal } = {}) {
  if (!chain.alchemy || !env.ALCHEMY_KEY) throw new Error('alchemy unavailable');
  if (!calls.length) return [];
  if (reader && calls.every((c) => c.method === 'eth_call')) {
    return reader.callMany(chain.id, calls.map((c) => c.params[0]), async (served) => {
      const out = await alchemyRpcBatch(chain, env, calls, { signal });
      served('legacy_alchemy');
      return out;
    });
  }
  const entries = await alchemyBatch(chain, env, calls, signal);
  const errors = entries.filter((e) => e.error);
  if (errors.length && errors.length === calls.length) {
    throw Object.assign(new Error(`alchemy batch: all ${calls.length} calls errored`), { code: errors.at(-1).error.code });
  }
  return entries.map((e) => (e.error ? undefined : e.result));
}

// The same, with each call's `result` or `error`, for a reader to which a
// contract that refuses is an answer.
async function alchemyBatch(chain, env, calls, signal) {
  if (!chain.alchemy || !env.ALCHEMY_KEY) throw new Error('alchemy unavailable');
  if (!calls.length) return [];
  const url = `https://${chain.alchemy}.g.alchemy.com/v2/${env.ALCHEMY_KEY}`;
  const body = calls.map((c, i) => ({ jsonrpc: '2.0', id: i, method: c.method, params: c.params }));
  const r = await scoringFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!r.ok) throw new Error(`alchemy http ${r.status}`);
  const j = await r.json();
  // Responses may come back out of order — reassemble by id. A per-call error
  // yields undefined for that slot rather than failing the whole batch.
  //
  // Two answers are not a batch result and throw instead (#119): one that
  // leaves a call unanswered (a slot with no entry at all is a partial
  // response, not "that call failed"), and one where every call errored (a
  // rate-limit envelope repeated per call is an outage, not N empty reads).
  const out = new Array(calls.length).fill(undefined);
  const answered = new Set();
  for (const entry of (Array.isArray(j) ? j : [j])) {
    if (!entry || typeof entry.id !== 'number' || entry.id < 0 || entry.id >= calls.length) continue;
    answered.add(entry.id);
    out[entry.id] = entry.error ? { error: entry.error } : { result: entry.result };
  }
  if (answered.size < calls.length) {
    throw new Error(`alchemy batch: ${calls.length - answered.size} of ${calls.length} calls unanswered`);
  }
  return out;
}

// ----- Moralis ---------------------------------------------------------------

async function moralisGet(chain, env, path) {
  if (!chain.moralis || !env.MORALIS_KEY) throw new Error('moralis unavailable');
  const url = `https://deep-index.moralis.io/api/v2.2${path}${path.includes('?') ? '&' : '?'}chain=${chain.moralis}`;
  const r = await scoringFetch(url, { headers: { 'X-API-Key': env.MORALIS_KEY, accept: 'application/json' } });
  if (!r.ok) throw new Error(`moralis http ${r.status}`);
  return r.json();
}

// The tokens of an address as Moralis lists them. Exported for the typed adapter
// (lib/chain/adapters/managed.js). The list is an array; anything else (Moralis's
// {message} error body on a 200) is a failed read, not "holds no tokens" (#119).
export async function moralisTokens(chain, env, address) {
  const j = await moralisGet(chain, env, `/${address}/erc20`);
  if (!Array.isArray(j)) {
    throw new Error('moralis: token list missing from response' + (j && j.message ? ` (${j.message})` : ''));
  }
  return j;
}

// ----- Etherscan v2 (single key, every chain via chainid param) -------------

// Exported for the alerts cron: getLogs (approval scanning) and proxy calls
// need the raw multichain client, and wrapping each variant separately would
// just re-implement this function's error handling.
export async function etherscanCall(chain, env, params, signal) {
  if (!env.ETHERSCAN_API_KEY) throw new Error('ETHERSCAN_API_KEY not configured');
  const url = new URL(ETHERSCAN_V2);
  url.searchParams.set('chainid', String(chain.chainId));
  url.searchParams.set('apikey', env.ETHERSCAN_API_KEY);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const res = await scoringFetch(url.toString(), { signal });
  if (!res.ok) throw new Error(`etherscan http ${res.status}`);
  const data = await res.json();
  // The `proxy` module speaks raw JSON-RPC ({jsonrpc, id, result|error}).
  // Handling it with the status-envelope logic below meant a reverted
  // eth_call fell through and returned `undefined` as if it were a successful
  // empty result — so a failed balanceOf silently became "this wallet holds 0
  // of that token" instead of an error the caller could surface.
  //
  // Only a refusal (rate limit, plan) comes in the status envelope here too,
  // with its text where the contract's answer belongs. Handed on, that text
  // decodes to zeros, and ethCall never asks the operator's node.
  if (params && params.module === 'proxy') {
    if (data && data.status === '0') {
      throw new Error('etherscan-rpc: ' + (data.result || data.message || 'refused'));
    }
    if (data && data.error) {
      throw new Error('etherscan-rpc: ' + (data.error.message || JSON.stringify(data.error)));
    }
    // A rate limit or a bad key comes in the other envelope, with its text in `result`. That is not an answer from the chain.
    if (data?.status === '0') throw new Error('etherscan-rpc: ' + (data.result || data.message || 'refused'));
    if (typeof data?.result === 'undefined') {
      throw new Error('etherscan-rpc: empty result');
    }
    return data.result;
  }
  // Etherscan v2 returns status='0' for both real errors AND benign
  // "no data for this query" cases. The exact message varies by module:
  //   - account/txlist:    "No transactions found"
  //   - account/tokentx:   "No token transfers found"
  //   - account/tokennfttx:"No NFT transfers found"
  //   - logs/getLogs:      "No records found"
  // Treat all of those as empty-but-OK; only throw on real errors like
  // rate-limit / invalid key / NOTOK so the caller can degrade gracefully.
  if (data.status === '0') {
    const msg = String(data.message || '');
    const isEmptyOk = /^No\s.*found$/i.test(msg) || msg === 'No records found';
    if (isEmptyOk) return [];
    throw new Error('etherscan: ' + (data.result || data.message || 'unknown'));
  }
  return data.result;
}

// Which refusal by the explorer an error is, or null for any other failure:
//   busy   too many calls this second, which HTTP 429 says too. The next second may answer.
//   spent  the calls of the day are used up, the key's own or those all free users of a chain share.
//   plan   the key's plan leaves this chain out.
// The text of a daily limit names a rate limit as well, so it is looked for first.
export function explorerRefusal(error) {
  const text = String((error && error.message) || error || '');
  if (!text.startsWith('etherscan')) return null;
  if (/daily rate limit|free api limit reached/i.test(text)) return 'spent';
  if (/not supported for this chain/i.test(text)) return 'plan';
  if (/rate limit|^etherscan http 429/i.test(text)) return 'busy';
  return null;
}

// What a busy explorer is given. The account-age lookups get `rounds` more tries, each after a pause that
// reaches the next second, then one chain every `gapMs`, which three calls a second allow; `limitMs` ends
// that whole lookup, a pause included. Another read of the same scan gets one more try after `onceMs`:
// it leaves together with those lookups, and in the same second as they are it is refused again.
// Tests replace `wait`.
export const EXPLORER_RETRY = {
  rounds: 2, pauseMs: 1100, gapMs: 350, limitMs: 6000, onceMs: 1400,
  wait: (ms, limit) => new Promise((done) => {
    setTimeout(done, ms);
    limit?.addEventListener('abort', done);
  }),
};

// One more try for an explorer call that was only too early. Any other failure would be the same then.
// `again` is what to ask the second time, if that is less than the first.
export async function onceMoreWhenBusy(ask, again = ask) {
  try {
    return await ask();
  } catch (e) {
    if (explorerRefusal(e) !== 'busy' || scoringBudgetExhausted()) throw e;
    await EXPLORER_RETRY.wait(EXPLORER_RETRY.onceMs);
    return again();
  }
}

// Generic eth_call wrapper. T4 (lib/defi.js) needs this to read Aave V3
// getUserAccountData, Compound V3 supply/borrow balances, and Uniswap V3
// LP NFT counts, without having to know which provider answered.
//
// Tier order: Alchemy → the operator's node, if one is configured → Etherscan
// v2. The explorer comes last because it counts calls per second: a scan makes
// dozens of contract reads at once, and each one that asks the explorer first
// takes a place from the reads only the explorer can answer. It also means a
// Safe user can sign in (EIP-1271, lib/auth.js) while the explorer is busy.
//
// Returns the hex string result (e.g. "0x000...abc"). Caller is responsible
// for ABI-decoding via hexWord() below. Returns null on any failure so the
// caller can degrade gracefully (a chain with no Aave deployment, or an RPC
// that times out, must never bubble up as a 500).
//
// `reader` is the request's chain reader (lib/chain/reader.js). It decides
// whether these tiers are asked first, only compared with, or kept as the
// fallback; without one, nothing changes. `served` is told which tier answered.
export async function ethCall(chain, env, to, data, { reader, served } = {}) {
  if (reader) return reader.call(chain.id, to, data, (note) => ethCall(chain, env, to, data, { served: note }));
  return (await readContract(chain, env, to, data, served)).hex;
}

// ethCall, and for a call without a result whether the contract itself
// refused it. A revert is the contract's answer and stays the same; anything
// else is a read that failed.
const isRevert = (e) => !!e && /revert|invalid opcode|out of gas/i.test(String(e.message || e));

async function readContract(chain, env, to, data, served = () => {}) {
  const tiers = [
    ['legacy_alchemy', () => alchemyRpc(chain, env, 'eth_call', [{ to, data }, 'latest'])],
    ['legacy_public', () => nodeRpc(chain, env, 'eth_call', [{ to, data }, 'latest'])],
    ['legacy_etherscan', () => etherscanCall(chain, env, { module: 'proxy', action: 'eth_call', to, data, tag: 'latest' })],
  ];
  let reverted = false;
  for (const [name, ask] of tiers) {
    try {
      const hex = await ask();
      if (isHex(hex)) { served(name); return { hex, reverted: false }; }
    } catch (e) {
      if (isRevert(e)) reverted = true;
    }
  }
  return { hex: null, reverted };
}

async function nodeRpc(chain, env, method, params) {
  const rpc = publicRpcFor(chain, env);
  if (!rpc) throw new Error('node unavailable');
  const r = await scoringFetch(rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!r.ok) throw new Error(`node http ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(`node: ${j.error.message}`);
  return j.result;
}

// Public JSON-RPC endpoint for a chain, when the operator configured one.
// `ETH_RPC_URL` already exists in wrangler.jsonc vars; per-chain overrides
// follow the RPC_URL_<chainId> convention so adding one needs no code change.
function publicRpcFor(chain, env) {
  const perChain = env[`RPC_URL_${chain.chainId}`];
  if (perChain) return perChain;
  if (chain.chainId === 1 && env.ETH_RPC_URL) return env.ETH_RPC_URL;
  return null;
}

// ABI helpers — pulled out of lib/defi.js so any handler can decode return
// data without re-implementing them.

// Pad a 20-byte address into a 32-byte word for ABI-encoded calldata.
export function abiPadAddr(addr) {
  return '000000000000000000000000' + addr.toLowerCase().replace(/^0x/, '');
}

// Pull the Nth 32-byte word out of a hex result. Returns BigInt(0) for
// missing/malformed results so callers can do math without null-checking.
export function abiHexWord(hex, wordIndex) {
  if (typeof hex !== 'string' || !hex.startsWith('0x')) return 0n;
  const start = 2 + wordIndex * 64;
  const slice = hex.slice(start, start + 64);
  if (slice.length !== 64) return 0n;
  try { return BigInt('0x' + slice); } catch { return 0n; }
}

// Encode a single function selector + address argument (the most common
// shape: balanceOf, getUserAccountData, etc.). Selector should already
// include the leading "0x".
export function abiEncodeSingleAddr(selector, addr) {
  return selector + abiPadAddr(addr);
}

// ============================================================================
// Public API — every handler should consume only these.
// ============================================================================

export async function getNativeBalance(chain, env, address) {
  // Each tier records its own failure reason. If ALL tiers fail we throw
  // so the handler can surface the chain's `errors[]` instead of silently
  // showing a 0 balance that's actually "we couldn't read this chain".
  const failures = [];

  // Tier 1 — Alchemy
  if (chain.alchemy && env.ALCHEMY_KEY) {
    try {
      const hex = await alchemyRpc(chain, env, 'eth_getBalance', [address, 'latest']);
      return Number(quantity(hex, 'balance')) / 1e18;
    } catch (e) { failures.push(`alchemy: ${e.message || e}`); }
  }
  // Tier 2 — Moralis
  if (chain.moralis && env.MORALIS_KEY) {
    try {
      const j = await moralisGet(chain, env, `/${address}/balance`);
      // A 200 without a balance is Moralis's error body ({message}), not a
      // zero balance (#119).
      if (!j || (typeof j.balance !== 'string' && typeof j.balance !== 'number')) {
        throw new Error('moralis: no balance in response' + (j && j.message ? ` (${j.message})` : ''));
      }
      const wei = Number(j.balance);
      if (!Number.isFinite(wei) || wei < 0) throw new Error('moralis: unreadable balance');
      return wei / 1e18;
    } catch (e) { failures.push(`moralis: ${e.message || e}`); }
  }
  // Tier 3 — Etherscan v2
  try {
    const r = await etherscanCall(chain, env, {
      module: 'account', action: 'balance', address, tag: 'latest',
    });
    return Number(quantity(r, 'balance')) / 1e18;
  } catch (e) {
    failures.push(`etherscan: ${e.message || e}`);
    throw new Error(failures.join(' | '));
  }
}

export async function getErc20Balances(chain, env, address) {
  // Each tier records its own failure reason (see getNativeBalance).
  // Spam filter is applied to the SUCCESSFUL tier's output — we don't want
  // to waste price-API budget on tokens whose name says "visit t.me/...".
  const failures = [];

  // Tier 1 — Alchemy: returns balances + metadata in 1+N calls
  if (chain.alchemy && env.ALCHEMY_KEY) {
    try {
      const res = await alchemyRpc(chain, env, 'alchemy_getTokenBalances', [address, 'erc20']);
      // A pageKey means more balances exist: the first page is not the
      // wallet's list (#119, owner ruling 2026-12-18), so this tier fails and
      // the next one is asked. Never returned as complete.
      if (res && res.pageKey != null && res.pageKey !== '') throw new Error('truncated (pageKey)');
      if (!Array.isArray(res?.tokenBalances)) throw new Error('no token list in the answer');
      // A row without a balance (Alchemy gives such a row an `error`) was not read. The contract is asked.
      const unread = res.tokenBalances.filter((t) => !isHex(t?.tokenBalance));
      const read = await askContracts(chain, env, unread.map((t) => t?.contractAddress),
        ERC20_BALANCE_OF_SELECTOR + pad32Hex(address), 'the balance');
      const balanceOf = new Map(unread.map((t, i) => [t, read[i] || '0x']));
      const filtered = res.tokenBalances.map((t) => ({ ...t, tokenBalance: balanceOf.get(t) ?? t.tokenBalance }))
        .filter((t) => hexToBigIntSafe(t.tokenBalance) > 0n);
      // Cap at 100 tokens per chain so we don't blow past CPU/time on dust farms.
      const capped = filtered.slice(0, 100);
      // Metadata for every token, batched 25 calls per HTTP request — see
      // alchemyRpcBatch. Worst case: 100 tokens = 4 subrequests, not 100.
      const metas = [];
      for (let i = 0; i < capped.length; i += 25) {
        const slice = capped.slice(i, i + 25);
        const batch = await alchemyRpcBatch(
          chain, env,
          slice.map((t) => ({ method: 'alchemy_getTokenMetadata', params: [t.contractAddress] })),
        );
        metas.push(...batch);
      }
      // Without its details nothing is known about a token. The next source is asked instead.
      if (metas.includes(undefined)) throw new Error('token details missing');
      return await withAmounts(chain, env, capped.map((t, i) => {
        const meta = metas[i] || {};
        return {
          contract: t.contractAddress.toLowerCase(),
          symbol: meta.symbol || 'UNKNOWN',
          name: meta.name || 'Unknown',
          logo: meta.logo || null,
          decimals: givenDecimals(meta.decimals),
          raw: hexToBigIntSafe(t.tokenBalance),
          source: 'alchemy',
        };
      }));
    } catch (e) { failures.push(`alchemy: ${e.message || e}`); }
  }
  // Tier 2 — Moralis
  if (chain.moralis && env.MORALIS_KEY) {
    try {
      const mapped = (await moralisTokens(chain, env, address)).map((t) => ({
        contract: (t.token_address || '').toLowerCase(),
        symbol: t.symbol || 'UNKNOWN',
        name: t.name || 'Unknown',
        logo: t.logo || t.thumbnail || null,
        decimals: givenDecimals(t.decimals),
        raw: quantity(t.balance, 'token balance'),
        source: 'moralis',
      })).filter((t) => t.contract);
      const cleaned = (await withAmounts(chain, env, mapped))
        .sort((a, b) => (b.amount || 0) - (a.amount || 0))
        .slice(0, 100);
      return cleaned;
    } catch (e) { failures.push(`moralis: ${e.message || e}`); }
  }
  // Tier 3 — Etherscan v2: derive token list from tokentx history, then
  // one balanceOf per token (ethCall). Sequential (free-tier 5 rps cap) — slow
  // but works on every chain with just the existing ETHERSCAN_API_KEY.
  try {
    return await etherscanErc20Balances(chain, env, address);
  } catch (e) {
    failures.push(`etherscan: ${e.message || e}`);
    throw new Error(failures.join(' | '));
  }
}

async function etherscanErc20Balances(chain, env, address) {
  // tokentx now propagates errors instead of silently returning [], so the
  // caller's failures[] gets a real reason ("etherscan: rate-limited") when
  // the chain truly fails.
  const tokTxs = await onceMoreWhenBusy(() => etherscanCall(chain, env, {
    module: 'account', action: 'tokentx', address,
    page: 1, offset: 1000, sort: 'desc',
  }));
  if (!Array.isArray(tokTxs)) throw new Error('no transfer list in the answer');
  const catalog = new Map();
  for (const t of tokTxs) {
    const c = (t.contractAddress || '').toLowerCase();
    if (!c || catalog.has(c)) continue;
    catalog.set(c, {
      contract: c,
      symbol: t.tokenSymbol || 'UNKNOWN',
      name: t.tokenName || 'Unknown',
      decimals: givenDecimals(t.tokenDecimal) ?? undefined,
    });
  }
  // Pre-filter spam at the catalog level so we don't waste a balanceOf
  // eth_call (and free-tier rate-limit budget) on every airdropped scam
  // token. Then cap to 8 actual on-chain reads per chain — a single
  // Worker invocation has only ~50 subrequests on the free CF plan, so
  // a 5-chain scan must stay under ~10 calls/chain to fit under budget.
  const allCandidates = Array.from(catalog.values());
  const cleanCandidates = dropSpamTokens(allCandidates, chain.chainId);
  const candidates = cleanCandidates.slice(0, 8);
  const data = ERC20_BALANCE_OF_SELECTOR + pad32Hex(address);
  const out = [];
  for (const t of candidates) {
    const { hex, reverted } = await readContract(chain, env, t.contract, data);
    // A token that reverts has no balance to show. One that could not be read
    // may be most of the wallet, so the list without it is not the wallet's.
    if (typeof hex !== 'string' && !reverted) throw new Error('a token balance was not read');
    out.push({
      ...t,
      logo: null,
      raw: hexToBigIntSafe(hex),
      source: 'etherscan',
    });
  }
  return withAmounts(chain, env, out);
}

// The tokens held, with `amount` in place of the `raw` balance, spam left out.
// Decimals that the source did not give are read from the contracts. Spam goes
// first, so that nothing is spent on it.
async function withAmounts(chain, env, tokens) {
  const held = dropSpamTokens(tokens.filter((t) => t.raw > 0n)
    .map((t) => ({ ...t, decimals: t.decimals ?? undefined })), chain.chainId);
  const unknown = held.filter((t) => t.decimals === undefined);
  const read = await readDecimals(chain, env, unknown.map((t) => t.contract));
  unknown.forEach((t, i) => { t.decimals = read[i]; });
  // A contract without decimals() has 0 here, which the spam filter drops: it is an NFT or a lure.
  return dropSpamTokens(held, chain.chainId)
    .map(({ raw, ...t }) => ({ ...t, amount: bigIntToAmount(raw, t.decimals) }))
    .filter((t) => Number.isFinite(t.amount) && t.amount > 0);
}

// How many contracts are asked one by one where no batch endpoint is set up.
const MAX_SINGLE_READS = 8;

// The same question to each contract: what it answered, or null when it refused. Throws when a contract
// could not be asked. A token can say anything it likes, so a strange answer must not end the scan of a
// wallet that somebody sent it to: only a read that nobody answered does.
async function askContracts(chain, env, contracts, data, what) {
  if (!contracts.length) return [];
  const answers = [];
  if (chain.alchemy && env.ALCHEMY_KEY) {
    for (let i = 0; i < contracts.length; i += 25) {
      const batch = await alchemyBatch(chain, env, contracts.slice(i, i + 25)
        .map((to) => ({ method: 'eth_call', params: [{ to, data }, 'latest'] })));
      answers.push(...batch.map(({ result, error }) => ({ hex: result, reverted: isRevert(error) })));
    }
  } else {
    if (contracts.length > MAX_SINGLE_READS) throw new Error(`${what} of too many tokens is missing`);
    for (const to of contracts) answers.push(await readContract(chain, env, to, data));
  }
  return answers.map(({ hex, reverted }) => {
    if (reverted) return null;
    if (!isHex(hex)) throw new Error(`${what} of a token was not read`);
    return hex;
  });
}

// decimals() of each contract, 0 for one that has no usable answer to it.
async function readDecimals(chain, env, contracts) {
  const answers = await askContracts(chain, env, contracts, ERC20_DECIMALS_SELECTOR, 'the number of decimals');
  return answers.map((hex) => (hex && hex.length >= 66 ? givenDecimals(Number(abiHexWord(hex, 0))) ?? 0 : 0));
}

// A transaction time in milliseconds that can be one. A date ahead of the clock (a day is left for clocks
// that differ) or in another unit is no answer, and kept it would stand for the wallet's age for weeks.
export const isTxTime = (ms) => ms > 0 && ms < Date.now() + 86400000;

/**
 * First-tx timestamp for an address on one chain. Etherscan v2 is multichain,
 * so the chain is whichever `chain` you pass.
 *
 * Returns { ok, firstTxAt } rather than a bare timestamp because the two
 * null cases mean opposite things to a scorer: `ok: true, firstTxAt: null`
 * is "this chain answered, the address has no history here", while
 * `ok: false` is "we never got an answer". Collapsing them would let a
 * rate-limited lookup read as a brand-new wallet. An answer that is no list,
 * or that names a transaction without its time, is no answer either.
 *
 * A failed answer also says which `refusal` it was (see explorerRefusal).
 */
export async function getFirstTxTimestamp(chain, env, address, signal) {
  try {
    const r = await etherscanCall(chain, env, {
      module: 'account', action: 'txlist', address,
      startblock: 0, endblock: 99999999,
      page: 1, offset: 1, sort: 'asc',
    }, signal);
    if (!Array.isArray(r)) throw new Error('etherscan answered no transaction list');
    if (!r.length) return { ok: true, firstTxAt: null };
    const ts = Number(r[0].timeStamp) * 1000;
    if (!isTxTime(ts)) throw new Error('etherscan answered no transaction time');
    return { ok: true, firstTxAt: ts };
  } catch (e) {
    return { ok: false, firstTxAt: null, error: String((e && e.message) || e), refusal: explorerRefusal(e) };
  }
}

// The same date from a node: the oldest external transfer the address sent or received. Both
// directions have to answer. With one of them unread, the other's date may not be the first.
async function firstTxFromNode(chain, env, address, signal) {
  const oldest = { fromBlock: '0x0', toBlock: 'latest', category: ['external'], order: 'asc',
                   maxCount: '0x1', excludeZeroValue: false, withMetadata: true };
  const sides = await alchemyRpcBatch(chain, env, [{ fromAddress: address }, { toAddress: address }]
    .map((side) => ({ method: 'alchemy_getAssetTransfers', params: [{ ...oldest, ...side }] })), { signal });
  const dates = [];
  for (const side of sides) {
    if (!Array.isArray(side?.transfers)) throw new Error('alchemy: no transfer list');
    if (!side.transfers.length) continue;
    const at = Date.parse(side.transfers[0]?.metadata?.blockTimestamp);
    if (!isTxTime(at)) throw new Error('alchemy: no transfer time');
    dates.push(at);
  }
  return dates.length ? Math.min(...dates) : null;
}

// The node says that this key, or this chain, does not have the call at all. That stays so.
const leftOutByNode = (e) => e?.message === 'alchemy http 403' || e?.code === -32601;

const hasNode = (chain, env) => !!(chain.alchemy && env.ALCHEMY_KEY);

/**
 * First-tx timestamps for an address on several chains, in the order of
 * `chains`: [{ chain, ok, firstTxAt, error, refusal }].
 *
 * Five chains at once can be more than the explorer allows in a second. Where
 * it gave no answer, a node is asked for that chain, if one is set up. Where
 * that failed as well and the explorer was only busy, the explorer is asked
 * again. Any other failure would be the same a second later.
 *
 * A request that hangs holds up nobody: after a third of the limit the node is
 * asked and the busy chains get their next try, while the open request may
 * still answer until the limit.
 *
 * `refusal: 'plan'` stays only on a chain that nothing here can read, for any
 * wallet: one without a node, or one that the node leaves out as well. Where a
 * node failed in another way, it is a failed read.
 */
export async function getFirstTxTimestamps(chains, env, address) {
  const { rounds, pauseMs, gapMs, limitMs, wait } = EXPLORER_RETRY;
  const done = new AbortController();
  const limit = AbortSignal.any([AbortSignal.timeout(limitMs), done.signal]);
  const over = () => limit.aborted || scoringBudgetExhausted();
  // The given work, or a third of the limit if that is shorter.
  const orSlow = (work) => new Promise((go) => {
    AbortSignal.timeout(Math.ceil(limitMs / 3)).addEventListener('abort', () => go(null));
    work.then(go);
  });

  const found = chains.map(() => ({ ok: false, firstTxAt: null, error: 'no answer in time', refusal: null }));
  const open = [];
  let allRead;
  const complete = new Promise((go) => { allRead = go; });
  const note = (i, r) => {
    if (!found[i].ok) found[i] = r;
    if (found.every((f) => f.ok)) allRead();
  };
  const ask = (i) => {
    const asked = getFirstTxTimestamp(chains[i], env, address, limit).then((r) => {
      note(i, r.refusal === 'plan' && hasNode(chains[i], env) ? { ...r, refusal: null } : r);
      return r;
    });
    open.push(asked);
    return asked;
  };

  const first = chains.map(async (chain, i) => {
    const asked = ask(i);
    if (!hasNode(chain, env)) return;
    const r = await orSlow(asked);
    if (r?.ok || over()) return;
    await firstTxFromNode(chain, env, address, limit).then(
      (firstTxAt) => note(i, { ok: true, firstTxAt }),
      (e) => { if (r?.refusal === 'plan' && leftOutByNode(e)) note(i, r); });
  });
  await orSlow(Promise.all([...first, ...open]));

  for (let round = 0; round < rounds; round++) {
    const busy = [...chains.keys()].filter((i) => found[i].refusal === 'busy');
    if (!busy.length || over()) break;
    await wait(pauseMs, limit);
    const asked = [];
    for (const i of busy) {
      if (asked.length) await wait(gapMs, limit);
      if (over()) break;
      if (!found[i].ok) asked.push(ask(i));
    }
    await orSlow(Promise.all(asked));
  }
  await Promise.race([complete, Promise.all([...first, ...open])]);
  const answers = chains.map((chain, i) => ({ chain, ...found[i] }));
  done.abort();
  return answers;
}

// Latest block number for a chain, or null when it can't be had. The alerts
// cron uses this as the upper bound of incremental log scans; null means
// "skip the scan this tick", never "scan from zero".
export async function getLatestBlockNumber(chain, env) {
  try {
    const r = await etherscanCall(chain, env, { module: 'proxy', action: 'eth_blockNumber' });
    const n = Number(BigInt(r));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

// Tx count (for activity-factor scoring). Cheap — single eth_getTransactionCount.
export async function getTransactionCount(chain, env, address) {
  if (chain.alchemy && env.ALCHEMY_KEY) {
    try {
      const hex = await alchemyRpc(chain, env, 'eth_getTransactionCount', [address, 'latest']);
      return Number(hexToBigIntSafe(hex));
    } catch { /* fall through */ }
  }
  try {
    const hex = await etherscanCall(chain, env, {
      module: 'proxy', action: 'eth_getTransactionCount',
      address, tag: 'latest',
    });
    return Number(hexToBigIntSafe(hex));
  } catch {
    return 0;
  }
}
