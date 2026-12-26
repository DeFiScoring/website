// worker/lib/risk/fx-treasury.js
// ----------------------------------------------------------------------------
// Assurance X9 (#829): dated FX, payment calendars and unreliable settlement
// for treasury reviews. It extends the single-currency allocator
// (cash-allocator.js, kept unchanged as the baseline regression fixture)
// with:
//   - versioned currency pairs and dated executable bid/ask;
//   - fees and holiday calendars;
//   - local cutoffs in their time zones;
//   - route-specific settlement bounds and uncertain availability.
// Usable amounts follow the receipt (credit) time, not the instruction time.
// A missing FX route leaves an obligation unvalued.
//
// Version 3: no answer depends on input order. A repeated id with the same
// terms is one item, and with different terms it is unresolved. A credit dated
// after the valuation time is not settled cash. A rate, route or amount that
// cannot be used gives a reason, never a number.
// Version 4: a transfer that should have arrived by the valuation time, with no
// receipt on record, is unknown and not spendable. One not yet instructed at the
// valuation time is conditional, also on a guaranteed route. Obligations funded after one
// that cannot be valued name it.
// Contract: docs/data-contracts/risk-fx-treasury.md. Exact (Q).
// ----------------------------------------------------------------------------

import { Q } from "./liquidation-journal.js";
import { localInstant } from "./cash-allocator.js";
import { canonicalJson } from "../scenarios.js";

export const FX_TREASURY_VERSION = "fx-treasury/4";
const q = Q.of, ZERO = q(0), ONE = q(1);

/* ---------- calendars ---------- */

