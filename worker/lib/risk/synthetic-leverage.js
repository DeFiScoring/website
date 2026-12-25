// worker/lib/risk/synthetic-leverage.js
// ----------------------------------------------------------------------------
// Risk R12 (#771): a research-only fixture adapter for delta-neutral
// synthetic exposure, a principal-token collateral loop and a
// custodian-held settlement claim. It reports gross exposure, net directional
// exposure, the transfer ceiling and the conditional liquidity shortfall. It
// makes no venue connection, places no trade and makes no default forecast.
// Contract: docs/data-contracts/risk-synthetic-leverage.md.
// ----------------------------------------------------------------------------

import { SCENARIO_DISCLAIMER } from "../scenarios.js";
import { Q } from "./liquidation-journal.js";

export const SYNTHETIC_LEVERAGE_VERSION = "synthetic-leverage/4";
const q = Q.of, ZERO = q(0);

/**
 * Transfer ceiling for one margin account under pinned effective rules.
 * Balances shared between spot and margin views enter once, keyed by balance id.
 * One id seen with two different amounts is refused (`conflicting_balance`):
 * keeping either would make the ceiling depend on input order (#771, S13).
 * Requirement = max(initial margin, retention floor × notional).
 */
export function transferCeiling({ balances, initial_margin, notional, retention_rate, rules_version, venue, margin_mode }) {
  const seen = new Map();
  for (const b of balances) {
    const amt = q(b.amount);
    if (!seen.has(b.id)) { seen.set(b.id, amt); continue; }
    if (seen.get(b.id).cmp(amt) !== 0) {
      const amounts = balances.filter((x) => x.id === b.id).map((x) => q(x.amount).toString());
      return { state: "conflicting_balance", venue, margin_mode, rules_version, balance_id: b.id, amounts: [...new Set(amounts)].sort(),
        equity: null, requirement: null, transfer_ceiling: null, counted_balances: null };
    }
  }
  const equity = [...seen.values()].reduce((a, x) => a.add(x), ZERO);
  const floor = q(notional).mul(retention_rate);
  const requirement = q(initial_margin).max(floor);
  const ceiling = equity.sub(requirement).max(0);
  return { state: "assessed", venue, margin_mode, rules_version, equity: equity.toString(), requirement: requirement.toString(), transfer_ceiling: ceiling.toString(), counted_balances: [...seen.keys()] };
}

export function billShortfall({ ceiling, bill }) {
  // No ceiling (a refused account) is no evidence of available funds: the whole bill is unmet.
  if (ceiling == null) return { at_least: q(bill).toString(), ceiling_unknown: true };
  return { at_least: q(bill).sub(ceiling).max(0).toString() };
}

/**
 * Buffer under a retention change at fixed price. No execution is inferred.
 * A contingent rebate stays out until its receipt is reconciled. A rebate with
 * an id counts once; one id with two different rows is refused.
 */
export function retentionBuffer({ notional, retention_rate, remaining_margin, rebates = [] }) {
  const rows = new Map(), anonymous = [];
  for (const r of rebates) {
    if (r.id == null) { anonymous.push(r); continue; }
    const p = rows.get(r.id);
    if (p && (q(p.amount).cmp(r.amount) !== 0 || !p.reconciled_receipt !== !r.reconciled_receipt)) {
      return { state: "conflicting_rebate", rebate_id: r.id, required: null, buffer: null, rebate_unavailable: null, execution_inferred: false };
    }
    if (!p) rows.set(r.id, r);
  }
  rebates = [...rows.values(), ...anonymous];
  const usable = rebates.filter((r) => r.reconciled_receipt).reduce((a, r) => a.add(r.amount), ZERO);
  const pending = rebates.filter((r) => !r.reconciled_receipt).reduce((a, r) => a.add(r.amount), ZERO);
  const need = q(notional).mul(retention_rate);
  return { required: need.toString(), buffer: q(remaining_margin).add(usable).sub(need).toString(), rebate_unavailable: pending.toString(), execution_inferred: false };
}

/**
 * Stress a long spot / short perpetual pair with adverse funding and a delayed custodian release.
 * The underlying is counted once (the long leg); the hedge leg contributes no second copy.
 * `long_qty` and `short_qty` default to `underlying_qty`; net directional exposure is
 * computed from them, never assumed to be zero (#771, S13).
 * Funding accrues on the short leg's notional. Funding owed comes out of margin; funding
 * owed beyond the margin is reported as `funding_uncovered`. Funding receivable is a
 * contingent credit, like a rebate: it is reported, never added to available margin.
 * A missing, negative or non-numeric input gives `state: "invalid_input"` and no figure.
 */
