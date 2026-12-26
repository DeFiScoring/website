// worker/lib/risk/cash-allocator.js
// ----------------------------------------------------------------------------
// Risk R7 (#766): a read-only allocator for restricted cash and shared
// liquidity across dated treasury obligations in one currency. It allocates
// each unit once.
//
// The allocation is lexicographic by versioned priority. The first bill gets
// as much coverage as is feasible, then the next bill given that, and so on.
// The allocator computes this with an incremental max-flow over exact
// rationals. Flows into the sink never decrease, so earlier coverage is kept,
// and source capacities prevent double spending.
//
// Contract: docs/data-contracts/risk-cash-allocator.md.
// ----------------------------------------------------------------------------

import { Q } from "./liquidation-journal.js";

export const CASH_ALLOCATOR_VERSION = "cash-allocator/3";
const t = (s) => Date.parse(s);
const ZERO = Q.of(0);

/**
 * The UTC instant of a wall-clock time in an IANA zone, e.g.
 * localInstant("2026-03-08", "17:00", "America/New_York"). DST-safe.
 */
export function localInstant(date, hhmm, timeZone) {
  const guess = Date.parse(`${date}T${hhmm}:00Z`);
  const off = (ms) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
      .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms;
  };
  let ms = guess - off(guess);
  ms = guess - off(ms);
  return new Date(ms).toISOString();
}

/**
 * When a source counts as settled bank cash. A receipt counts from
 * `bank_credit_at`. A provider's "complete" is not bank credit; with no bank
 * credit time the receipt is never settled.
 */
function settledFrom(s) {
  if (s.kind === "cash") return s.available_at ?? "1970-01-01T00:00:00Z";
  if (s.kind === "receipt") return s.bank_credit_at ?? null;
  return s.available_at ?? null;
}

/**
 * Settled bank cash at an instant (no allocation): cash plus bank-credited
 * receipts net of fees. The least that is certainly there: a source counts
 * once, one id listed with different terms or an unreadable source counts as
 * nothing, a range counts at its low end, and a fee never takes from another
 * source's money.
 */
export function settledCashAt(sources, at, { scenarios = [] } = {}) {
  const listed = new Map();
  for (const s of sources) listed.set(s.id, (listed.get(s.id) ?? []).concat([s]));
  let total = ZERO;
  for (const [s, ...rest] of listed.values()) {
    if (rest.some((x) => canonical(x) !== canonical(s)) || sourceProblem(s, s.currency)) continue;
    if (s.kind !== "cash" && s.kind !== "receipt") continue;
    if (s.scenario && !scenarios.includes(s.scenario)) continue;
    const from = settledFrom(s), low = s.amount == null ? ZERO : Q.of(typeof s.amount === "object" && !(s.amount instanceof Q) ? s.amount.low : s.amount);
    if (from && t(from) <= t(at)) total = total.add(low.sub(s.fee ?? "0").max(ZERO));
  }
  return total.toString();
}

/**
 * Resolve the sources into capacities. `bound` is "low", "high", or a function
 * from a source id to "low", "high" or an exact amount.
 * - Conditional sources count only when their scenario is active.
 * - Claims that secure a facility are not spendable themselves; they set the
 *   facility's borrowing base (claims due by the bill's cutoff) and repay it.
 *   A claim pledged to more than one facility backs none of them: which lender
 *   may rely on it is not known here, and counting it for each invents money.
 * - Unknown amounts ({ low, high } or null) are taken at the bound.
 */
