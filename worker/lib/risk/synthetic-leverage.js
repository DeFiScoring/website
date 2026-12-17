// worker/lib/risk/synthetic-leverage.js
// ----------------------------------------------------------------------------
// Risk R12 (#771): a research-only fixture adapter for delta-neutral
// synthetic exposure, a principal-token collateral loop and a
// custodian-held settlement claim. It reports gross exposure, net directional
// exposure, the transfer ceiling and the conditional liquidity shortfall. It
// makes no venue connection, places no trade and makes no default forecast.
// Contract: docs/data-contracts/risk-synthetic-leverage.md.
// ----------------------------------------------------------------------------

import { Q } from "./liquidation-journal.js";

export const SYNTHETIC_LEVERAGE_VERSION = "synthetic-leverage/1";
const q = Q.of, ZERO = q(0);

/**
 * Transfer ceiling for one margin account under pinned effective rules.
 * Balances shared between spot and margin views enter once, keyed by balance id.
 * Requirement = max(initial margin, retention floor × notional).
 */
export function transferCeiling({ balances, initial_margin, notional, retention_rate, rules_version, venue, margin_mode }) {
  const seen = new Map();
  for (const b of balances) if (!seen.has(b.id)) seen.set(b.id, q(b.amount));
  const equity = [...seen.values()].reduce((a, x) => a.add(x), ZERO);
  const floor = q(notional).mul(retention_rate);
  const requirement = q(initial_margin).max(floor);
  const ceiling = equity.sub(requirement).max(0);
  return { venue, margin_mode, rules_version, equity: equity.toString(), requirement: requirement.toString(), transfer_ceiling: ceiling.toString(), counted_balances: [...seen.keys()] };
}

export function billShortfall({ ceiling, bill }) {
  return { at_least: q(bill).sub(ceiling).max(0).toString() };
}

/**
 * Buffer under a retention change at fixed price. No execution is inferred.
 * A contingent rebate stays out until its receipt is reconciled.
 */
export function retentionBuffer({ notional, retention_rate, remaining_margin, rebates = [] }) {
  const usable = rebates.filter((r) => r.reconciled_receipt).reduce((a, r) => a.add(r.amount), ZERO);
  const pending = rebates.filter((r) => !r.reconciled_receipt).reduce((a, r) => a.add(r.amount), ZERO);
  const need = q(notional).mul(retention_rate);
  return { required: need.toString(), buffer: q(remaining_margin).add(usable).sub(need).toString(), rebate_unavailable: pending.toString(), execution_inferred: false };
}

/**
 * Stress a matched long/short with adverse funding and a delayed custodian release.
 * The underlying is counted once; the hedge leg contributes no second copy.
 */
export function stressMatched({ underlying_qty, price, funding_rate_per_day, days, margin, custodian_claim, release_delay_days, settlement_due_days }) {
  const notional = q(underlying_qty).mul(price);
  const funding = notional.mul(funding_rate_per_day).mul(days);
  const marginAfter = q(margin).sub(funding);
  const custodianAvailable = release_delay_days <= settlement_due_days ? q(custodian_claim) : ZERO;
  return {
    gross_exposure: notional.mul(2).toString(), net_directional: "0", underlying_counted_once: notional.toString(),
    funding_cost: funding.toString(), margin_after_funding: marginAfter.toString(),
    unavailable_margin: q(margin).sub(marginAfter.max(0)).toString(),
    custodian: { claim: q(custodian_claim).toString(), available_by_settlement: custodianAvailable.toString(), missed_settlement: release_delay_days > settlement_due_days },
    default_forecast: null,
  };
}

/**
 * Trace a principal-token leverage loop: [{ from, to, kind: "collateral"|"borrow"|"buy", amount, discount? }].
 * PT value before expiry = face × (1 − discount). After expiry it is face, but
 * only with conversion evidence; without it the value is unresolved. A
 * repeated edge stops the recursion and reports the remaining amount as
 * unresolved.
 */
export function tracePtLoop({ edges, face_per_pt = "1", discount, expired, conversion_evidence, start }) {
  const seen = new Set();
  let pt = ZERO, debt = ZERO, unresolved = null, node = start, steps = 0;
  const out = new Map(); for (const e of edges) { if (!out.has(e.from)) out.set(e.from, []); out.get(e.from).push(e); }
  while (out.has(node) && steps < 1000) {
    const e = out.get(node)[0], k = `${e.from}->${e.to}#${e.kind}`;
    if (seen.has(k)) { unresolved = { at_edge: k, amount: q(e.amount).toString(), reason: "repeated_edge" }; break; }
    seen.add(k); steps++;
    if (e.kind === "buy") pt = pt.add(e.amount);
    if (e.kind === "borrow") debt = debt.add(e.amount);
    node = e.to;
  }
  let ptValue, valueState;
  if (expired) {
    if (conversion_evidence) { ptValue = pt.mul(face_per_pt); valueState = "redeemable_at_face"; }
    else { ptValue = null; valueState = "unresolved_missing_conversion_evidence"; }
  } else { ptValue = pt.mul(face_per_pt).mul(q(1).sub(discount)); valueState = "discounted_to_maturity"; }
  return { pt_units: pt.toString(), underlying_at_face: pt.mul(face_per_pt).toString(), maturity_discount: expired ? "0" : q(discount).toString(),
    pt_value: ptValue == null ? null : ptValue.toString(), value_state: valueState, debt: debt.toString(),
    net: ptValue == null ? null : ptValue.sub(debt).toString(), unresolved };
}

export const ADMISSION_REQUIREMENTS = Object.freeze([
  "Reviewed venue rulebook version per margin mode, with effective dates.",
  "Read-only account statements reconciled to balances; no trading permission.",
  "Custodian settlement terms and release SLA from a permitted document.",
  "PT conversion evidence (maturity redemption path) per market.",
  "Model review sign-off before any non-fixture use.",
]);
