/* DeFiScoring – Morpho Blue reader
 *
 * Morpho Blue is the largest lending protocol the loan-reliability pillar did
 * not cover; the methodology named it by name as the example of a borrower we
 * score `real: false`. This closes that.
 *
 * WHY IT IS NOT A DROP-IN LIKE SPARK
 *
 * Aave and its forks answer everything in one call: getUserAccountData(user)
 * returns total collateral, total debt and a health factor. Morpho Blue has no
 * such view, because it has no such concept — it is a set of ISOLATED markets,
 * each its own (loanToken, collateralToken, oracle, irm, lltv) tuple, and a
 * position exists per market. There is no on-chain enumeration of "markets
 * this user is in".
 *
 * So this reader works in two stages:
 *
 *   1. DISCOVER  which markets the wallet has borrowed in, by scanning Borrow
 *                logs filtered on the indexed `onBehalf` topic. Same shape as
 *                the ERC-20 approval scanner: one getLogs per chain, and the
 *                topic filter makes it selective enough that most wallets
 *                match nothing.
 *   2. READ      position, market state and oracle price for each discovered
 *                market, batched.
 *
 * A health factor is then derived per market on the same definition Aave
 * publishes — risk-adjusted collateral over debt — so Morpho positions land on
 * the same scale as Aave, Spark and Compound with no conversion factor:
 *
 *     collateralValue = collateral × oraclePrice / 1e36
 *     maxBorrow       = collateralValue × lltv / 1e18
 *     healthFactor    = maxBorrow / borrowedAssets
 *
 * A discovery failure is reported as UNKNOWN, never as "no position". A wallet
 * we could not scan and a wallet with nothing to find must not look alike —
 * the first is a gap in our data, the second is a fact about the wallet.
 */

import { etherscanCall, nodeRpcBatch, canBatch, ethCall, abiHexWord, onceMoreWhenBusy } from './providers.js';
import { MORPHO_BLUE } from './defi-protocols.js';

// keccak256("Borrow(bytes32,address,address,address,uint256,uint256)")
export const BORROW_TOPIC =
  '0x570954540bed6b1304a87dfe815a5eda4a648f7097a16240dcd85c9b5fd42a43';

const SEL_POSITION            = '0x93c52062'; // position(bytes32,address)
const SEL_MARKET              = '0x5c60e39a'; // market(bytes32)
const SEL_ID_TO_MARKET_PARAMS = '0x2c3c9157'; // idToMarketParams(bytes32)
const SEL_ORACLE_PRICE        = '0xa035b1fe'; // price()

// Morpho's oracle scale and the LLTV scale (WAD).
const ORACLE_SCALE = 10n ** 36n;
const WAD = 10n ** 18n;

// A wallet in more markets than this is an outlier; we read the most recent
// ones and report the result as a floor rather than blowing the subrequest
// budget on one chain.
const MAX_MARKETS = 8;

/**
 * Which chains we spend a discovery call on.
 *
 * Discovery costs one getLogs per chain and CANNOT be avoided — Morpho Blue
 * publishes no on-chain index of a user's markets. And the first source of
 * these logs is the explorer, which answers a few calls a second for the
 * whole scan: four more would take the place of others.
 *
 * So we spend the call where the protocol actually is: Morpho Blue's TVL
 * is overwhelmingly on Ethereum. Chains we skip are reported as NOT CHECKED,
 * never as "no position" — the distinction this codebase keeps everywhere
 * else, and the one that matters most here, because a wallet borrowing on
 * Base would otherwise be silently recorded as having no Morpho debt.
 *
 * Widening this list costs requests in every scan, and RESCORE_SUBREQUEST_BUDGET
 * counts them; it is not a matter of editing the array.
 */
export const MORPHO_SCAN_CHAINS = ['ethereum'];

export function morphoScanChains(env) {
  const raw = env?.MORPHO_SCAN_CHAINS;
  if (typeof raw !== 'string' || !raw.trim()) return MORPHO_SCAN_CHAINS;
  return raw.split(',').map((c) => c.trim().toLowerCase()).filter(Boolean);
}

function pad32(hex) {
  return String(hex).replace(/^0x/, '').padStart(64, '0');
}

/**
 * Discover market ids this wallet has borrowed in.
 *
 * Returns { ok, ids } — ok:false is a failed scan, distinct from ok:true with
 * an empty list. Collapsing the two would report "no Morpho debt" for a wallet
 * we simply could not read.
 */
