// Morpho Blue-style isolated market and vault look-through (C11 #795, pilot #712).
//
// Independent of the Aave replay: one isolated market is a tuple (loan token,
// collateral token, oracle, interest model, LLTV) whose identifier is the
// digest of that tuple. Share accounting follows the published SharesMathLib
// with virtual offsets (1e6 shares, 1 asset):
//
//   toSharesDown(a) = a × (S + 1e6) / (A + 1)        supply, repay
//   toSharesUp(a)   = ceil(a × (S + 1e6) / (A + 1))  withdraw, borrow
//   toAssetsDown(s) = s × (A + 1) / (S + 1e6)        supplier balance
//   toAssetsUp(s)   = ceil(s × (A + 1) / (S + 1e6))  borrower debt
//
// Interest accrues as borrowAssets × wTaylorCompounded(rate, elapsed) and is
// added to both supply and borrow assets. A protocol fee mints supply shares to
// the fee recipient. Health: maxBorrow = collateral × price / 1e36 × LLTV / 1e18
// against debt rounded up. A liquidation that takes the last collateral writes
// the remaining debt off against the suppliers. Contract version:
// morpho-org/morpho-blue v1.0.0; test/morpho-contract.mjs compares every action
// here with that contract's own results. The rate is an input: the interest
// model is another contract and is not reproduced.
//
// A vault holds supply shares in markets. A holder's look-through counts each
// market once: direct supply plus the holder's pro-rata part of the vault's
// allocation. Curatorial caps are reported beside allocations, never as
// exposure. An unknown market configuration or a missing quote withholds what
// depends on it; parameters of one market are never applied to another; and
// production use is denied without that market's own admission record.
import { WAD, mulDivDown, mulDivUp, digest } from "./fixed.js";

export const VIRTUAL_SHARES = 10n ** 6n;
export const VIRTUAL_ASSETS = 1n;
export const ORACLE_PRICE_SCALE = 10n ** 36n;
export const MAX_FEE = WAD / 4n;
const LIQUIDATION_CURSOR = (3n * WAD) / 10n, MAX_LIQUIDATION_INCENTIVE = (115n * WAD) / 100n;

/** What a liquidator receives per unit repaid: 1 / (1 - 0.3 × (1 - LLTV)), at most 1.15. */
export function liquidationIncentive(lltv) {
  const f = mulDivDown(WAD, WAD, WAD - mulDivDown(LIQUIDATION_CURSOR, WAD - BigInt(lltv), WAD));
  return f < MAX_LIQUIDATION_INCENTIVE ? f : MAX_LIQUIDATION_INCENTIVE;
}

export const toSharesDown = (a, A, S) => mulDivDown(a, S + VIRTUAL_SHARES, A + VIRTUAL_ASSETS);
export const toSharesUp = (a, A, S) => mulDivUp(a, S + VIRTUAL_SHARES, A + VIRTUAL_ASSETS);
export const toAssetsDown = (s, A, S) => mulDivDown(s, A + VIRTUAL_ASSETS, S + VIRTUAL_SHARES);
export const toAssetsUp = (s, A, S) => mulDivUp(s, A + VIRTUAL_ASSETS, S + VIRTUAL_SHARES);
export function wTaylorCompounded(x, n) {
  const first = x * n;
  const second = mulDivDown(first, first, 2n * WAD);
  const third = mulDivDown(second, first, 3n * WAD);
  return first + second + third;
}

const PARAM_KEYS = ["loan_token", "collateral_token", "oracle", "irm", "lltv"];
export function marketId(params) {
  for (const k of PARAM_KEYS) if (params[k] == null) throw new TypeError(`market param ${k}`);
  return "fx-mkt-" + digest(Object.fromEntries(PARAM_KEYS.map((k) => [k, String(params[k])]))).slice(7, 23);
}

/** A market state; `config` must hash to `id` or the market is unknown. */
export function openMarket(config) {
  const id = marketId(config.params);
  if (id !== config.id) return { withheld: true, reason: "unknown_market_configuration", claimed: config.id, computed: id };
  // A fee mints shares to its recipient on every accrual: without the recipient, one position is wrong.
  const fee = BigInt(config.fee_wad ?? 0);
  if (fee < 0n || fee > MAX_FEE || (fee > 0n && !config.fee_recipient)) return { withheld: true, reason: "unsupported_market_fee", market: id };
  return {
    id, params: { ...config.params, lltv: BigInt(config.params.lltv) },
    supplyAssets: 0n, supplyShares: 0n, borrowAssets: 0n, borrowShares: 0n, lastUpdate: config.created_at,
    rate_per_second_wad: BigInt(config.rate_per_second_wad), fee, fee_recipient: config.fee_recipient ?? null, positions: {},
  };
}
const posOf = (m, who) => (m.positions[who] ??= { supplyShares: 0n, borrowShares: 0n, collateral: 0n });

