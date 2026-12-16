// 36-month pilot economics (#793, pilot #712).
//
// An editable model: profiles of monthly usage per metered unit, dated unit
// prices, free allowances, a grant with a cap and an expiry, and a USD/CHF
// rate. Every figure is an exact decimal string. A unit without a dated price
// is a variable: its cost is unknown, the total becomes a lower bound and the
// unknown units are named. Nothing here reads a bill or calls a vendor.
//
//   monthly    gross = base fee + Σ max(0, usage − included) × price
//              credit = min(gross, grant remaining) while the grant is live
//              net = gross − credit
//   annual     Σ months of the year; three-year = Σ years; both reconcile
//              before (gross) and after (net) credits
//   unit costs marginal list-price cost of a defined unit of work (1,000
//              wallet scores, a protocol assessment, a monitored wallet-month,
//              a completed Pro report) from its usage vector
import { add, cmp, div, isDecimal, mul, sub, sum } from "./decimal.js";

export const MONTHS = 36;
export const PROFILES = Object.freeze(["development", "initial", "medium", "high"]);
export const METERED_UNITS = Object.freeze([
  "worker_requests", "worker_cpu_ms", "do_requests", "do_duration_gb_s", "queue_operations", "workflow_steps",
  "d1_rows_read", "d1_rows_written", "d1_storage_gb", "kv_reads", "kv_writes", "r2_class_a", "r2_class_b", "r2_storage_gb",
  "batch_compute_s", "logs_events", "analytics_events", "bandwidth_gb", "ai_neurons", "browser_seconds", "rpc_calls",
]);

/**
 * Meters billed per whole unit (GB-month of storage, GB of transfer) rather
 * than per million operations. Their price is `usd_per_unit`; a
 * `usd_per_million` on one of them is ambiguous and leaves the meter unpriced.
 */
export const PER_UNIT_METERS = Object.freeze(["d1_storage_gb", "r2_storage_gb", "bandwidth_gb"]);

/**
 * Dated price of a meter, or null when undated or missing. `per` is the
 * divisor that turns usage × price into USD: "1000000" for operation meters
 * priced per million, "1" for per-unit meters.
 */
export function priceOf(prices, unit) {
  const p = prices.units?.[unit];
  if (!p || !p.read_on || !p.source_url) return null;
  const included = String(p.included_per_month ?? 0);
  if (PER_UNIT_METERS.includes(unit)) {
    if (p.usd_per_unit == null) return null;
    return { price: String(p.usd_per_unit), per: "1", included };
  }
  if (p.usd_per_million == null) return null;
  return { price: String(p.usd_per_million), per: "1000000", included };
}

/** Usage for one profile and month (1-based): base × (1 + growth)^(month − start), zero before the ramp starts. */
export function usageAt(profile, unit, month) {
  const u = profile.usage?.[unit];
  if (u == null) return "0";
  const start = profile.ramp_start_month ?? 1;
  if (month < start) return "0";
  let v = String(u);
  for (let i = start; i < month; i++) v = mul(v, add("1", profile.monthly_growth ?? "0"));
  return roundUnits(v);
}
const roundUnits = (v) => (v.includes(".") ? v.split(".")[0] : v);   // whole units, truncated

export function monthCost({ prices, profile, month }) {
  const unknown = [];
  const lines = {};
  let gross = String(prices.plan?.base_fee_usd_per_month ?? "0");
  for (const unit of METERED_UNITS) {
    const usage = usageAt(profile, unit, month);
    if (cmp(usage, "0") === 0) { lines[unit] = { usage, cost: "0" }; continue; }
    const p = priceOf(prices, unit);
    if (!p) { unknown.push(unit); lines[unit] = { usage, cost: null }; continue; }
    const billable = cmp(usage, p.included) > 0 ? sub(usage, p.included) : "0";
    const cost = div(mul(billable, p.price), p.per, 6);
    lines[unit] = { usage, cost };
    gross = add(gross, cost);
  }
  return { month, gross, lines, unknown, gross_is_lower_bound: unknown.length > 0 };
}

