// 36-month pilot economics (#793, pilot #712).
//
// An editable model: profiles of monthly usage per metered unit, dated unit
// prices, free allowances, a grant with a cap and an expiry, and a USD/CHF
// rate. Every figure is an exact decimal string. A unit without a dated price
// is a variable: its cost is unknown, the total becomes a lower bound and the
// unknown units are named. A meter whose usage a profile does not state is not
// the same as one stated as 0: it is named in `unstated_units` and also makes the
// total a lower bound. Nothing here reads a bill or calls a vendor.
//
//   monthly    gross = base fee + Σ max(0, usage − included) × price
//              credit = min(gross, grant remaining) while the grant is live
//              net = gross − credit
//   annual     Σ months of the year; three-year = Σ years; both reconcile
//              before (gross) and after (net) credits
//   unit costs marginal list-price cost of a defined unit of work (1,000
//              wallet scores, a protocol assessment, a monitored wallet-month,
//              a completed Pro report, 1,000 replayed blocks) from its usage vector
//   categories every meter belongs to exactly one of storage, replay, api,
//              report or ingest_shared; the plan's base fee is `platform`.
//              Categories sum to gross exactly, per month, year and total.
//   replay     a profile's optional `replay_usage` (flat per month from the
//              ramp start, no growth) is backfill and fork-replay work. A
//              meter is costed once on forward + replay usage, so allowances
//              are not counted twice; the replay share of that cost is
//              cost × replay / (forward + replay), rounded to 6 dp, and goes
//              to `replay` whatever the meter's own category.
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
 * Meter → cost category (#793 task 16). Mirrors the `cost_categories`
 * proposal in docs/decisions/source-activation-packet.json (#955). rpc_calls
 * stays in ingest_shared: its replay share is attributed through
 * `replay_usage`, not through the map.
 */
export const COST_CATEGORIES = Object.freeze({
  storage: Object.freeze(["d1_storage_gb", "r2_storage_gb", "r2_class_a"]),
  replay: Object.freeze(["batch_compute_s", "workflow_steps"]),
  api: Object.freeze(["worker_requests", "worker_cpu_ms", "kv_reads", "kv_writes", "d1_rows_read", "bandwidth_gb"]),
  report: Object.freeze(["browser_seconds", "r2_class_b", "ai_neurons"]),
  ingest_shared: Object.freeze(["do_requests", "do_duration_gb_s", "queue_operations", "d1_rows_written", "rpc_calls", "logs_events", "analytics_events"]),
});
/** Category names in display order; `platform` holds the plan's base fee. */
export const CATEGORY_NAMES = Object.freeze([...Object.keys(COST_CATEGORIES), "platform"]);
export function categoryOf(unit) {
  for (const [k, list] of Object.entries(COST_CATEGORIES)) if (list.includes(unit)) return k;
  return null;
}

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
  return { price: String(p.usd_per_million), per: "1000000", included, round_up_to: p.round_up_to ?? null };
}

/** Usage for one profile and month (1-based): base × (1 + growth)^(month − start), zero before the ramp starts. */
export function usageAt(profile, unit, month) {
  const u = profile.usage?.[unit];
  if (u == null) return "0";
  const start = profile.ramp_start_month ?? 1;
  if (month < start) return "0";
  let v = String(u);
  for (let i = start; i < month; i++) v = mul(v, add("1", profile.monthly_growth ?? "0"));
  return roundUnits(v, unit);
}
/** Replay usage for one month: flat from the ramp start, zero before it. */
export function replayUsageAt(profile, unit, month) {
  const u = profile.replay_usage?.[unit];
  if (u == null || month < (profile.ramp_start_month ?? 1)) return "0";
  return roundUnits(String(u), unit);
}
const emptyCategories = () => Object.fromEntries(CATEGORY_NAMES.map((k) => [k, { cost: "0", unknown: [], unstated: [] }]));
/** Meters the profile says nothing about. A stated "0" is a statement; a missing one is not. */
export const unstatedUnits = (profile) => METERED_UNITS.filter((u) => profile.usage?.[u] == null && profile.replay_usage?.[u] == null);
// Operations are whole units, truncated. GB and GB-months are billed by the fraction: 0.9 GB is not 0.
const roundUnits = (v, unit) => (v.includes(".") && !PER_UNIT_METERS.includes(unit) ? v.split(".")[0] : v);
/** The plan's monthly fee, or null when missing or undated. A stated 0 is a fee of 0. */
const baseFee = (prices) => (prices.plan?.base_fee_usd_per_month == null || !prices.plan.read_on ? null : String(prices.plan.base_fee_usd_per_month));
export const BASE_FEE = "plan_base_fee";

export function monthCost({ prices, profile, month }) {
  const unknown = [];
  const lines = {};
  const fee = baseFee(prices), base = fee ?? "0";
  let gross = base;
  const categories = emptyCategories();
  if (fee == null) { unknown.push(BASE_FEE); categories.platform.unknown.push(BASE_FEE); }
  categories.platform.cost = base;
  for (const unit of METERED_UNITS) {
    const forward = usageAt(profile, unit, month);
    const replay = replayUsageAt(profile, unit, month);
    // A negative figure is a mistake in the profile, not a saving.
    if (cmp(forward, "0") < 0 || cmp(replay, "0") < 0) throw new RangeError(`negative_usage:${unit}`);
    const usage = add(forward, replay);
    const cat = categoryOf(unit);
    if (cmp(usage, "0") === 0) { lines[unit] = { usage, replay_usage: replay, cost: "0", replay_cost: "0" }; continue; }
    const p = priceOf(prices, unit);
    if (!p) {
      unknown.push(unit);
      lines[unit] = { usage, replay_usage: replay, cost: null, replay_cost: null };
      if (cmp(forward, "0") > 0) categories[cat].unknown.push(unit);
      if (cmp(replay, "0") > 0 && !categories.replay.unknown.includes(unit)) categories.replay.unknown.push(unit);
      continue;
    }
    const billable = cmp(usage, p.included) > 0 ? sub(usage, p.included) : "0";
    // Public Durable Objects compute rates round each overage up to a full
    // billable unit after the included usage has been deducted.
    const step = p.round_up_to == null ? 1n : BigInt(p.round_up_to);
    const metered = step === 1n ? billable : String(((BigInt(billable) + step - 1n) / step) * step);
    const cost = div(mul(metered, p.price), p.per, 6);
    const replayCost = cmp(replay, "0") === 0 ? "0" : div(mul(cost, replay), usage, 6);
    lines[unit] = { usage, replay_usage: replay, cost, replay_cost: replayCost };
    gross = add(gross, cost);
    categories.replay.cost = add(categories.replay.cost, replayCost);
    categories[cat].cost = add(categories[cat].cost, sub(cost, replayCost));
  }
  const unstated = unstatedUnits(profile);
  for (const u of unstated) categories[categoryOf(u)].unstated.push(u);
  for (const c of Object.values(categories)) c.lower_bound = c.unknown.length > 0 || c.unstated.length > 0;
  for (const u of unstated) lines[u] = { usage: null, replay_usage: null, cost: null, replay_cost: null };
  return { month, gross, lines, categories, unknown, unstated, gross_is_lower_bound: unknown.length > 0 || unstated.length > 0 };
}

/** Sum category roll-ups (cost, unknown and unstated meters) over months or years. */
export function sumCategories(list) {
  const out = emptyCategories();
  for (const k of CATEGORY_NAMES) {
    out[k].cost = sum(list.map((c) => c[k].cost));
    out[k].unknown = [...new Set(list.flatMap((c) => c[k].unknown))].sort();
    out[k].unstated = [...new Set(list.flatMap((c) => c[k].unstated))].sort();
    out[k].lower_bound = out[k].unknown.length > 0 || out[k].unstated.length > 0;
  }
  return out;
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
    return { year: y + 1, gross: sum(ms.map((x) => x.gross)), credit: sum(ms.map((x) => x.credit)), net: sum(ms.map((x) => x.net)), categories: sumCategories(ms.map((x) => x.categories)) };
  });
  const total = { gross: sum(years.map((y) => y.gross)), credit: sum(years.map((y) => y.credit)), net: sum(years.map((y) => y.net)), categories: sumCategories(years.map((y) => y.categories)) };
  const unknown = [...new Set(months.flatMap((m) => m.unknown))].sort();
  const chf = fx && isDecimal(fx.usd_chf) && fx.read_on && fx.source
    ? { rate: fx.usd_chf, read_on: fx.read_on, net: mul(total.net, fx.usd_chf), gross: mul(total.gross, fx.usd_chf) }
    : { rate: null, reason: "no_dated_rate" };
  return {
    profile: profile.id, months, years, total, chf, unknown_units: unknown, unstated_units: unstatedUnits(profile), total_is_lower_bound: unknown.length > 0 || unstatedUnits(profile).length > 0,
    grant: grant ? { amount_usd: String(grant.amount_usd), expires_after_month: grant.expires_after_month, unused_at_expiry: grant.expires_after_month >= 1 ? months[Math.min(grant.expires_after_month, MONTHS) - 1].grant_remaining : String(grant.amount_usd) } : null,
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
  // Categories are gross before credits: they must sum to gross exactly.
  const catSum = (c) => sum(CATEGORY_NAMES.map((k) => c[k].cost));
  for (const m of p.months) if (m.categories && catSum(m.categories) !== m.gross) out.push(`categories_month_${m.month}`);
  for (const y of p.years) if (y.categories && catSum(y.categories) !== y.gross) out.push(`categories_year_${y.year}`);
  if (p.total.categories && catSum(p.total.categories) !== p.total.gross) out.push("categories_total");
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