export function accrue(m, t) {
  // Going back would charge the same interval twice on the next accrual.
  if (!Number.isSafeInteger(t) || t < m.lastUpdate) throw new RangeError("accrual_out_of_order");
  const elapsed = BigInt(t - m.lastUpdate);
  if (elapsed > 0n && m.borrowAssets > 0n) {
    const interest = mulDivDown(m.borrowAssets, wTaylorCompounded(m.rate_per_second_wad, elapsed), WAD);
    m.borrowAssets += interest; m.supplyAssets += interest;
    if (m.fee > 0n) {
      const amount = mulDivDown(interest, m.fee, WAD), s = toSharesDown(amount, m.supplyAssets - amount, m.supplyShares);
      posOf(m, m.fee_recipient).supplyShares += s; m.supplyShares += s;
    }
  }
  m.lastUpdate = t;
}

const healthy = (m, p, price) => mulDivDown(mulDivDown(p.collateral, price, ORACLE_PRICE_SCALE), m.params.lltv, WAD) >= toAssetsUp(p.borrowShares, m.borrowAssets, m.borrowShares);
const quoted = (a) => { const p = BigInt(a.price); if (p <= 0n) throw new RangeError("invalid_quote"); return p; };

/**
 * Apply one action: { kind, who, t, assets | shares, price? }. Like the
 * contract, it takes an amount or a number of shares, never both. `price` is
 * required to liquidate. A borrow or a collateral withdrawal checks health only
 * when it is given; otherwise the result says `health_checked: false`.
 * Returns what moved. A refused action changes nothing, as a reverted call would.
 */
