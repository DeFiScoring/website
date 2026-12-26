// worker/lib/risk/liquidation-journal.js
// ----------------------------------------------------------------------------
// Risk R3 (#762): a fixture-only, deterministic single-market liquidation
// journal. Contract: docs/data-contracts/risk-liquidation-journal.md.
//
// A threshold crossing is not an execution. This kernel keeps apart:
//   eligible   the position may be liquidated under the pinned rule version;
//   feasible   a sale of the seized collateral covers repayment and gas;
//   executed   the journal applied the event;
//   unsettled  eligible repayment that was not executed;
// and reports live debt, recognized deficit and verified coverage separately.
//
// Exact rational arithmetic (BigInt numerator/denominator): figures such as
// 4/45 collateral are not finite decimals, so nothing is rounded until it is
// displayed. No D1, KV, fetch, clock, execution path or price forecast. The
// toy pool adapter is not an admitted deployment.
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";

export const LIQUIDATION_JOURNAL_VERSION = "liquidation-journal/1";

/* ---------- exact rationals ---------- */

const gcd = (a, b) => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a; };
export class Q {
  constructor(n, d = 1n) {
    if (d === 0n) throw new RangeError("division by zero");
    if (d < 0n) { n = -n; d = -d; }
    const g = gcd(n, d) || 1n;
    this.n = n / g; this.d = d / g;
    Object.freeze(this);
  }
  static of(v) {
    if (v instanceof Q) return v;
    if (typeof v === "bigint") return new Q(v);
    if (typeof v === "number") { if (!Number.isInteger(v)) throw new TypeError("use a decimal string for fractions"); return new Q(BigInt(v)); }
    const s = String(v).trim();
    const frac = /^(-?\d+)\/(\d+)$/.exec(s);
    if (frac) return new Q(BigInt(frac[1]), BigInt(frac[2]));
    const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
    if (!m) throw new TypeError("not a decimal or fraction: " + s);
    const f = m[3] || "";
    return new Q(BigInt((m[1] || "") + m[2] + f), 10n ** BigInt(f.length));
  }
  add(o) { o = Q.of(o); return new Q(this.n * o.d + o.n * this.d, this.d * o.d); }
  sub(o) { o = Q.of(o); return new Q(this.n * o.d - o.n * this.d, this.d * o.d); }
  mul(o) { o = Q.of(o); return new Q(this.n * o.n, this.d * o.d); }
  div(o) { o = Q.of(o); return new Q(this.n * o.d, this.d * o.n); }
  cmp(o) { o = Q.of(o); const l = this.n * o.d, r = o.n * this.d; return l < r ? -1 : l > r ? 1 : 0; }
  isZero() { return this.n === 0n; }
  min(o) { return this.cmp(o) <= 0 ? this : Q.of(o); }
  max(o) { return this.cmp(o) >= 0 ? this : Q.of(o); }
  toString() { return this.d === 1n ? String(this.n) : `${this.n}/${this.d}`; }
  /** Decimal text at `scale` places, half away from zero; display only. */
  toFixed(scale = 6) {
    const neg = this.n < 0n, n = neg ? -this.n : this.n, p = 10n ** BigInt(scale);
    let q = (n * p) / this.d; const r = (n * p) % this.d;
    if (r * 2n >= this.d) q += 1n;
    const s = q.toString().padStart(scale + 1, "0");
    return (neg && q !== 0n ? "-" : "") + (scale ? s.slice(0, -scale) + "." + s.slice(-scale) : s);
  }
  toJSON() { return this.toString(); }
}
const q = Q.of;

/* ---------- inputs ---------- */

/**
 * rule: { version, close_factor, liquidation_threshold, bonus, treasury_share_of_bonus }
 * position: { collateral (units), debt (debt units), price (debt units per collateral unit) }
 * Every value a decimal string or "n/d". A rule without a version withholds
 * every rule-dependent figure (see report()).
 */
export function healthFactor(position, rule) {
  const debt = q(position.debt);
  if (debt.isZero()) return null;
  return q(position.collateral).mul(position.price).mul(rule.liquidation_threshold).div(debt);
}

/* ---------- the journal ---------- */

/**
 * A journal holds one market's position and the ids of events already applied,
 * so replaying the same event never debits twice.
 */
