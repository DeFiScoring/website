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
// added to both supply and borrow assets (fee 0 in the fixture). Health:
// maxBorrow = collateral × price / 1e36 × LLTV / 1e18 against debt rounded up.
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
  // A protocol fee mints shares to the fee recipient on every accrual; it is not modelled.
  if (config.fee_wad != null && BigInt(config.fee_wad) !== 0n) return { withheld: true, reason: "unsupported_market_fee", market: id };
  return {
    id, params: { ...config.params, lltv: BigInt(config.params.lltv) },
    supplyAssets: 0n, supplyShares: 0n, borrowAssets: 0n, borrowShares: 0n, lastUpdate: config.created_at,
    rate_per_second_wad: BigInt(config.rate_per_second_wad), positions: {},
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
  }
  m.lastUpdate = t;
}

/** Apply one action; returns the shares or assets moved. A refused action changes nothing, as a reverted call would. */
export function act(m, a) {
  if (BigInt(a.assets ?? 0) < 0n) throw new RangeError("negative_amount");
  const { positions, ...totals } = m, held = positions[a.who] && { ...positions[a.who] };
  try { return apply(m, a); } catch (e) {
    Object.assign(m, totals);
    if (held) positions[a.who] = held; else delete positions[a.who];
    throw e;
  }
}
function apply(m, a) {
  accrue(m, a.t);
  const p = posOf(m, a.who);
  const amt = BigInt(a.assets ?? 0);
  switch (a.kind) {
    case "supply": { const s = toSharesDown(amt, m.supplyAssets, m.supplyShares); p.supplyShares += s; m.supplyShares += s; m.supplyAssets += amt; return { shares: s }; }
    case "withdraw": {
      const s = toSharesUp(amt, m.supplyAssets, m.supplyShares);
      if (s > p.supplyShares) throw new RangeError("insufficient_shares");
      p.supplyShares -= s; m.supplyShares -= s; m.supplyAssets -= amt;
      if (m.borrowAssets > m.supplyAssets) throw new RangeError("insufficient_liquidity");
      return { shares: s };
    }
    case "supply_collateral": p.collateral += amt; return { assets: amt };
    case "borrow": {
      const s = toSharesUp(amt, m.borrowAssets, m.borrowShares);
      p.borrowShares += s; m.borrowShares += s; m.borrowAssets += amt;
      if (m.borrowAssets > m.supplyAssets) throw new RangeError("insufficient_liquidity");
      return { shares: s };
    }
    case "repay": {
      const s = toSharesDown(amt, m.borrowAssets, m.borrowShares);
      if (s > p.borrowShares) throw new RangeError("repay_exceeds_debt");
      p.borrowShares -= s; m.borrowShares -= s; m.borrowAssets -= amt;
      return { shares: s };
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