export async function discoverMarkets(chain, env, wallet, { reader } = {}) {
  const morpho = MORPHO_BLUE[chain.id];
  if (!morpho) return { ok: true, ids: [], deployed: false };

  // Borrow indexes (id, onBehalf, receiver) → topic1 = id, topic2 = onBehalf.
  const topic2 = '0x' + '0'.repeat(24) + wallet.toLowerCase().slice(2);
  const ask = async () => {
    const logs = await etherscanCall(chain, env, {
      module: 'logs', action: 'getLogs',
      fromBlock: 0, toBlock: 'latest',
      address: morpho,
      topic0: BORROW_TOPIC, topic2, topic0_2_opr: 'and',
    });
    if (!Array.isArray(logs)) throw new Error('etherscan answered no log list');
    return logs;
  };
  // The same logs from the operator's node. A node that limits the block range refuses, and that is a
  // failed read like any other.
  const askNode = async () => {
    const [logs] = await nodeRpcBatch(chain, env, [{ method: 'eth_getLogs', params: [{
      fromBlock: '0x0', toBlock: 'latest', address: morpho, topics: [BORROW_TOPIC, null, topic2],
    }] }]);
    if (!Array.isArray(logs)) throw new Error('node: no log list');
    return logs;
  };
  // Newest first: if a wallet exceeds MAX_MARKETS we want its current activity, not its oldest.
  const marketsIn = (logs) => {
    const seen = new Set();
    for (const log of logs.slice().reverse()) {
      const topics = log.topics || [];
      if (String(topics[0] || '').toLowerCase() !== BORROW_TOPIC) continue;
      const id = String(topics[1] || '').toLowerCase();
      if (/^0x[0-9a-f]{64}$/.test(id)) seen.add(id);
    }
    return [...seen];
  };
  const present = async (served = () => {}) => {
    // This call leaves with the rest of the scan, so it is the one that a per-second limit loses. The
    // node is asked next. If it cannot answer, an explorer that was only busy is asked once more.
    let by = 'legacy_etherscan';
    const logs = await onceMoreWhenBusy(() => ask().catch((e) => askNode().then((r) => { by = 'legacy_public'; return r; }, () => { throw e; })), ask);
    served(by);
    return marketsIn(logs);
  };
  try {
    const ids = reader
      ? await reader.logs(chain.id, { address: morpho, topics: [BORROW_TOPIC, null, topic2] }, marketsIn, present)
      : await present();
    return {
      ok: true, deployed: true,
      ids: ids.slice(0, MAX_MARKETS),
      truncated: ids.length > MAX_MARKETS,
    };
  } catch {
    return { ok: false, ids: [], deployed: true };
  }
}

/** Batch helper that degrades to serial ethCall when no node is set up. */
async function readMany(chain, env, calls, ctx) {
  if (canBatch(chain, env, ctx)) {
    ctx = { ...ctx, oneByOne: true }; // as below, when the reader fails and no node is set up
    return nodeRpcBatch(chain, env, calls.map((c) => ({
      method: 'eth_call', params: [{ to: c.to, data: c.data }, 'latest'],
    })), ctx).catch(() => []);
  }
  // Without batching each read is its own subrequest, so this path is only
  // affordable because MAX_MARKETS is small.
  const out = [];
  for (const c of calls) {
    out.push(await ethCall(chain, env, c.to, c.data, ctx).catch(() => null));
  }
  return out;
}

/**
 * Health factor for one market, from the raw reads.
 *
 * Exported and pure so the arithmetic is testable without a chain: this is
 * where a wrong scale silently produces a plausible number.
 */
export function healthFactorFor({ collateral, borrowShares, totalBorrowAssets, totalBorrowShares, lltv, price }) {
  if (!borrowShares || borrowShares === 0n) return null;   // no debt, no HF
  if (!totalBorrowShares || totalBorrowShares === 0n) return null;
  if (!price || price === 0n) return null;

  // Debt owed = shares × assets / shares, rounded UP: understating debt would
  // overstate health, which is the direction that hurts.
  const debt = (borrowShares * totalBorrowAssets + totalBorrowShares - 1n) / totalBorrowShares;
  if (debt === 0n) return null;

  const collateralValue = (collateral * price) / ORACLE_SCALE;
  const maxBorrow = (collateralValue * lltv) / WAD;
  if (maxBorrow === 0n) return 0;

  // Ratio in float: the pillar bands it, it is never used for settlement.
  const hf = Number(maxBorrow) / Number(debt);
  return Number.isFinite(hf) && hf >= 0 ? hf : null;
}

/**
 * Read the wallet's Morpho Blue position on one chain.
 *
 * Shape matches the other protocol readers in lib/defi.js so the pillar can
 * treat it uniformly: { protocol, hasPosition, healthFactor, ... }.
 */