export function openJournal(position, rule) {
  checkTerms(position, rule);
  return { version: LIQUIDATION_JOURNAL_VERSION, rule: { ...rule }, position: norm(position), applied: [], entries: [], settlements: [] };
}
const within = (name, v, ok) => { if (!ok(q(v))) throw new RangeError(`${name} is out of range`); };
/** Terms no market can have are refused by name: a close factor above 1 would repay more than is owed. */
function checkTerms(position, rule) {
  for (const k of ["collateral", "debt", "price"]) within(k, position[k], (x) => x.cmp(0) >= 0);
  if (!rule?.version) return; // reported as rule_version_missing; none of its terms is used
  for (const k of ["close_factor", "liquidation_threshold"]) within(k, rule[k], (x) => x.cmp(0) > 0 && x.cmp(1) <= 0);
  within("bonus", rule.bonus, (x) => x.cmp(0) >= 0);
  within("treasury_share_of_bonus", rule.treasury_share_of_bonus, (x) => x.cmp(0) >= 0 && x.cmp(1) <= 0);
}
const norm = (p) => ({ collateral: q(p.collateral), debt: q(p.debt), price: q(p.price) });

/**
 * Seizure arithmetic for a repayment, without applying it.
 *   seized    = repay × (1 + bonus) / price
 *   bonus     = repay × bonus / price
 *   treasury  = bonus × treasury_share_of_bonus
 *   liquidator = seized − treasury
 */
export function seizure(position, rule, repay) {
  const r = q(repay), p = q(position.price);
  const seized = r.mul(q(1).add(rule.bonus)).div(p);
  const bonusUnits = r.mul(rule.bonus).div(p);
  const treasury = bonusUnits.mul(rule.treasury_share_of_bonus);
  return { repay: r, seized, bonus: bonusUnits, treasury, liquidator: seized.sub(treasury) };
}

/** Eligibility under the pinned rule: HF < 1 exactly, repay within close factor and debt, collateral sufficient. */
export function eligibility(position, rule, repay) {
  if (!rule?.version) return { eligible: null, reason: "rule_version_missing" };
  const hf = healthFactor(position, rule);
  if (hf == null) return { eligible: false, reason: "no_debt" };
  if (hf.cmp(1) >= 0) return { eligible: false, reason: "healthy", hf };
  const cap = q(position.debt).mul(rule.close_factor);
  if (q(repay).cmp(0) <= 0) return { eligible: false, reason: "repay_not_positive", hf };
  if (q(repay).cmp(cap) > 0) return { eligible: false, reason: "repay_exceeds_close_factor", hf, cap };
  if (q(position.price).isZero()) return { eligible: false, reason: "price_zero", hf }; // no amount of collateral covers a repayment
  const s = seizure(position, rule, repay);
  if (s.seized.cmp(position.collateral) > 0) return { eligible: false, reason: "insufficient_collateral", hf };
  return { eligible: true, hf, cap };
}

/**
 * Apply a liquidation event { id, repay } if eligible and not yet applied.
 * Returns { journal (new object), outcome: "executed" | "duplicate" | "ineligible", ... }.
 * An applied id with another amount is `conflicting_event`: one of the two is wrong, and nothing changes.
 * The input journal is never mutated.
 */