/** The full 36 months with credits, annual sums, three-year totals and the CHF view. */
export function projection({ prices, profile, grant = null, fx = null }) {
  if (!PROFILES.includes(profile.id)) throw new TypeError(`profile ${profile.id}`);
  let remaining = grant ? String(grant.amount_usd) : "0";
  const months = [];
  for (let m = 1; m <= MONTHS; m++) {
    const c = monthCost({ prices, profile, month: m });
    const live = grant && m <= grant.expires_after_month && cmp(remaining, "0") > 0;
    const credit = live ? (cmp(c.gross, remaining) <= 0 ? c.gross : remaining) : "0";
    remaining = sub(remaining, credit);
    months.push({ ...c, credit, net: sub(c.gross, credit), grant_remaining: remaining });
  }
  const years = [0, 1, 2].map((y) => {
    const ms = months.slice(y * 12, y * 12 + 12);
    return { year: y + 1, gross: sum(ms.map((x) => x.gross)), credit: sum(ms.map((x) => x.credit)), net: sum(ms.map((x) => x.net)) };
  });
  const total = { gross: sum(years.map((y) => y.gross)), credit: sum(years.map((y) => y.credit)), net: sum(years.map((y) => y.net)) };
  const unknown = [...new Set(months.flatMap((m) => m.unknown))].sort();
  const chf = fx && isDecimal(fx.usd_chf) && fx.read_on && fx.source
    ? { rate: fx.usd_chf, read_on: fx.read_on, net: mul(total.net, fx.usd_chf), gross: mul(total.gross, fx.usd_chf) }
    : { rate: null, reason: "no_dated_rate" };
  return {
    profile: profile.id, months, years, total, chf, unknown_units: unknown, total_is_lower_bound: unknown.length > 0,
    grant: grant ? { amount_usd: String(grant.amount_usd), expires_after_month: grant.expires_after_month, unused_at_expiry: grant ? months[Math.min(grant.expires_after_month, MONTHS) - 1].grant_remaining : null } : null,
  };
}

/** Problems in a projection's arithmetic (an empty list means it reconciles). */
export function reconcile(p) {
  const out = [];
  if (sum(p.months.map((m) => m.gross)) !== p.total.gross) out.push("months_gross");
  if (sum(p.months.map((m) => m.net)) !== p.total.net) out.push("months_net");
  if (sum(p.years.map((y) => y.gross)) !== p.total.gross) out.push("years_gross");
  if (sub(p.total.gross, p.total.credit) !== p.total.net) out.push("gross_minus_credit");
  for (const y of p.years) if (sub(y.gross, y.credit) !== y.net) out.push(`year_${y.year}`);
  for (const m of p.months) if (cmp(m.net, "0") < 0 || cmp(m.credit, m.gross) > 0) out.push(`month_${m.month}`);
  if (p.grant && cmp(p.total.credit, p.grant.amount_usd) > 0) out.push("credit_exceeds_grant");
  return out;
}

/** Marginal list-price cost of one unit of work; unknown when any of its meters is unpriced. */
export function unitCost(prices, vector) {
  const unknown = [];
  let cost = "0";
  for (const [unit, qty] of Object.entries(vector)) {
    const p = priceOf(prices, unit);
    if (!p) { unknown.push(unit); continue; }
    cost = add(cost, div(mul(String(qty), p.price), p.per, 9));
  }
  return unknown.length ? { status: "unknown", known_part: cost, unknown_units: unknown.sort() } : { status: "priced", usd: cost };
}

/**
 * Operation counts for the D1-projection vs partitioned-R2 comparison at a
 * given input size. Deterministic: counts, not timings (timings need the
 * isolated environment, #80/#203).
 */
export function storageWorkload({ rows, rowBytes, partitionRows, queryRows }) {
  const partitions = Math.ceil(rows / partitionRows);
  const touched = Math.ceil(queryRows / partitionRows) + (queryRows % partitionRows ? 1 : 0);
  return {
    d1_projection: { rows_read: queryRows, rows_written_per_refresh: rows },
    r2_partitioned: { objects_read: Math.min(partitions, touched), bytes_scanned: Math.min(partitions, touched) * partitionRows * rowBytes, class_b_ops: Math.min(partitions, touched) },
  };
}