export async function getMorphoPosition(chain, env, wallet, ctx = {}) {
  const morpho = MORPHO_BLUE[chain.id];
  const base = { protocol: 'morpho-blue', category: 'lending', chain: chain.id,
                 chainName: chain.name, chainId: chain.chainId };
  if (!morpho) return { ...base, deployed: false, hasPosition: false };

  // Deployed here, but outside the chains we can afford to scan. Say NOT
  // CHECKED — reporting hasPosition:false would assert something we never
  // looked for.
  if (!morphoScanChains(env).includes(chain.id)) {
    return { ...base, deployed: true, hasPosition: false, unknown: true,
             reason: 'chain_not_scanned' };
  }

  const found = await discoverMarkets(chain, env, wallet, ctx);
  if (!found.ok) {
    // Could not scan. Say so — do not imply the wallet has no Morpho debt.
    return { ...base, deployed: true, hasPosition: false, unknown: true,
             readFailed: true, reason: 'market_discovery_failed' };
  }
  if (!found.ids.length) return { ...base, deployed: true, hasPosition: false };

  const ids = found.ids;
  const [positions, markets, params] = await Promise.all([
    readMany(chain, env, ids.map((id) => ({
      to: morpho, data: SEL_POSITION + pad32(id) + pad32(wallet) })), ctx),
    readMany(chain, env, ids.map((id) => ({ to: morpho, data: SEL_MARKET + pad32(id) })), ctx),
    readMany(chain, env, ids.map((id) => ({ to: morpho, data: SEL_ID_TO_MARKET_PARAMS + pad32(id) })), ctx),
  ]);

  // Oracles differ per market, so their prices are a second round.
  const oracles = ids.map((_, i) => {
    const p = params[i];
    if (typeof p !== 'string' || p === '0x') return null;
    const addr = '0x' + abiHexWord(p, 2).toString(16).padStart(40, '0');
    return /^0x0+$/.test(addr) ? null : addr;
  });
  const priceCalls = oracles.filter(Boolean).map((o) => ({ to: o, data: SEL_ORACLE_PRICE }));
  const priceResults = priceCalls.length ? await readMany(chain, env, priceCalls, ctx) : [];
  const priceByOracle = {};
  let pi = 0;
  for (const o of oracles) {
    if (!o) continue;
    const hex = priceResults[pi++];
    if (typeof hex === 'string' && hex !== '0x') priceByOracle[o] = abiHexWord(hex, 0);
  }

  const words = (hex, n) => typeof hex === 'string' && hex.length >= 2 + n * 64;
  let lowestHf = null;
  let unassessed = 0;   // markets with a debt whose health could not be derived
  let read = 0;
  let withDebt = 0;
  for (let i = 0; i < ids.length; i++) {
    const pos = positions[i], mkt = markets[i], par = params[i];
    // A short answer decodes to zeros, so a debt would read as no debt.
    if (!words(pos, 3) || !words(mkt, 4) || !words(par, 5)) continue;
    read += 1;
    // position: supplyShares, borrowShares, collateral
    const borrowShares = abiHexWord(pos, 1);
    const collateral   = abiHexWord(pos, 2);
    if (borrowShares === 0n) continue;
    withDebt += 1;
    // market: totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, ...
    const totalBorrowAssets = abiHexWord(mkt, 2);
    const totalBorrowShares = abiHexWord(mkt, 3);
    // params: loanToken, collateralToken, oracle, irm, lltv
    const lltv = abiHexWord(par, 4);
    const price = priceByOracle[oracles[i]];

    const hf = healthFactorFor({ collateral, borrowShares, totalBorrowAssets,
                                 totalBorrowShares, lltv, price });
    if (hf == null) { unassessed += 1; continue; }
    if (lowestHf == null || hf < lowestHf) lowestHf = hf;
  }

  if (!read) {
    return { ...base, deployed: true, hasPosition: false, unknown: true,
             readFailed: true, reason: 'market_reads_failed', marketsFound: ids.length };
  }

  return {
    ...base,
    deployed: true,
    // A debt is a position even when its health cannot be derived.
    hasPosition: withDebt > 0,
    healthFactor: lowestHf,
    // Some markets were not read, or hold a debt with no price: the lowest health factor may be another one.
    ...(read < ids.length || unassessed ? { readFailed: true, marketsUnread: ids.length - read, marketsUnassessed: unassessed } : {}),
    marketsFound: ids.length,
    marketsWithDebt: withDebt,
    // The wallet borrows in more markets than we read; the lowest HF we
    // report is therefore a ceiling on the real risk, not a total picture.
    truncated: !!found.truncated,
  };
}