export function applyLiquidation(journal, event, { sale } = {}) {
  if (typeof event.id !== "string" || !event.id) throw new TypeError("every event needs its own id");
  if (journal.applied.includes(event.id)) {
    const prior = journal.entries.find((x) => x.event_id === event.id && x.account === "debt");
    const same = q(event.repay).add(prior.amount).isZero();
    return { journal, outcome: same ? "duplicate" : "conflicting_event", event_id: event.id };
  }
  const e = eligibility(journal.position, journal.rule, event.repay);
  if (!e.eligible) return { journal, outcome: "ineligible", reason: e.reason, event_id: event.id };
  if (sale && !sale.executed) return { journal, outcome: "not_executed", reason: sale.reason, event_id: event.id };
  const s = seizure(journal.position, journal.rule, event.repay);
  // An executed sale is journaled beside the seizure and must reconcile to it:
  // the collateral sold is what the liquidator received, the repayment is the
  // event's, and proceeds = repay + gas + liquidator profit, exactly (#762).
  let settlement = null;
  if (sale) {
    for (const k of ["proceeds", "gas", "swap_fee"]) within(`sale ${k}`, sale[k] ?? 0, (v) => v.cmp(0) >= 0);
    const amount = q(sale.amount), repay = q(sale.repay ?? event.repay), gas = q(sale.gas ?? "0");
    const profit = sale.proceeds.sub(repay).sub(gas);
    const mismatch = amount.cmp(s.liquidator) !== 0 ? "sale_amount_not_seized_amount" : repay.cmp(s.repay) !== 0 ? "sale_repay_not_event_repay" : null;
    if (mismatch) return { journal, outcome: "unreconciled", reason: mismatch, event_id: event.id };
    settlement = { event_id: event.id, collateral_sold: amount, proceeds: sale.proceeds, repay, gas, swap_fee: sale.swap_fee ?? q(0),
      liquidator_profit: profit, reconciles: repay.add(gas).add(profit).cmp(sale.proceeds) === 0 };
  }
  const position = {
    collateral: journal.position.collateral.sub(s.seized),
    debt: journal.position.debt.sub(s.repay),
    price: journal.position.price,
  };
  const entries = [
    { event_id: event.id, account: "debt", amount: s.repay.mul(-1), unit: "debt" },
    { event_id: event.id, account: "collateral:liquidator", amount: s.liquidator, unit: "collateral" },
    { event_id: event.id, account: "collateral:treasury", amount: s.treasury, unit: "collateral" },
    { event_id: event.id, account: "collateral:borrower", amount: s.seized.mul(-1), unit: "collateral" },
    ...(settlement ? [
      { event_id: event.id, account: "collateral:liquidator", amount: settlement.collateral_sold.mul(-1), unit: "collateral", memo: "sold" },
      { event_id: event.id, account: "proceeds:liquidator", amount: settlement.proceeds, unit: "debt" },
      { event_id: event.id, account: "proceeds:repayment", amount: settlement.repay.mul(-1), unit: "debt" },
      { event_id: event.id, account: "fees:gas", amount: settlement.gas.mul(-1), unit: "debt" },
      { event_id: event.id, account: "fees:swap", amount: settlement.swap_fee, unit: "collateral", memo: "retained by the venue" },
    ] : []),
  ];
  return {
    journal: { ...journal, position, applied: [...journal.applied, event.id], entries: [...journal.entries, ...entries],
      settlements: [...(journal.settlements ?? []), ...(settlement ? [settlement] : [])] },
    outcome: "executed", event_id: event.id, seizure: s, hf_before: e.hf, hf_after: healthFactor(position, journal.rule),
  };
}

/* ---------- toy venue (fixture only) ---------- */

/** Constant-product pool { x (collateral), y (debt units), fee } — not an admitted deployment. Reserves above zero, a fee below 1. */
export function swapExactIn(pool, amountIn) {
  const a = q(amountIn), fee = q(pool.fee ?? 0);
  within("pool reserve", pool.x, (v) => v.cmp(0) > 0); within("pool reserve", pool.y, (v) => v.cmp(0) > 0);
  within("pool fee", fee, (v) => v.cmp(0) >= 0 && v.cmp(1) < 0);
  within("amount", a, (v) => v.cmp(0) >= 0);
  const inAfterFee = a.mul(q(1).sub(fee));
  const out = q(pool.y).mul(inAfterFee).div(q(pool.x).add(inAfterFee));
  return { out, pool: { ...pool, x: q(pool.x).add(a), y: q(pool.y).sub(out), fee: pool.fee ?? "0" } };
}

/**
 * Positive-profit policy: a liquidator sells the collateral it receives and
 * participates only if proceeds − repay − gas > 0. A rejected sale leaves the
 * pool unchanged. Missing depth withholds the decision.
 */
export function evaluateSale({ pool, amount, repay, gas = "0", policy = "positive_profit" }) {
  if (!pool || pool.x == null || pool.y == null) return { executed: false, feasible: null, reason: "depth_missing", pool };
  within("gas", gas, (v) => v.cmp(0) >= 0); within("repay", repay, (v) => v.cmp(0) >= 0);
  const s = swapExactIn(pool, amount);
  const profit = s.out.sub(repay).sub(gas);
  const feasible = policy === "positive_profit" ? profit.cmp(0) > 0 : s.out.cmp(repay) >= 0;
  // The venue fee is stated in collateral units (amount × fee); gas in debt units.
  const terms = { amount: q(amount), repay: q(repay), gas: q(gas), swap_fee: q(amount).mul(pool.fee ?? 0) };
  return feasible
    ? { executed: true, feasible: true, proceeds: s.out, profit, pool: s.pool, ...terms }
    : { executed: false, feasible: false, reason: "unprofitable", proceeds: s.out, profit, pool, ...terms };
}

/* ---------- report ---------- */