function localDate(ms, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short" })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour}:${p.minute}`, weekday: p.weekday };
}
const addDays = (d, n) => new Date(Date.parse(d + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const weekdayOf = (d) => new Date(d + "T12:00:00Z").getUTCDay();

export function isBusinessDay(date, calendar) {
  const wd = weekdayOf(date);
  return wd !== 0 && wd !== 6 && !(calendar?.holidays ?? []).includes(date);
}
export function nextBusinessDay(date, calendar, { inclusive = false } = {}) {
  let d = inclusive ? date : addDays(date, 1);
  while (!isBusinessDay(d, calendar)) d = addDays(d, 1);
  return d;
}

/** Why a route's terms cannot bound a settlement, or null when they can. */
function routeProblem(route) {
  if (!route || route.min_bd == null || route.max_bd == null) return "route_bounds_missing";
  if (![route.min_bd, route.max_bd].every((n) => Number.isInteger(n) && n >= 0) || route.min_bd > route.max_bd) return "route_bounds_invalid";
  if (![route.cutoff, route.credit_time].every((x) => /^([01]\d|2[0-3]):[0-5]\d$/.test(x ?? "")) || !route.tz) return "route_times_invalid";
  return null;
}

/**
 * Earliest and latest credit instants for an instruction on a route.
 * route: { id, tz, cutoff: "15:00", credit_time: "17:00", min_bd, max_bd, calendar, guaranteed: bool }
 * calendar: { holidays: [dates], covers?: { from, to } }
 * An instruction at or after the local cutoff, or on a non-business day, starts
 * on the next business day. Without a holiday calendar, or past the dates it
 * covers, the holidays are not known, so the window is `unknown`.
 */
export function settlementWindow(instruction_at, route) {
  const problem = routeProblem(route);
  if (problem) return { state: "unknown", reason: problem };
  if (!Number.isFinite(Date.parse(instruction_at))) return { state: "unknown", reason: "instruction_time_invalid" };
  if (!Array.isArray(route.calendar?.holidays)) return { state: "unknown", reason: "holiday_calendar_missing" };
  const loc = localDate(Date.parse(instruction_at), route.tz);
  let start = loc.date;
  if (!isBusinessDay(start, route.calendar) || loc.hhmm >= route.cutoff) start = nextBusinessDay(start, route.calendar);
  const plus = (n) => { let d = start; for (let i = 0; i < n; i++) d = nextBusinessDay(d, route.calendar); return d; };
  const first = plus(route.min_bd), last = plus(route.max_bd), covers = route.calendar.covers;
  if (covers && (loc.date < covers.from || last > covers.to)) return { state: "unknown", reason: "outside_holiday_calendar" };
  return {
    state: "bounded", start_day: start,
    earliest: localInstant(first, route.credit_time, route.tz),
    latest: localInstant(last, route.credit_time, route.tz),
    guaranteed: route.guaranteed === true,
  };
}

/* ---------- FX ---------- */

const decimal = (v) => { try { return q(v); } catch { return null; } };
const unvalued = (reason, extra = {}) => ({ amount: null, state: "unvalued", reason, ...extra });

/**
 * The one rate a conversion may use, or the reason there is none.
 * Only executable rates dated at or before `at` count. The newest date wins,
 * whichever way round the pair is quoted; on the same date the from/to quote is
 * preferred. Two different quotes of one pair on one date are a conflict. An
 * unusable newest quote (not positive, or bid above ask) is reported, and an
 * older one is not used in its place.
 */
function selectRate(from, to, rates, { at, max_age_ms = null }) {
  const cutoff = at == null ? Infinity : Date.parse(at);
  if (Number.isNaN(cutoff)) return { reason: "valuation_time_invalid" };
  const pairs = [`${from}/${to}`, `${to}/${from}`];
  const usable = (rates ?? []).filter((r) => r.executable === true && pairs.includes(r.pair) && Date.parse(r.as_of) <= cutoff);
  if (!usable.length) return { reason: "no_fx_route" };
  const newest = Math.max(...usable.map((r) => Date.parse(r.as_of)));
  const latest = usable.filter((r) => Date.parse(r.as_of) === newest);
  const pair = pairs.find((p) => latest.some((r) => r.pair === p));
  const quotes = latest.filter((r) => r.pair === pair).map((r) => ({ r, bid: decimal(r.bid), ask: decimal(r.ask) }));
  if (quotes.some(({ bid, ask }) => !bid || !ask || bid.cmp(0) <= 0 || ask.cmp(bid) < 0)) return { reason: "invalid_rate" };
  if (quotes.some((x) => x.bid.cmp(quotes[0].bid) || x.ask.cmp(quotes[0].ask) || x.r.version !== quotes[0].r.version)) return { reason: "conflicting_rates" };
  if (max_age_ms != null && cutoff - newest > max_age_ms) return { reason: "stale_rate" };
  return { direct: pair === pairs[0], bid: quotes[0].bid, ask: quotes[0].ask, version: quotes[0].r.version, as_of: quotes[0].r.as_of };
}

/** Fee terms as exact numbers, or null when they are negative or unreadable. */
function feeTerms(fee_bps, fee_fixed) {
  const bps = decimal(fee_bps), fixed = decimal(fee_fixed);
  return bps && fixed && bps.cmp(0) >= 0 && fixed.cmp(0) >= 0 ? { rate: bps.div(10000), fixed } : null;
}

/**
 * rates: [{ pair: "EUR/USD", bid, ask, as_of, version, executable }]
 * Quote convention: price of 1 BASE in QUOTE. Selling BASE receives bid;
 * buying BASE pays ask. `at` is the cutoff (null: every supplied rate).
 * `max_age_ms` refuses an older rate; no limit is assumed when it is not given.
 * Fees are taken from the proceeds, in `to`. Fees at or above the proceeds
 * leave nothing to receive, so the result is unvalued, never negative.
 */
export function convert(amount, from, to, rates, { at, fee_bps = "0", fee_fixed = "0", max_age_ms = null } = {}) {
  const a = decimal(amount);
  if (!a || a.cmp(0) < 0) return unvalued("invalid_amount", { from, to });
  if (from === to) return { amount: a.toString(), rate: "1", side: "none" };
  const fees = feeTerms(fee_bps, fee_fixed);
  if (!fees) return unvalued("invalid_fee", { from, to });
  const r = selectRate(from, to, rates, { at, max_age_ms });
  if (r.reason) return unvalued(r.reason, { from, to });
  const gross = r.direct ? a.mul(r.bid) : a.div(r.ask);
  const fee = gross.mul(fees.rate).add(fees.fixed);
  if (fee.cmp(0) > 0 && fee.cmp(gross) >= 0) return unvalued("fee_exceeds_proceeds", { from, to });
  return { amount: gross.sub(fee).toString(), gross: gross.toString(), fee: fee.toString(), rate: (r.direct ? r.bid : r.ask).toString(),
    side: r.direct ? "sell_base_at_bid" : "buy_base_at_ask", rate_version: r.version, rate_as_of: r.as_of };
}

/**
 * Cost, in `from`, of receiving `amount` of `to` after fees. The exact inverse
 * of convert(): converting the cost with the same rates and fees returns
 * `amount`.
 */
export function costToAcquire(amount, to, from, rates, { at, fee_bps = "0", fee_fixed = "0", max_age_ms = null } = {}) {
  const net = decimal(amount);
  if (!net || net.cmp(0) < 0) return unvalued("invalid_amount");
  if (from === to) return { amount: net.toString(), side: "none" };
  const fees = feeTerms(fee_bps, fee_fixed);
  if (!fees || fees.rate.cmp(1) >= 0) return unvalued("invalid_fee");
  const r = selectRate(from, to, rates, { at, max_age_ms });
  if (r.reason) return unvalued(r.reason);
  const gross = net.isZero() ? net : net.add(fees.fixed).div(ONE.sub(fees.rate));
  return { amount: (r.direct ? gross.div(r.bid) : gross.mul(r.ask)).toString(), side: r.direct ? "sell_base_at_bid" : "buy_base_at_ask",
    rate_version: r.version, rate_as_of: r.as_of };
}

/* ---------- obligations view ---------- */

export const BUCKETS = Object.freeze(["settled", "guaranteed_by_deadline", "conditional", "restricted", "late", "unknown"]);

/**
 * One entry per id, in id order. A repeat with the same terms is the same item.
 * A repeat with different terms is marked `conflict`, so no listing is chosen.
 */
function uniqueById(items) {
  const byId = new Map();
  for (const x of items) {
    const terms = canonicalJson(x), prior = byId.get(x.id);
    if (!prior) byId.set(x.id, { item: x, terms, conflict: false, listed: [x] });
    else { prior.listed.push(x); if (prior.terms !== terms) prior.conflict = true; }
  }
  return [...byId.keys()].sort().map((id) => byId.get(id));
}

/** Which bucket a leg belongs in, and why when that is not self-evident. */
function classify(leg, deadline, knownBy, asOf) {
  if (leg.restricted) return { bucket: "restricted" };
  if (leg.credited_at != null) {
    const credited = Date.parse(leg.credited_at);
    if (!Number.isFinite(credited)) return { bucket: "unknown", reason: "credit_time_invalid" };
    if (credited > deadline) return { bucket: "late" };
    if (credited <= knownBy) return { bucket: "settled" };
    // Dated after the valuation time: expected, not received.
    if (!leg.route) return { bucket: "conditional", reason: "credit_after_valuation_time" };
  }
  const w = settlementWindow(leg.instruction_at, leg.route);
  if (w.state === "unknown") return { bucket: "unknown", reason: w.reason };
  if (Date.parse(w.earliest) > deadline) return { bucket: "late" };
  // Its latest credit time has passed and no receipt is on record: the bound
  // was missed or the record is behind, and neither is money to spend.
  if (Date.parse(w.latest) <= asOf) return { bucket: "unknown", reason: "receipt_overdue" };
  // A route's guarantee covers an instruction it has received, not a planned one.
  if (Date.parse(leg.instruction_at) > asOf) return { bucket: "conditional", reason: "not_yet_instructed" };
  return { bucket: Date.parse(w.latest) <= deadline && w.guaranteed ? "guaranteed_by_deadline" : "conditional" };
}

/**
 * legs: [{ id, ccy, amount, instruction_at, route, credited_at?, restricted?, fx?: { fee_bps, fee_fixed } }]
 * obligation: { id, ccy, amount, due_local: { date, time, tz } }
 * Each leg is classified against the obligation's deadline; amounts are in the obligation's currency.
 * `original` uses only rates and credits dated at or before `at`. `restated`
 * uses those dated at or before `restated_at`, or every supplied one without it.
 */
export function obligationView(obligation, legs, rates, { at, rate_view = "original", restated_at = null, max_rate_age_ms = null }) {
  if (!["original", "restated"].includes(rate_view)) throw new TypeError("rate_view must be original or restated");
  if (!Number.isFinite(Date.parse(at))) throw new TypeError("a valuation time is required");
  const need = decimal(obligation.amount);
  if (!need || need.cmp(0) < 0) throw new TypeError("an obligation needs an amount of zero or more");
  const deadline = localInstant(obligation.due_local.date, obligation.due_local.time, obligation.due_local.tz);
  const cutoff = rate_view === "original" ? at : restated_at;
  const knownBy = cutoff == null ? Infinity : Date.parse(cutoff);
  if (Number.isNaN(knownBy)) throw new TypeError("restated_at is not a time");
  const bucket = Object.fromEntries(BUCKETS.map((b) => [b, ZERO]));
  const rows = [];
  let unvaluedLeg = false;
  for (const { item: l, conflict } of uniqueById(legs)) {
    const conv = conflict ? unvalued("conflicting_leg")
      : convert(l.amount, l.ccy, obligation.ccy, rates, { at: cutoff, fee_bps: l.fx?.fee_bps ?? "0", fee_fixed: l.fx?.fee_fixed ?? "0", max_age_ms: max_rate_age_ms });
    if (conv.amount == null) { unvaluedLeg = true; rows.push({ leg: l.id, bucket: "unknown", reason: conv.reason }); continue; }
    const { bucket: b, reason } = classify(l, Date.parse(deadline), knownBy, Number.isFinite(knownBy) ? knownBy : Date.parse(at));
    bucket[b] = bucket[b].add(conv.amount);
    rows.push({ leg: l.id, bucket: b, ...(reason ? { reason } : {}), amount: conv.amount, rate: conv.rate, side: conv.side,
      rate_version: conv.rate_version, rate_as_of: conv.rate_as_of, fee: conv.fee });
  }
  const spendable = bucket.settled.add(bucket.guaranteed_by_deadline);
  return {
    version: FX_TREASURY_VERSION, obligation: obligation.id, ccy: obligation.ccy, due_utc: deadline, rate_view, known_by: cutoff,
    valued: !unvaluedLeg, buckets: Object.fromEntries(Object.entries(bucket).map(([k, v]) => [k, v.toString()])),
    spendable_by_deadline: spendable.toString(),
    shortfall: unvaluedLeg ? null : need.sub(spendable).max(0).toString(),
    rows, valuation_basis: "executable bid/ask at the valuation time; conditional and late amounts are never spendable",
  };
}

/**
 * Several obligations sharing one balance: settled cash is consumed once,
 * earliest deadline first (then by id), in each obligation's currency.
 * An obligation may carry fx: { fee_bps, fee_fixed }, charged on its conversion.
 * One that cannot be valued takes nothing, but its claim on the balance is not
 * zero: each later row names it in `after_unvalued`, so `used` there is the most
 * that could be funded and the shortfall the least. One listed with different
 * terms counts from the earliest of its dates.
 */
export function shareBalance(balance, obligations, rates, { at, max_rate_age_ms = null }) {
  let left = q(balance.amount);
  if (left.cmp(0) < 0) throw new TypeError("a balance cannot be negative");
  const due = (o) => Date.parse(localInstant(o.due_local.date, o.due_local.time, o.due_local.tz));
  const from = (x) => Math.min(...x.listed.map(due)), open = [];
  return uniqueById(obligations).sort((a, b) => from(a) - from(b)) // stable: ties stay in id order
    .map(({ item: o, conflict }) => {
      const needInBal = conflict ? unvalued("conflicting_obligation")
        : costToAcquire(o.amount, o.ccy, balance.ccy, rates, { at, fee_bps: o.fx?.fee_bps ?? "0", fee_fixed: o.fx?.fee_fixed ?? "0", max_age_ms: max_rate_age_ms });
      const after = open.length ? { after_unvalued: [...open] } : {};
      if (needInBal.amount == null) { open.push(o.id); return { obligation: o.id, state: "unvalued", reason: needInBal.reason, ...after }; }
      const take = left.min(needInBal.amount); left = left.sub(take);
      return { obligation: o.id, used: take.toString(), short_in_balance_ccy: q(needInBal.amount).sub(take).toString(), ...after };
    });
}

/** Annex rows by currency and due date, and reconciliation against the calendar view. */
export function annexRows(views) {
  return views.map((v) => ({ ccy: v.ccy, due_utc: v.due_utc, obligation: v.obligation, ...v.buckets, shortfall: v.shortfall, rate_view: v.rate_view }));
}
export function reconcile(calendarViews, annex) {
  const key = (x) => `${x.ccy}|${x.due_utc}|${x.obligation}`;
  const mismatches = new Set();
  const index = (rows) => {
    const map = new Map();
    for (const row of rows) {
      const k = key(row);
      if (map.has(k)) mismatches.add(k);
      map.set(k, row);
    }
    return map;
  };
  const views = index(calendarViews);
  const rows = index(annex);
  for (const [k, v] of views) {
    const r = rows.get(k);
    if (!r || BUCKETS.some((b) => r[b] !== v.buckets[b]) ||
        r.shortfall !== v.shortfall || r.rate_view !== v.rate_view) mismatches.add(k);
  }
  for (const k of rows.keys()) if (!views.has(k)) mismatches.add(k);
  return { ok: mismatches.size === 0, mismatches: [...mismatches].sort() };
}