export function stressMatched({ underlying_qty, long_qty, short_qty, price, funding_rate_per_day, days, margin, custodian_claim, release_delay_days, settlement_due_days }) {
  const invalid = [];
  for (const [k, v] of Object.entries({ long_qty: long_qty ?? underlying_qty, short_qty: short_qty ?? underlying_qty, price, margin, custodian_claim })) {
    if (v == null || q(v).cmp(0) < 0) invalid.push(k);
  }
  if (funding_rate_per_day == null) invalid.push("funding_rate_per_day");
  // Days are compared as numbers; text would compare "10" before "9".
  for (const [k, v] of Object.entries({ days, release_delay_days, settlement_due_days })) if (!Number.isFinite(v) || v < 0) invalid.push(k);
  if (invalid.length) return { state: "invalid_input", fields: invalid, gross_exposure: null, net_directional: null, margin_after_funding: null, custodian: null, default_forecast: null, disclaimer: SCENARIO_DISCLAIMER };
  const longQ = q(long_qty ?? underlying_qty), shortQ = q(short_qty ?? underlying_qty);
  const longN = longQ.mul(price), shortN = shortQ.mul(price);
  const funding = shortN.mul(funding_rate_per_day).mul(days);
  const owed = funding.max(0), receivable = ZERO.sub(funding).max(0);
  const marginAfter = q(margin).sub(owed);
  const custodianAvailable = release_delay_days <= settlement_due_days ? q(custodian_claim) : ZERO;
  return {
    gross_exposure: longN.add(shortN).toString(), net_directional: longN.sub(shortN).toString(), underlying_counted_once: longN.toString(),
    funding_cost: funding.toString(), margin_after_funding: marginAfter.max(0).toString(),
    unavailable_margin: q(margin).min(owed).toString(), funding_uncovered: owed.sub(margin).max(0).toString(),
    funding_credit_unreconciled: receivable.toString(),
    custodian: { claim: q(custodian_claim).toString(), available_by_settlement: custodianAvailable.toString(), missed_settlement: release_delay_days > settlement_due_days,
      release_delay_days, settlement_due_days, days_late: Math.max(0, release_delay_days - settlement_due_days) },
    // The settlement assumptions the result depends on travel with it (#771).
    assumptions: { long_qty: String(long_qty ?? underlying_qty), short_qty: String(short_qty ?? underlying_qty), price: String(price), funding_rate_per_day: String(funding_rate_per_day), days, release_delay_days, settlement_due_days },
    default_forecast: null,
    disclaimer: SCENARIO_DISCLAIMER,
  };
}

/**
 * Trace a principal-token leverage loop: [{ from, to, kind: "collateral"|"borrow"|"buy", amount, discount? }].
 * PT value before expiry = face × (1 − discount). After expiry it is face, but
 * only with conversion evidence; without it the value is unresolved. A
 * repeated edge stops the recursion and reports the remaining amount as
 * unresolved. A node with more than one outgoing edge also stops it
 * (`branch_not_traced`): following only one branch would drop the other's
 * debt or units without saying so (#771, S13). A path still open at the
 * 1,000-edge work bound is unresolved; its omitted exposure is unknown.
 * With anything unresolved,
 * `net` is a figure for the traced part only and `complete` is false.
 */
export function tracePtLoop({ edges, face_per_pt = "1", discount, expired, conversion_evidence, start }) {
  const seen = new Set();
  let pt = ZERO, debt = ZERO, unresolved = null, node = start, steps = 0;
  const out = new Map(); for (const e of edges) { if (!out.has(e.from)) out.set(e.from, []); out.get(e.from).push(e); }
  while (out.has(node) && steps < 1000) {
    const outs = out.get(node);
    if (outs.length > 1) {
      unresolved = { at_node: node, reason: "branch_not_traced", edges: outs.map((x) => `${x.from}->${x.to}#${x.kind}`),
        amount: outs.reduce((a, x) => a.add(x.amount), ZERO).toString() };
      break;
    }
    const e = outs[0], k = `${e.from}->${e.to}#${e.kind}`;
    if (seen.has(k)) { unresolved = { at_edge: k, amount: q(e.amount).toString(), reason: "repeated_edge" }; break; }
    seen.add(k); steps++;
    if (e.kind === "buy") pt = pt.add(e.amount);
    if (e.kind === "borrow") debt = debt.add(e.amount);
    node = e.to;
  }
  if (unresolved === null && out.has(node) && steps === 1000) {
    // Do not infer completeness or quantify an unvisited suffix.
    unresolved = { at_node: node, reason: "step_limit", amount: null };
  }
  let ptValue, valueState;
  if (expired) {
    if (conversion_evidence) { ptValue = pt.mul(face_per_pt); valueState = "redeemable_at_face"; }
    else { ptValue = null; valueState = "unresolved_missing_conversion_evidence"; }
  } else { ptValue = pt.mul(face_per_pt).mul(q(1).sub(discount)); valueState = "discounted_to_maturity"; }
  return { pt_units: pt.toString(), underlying_at_face: pt.mul(face_per_pt).toString(), maturity_discount: expired ? "0" : q(discount).toString(),
    pt_value: ptValue == null ? null : ptValue.toString(), value_state: valueState, debt: debt.toString(),
    net: ptValue == null ? null : ptValue.sub(debt).toString(), unresolved, complete: unresolved === null };
}

export const ADMISSION_REQUIREMENTS = Object.freeze([
  "Reviewed venue rulebook version per margin mode, with effective dates.",
  "Read-only account statements reconciled to balances; no trading permission.",
  "Custodian settlement terms and release SLA from a permitted document.",
  "PT conversion evidence (maturity redemption path) per market.",
  "Model review sign-off before any non-fixture use.",
]);