/**
 * Independent figures for one market after a journal. Each figure is withheld
 * (null, with a reason) when what it depends on is missing.
 *   eligible_repay    the largest single repayment eligibility() accepts now: close factor × debt,
 *                     or less when the collateral cannot cover the seizure; 0 unless HF < 1
 *   executed_repay    sum of executed repayments in the journal
 *   unsettled_repay   requested repayments that are eligible now and were not executed, each id once. Requests that
 *                     together exceed the largest single repayment compete for one debt and one collateral, and an
 *                     earlier one can end the next one's eligibility: then only bounds are given (competing_requests)
 *   live_debt         debt still owed
 *   recognized_deficit max(0, live debt − collateral value): only a loss the journal can prove
 *   verified_coverage collateral value / live debt, from the journal's own price
 */
export function report(journal, { requested = [], depth_available = true } = {}) {
  const rv = journal.rule?.version;
  const withheld = (reason) => ({ value: null, withheld: reason });
  const pos = journal.position;
  const executed = journal.entries.filter((x) => x.account === "debt").reduce((a, x) => a.sub(x.amount), q(0));
  const hf = rv ? healthFactor(pos, journal.rule) : null;
  const collValue = pos.collateral.mul(pos.price);
  // The same test an event has to pass, so the report cannot call eligible what applyLiquidation() refuses.
  // One id asked for with two amounts is not known: it is listed, and in no total.
  const first = new Map(), conflicting = new Set();
  for (const r of requested) { if (!first.has(r.id)) first.set(r.id, r); else if (q(first.get(r.id).repay).cmp(r.repay) !== 0) conflicting.add(r.id); }
  const waiting = [...first.values()].filter((r) => !journal.applied.includes(r.id) && !conflicting.has(r.id));
  const open = !rv ? [] : waiting.filter((r) => eligibility(pos, journal.rule, r.repay).eligible).map((r) => q(r.repay));
  const asked = open.reduce((a, x) => a.add(x), q(0));
  const mostSeizable = rv ? collValue.div(q(1).add(journal.rule.bonus)) : q(0);
  const largest = rv && hf && hf.cmp(1) < 0 ? pos.debt.mul(journal.rule.close_factor).min(mostSeizable) : q(0);
  const unsettled = asked.cmp(largest) <= 0 ? { value: asked }
    : { ...withheld("competing_requests"), requested: asked, at_least: open.reduce((a, x) => a.max(x), q(0)), at_most: asked.min(pos.debt).min(mostSeizable) };
  return {
    version: LIQUIDATION_JOURNAL_VERSION,
    rule_version: rv ?? null,
    input_hash: inputHash(journal),
    eligible_repay: !rv ? withheld("rule_version_missing") : { value: largest },
    feasible: depth_available ? { value: true } : withheld("depth_missing"),
    executed_repay: { value: executed },
    unsettled_repay: !rv ? withheld("rule_version_missing") : { ...unsettled, ...(conflicting.size ? { conflicting_ids: [...conflicting].sort() } : {}) },
    live_debt: { value: pos.debt },
    recognized_deficit: { value: pos.debt.sub(collValue).max(0) },
    verified_coverage: pos.debt.isZero() ? withheld("no_debt") : { value: collValue.div(pos.debt) },
    health_factor: !rv ? withheld("rule_version_missing") : { value: hf },
    // Sale reconciliation (#762): proceeds, fees and profit, each from the journal.
    sale_proceeds: { value: (journal.settlements ?? []).reduce((a, x) => a.add(x.proceeds), q(0)) },
    fees_paid: { value: (journal.settlements ?? []).reduce((a, x) => a.add(x.gas), q(0)), unit: "debt" },
    swap_fees: { value: (journal.settlements ?? []).reduce((a, x) => a.add(x.swap_fee), q(0)), unit: "collateral" },
    liquidator_profit: { value: (journal.settlements ?? []).reduce((a, x) => a.add(x.liquidator_profit), q(0)) },
    settlements_reconcile: (journal.settlements ?? []).every((x) => x.reconciles),
  };
}

export function inputHash(journal) {
  const canon = JSON.stringify({ v: journal.version, rule: journal.rule, applied: journal.applied,
    position: { collateral: String(journal.position.collateral), debt: String(journal.position.debt), price: String(journal.position.price) } });
  return "sha256:" + Array.from(sha256(new TextEncoder().encode(canon)), (b) => b.toString(16).padStart(2, "0")).join("");
}
