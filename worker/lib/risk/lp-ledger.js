// worker/lib/risk/lp-ledger.js
// ----------------------------------------------------------------------------
// Risk R9 (#768): a versioned concentrated-liquidity adapter for the
// performance ledger. It covers pinned position and range, underlying amounts,
// inside fee growth, tokens owed and actual receipts, and it carries principal
// and fee receivables after a position closes.
// Contract: docs/data-contracts/risk-lp-ledger.md. Exact BigInt / Q.
// ----------------------------------------------------------------------------

import { Q } from "./liquidation-journal.js";

export const LP_LEDGER_VERSION = "lp-ledger/1";
const Q128 = 1n << 128n;
const q = Q.of;
const within = (name, v, ok) => { const x = q(v); if (!ok(x)) throw new RangeError(`${name} is out of range`); return x; };
const notNegative = (x) => x.cmp(0) >= 0;

export function openPosition({ id, adapter_version = LP_LEDGER_VERSION, range, liquidity }) {
  return { id, adapter_version, range, liquidity: BigInt(liquidity), fees_raw: 0n, checkpoints: new Set(),
    receivable: null, income: q(0), received: q(0), expected: q(0), entries: [] };
}

/**
 * Fees owed from inside fee growth: floor(liquidity × Δgrowth / 2^128), raw
 * units, credited once per checkpoint key. The pool's counter wraps at 2^256, so
 * the caller passes the difference modulo 2^256, which is never negative.
 */
export function accrueFees(p, { checkpoint, growth_delta_x128 }) {
  if (p.checkpoints.has(checkpoint)) return p;
  within("growth_delta_x128", growth_delta_x128, notNegative);
  p.checkpoints.add(checkpoint);
  const fees = (p.liquidity * BigInt(growth_delta_x128)) / Q128;
  p.fees_raw += fees;
  p.income = p.income.add(fees);
  p.entries.push({ kind: "fee_accrual", checkpoint, raw: String(fees) });
  return p;
}

/**
 * Removing liquidity releases principal and owed fees into a receivable
 * (tokens owed). With insufficient evidence the split stays unknown.
 * Fees were already recognised as income on accrual, so nothing here is new income.
 */
export function removeLiquidity(p, { principal, fees, total }) {
  const known = principal != null && fees != null;
  const amount = known ? within("principal", principal, notNegative).add(within("fees", fees, notNegative)) : within("total", total, notNegative);
  // A later removal adds to what is still owed; it never overwrites an open
  // receivable (#768). The split stays known only while every part is known.
  const prev = p.receivable;
  if (!prev) p.receivable = { amount, split: known ? { principal: q(principal), fees: q(fees) } : "unknown" };
  else {
    const split = known && prev.split !== "unknown"
      ? { principal: prev.split.principal.add(principal), fees: prev.split.fees.add(fees) } : "unknown";
    p.receivable = { amount: prev.amount.add(amount), split };
  }
  p.expected = p.expected.add(amount);
  p.liquidity = 0n;
  p.entries.push({ kind: "liquidity_removed", amount: amount.toString(), split: known ? "known" : "unknown" });
  return p;
}

/**
 * Collecting reduces the receivable; it never creates income. A collection
 * with nothing owed, or larger than what is owed, is refused and changes
 * nothing: { refused, owed, amount } (#768). The receivable never goes negative.
 */
export function collect(p, { amount, receipt_id }) {
  if (p.checkpoints.has("collect:" + receipt_id)) return p;
  const a = within("amount", amount, notNegative);
  if (!p.receivable) return { refused: "no_receivable", owed: "0", amount: a.toString() };
  if (a.cmp(p.receivable.amount) > 0) return { refused: "collection_exceeds_receivable", owed: p.receivable.amount.toString(), amount: a.toString() };
  p.checkpoints.add("collect:" + receipt_id);
  p.receivable = { ...p.receivable, amount: p.receivable.amount.sub(a) };
  p.received = p.received.add(a);
  p.entries.push({ kind: "collect", amount: a.toString(), income: "0" });
  return p;
}

/** Expected vs received: the difference is an unresolved amount, never written off. */
export function reconcile({ expected, received }) {
  const d = q(expected).sub(received);
  return { expected: q(expected).toString(), received: q(received).toString(), unresolved: d.toString(), state: d.isZero() ? "reconciled" : "unresolved" };
}

/**
 * Portfolio total from slot reads. Every position must be read at one
 * canonical block, once, with a full response, and every positive amount priced.
 * A read of a position that is not in the list blocks too: the list is wrong or
 * the read is not this holder's.
 * reads: [{ position, block, response_complete, amounts: { X: "0", Y: "360" } }]
 */
export function portfolioTotal({ positions, reads, prices, canonical_block }) {
  const blocked = [];
  const byPos = new Map(reads.map((r) => [r.position, r]));
  for (const id of positions) if (!byPos.has(id)) blocked.push({ position: id, reason: "unread_position" });
  const seen = new Set();
  for (const { position } of reads) {
    if (!positions.includes(position)) blocked.push({ position, reason: "unlisted_position" });
    else if (seen.has(position)) blocked.push({ position, reason: "repeated_read" });
    seen.add(position);
  }
  const blocks = new Set(reads.map((r) => r.block));
  if (blocks.size > 1 || (canonical_block != null && [...blocks].some((b) => b !== canonical_block))) blocked.push({ reason: "mixed_block_heights" });
  let total = q(0);
  for (const r of reads) {
    if (!r.response_complete) { blocked.push({ position: r.position, reason: "short_response" }); continue; }
    for (const [tok, amt] of Object.entries(r.amounts)) {
      if (within("position amount", amt, notNegative).isZero()) continue; // a verified zero needs no price
      if (prices[tok] == null) { blocked.push({ position: r.position, reason: "unpriced_positive_amount", token: tok }); continue; }
      total = total.add(q(amt).mul(within("price", prices[tok], notNegative)));
    }
  }
  return blocked.length ? { complete: false, blocked } : { complete: true, total: total.toString(), block: [...blocks][0] };
}

/** LP result vs holding the opening basket. */
export function versusHolding({ holding_value, principal, fees, costs }) {
  const lp = q(principal).add(fees).sub(costs);
  return { lp_value: lp.toString(), holding_value: q(holding_value).toString(), shortfall_vs_holding: q(holding_value).sub(lp).toString() };
}

/**
 * Inventory for a range. Out of range, the inventory stays visible and no
 * active fee accrual is assumed. Deployed capital and earning liquidity are
 * kept apart. Without a readable tick or range, both are null: not known.
 */
export function rangeStatus({ range, current_tick, amounts }) {
  const known = [current_tick, range?.lower, range?.upper].every(Number.isInteger);
  const inRange = known ? current_tick >= range.lower && current_tick < range.upper : null;
  return { in_range: inRange, inventory: amounts, deployed: true, earning: inRange, fee_accrual_assumed: inRange === true };
}