export function act(m, a) {
  if (BigInt(a.assets ?? 0) < 0n || BigInt(a.shares ?? 0) < 0n) throw new RangeError("negative_amount");
  const { positions, ...totals } = m, before = Object.entries(positions).map(([k, p]) => [k, { ...p }]);
  try { return apply(m, a); } catch (e) {
    Object.assign(m, totals);
    for (const k of Object.keys(positions)) delete positions[k];
    Object.assign(positions, Object.fromEntries(before));
    throw e;
  }
}
function apply(m, a) {
  // The contract does not accrue when collateral is added. Accruing here too
  // would split the compounding in two and drift from it by a few units.
  if (a.kind !== "supply_collateral") accrue(m, a.t);
  else if (!Number.isSafeInteger(a.t) || a.t < m.lastUpdate) throw new RangeError("accrual_out_of_order");
  const p = posOf(m, a.who), amt = BigInt(a.assets ?? 0), given = BigInt(a.shares ?? 0);
  const collateralOnly = a.kind === "supply_collateral" || a.kind === "withdraw_collateral";
  if (collateralOnly ? amt === 0n || given !== 0n : (amt === 0n) === (given === 0n)) throw new RangeError("inconsistent_input");
  // Amounts given in shares are converted the other way round, each time in the market's favour.
  const both = (toShares, toAssets, A, S) => (amt > 0n ? { assets: amt, shares: toShares(amt, A, S) } : { assets: toAssets(given, A, S), shares: given });
  const health = () => {
    if (a.price == null) return { health_checked: false };
    if (!healthy(m, p, quoted(a))) throw new RangeError("insufficient_collateral");
    return { health_checked: true };
  };
  switch (a.kind) {
    case "supply": {
      const x = both(toSharesDown, toAssetsUp, m.supplyAssets, m.supplyShares);
      p.supplyShares += x.shares; m.supplyShares += x.shares; m.supplyAssets += x.assets;
      return x;
    }
    case "withdraw": {
      const x = both(toSharesUp, toAssetsDown, m.supplyAssets, m.supplyShares);
      if (x.shares > p.supplyShares) throw new RangeError("insufficient_shares");
      p.supplyShares -= x.shares; m.supplyShares -= x.shares; m.supplyAssets -= x.assets;
      if (m.borrowAssets > m.supplyAssets) throw new RangeError("insufficient_liquidity");
      return x;
    }
    case "supply_collateral": p.collateral += amt; return { assets: amt };
    case "withdraw_collateral": {
      if (amt > p.collateral) throw new RangeError("insufficient_collateral_balance");
      p.collateral -= amt;
      return { assets: amt, ...health() };
    }
    case "borrow": {
      const x = both(toSharesUp, toAssetsDown, m.borrowAssets, m.borrowShares);
      p.borrowShares += x.shares; m.borrowShares += x.shares; m.borrowAssets += x.assets;
      const h = health();
      if (m.borrowAssets > m.supplyAssets) throw new RangeError("insufficient_liquidity");
      return { ...x, ...h };
    }
    case "repay": {
      const x = both(toSharesDown, toAssetsUp, m.borrowAssets, m.borrowShares);
      if (x.shares > p.borrowShares) throw new RangeError("repay_exceeds_debt");
      p.borrowShares -= x.shares; m.borrowShares -= x.shares;
      // Debt is rounded up, so the last repayment can exceed the total by one unit.
      m.borrowAssets = x.assets > m.borrowAssets ? 0n : m.borrowAssets - x.assets;
      return x;
    }
    case "liquidate": {
      if (a.price == null) throw new RangeError("missing_quote");
      const price = quoted(a), f = liquidationIncentive(m.params.lltv);
      if (healthy(m, p, price)) throw new RangeError("healthy_position");
      const shares = given > 0n ? given : toSharesUp(mulDivUp(mulDivUp(amt, price, ORACLE_PRICE_SCALE), WAD, f), m.borrowAssets, m.borrowShares);
      const seized = given > 0n ? mulDivDown(mulDivDown(toAssetsDown(given, m.borrowAssets, m.borrowShares), f, WAD), ORACLE_PRICE_SCALE, price) : amt;
      const repaid = toAssetsUp(shares, m.borrowAssets, m.borrowShares);
      if (shares > p.borrowShares) throw new RangeError("repay_exceeds_debt");
      if (seized > p.collateral) throw new RangeError("insufficient_collateral_balance");
      p.borrowShares -= shares; m.borrowShares -= shares;
      m.borrowAssets = repaid > m.borrowAssets ? 0n : m.borrowAssets - repaid;
      p.collateral -= seized;
      let badShares = 0n, badAssets = 0n;
      if (p.collateral === 0n) {
        badShares = p.borrowShares;
        badAssets = toAssetsUp(badShares, m.borrowAssets, m.borrowShares);
        if (badAssets > m.borrowAssets) badAssets = m.borrowAssets;
        m.borrowAssets -= badAssets; m.supplyAssets -= badAssets; m.borrowShares -= badShares; p.borrowShares = 0n;
      }
      return { seized, repaid, repaid_shares: shares, bad_debt: badAssets, bad_debt_shares: badShares };
    }
    default: throw new TypeError(`action ${a.kind}`);
  }
}

/** One position's reconstructed components, with quote dependence explicit. */
export function positionState(m, who, quote) {
  const p = posOf(m, who);
  const out = {
    market: m.id, who,
    supply_shares: p.supplyShares.toString(), supply_assets: toAssetsDown(p.supplyShares, m.supplyAssets, m.supplyShares).toString(),
    borrow_shares: p.borrowShares.toString(), debt_assets: toAssetsUp(p.borrowShares, m.borrowAssets, m.borrowShares).toString(),
    collateral: p.collateral.toString(),
    available_liquidity: (m.supplyAssets - m.borrowAssets).toString(),
  };
  if (!quote || quote.market !== m.id || quote.price == null) {
    out.collateral_value = { withheld: true, reason: !quote || quote.price == null ? "missing_quote" : "quote_for_other_market" };
    out.health = { withheld: true, reason: out.collateral_value.reason };
    return out;
  }
  const price = BigInt(quote.price);
  // Zero or below is a failed feed, not worthless collateral.
  if (price <= 0n) {
    out.collateral_value = { withheld: true, reason: "invalid_quote" };
    out.health = { withheld: true, reason: "invalid_quote" };
    return out;
  }
  const value = mulDivDown(p.collateral, price, ORACLE_PRICE_SCALE);
  const maxBorrow = mulDivDown(value, m.params.lltv, WAD);
  const debt = BigInt(out.debt_assets);
  out.collateral_value = value.toString();
  out.health = { max_borrow: maxBorrow.toString(), debt: debt.toString(), healthy: maxBorrow >= debt, hf_wad: debt === 0n ? null : mulDivDown(maxBorrow, WAD, debt).toString() };
  return out;
}

