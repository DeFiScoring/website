// worker/lib/risk/staking-ledger.js
// ----------------------------------------------------------------------------
// Risk R10 (#769): a share ledger for one synthetic staking strategy and one
// synthetic restaking strategy while a withdrawal is pending. It covers
// operator allocation, receipt ownership, the withdrawal queue, the applicable
// penalty interval, the claim and the final recipient amount. A reviewed loss
// allocation policy is attached per product version. Consensus penalties,
// service penalties, market discount and time-to-cash are kept separate.
// Contract: docs/data-contracts/risk-staking-ledger.md.
// ----------------------------------------------------------------------------

import { Q } from "./liquidation-journal.js";

export const STAKING_LEDGER_VERSION = "staking-ledger/1";
const q = Q.of, t = (s) => Date.parse(s);

/** One economic exposure: shares × rate = underlying. A receipt replaces shares; it never adds capital. */
export function openStake({ id, holder, shares, rate, operator, product_version }) {
  return { id, product_version, operator, shares: q(shares), rate: q(rate), receipts: [], claims_total: q(0), holder, log: [] };
}

export function exposure(s) {
  const inShares = s.shares.mul(s.rate);
  const inReceipts = s.receipts.reduce((a, r) => a.add(r.underlying), q(0));
  return { shares_underlying: inShares.toString(), receipts_underlying: inReceipts.toString(), economic_exposure: inShares.add(inReceipts).toString() };
}

/** Request a withdrawal: burn shares, issue a queue receipt for the same underlying. */
export function requestWithdrawal(s, { receipt_id, shares, requested_at }) {
  const sh = q(shares), u = sh.mul(s.rate);
  s.shares = s.shares.sub(sh);
  s.receipts.push({ id: receipt_id, holder: s.holder, underlying: u, requested_at, finalized_at: null, state: "queued" });
  s.log.push({ kind: "withdrawal_requested", receipt_id, underlying: u.toString() });
  return s;
}

/** A transferred receipt changes its holder only; total claims are unchanged. */
export function transferReceipt(s, { receipt_id, to }) {
  const r = s.receipts.find((x) => x.id === receipt_id);
  const before = exposure(s).economic_exposure;
  r.holder = to;
  s.log.push({ kind: "receipt_transferred", receipt_id, to });
  return { before, after: exposure(s).economic_exposure };
}

/**
 * Terminal recovery for a queued receipt under a reviewed loss policy.
 * policy: { version, reviewed: true, rule: "pass_through_until_finalization" | "cutoff_at_request" | "documented_cutoff", cutoff_at? }
 * penalties: [{ kind: "consensus"|"service", amount, interval_end }]
 */
export function terminalRecovery(receipt, policy, penalties, { finalized_at }) {
  if (!policy?.reviewed) return { state: "unresolved", reason: "loss_policy_unreviewed", exposure: receipt.underlying.toString() };
  let cutoff;
  if (policy.rule === "pass_through_until_finalization") cutoff = finalized_at;
  else if (policy.rule === "cutoff_at_request") cutoff = receipt.requested_at;
  else if (policy.rule === "documented_cutoff") cutoff = policy.cutoff_at ?? null;
  if (!cutoff) return { state: "unresolved", reason: "penalty_cutoff_missing", exposure: receipt.underlying.toString() };
  const applied = penalties.filter((p) => t(p.interval_end) <= t(cutoff));
  const byKind = { consensus: q(0), service: q(0) };
  for (const p of applied) byKind[p.kind] = byKind[p.kind].add(p.amount);
  const loss = byKind.consensus.add(byKind.service);
  return { state: "resolved", policy_version: policy.version, recovery: receipt.underlying.sub(loss).max(0).toString(),
    consensus_penalty: byKind.consensus.toString(), service_penalty: byKind.service.toString(), applied: applied.length };
}

/**
 * Exit alternatives are mutually exclusive: a quoted secondary sale (with a
 * market discount) or a delayed protocol redemption (with a time-to-cash).
 * Choosing both is refused. The receipt amount is counted once.
 */
export function exitAlternatives(receipt, { sale_quote_discount, redemption_eta_days }) {
  return {
    mutually_exclusive: true,
    alternatives: [
      { route: "secondary_sale", proceeds: receipt.underlying.mul(q(1).sub(sale_quote_discount)).toString(), market_discount: q(sale_quote_discount).toString(), time_to_cash_days: 0 },
      { route: "protocol_redemption", proceeds: receipt.underlying.toString(), market_discount: "0", time_to_cash_days: redemption_eta_days },
    ],
  };
}

export function chooseExit(alts, routes) {
  if (routes.length !== 1) return { error: "exits_are_mutually_exclusive", routes };
  return alts.alternatives.find((a) => a.route === routes[0]);
}

/** Restaking adds operator (service) allocation; consensus penalties stay separate. */
export function restakingAllocation({ underlying, operators }) {
  const total = operators.reduce((a, o) => a.add(o.allocated), q(0));
  // One economic exposure: the underlying, however many operators it is
  // allocated to; the allocation is slashing exposure, not capital (#769).
  return { underlying: q(underlying).toString(), economic_exposure: q(underlying).toString(), allocated: total.toString(), over_allocated: total.cmp(underlying) > 0,
    note: "Allocation to several operators reuses the same underlying; it is not additional capital." };
}

export const UNSUPPORTED_CASES = Object.freeze([
  "penalty_interval_spanning_cutoff_without_per_epoch_detail",
  "operator_slashing_with_unreviewed_allocation_policy",
  "receipt_transfer_to_unknown_contract_holder",
  "partial_finalization_of_one_receipt",
  "frequency_of_penalty_events (no estimate from fixtures)",
]);
