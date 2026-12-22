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
// Contract: docs/data-contracts/risk-fx-treasury.md. Exact (Q).
// ----------------------------------------------------------------------------

import { Q } from "./liquidation-journal.js";
import { localInstant } from "./cash-allocator.js";

export const FX_TREASURY_VERSION = "fx-treasury/2";
const q = Q.of, ZERO = q(0);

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

/**
 * Earliest and latest credit instants for an instruction on a route.
 * route: { id, tz, cutoff: "15:00", credit_time: "17:00", min_bd, max_bd, calendar, guaranteed: bool }
 * An instruction after the local cutoff or on a non-business day starts on the next business day.
 */
export function settlementWindow(instruction_at, route) {
  if (!route || route.min_bd == null || route.max_bd == null) return { state: "unknown" };
  const loc = localDate(Date.parse(instruction_at), route.tz);
  let start = loc.date;
  if (!isBusinessDay(start, route.calendar) || loc.hhmm >= route.cutoff) start = nextBusinessDay(start, route.calendar);
  const plus = (n) => { let d = start; for (let i = 0; i < n; i++) d = nextBusinessDay(d, route.calendar); return d; };
  return {
    state: "bounded", start_day: start,
    earliest: localInstant(plus(route.min_bd), route.credit_time, route.tz),
    latest: localInstant(plus(route.max_bd), route.credit_time, route.tz),
    guaranteed: !!route.guaranteed,
  };
}

/* ---------- FX ---------- */

/**
 * rates: [{ pair: "EUR/USD", bid, ask, as_of, version, executable }]
 * Quote convention: price of 1 BASE in QUOTE. Selling BASE receives bid;
 * buying BASE pays ask. Only executable rates dated at or before `at` are used.
 */
export function convert(amount, from, to, rates, { at, fee_bps = "0", fee_fixed = "0" } = {}) {
  if (from === to) return { amount: q(amount).toString(), rate: "1", side: "none" };
  const usable = rates.filter((r) => r.executable && Date.parse(r.as_of) <= Date.parse(at)).sort((a, b) => Date.parse(b.as_of) - Date.parse(a.as_of));
  const direct = usable.find((r) => r.pair === `${from}/${to}`), inverse = usable.find((r) => r.pair === `${to}/${from}`);
  let gross, rate, side, version;
  if (direct) { gross = q(amount).mul(direct.bid); rate = direct.bid; side = "sell_base_at_bid"; version = direct.version; }
  else if (inverse) { gross = q(amount).div(inverse.ask); rate = inverse.ask; side = "buy_base_at_ask"; version = inverse.version; }
  else return { amount: null, state: "unvalued", reason: "no_fx_route", from, to };
  const fee = gross.mul(q(fee_bps).div(10000)).add(fee_fixed);
  return { amount: gross.sub(fee).toString(), gross: gross.toString(), fee: fee.toString(), rate: q(rate).toString(), side, rate_version: version };
}

/**
 * Cost, in `from`, of acquiring `amount` of `to`: buying `to` pays the ask of
 * `to`/`from`, or divides by the bid of `from`/`to`. The inverse of convert().
 */
export function costToAcquire(amount, to, from, rates, { at } = {}) {
  if (from === to) return { amount: q(amount).toString(), side: "none" };
  const usable = rates.filter((r) => r.executable && Date.parse(r.as_of) <= Date.parse(at)).sort((a, b) => Date.parse(b.as_of) - Date.parse(a.as_of));
  const buyBase = usable.find((r) => r.pair === `${to}/${from}`), sellBase = usable.find((r) => r.pair === `${from}/${to}`);
  if (buyBase) return { amount: q(amount).mul(buyBase.ask).toString(), side: "buy_base_at_ask", rate_version: buyBase.version };
  if (sellBase) return { amount: q(amount).div(sellBase.bid).toString(), side: "sell_base_at_bid", rate_version: sellBase.version };
  return { amount: null, state: "unvalued", reason: "no_fx_route" };
}

/* ---------- obligations view ---------- */

export const BUCKETS = Object.freeze(["settled", "guaranteed_by_deadline", "conditional", "restricted", "late", "unknown"]);

/**
 * legs: [{ id, ccy, amount, instruction_at, route, credited_at?, restricted?, fx?: { to, fee_bps } }]
 * obligation: { id, ccy, amount, due_local: { date, time, tz } }
 * Each leg is classified against the obligation's deadline; amounts are in the obligation's currency.
 */
export function obligationView(obligation, legs, rates, { at, rate_view = "original" }) {
  const deadline = localInstant(obligation.due_local.date, obligation.due_local.time, obligation.due_local.tz);
  const bucket = Object.fromEntries(BUCKETS.map((b) => [b, ZERO]));
  const rows = [];
  let unvalued = false;
  for (const l of legs) {
    const conv = convert(l.amount, l.ccy, obligation.ccy, rates, { at: rate_view === "original" ? at : "9999-12-31T00:00:00Z", fee_bps: l.fx?.fee_bps ?? "0" });
    if (conv.amount == null) { unvalued = true; rows.push({ leg: l.id, bucket: "unknown", reason: "no_fx_route" }); continue; }
    let b;
    if (l.restricted) b = "restricted";
    else if (l.credited_at) b = Date.parse(l.credited_at) <= Date.parse(deadline) ? "settled" : "late";
    else {
      const w = settlementWindow(l.instruction_at, l.route);
      if (w.state === "unknown") b = "unknown";
      else if (Date.parse(w.latest) <= Date.parse(deadline) && w.guaranteed) b = "guaranteed_by_deadline";
      else if (Date.parse(w.earliest) <= Date.parse(deadline)) b = "conditional";
      else b = "late";
    }
    bucket[b] = bucket[b].add(conv.amount);
    rows.push({ leg: l.id, bucket: b, amount: conv.amount, rate: conv.rate, side: conv.side, rate_version: conv.rate_version, fee: conv.fee });
  }
  const spendable = bucket.settled.add(bucket.guaranteed_by_deadline);
  const need = q(obligation.amount);
  return {
    version: FX_TREASURY_VERSION, obligation: obligation.id, ccy: obligation.ccy, due_utc: deadline, rate_view,
    valued: !unvalued, buckets: Object.fromEntries(Object.entries(bucket).map(([k, v]) => [k, v.toString()])),
    spendable_by_deadline: spendable.toString(),
    shortfall: unvalued ? null : need.sub(spendable).max(0).toString(),
    rows, valuation_basis: "executable bid/ask at the valuation time; conditional and late amounts are never spendable",
  };
}

/**
 * Several obligations sharing one balance: settled cash is consumed once,
 * earliest deadline first, in each obligation's currency.
 */
export function shareBalance(balance, obligations, rates, { at }) {
  let left = q(balance.amount);
  return [...obligations].sort((a, b) => Date.parse(localInstant(a.due_local.date, a.due_local.time, a.due_local.tz)) - Date.parse(localInstant(b.due_local.date, b.due_local.time, b.due_local.tz)))
    .map((o) => {
      const needInBal = costToAcquire(o.amount, o.ccy, balance.ccy, rates, { at });
      if (needInBal.amount == null) return { obligation: o.id, state: "unvalued" };
      const take = left.min(needInBal.amount); left = left.sub(take);
      return { obligation: o.id, used: take.toString(), short_in_balance_ccy: q(needInBal.amount).sub(take).toString() };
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