/**
 * Vault look-through for one holder. `vault`: { id, total_shares, holders:
 * {who: shares}, allocations: {marketId: supplyShares}, caps: {marketId: assets} }.
 * Returns per-market exposure (direct and via the vault), the holder's NAV
 * counted once, and the caps beside the actual allocations.
 */
export function lookThrough({ markets, vault, holder }) {
  const unknown = Object.entries(markets).find(([, m]) => m.withheld);
  if (unknown) return { withheld: true, reason: unknown[1].reason, market: unknown[0] };
  // One market under two names would be counted twice.
  const misnamed = Object.entries(markets).find(([k, m]) => m.id !== k);
  if (misnamed) return { withheld: true, reason: "market_id_mismatch", market: misnamed[0] };
  const hs = BigInt(vault.holders[holder] ?? 0), ts = BigInt(vault.total_shares);
  const issued = Object.values(vault.holders).reduce((a, v) => a + BigInt(v), 0n);
  // A holder who is not in the list holds nothing only when the list accounts for every share.
  if (vault.holders[holder] == null && issued < ts) return { withheld: true, reason: "vault_holder_not_read", holder, unread_shares: (ts - issued).toString() };
  if (hs < 0n || hs > ts || issued > ts) return { withheld: true, reason: "vault_shares_inconsistent", holder_shares: hs.toString(), total_shares: ts.toString() };
  const times = new Set(Object.values(markets).map((m) => m.lastUpdate));
  if (times.size > 1) return { withheld: true, reason: "markets_not_accrued_to_one_time", times: [...times].sort() };
  const exposures = {};
  const add = (mid, src, v) => { const e = (exposures[mid] ??= { direct: 0n, via_vault: 0n }); e[src] += v; };
  let direct = 0n;
  for (const m of Object.values(markets)) {
    const p = m.positions[holder];
    if (!p || p.supplyShares === 0n) continue;
    const v = toAssetsDown(p.supplyShares, m.supplyAssets, m.supplyShares);
    add(m.id, "direct", v); direct += v;
  }
  let vaultAssets = 0n;
  const alloc = {};
  for (const [mid, shares] of Object.entries(vault.allocations)) {
    const m = markets[mid];
    if (!m) return { withheld: true, reason: "unknown_market_configuration", market: mid };
    // A vault cannot hold more of a market than the market has issued.
    if (BigInt(shares) < 0n || BigInt(shares) > m.supplyShares) return { withheld: true, reason: "allocation_exceeds_market_supply", market: mid };
    const v = toAssetsDown(BigInt(shares), m.supplyAssets, m.supplyShares);
    alloc[mid] = v; vaultAssets += v;
  }
  let viaVault = 0n;
  for (const [mid, v] of Object.entries(alloc)) { const part = ts === 0n ? 0n : mulDivDown(v, hs, ts); add(mid, "via_vault", part); viaVault += part; }
  const holderVaultValue = ts === 0n ? 0n : mulDivDown(vaultAssets, hs, ts);
  const nav = direct + holderVaultValue;
  const sumExposure = Object.values(exposures).reduce((a, e) => a + e.direct + e.via_vault, 0n);
  return {
    holder, nav: nav.toString(), direct: direct.toString(), vault_value: holderVaultValue.toString(),
    exposures: Object.fromEntries(Object.entries(exposures).map(([k, e]) => [k, { direct: e.direct.toString(), via_vault: e.via_vault.toString() }])),
    // Pro-rata rounding per market can leave the exposure sum a few units below NAV, never above it.
    exposure_rounding_gap: (nav - sumExposure).toString(),
    allocations_vs_caps: Object.fromEntries(Object.keys({ ...vault.caps, ...alloc }).sort().map((mid) => [mid, { allocated: (alloc[mid] ?? 0n).toString(), cap: vault.caps?.[mid] != null ? String(vault.caps[mid]) : null, cap_is_exposure: false }])),
  };
}

/**
 * Production use needs this market's own admission record, and only one: the
 * records carry no order, so two of them do not say which one stands.
 */
export function productionUse(mid, admissions = []) {
  const own = admissions.filter((a) => a?.market === mid);
  if (own.length > 1) return { allowed: false, reason: "ambiguous_admission_records", market: mid, records: own.map((a) => a.id ?? null) };
  const rec = own.find((a) => a.verdict === "admitted");
  return rec ? { allowed: true, record: rec.id } : { allowed: false, reason: "no_admission_record_for_market", market: mid };
}