const canonical = (v) => (v && typeof v === "object"
  ? Array.isArray(v) ? `[${v.map(canonical).join(",")}]` : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`
  : JSON.stringify(v) ?? "null");

function capacities(input, bound, scenarios) {
  const out = [], excluded = [];
  // Every facility a claim is pledged to. A repeat inside one list is one pledge.
  const pledges = new Map();
  for (const s of input.sources) if (s.kind === "facility") for (const c of s.secured_by ?? []) pledges.set(c, (pledges.get(c) ?? new Set()).add(s.id));
  // An unknown amount is nothing at the low bound. At the high bound it could
  // cover every bill, so it is taken as all of them together.
  const everyBill = input.bills.reduce((a, b) => a.add(b.amount), ZERO);
  const at = typeof bound === "function" ? bound : () => bound;
  const amountAt = (a, id) => {
    if (a != null && (typeof a !== "object" || a instanceof Q)) return Q.of(a);
    const b = at(id);
    return b instanceof Q ? b : a == null ? (b === "low" ? ZERO : null) : Q.of(a[b]);
  };
  const usable = (s) => { const a = amountAt(s.amount, s.id); return a == null ? everyBill : a.sub(s.fee ?? "0").max(ZERO); };
  const seen = new Set();
  // One id listed with different terms is refused outright: keeping either
  // listing would make the answer depend on input order (#766).
  const listings = new Map();
  for (const s of input.sources) { const k = canonical(s); listings.set(s.id, (listings.get(s.id) ?? new Set()).add(k)); }
  // Why a pledged claim cannot back its facility, or null when it can. The same
  // checks as for money spent directly: a pledge does not make it better.
  const pledgeProblem = (c) => (listings.get(c.id).size > 1 ? "conflicting_source_id"
    : pledges.get(c.id).size > 1 ? "pledged_to_several_facilities"
    : c.scenario && !scenarios.includes(c.scenario) ? "scenario_inactive"
    : c.kind === "claim" && !c.reviewed ? "unreviewed_claim" : null);
  for (const s of input.sources) {
    // One canonical id is one source: a repeat listing is never counted again (#766).
    if (listings.get(s.id).size > 1) { if (!seen.has(s.id)) excluded.push({ id: s.id, reason: "conflicting_source_id" }); seen.add(s.id); continue; }
    if (seen.has(s.id)) { excluded.push({ id: s.id, reason: "duplicate_source_id" }); continue; }
    seen.add(s.id);
    if (pledges.has(s.id)) { excluded.push({ id: s.id, reason: pledgeProblem(s) ?? "pledged_to_facility" }); continue; }
    if (s.scenario && !scenarios.includes(s.scenario)) { excluded.push({ id: s.id, reason: "scenario_inactive" }); continue; }
    if (s.kind === "claim" && !s.reviewed) { excluded.push({ id: s.id, reason: "unreviewed_claim" }); continue; }
    if (s.kind === "facility") {
      const backing = [...new Set(s.secured_by ?? [])].map((id) => input.sources.find((x) => x.id === id))
        .filter((c) => c && c.available_at && pledgeProblem(c) === null)
        .map((c) => ({ id: c.id, cap: usable(c), from: c.available_at }));
      const base = backing.reduce((a, c) => a.add(c.cap), ZERO), limit = amountAt(s.limit, s.id);
      const cap = (limit == null ? base : limit.min(base)).max(ZERO);
      out.push({ id: s.id, kind: s.kind, cap, from: s.available_at ?? "1970-01-01T00:00:00Z", uses: s.uses ?? null, backing, resource_id: s.resource_id ?? null });
      continue;
    }
    const from = settledFrom(s);
    if (!from) { excluded.push({ id: s.id, reason: "no_bank_credit" }); continue; }
    out.push({ id: s.id, kind: s.kind, cap: usable(s), from, uses: s.uses ?? null, fee: s.fee ?? null, resource_id: s.resource_id ?? null });
  }
  return { caps: out, excluded };
}

/** Edmonds–Karp on a dense residual matrix of Q. Small instances only. */
function augment(cap, flow, s, tt) {
  const n = cap.length;
  for (;;) {
    const prev = new Array(n).fill(-1); prev[s] = s;
    const queue = [s];
    while (queue.length && prev[tt] === -1) {
      const u = queue.shift();
      for (let v = 0; v < n; v++) if (prev[v] === -1 && cap[u][v].sub(flow[u][v]).cmp(0) > 0) { prev[v] = u; queue.push(v); }
    }
    if (prev[tt] === -1) return;
    let b = null;
    for (let v = tt; v !== s; v = prev[v]) { const r = cap[prev[v]][v].sub(flow[prev[v]][v]); b = b == null ? r : b.min(r); }
    for (let v = tt; v !== s; v = prev[v]) { flow[prev[v]][v] = flow[prev[v]][v].add(b); flow[v][prev[v]] = flow[v][prev[v]].sub(b); }
  }
}

function eligible(src, bill) {
  if (t(src.from) > t(bill.cutoff_at ?? bill.due_at)) return false;
  if (src.uses && !src.uses.includes(bill.category)) return false;
  return true;
}

/** The key a bound function gets for a shared resource's own limit; no source id has it. */
const limitOf = (g) => `\u0000${g}`;
/** A resource's declared limit at the bound, or null when none is declared. */
const capAt = (input, g, b) => {
  const c = input.resources?.[g]?.cap;
  return c == null ? null : Q.of(typeof c === "object" && !(c instanceof Q) ? c[b] : c);
};

function allocateBound(input, bound, scenarios, priority) {
  const bills = orderBills(input.bills, priority);
  const excludedBills = bills.filter((b) => b.beneficiary_eligible === false).map((b) => ({ id: b.id, reason: "recipient_ineligible" }));
  const live = bills.filter((b) => b.beneficiary_eligible !== false);
  const { caps, excluded } = capacities(input, bound, scenarios);
  // A facility pays through the claims behind it: limit -> claim -> bill. A claim
  // reaches only bills whose cutoff it falls due by, so bills that share an
  // early cutoff share the claims due by then.
  const backing = caps.flatMap((c, i) => (c.backing ?? []).map((x) => ({ ...x, i })));
  // Sources drawing on one shared resource (a withdrawal queue, a credit line
  // reached by several routes) pass through one node whose capacity is the
  // declared resource cap, or else the largest member's cap: shared liquidity
  // is allocated once, never once per route (#766).
  const groups = [...new Set(caps.map((c) => c.resource_id).filter(Boolean))].sort();
  const S = 0, T = 1, so = 2, bo = 2 + caps.length, ro = bo + live.length, ko = ro + groups.length, n = ko + backing.length;
  const cap = Array.from({ length: n }, () => new Array(n).fill(ZERO));
  const flow = Array.from({ length: n }, () => new Array(n).fill(ZERO));
  groups.forEach((g, k) => {
    const members = caps.filter((c) => c.resource_id === g);
    const declared = capAt(input, g, typeof bound === "function" ? bound(limitOf(g)) : bound);
    cap[S][ro + k] = declared ?? members.reduce((a, c) => a.max(c.cap), ZERO);
  });
  caps.forEach((c, i) => { if (c.resource_id) cap[ro + groups.indexOf(c.resource_id)][so + i] = c.cap; else cap[S][so + i] = c.cap; });
  live.forEach((b, j) => caps.forEach((c, i) => { if (!c.backing && eligible(c, b)) cap[so + i][bo + j] = c.cap; }));
  backing.forEach((x, k) => {
    cap[so + x.i][ko + k] = x.cap;
    live.forEach((b, j) => { if (eligible(caps[x.i], b) && t(x.from) <= t(b.cutoff_at ?? b.due_at)) cap[ko + k][bo + j] = x.cap; });
  });
  const paid = (i, j) => backing.reduce((a, x, k) => (x.i === i ? a.add(flow[ko + k][bo + j]) : a), flow[so + i][bo + j]);
  live.forEach((b, j) => {
    cap[bo + j][T] = Q.of(b.amount);
    augment(cap, flow, S, T); // raise one bill at a time: lexicographic by priority
  });
  return {
    bills: live.map((b, j) => {
      const covered = flow[bo + j][T];
      return { id: b.id, amount: Q.of(b.amount), covered, shortfall: Q.of(b.amount).sub(covered), due_at: b.due_at ?? null, cutoff_at: b.cutoff_at ?? b.due_at ?? null,
        sources: caps.map((c, i) => ({ id: c.id, amount: paid(i, j) })).filter((x) => x.amount.cmp(0) > 0) };
    }),
    excluded_sources: excluded, excluded_bills: excludedBills,
    // A route never shows more left than its shared resource has left.
    remaining: caps.map((c, i) => {
      const left = c.cap.sub(live.reduce((a, _, j) => a.add(paid(i, j)), ZERO));
      if (!c.resource_id) return { id: c.id, amount: left };
      const k = ro + groups.indexOf(c.resource_id);
      return { id: c.id, amount: left.min(cap[S][k].sub(flow[S][k])) };
    }),
    resources: groups.map((g, k) => ({ id: g, cap: cap[S][ro + k].toString(), used: flow[S][ro + k].toString() })),
  };
}

function orderBills(bills, priority) {
  const rank = new Map((priority?.order ?? []).map((id, i) => [id, i]));
  return [...bills].sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9) || t(a.due_at) - t(b.due_at) || (a.id < b.id ? -1 : 1));
}

const readable = (v) => v == null || (typeof v === "string" && Number.isFinite(t(v)));
const amountOf = (v) => { try { const x = Q.of(v); return x.cmp(ZERO) >= 0 ? x : null; } catch { return null; } };

/** Why a source cannot be used as stated, or null. An unknown amount (null, or a low to high range) is allowed. */
/** [low, high] of an amount or a { low, high } range, or null when it is negative, unreadable or crossed. */
const rangeOf = (a) => {
  const [low, high] = typeof a === "object" && !(a instanceof Q) ? [amountOf(a.low), amountOf(a.high)] : [amountOf(a), amountOf(a)];
  return low && high && low.cmp(high) <= 0 ? [low, high] : null;
};
function sourceProblem(s, currency) {
  if (s.currency != null && s.currency !== currency) return "other_currency";
  if (![s.available_at, s.bank_credit_at].every(readable)) return "invalid_date";
  if (!rangeOf(stated(s) ?? "0") || !amountOf(s.fee ?? "0")) return "invalid_amount";
  return null;
}

/**
 * The input without sources that cannot be read. Such a source pays nothing
 * and is listed as excluded, so a mistake in it can only raise a shortfall.
 * A bill that cannot be read has no safe reading: leaving it out would hide
 * what is owed, so the whole calendar is refused.
 */
function checkedInput(input) {
  const ids = new Set();
  for (const b of input.bills) {
    if (typeof b.id !== "string" || !b.id || ids.has(b.id)) throw new TypeError(`bill ${b.id}: every bill needs its own id`);
    ids.add(b.id);
    if (!amountOf(b.amount)) throw new TypeError(`bill ${b.id}: the amount must be a decimal of zero or more`);
    if (!(b.cutoff_at ?? b.due_at) || !readable(b.due_at) || !readable(b.cutoff_at)) throw new TypeError(`bill ${b.id}: a readable due date or cutoff is required`);
  }
  const problems = new Map();
  for (const s of input.sources) { const reason = sourceProblem(s, input.currency); if (reason && !problems.has(s.id)) problems.set(s.id, reason); }
  for (const s of input.sources) {
    const c = s.resource_id ? input.resources?.[s.resource_id]?.cap : null;
    if (c != null && !problems.has(s.id) && !rangeOf(c)) problems.set(s.id, "invalid_resource_cap");
  }
  // Every listing of the id goes: another listing of it is not a second opinion.
  return { input: { ...input, sources: input.sources.filter((s) => !problems.has(s.id)) }, unusable: [...problems].map(([id, reason]) => ({ id, reason })) };
}

const MAX_CASES = 256;
const stated = (s) => (s.kind === "facility" ? s.limit : s.amount);
const unknownAmount = (s) => { const a = stated(s); return a == null || (typeof a === "object" && !(a instanceof Q) && Q.of(a.low).cmp(a.high) < 0); };

/**
 * The amounts to try for the unknown sources behind a shared limit, as
 * [[id, [bound, ...]], ...], or null when they cannot all be tried.
 *
 * More money from an ordinary source never leaves a later bill with less, so
 * one bound is always its best case. Behind a shared resource or a facility's
 * limit that fails: more for an earlier bill uses up the limit. A bill's cover
 * is monotone in each such amount on its own, so the ends of the ranges give
 * the extremes. A resource with no declared cap takes its largest member, so
 * there the other members' amounts are tried too.
 */
function sharedUnknowns(input) {
  const pledged = new Set(input.sources.flatMap((s) => (s.kind === "facility" ? s.secured_by ?? [] : [])));
  const everyBill = input.bills.reduce((a, b) => a.add(b.amount), ZERO);
  const end = (s, bound) => { const a = stated(s); return a == null ? (bound === "low" ? ZERO : everyBill) : typeof a === "object" && !(a instanceof Q) ? Q.of(a[bound]) : Q.of(a); };
  const byId = new Map(input.sources.map((s) => [s.id, s]));
  const out = [];
  for (const s of byId.values()) {
    const open = s.resource_id && input.resources?.[s.resource_id]?.cap == null;
    const others = open ? [...byId.values()].filter((x) => x.resource_id === s.resource_id && x !== s) : [];
    if (others.length && s.kind === "facility" && (s.secured_by ?? []).some((id) => byId.has(id) && unknownAmount(byId.get(id)))) return null;
    if (!unknownAmount(s) || !(s.resource_id || pledged.has(s.id))) continue;
    if (others.length && [s, ...others].some((x) => x.kind === "facility")) return null; // its size also depends on its claims
    const between = others.flatMap((x) => ["low", "high"].map((b) => end(x, b).sub(x.fee ?? "0").max(ZERO).add(s.fee ?? "0")))
      .filter((v) => v.cmp(end(s, "low")) > 0 && v.cmp(end(s, "high")) < 0);
    out.push([s.id, ["low", "high", ...new Map(between.map((v) => [v.toString(), v])).values()]]);
  }
  return out.reduce((n, [, v]) => n * v.length, 1) > MAX_CASES ? null : out;
}

/** The least and the most each bill can be covered over every value of the unknown amounts. */
function coverRange(input, scenarios, priority) {
  const shared = sharedUnknowns(input), range = new Map();
  const note = (rows, which) => rows.forEach((b) => {
    const x = range.get(b.id) ?? {};
    range.set(b.id, { ...x, [which]: x[which] == null ? b.covered : which === "least" ? x.least.min(b.covered) : x.most.max(b.covered) });
  });
  if (!shared) {
    // Too many to try: nothing is promised, and at most what the bill could draw if it were the only one.
    for (const b of input.bills) note(allocateBound({ ...input, bills: [b] }, "high", scenarios, priority).bills, "most");
    for (const x of range.values()) x.least = ZERO;
    return { range, narrowed: false };
  }
  let cases = [new Map()];
  for (const [id, values] of shared) cases = cases.flatMap((c) => values.map((v) => new Map(c).set(id, v)));
  for (const c of cases) for (const [rest, which] of [["low", "least"], ["high", "most"]]) note(allocateBound(input, (id) => c.get(id) ?? rest, scenarios, priority).bills, which);
  return { range, narrowed: true };
}

/**
 * input: { currency, settlement_tz, sources:[...], bills:[{ id, category, amount, due_at, cutoff_at?, beneficiary_eligible? }] }
 * opts: { scenarios: [], priority: { version, order:[bill ids] } }
 * `covered`, `shortfall` and `sources` are one allocation, with every unknown amount at its low end.
 * `shortfall_range` is the smallest and largest shortfall over every value of the unknown amounts, and
 * `status` follows from it: a bill is covered only when no value leaves it short.
 */
export function allocate(given, { scenarios = [], priority = { version: "priority/due-date", order: [] } } = {}) {
  const { input, unusable } = checkedInput(given);
  const { range, narrowed } = coverRange(input, scenarios, priority);
  const hi = allocateBound(input, "low", scenarios, priority);
  const bills = hi.bills.map((b) => {
    const low = b.amount.sub(range.get(b.id).most), high = b.amount.sub(range.get(b.id).least);
    // Settled = cash, or a receipt with recorded bank credit and neither from a hypothetical scenario.
    const settledOnly = b.sources.every((s) => { const x = input.sources.find((y) => y.id === s.id); return x && !x.scenario && (x.kind === "cash" || (x.kind === "receipt" && x.bank_credit_at)); });
    return {
      id: b.id, amount: b.amount.toString(), covered: b.covered.toString(),
      // The obligation's own dates travel with it, so a report row can be
      // checked against the dated obligation, not only the caller's context (#783).
      due_at: b.due_at ? new Date(t(b.due_at)).toISOString() : null, cutoff_at: b.cutoff_at ? new Date(t(b.cutoff_at)).toISOString() : null,
      shortfall: b.shortfall.toString(),
      shortfall_range: { low: low.toString(), high: high.toString() },
      status: high.isZero() ? (settledOnly ? "covered_settled" : "covered_conditional") : low.isZero() ? "unresolved_bound" : "short",
      sources: b.sources.map((s) => ({ id: s.id, amount: s.amount.toString() })),
    };
  });
  return {
    version: CASH_ALLOCATOR_VERSION, currency: input.currency, settlement_tz: input.settlement_tz ?? "UTC",
    priority_version: priority.version, scenarios: [...scenarios].sort(),
    ...(narrowed ? {} : { range_not_narrowed: true }), bills, excluded_sources: [...unusable, ...hi.excluded_sources], excluded_bills: hi.excluded_bills,
    remaining: hi.remaining.map((r) => ({ id: r.id, amount: r.amount.toString() })),
    shared_resources: hi.resources,
  };
}

/**
 * Reference: enumerate every integer allocation of source units to bills
 * (units of `unit`) and choose the lexicographically best coverage vector in
 * priority order. Exponential; test-sized instances only.
 */
export function exhaustiveCoverage(input, { scenarios = [], priority = { order: [] }, unit = "10000" } = {}) {
  const bills = orderBills(input.bills, priority).filter((b) => b.beneficiary_eligible !== false);
  const { caps } = capacities(input, "low", scenarios);
  if (caps.some((c) => c.backing || c.resource_id)) throw new TypeError("exhaustiveCoverage does not model facilities or shared resources");
  const u = Q.of(unit);
  const units = caps.map((c) => Number(c.cap.div(u).n / c.cap.div(u).d));
  const need = bills.map((b) => Number(Q.of(b.amount).div(u).n / Q.of(b.amount).div(u).d));
  let best = null;
  const cov = new Array(bills.length).fill(0);
  const rec = (i) => {
    if (i === caps.length) {
      const v = cov.map((c, j) => Math.min(c, need[j]));
      if (!best || v.some((x, j) => x !== best[j] && v.slice(0, j).every((y, k) => y === best[k]) && x > best[j])) best = v;
      return;
    }
    const el = bills.map((b) => eligible(caps[i], b));
    const split = (k, left) => {
      if (k === bills.length) { rec(i + 1); return; }
      if (!el[k]) { split(k + 1, left); return; }
      for (let x = 0; x <= left; x++) { cov[k] += x; split(k + 1, left - x); cov[k] -= x; }
    };
    split(0, units[i]);
  };
  rec(0);
  return bills.map((b, j) => ({ id: b.id, covered: Q.of(best[j]).mul(u).toString() }));
}

/** An immutable per-bill decision record of predicted coverage. */
export function freezeDecision(result, { decided_at }) {
  const record = { decided_at, version: result.version, priority_version: result.priority_version, scenarios: result.scenarios,
    predictions: result.bills.map((b) => ({ id: b.id, status: b.status, shortfall: b.shortfall, shortfall_range: b.shortfall_range })) };
  return deepFreeze(JSON.parse(JSON.stringify(record)));
}
function deepFreeze(o) { Object.values(o).forEach((v) => v && typeof v === "object" && deepFreeze(v)); return Object.freeze(o); }

/**
 * Measure frozen predictions at maturity. actuals: { [bill_id]: { status: "paid"|"short"|"unresolved", paid_at?, due_at } }
 * Each failure is counted separately.
 */
export function measureOutcomes(frozen, actuals) {
  const m = { false_coverage: [], late_settlement: [], unresolved: [], correct: [] };
  for (const p of frozen.predictions) {
    const a = actuals[p.id];
    if (!a || a.status === "unresolved") { m.unresolved.push(p.id); continue; }
    const predictedCovered = p.status.startsWith("covered");
    if (predictedCovered && a.status === "short") m.false_coverage.push(p.id);
    else if (a.status === "paid" && a.paid_at && a.due_at && t(a.paid_at) > t(a.due_at)) m.late_settlement.push(p.id);
    else m.correct.push(p.id);
  }
  return m;
}
