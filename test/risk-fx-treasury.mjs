// Assurance X9 (#829): dated FX, payment calendars and unreliable settlement. Synthetic.
import { readFileSync } from "node:fs";
import { isBusinessDay, settlementWindow, convert, costToAcquire, obligationView, shareBalance, annexRows, reconcile } from "../worker/lib/risk/fx-treasury.js";
import { allocate } from "../worker/lib/risk/cash-allocator.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const NY = { holidays: ["2026-12-25"] }, TGT = { holidays: ["2026-12-25", "2026-12-28"] };
const usdRoute = { id: "rt_test_usd", tz: "America/New_York", cutoff: "15:00", credit_time: "17:00", min_bd: 0, max_bd: 1, calendar: NY, guaranteed: true };
const eurRoute = { id: "rt_test_eur", tz: "Europe/Berlin", cutoff: "14:00", credit_time: "16:00", min_bd: 1, max_bd: 2, calendar: TGT, guaranteed: false };
const rates = [
  { pair: "EUR/USD", bid: "1.08", ask: "1.09", as_of: "2026-12-17T00:00:00Z", version: "fx_test_1", executable: true },
  { pair: "EUR/USD", bid: "1.05", ask: "1.06", as_of: "2026-12-30T00:00:00Z", version: "fx_test_2_revised", executable: true },
  { pair: "GBP/USD", bid: "1.25", ask: "1.26", as_of: "2026-12-17T00:00:00Z", version: "fx_test_q", executable: false },
];
{
  check("weekend and holidays are not business days", !isBusinessDay("2026-12-19", NY) && !isBusinessDay("2026-12-25", NY) && isBusinessDay("2026-12-24", NY));
  const fri = settlementWindow("2026-12-18T21:00:00Z", usdRoute); // Fri 16:00 NY, after 15:00 cutoff
  check("a Friday instruction after cutoff starts Monday; credit window Mon–Tue 17:00 NY", fri.start_day === "2026-12-21" && fri.earliest === "2026-12-21T22:00:00.000Z" && fri.latest === "2026-12-22T22:00:00.000Z", fri);
  const hol = settlementWindow("2026-12-24T21:00:00Z", eurRoute); // Thu 22:00 Berlin → next BD skips 25, weekend, 28
  check("a holiday + weekend + holiday rolls a EUR instruction to 29 Dec and credit 30–31 Dec", hol.start_day === "2026-12-29" && hol.earliest.startsWith("2026-12-30") && hol.latest.startsWith("2026-12-31"), hol);
  const dst = settlementWindow("2026-03-06T19:00:00Z", { ...usdRoute, min_bd: 1, max_bd: 1 }); // Fri 14:00 EST, before cutoff
  check("across the DST boundary the 17:00 NY credit is 22:00Z Friday-start → Monday 21:00Z", dst.earliest === "2026-03-09T21:00:00.000Z", dst);
}
{
  const eurToUsd = convert("1000", "EUR", "USD", rates, { at: "2026-12-20T00:00:00Z" });
  check("selling EUR for USD uses the bid: 1,000 EUR → 1,080 USD", eurToUsd.amount === "1080" && eurToUsd.side === "sell_base_at_bid");
  const usdToEur = convert("1090", "USD", "EUR", rates, { at: "2026-12-20T00:00:00Z" });
  check("buying EUR with USD uses the ask: 1,090 USD → 1,000 EUR", usdToEur.amount === "1000" && usdToEur.side === "buy_base_at_ask");
  check("fees are separate: 10 bps on 1,080 → 1,078.92", convert("1000", "EUR", "USD", rates, { at: "2026-12-20T00:00:00Z", fee_bps: "10" }).amount === "26973/25");
  check("a missing FX route leaves the obligation unvalued", convert("1", "CHF", "USD", rates, { at: "2026-12-20T00:00:00Z" }).state === "unvalued");
  check("a non-executable (indicative) rate is not used", convert("1", "GBP", "USD", rates, { at: "2026-12-20T00:00:00Z" }).state === "unvalued");
}
const ob = { id: "payroll_usd", ccy: "USD", amount: "5000", due_local: { date: "2026-12-22", time: "17:00", tz: "America/New_York" } };
const legs = [
  { id: "usd_settled", ccy: "USD", amount: "2000", credited_at: "2026-12-18T15:00:00Z" },
  { id: "usd_friday", ccy: "USD", amount: "1000", instruction_at: "2026-12-18T21:00:00Z", route: usdRoute },
  { id: "eur_wire", ccy: "EUR", amount: "1000", instruction_at: "2026-12-18T12:00:00Z", route: eurRoute },
  { id: "usd_late_credit", ccy: "USD", amount: "500", credited_at: "2026-12-23T14:00:00Z" },
  { id: "usd_restricted", ccy: "USD", amount: "700", credited_at: "2026-12-18T15:00:00Z", restricted: true },
  { id: "chf_unrouted", ccy: "CHF", amount: "100", credited_at: "2026-12-18T15:00:00Z" },
];
{
  const v = obligationView(ob, legs.slice(0, 5), rates, { at: "2026-12-20T00:00:00Z" });
  check("settled 2,000; Friday leg guaranteed by Tue deadline 1,000; EUR leg conditional; late credit late; restricted separate",
    v.buckets.settled === "2000" && v.buckets.guaranteed_by_deadline === "1000" && v.buckets.conditional === "1080" && v.buckets.late === "500" && v.buckets.restricted === "700", v.buckets);
  check("usable follows receipt time, not instruction time: the late beneficiary credit is not spendable", v.spendable_by_deadline === "3000" && v.shortfall === "2000");
  check("a conditional estimate never becomes spendable cash", !v.rows.find((r) => r.leg === "eur_wire").bucket.startsWith("settled"));
  const u = obligationView(ob, legs, rates, { at: "2026-12-20T00:00:00Z" });
  check("a leg without an FX route makes the obligation unvalued (no shortfall figure)", !u.valued && u.shortfall === null && u.rows.find((r) => r.leg === "chf_unrouted").bucket === "unknown");
  const restated = obligationView(ob, legs.slice(0, 5), rates, { at: "2026-12-20T00:00:00Z", rate_view: "restated" });
  check("a revised rate gives a restated view; the original is preserved", restated.buckets.conditional === "1050" && v.buckets.conditional === "1080" && restated.rate_view === "restated");
  const ob2 = { id: "vendor_eur", ccy: "EUR", amount: "2000", due_local: { date: "2026-12-23", time: "16:00", tz: "Europe/Berlin" } };
  const shared = shareBalance({ ccy: "USD", amount: "6000" }, [ob2, ob], rates, { at: "2026-12-20T00:00:00Z" });
  check("two obligations share one USD balance once, earliest deadline first; EUR bought at the ask (2,000 × 1.09 = 2,180)", shared[0].obligation === "payroll_usd" && shared[0].used === "5000" && shared[1].used === "1000" && shared[1].short_in_balance_ccy === "1180" && shared[1].used === "1000", shared);
  const views = [v, obligationView(ob2, [{ id: "e1", ccy: "EUR", amount: "500", credited_at: "2026-12-20T10:00:00Z" }], rates, { at: "2026-12-20T00:00:00Z" })];
  const annex = annexRows(views);
  check("calendar and exported annex reconcile by currency and due date", reconcile(views, annex).ok);
  const broken = annex.map((r, i) => (i === 0 ? { ...r, settled: "1999" } : r));
  check("a mismatching annex fails reconciliation", !reconcile(views, broken).ok);
  const wrongShortfall = annex.map((r, i) => i ? r : { ...r, shortfall: "0" });
  check("annex shortfall must reconcile, not just buckets", !reconcile(views, wrongShortfall).ok);
  const wrongView = annex.map((r, i) => i ? r : { ...r, rate_view: "restated" });
  check("original and restated annexes cannot be silently interchanged", !reconcile(views, wrongView).ok);
  check("duplicate obligation keys in both calendar and annex are invalid",
    !reconcile([v, v], [annex[0], annex[0]]).ok);
  check("duplicate annex keys cannot hide a missing obligation",
    !reconcile(views, [annex[0], annex[0]]).ok);
  const unvaluedAnnex = annexRows([u]);
  check("an unvalued shortfall must stay null, not zero", reconcile([u], unvaluedAnnex).ok &&
    !reconcile([u], [{ ...unvaluedAnnex[0], shortfall: "0" }]).ok);
}
{
  // Baseline regression: the single-currency allocator case from #766 is unchanged.
  const D = (d, h = 0) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
  const r = allocate({ currency: "USD", sources: [{ id: "p", kind: "cash", amount: "50000", uses: ["payroll"] }, { id: "f", kind: "cash", amount: "60000" }, { id: "r4", kind: "receipt", amount: "30000", bank_credit_at: D(4) }],
    bills: [{ id: "payroll", category: "payroll", amount: "80000", due_at: D(1, 17) }, { id: "debt", category: "debt", amount: "60000", due_at: D(3, 17) }] });
  check("baseline single-currency fixture unchanged (payroll covered, debt short 30k)", r.bills[0].shortfall === "0" && r.bills[1].shortfall === "30000");
}
{
  // Version 3 boundaries.
  const at = "2026-12-20T00:00:00Z";
  const quote = (o = {}) => ({ pair: "EUR/USD", bid: "1.10", ask: "1.12", as_of: "2026-12-19T00:00:00Z", version: "fx_test_a", executable: true, ...o });
  const other = quote({ version: "fx_test_b", bid: "1.00" });
  const both = [convert("10", "EUR", "USD", [quote(), other], { at }), convert("10", "EUR", "USD", [other, quote()], { at })];
  check("two different quotes of one pair on one date are a conflict, in either order", both.every((x) => x.amount === null && x.reason === "conflicting_rates"), both);
  check("the same quote listed twice is one quote", convert("10", "EUR", "USD", [quote(), quote()], { at }).amount === "11");
  const inverse = quote({ pair: "USD/EUR", bid: "0.79", ask: "0.80", version: "fx_test_inv" });
  check("the newest rate wins whichever way round it is quoted (10 / 0.80 = 12.5, not 5 at an old direct bid)",
    convert("10", "EUR", "USD", [quote({ as_of: "2026-01-01T00:00:00Z", bid: "0.5" }), inverse], { at }).amount === "25/2");
  for (const [name, bad] of [["bid above ask", { bid: "1.2", ask: "1.1" }], ["a zero ask", { ask: "0" }], ["a negative bid", { bid: "-1" }], ["an unreadable bid", { bid: "n/a" }]])
    check(`${name} is refused and an older rate is not used in its place`,
      convert("10", "EUR", "USD", [quote({ as_of: "2026-12-18T00:00:00Z" }), quote(bad)], { at }).reason === "invalid_rate");
  const day = 864e5;
  check("a stated age limit refuses an older rate; one exactly at the limit is used",
    convert("10", "EUR", "USD", [quote()], { at, max_age_ms: day }).amount === "11" && convert("10", "EUR", "USD", [quote()], { at, max_age_ms: day - 1 }).reason === "stale_rate");
  check("a rate dated exactly at the valuation time is used, one second later is not",
    convert("10", "EUR", "USD", [quote({ as_of: at })], { at }).amount === "11" && convert("10", "EUR", "USD", [quote({ as_of: "2026-12-20T00:00:01Z" })], { at }).reason === "no_fx_route");
  check("fees that use up the proceeds leave the leg unvalued, never negative",
    ["11", "12"].every((fee_fixed) => convert("10", "EUR", "USD", [quote()], { at, fee_fixed }).reason === "fee_exceeds_proceeds") && convert("10", "EUR", "USD", [quote()], { at, fee_fixed: "10" }).amount === "1");
  check("a negative amount or fee is refused", convert("-1", "EUR", "USD", [quote()], { at }).reason === "invalid_amount" && convert("1", "EUR", "USD", [quote()], { at, fee_bps: "-1" }).reason === "invalid_fee");
  const terms = { at, fee_bps: "25", fee_fixed: "3" };
  const cost = costToAcquire("1000", "USD", "EUR", [quote()], terms).amount, back = costToAcquire("1000", "EUR", "USD", [quote()], terms).amount;
  check("the cost of an amount, converted with the same fees, returns that amount exactly (both directions)",
    convert(cost, "EUR", "USD", [quote()], terms).amount === "1000" && convert(back, "USD", "EUR", [quote()], terms).amount === "1000");
  check("a fee of 100% cannot be grossed up", costToAcquire("1", "USD", "EUR", [quote()], { at, fee_bps: "10000" }).reason === "invalid_fee");

  const due = { id: "bill", ccy: "USD", amount: "100", due_local: { date: "2026-12-23", time: "17:00", tz: "UTC" } };
  const leg = (o) => ({ id: "a", ccy: "USD", amount: "100", ...o });
  const expected = obligationView(due, [leg({ credited_at: "2026-12-22T00:00:00Z" })], [], { at });
  check("a credit dated after the valuation time is conditional, not settled cash", expected.buckets.conditional === "100" && expected.shortfall === "100", expected);
  const atDeadline = (credited_at) => obligationView(due, [leg({ credited_at })], [], { at: "2026-12-24T00:00:00Z" }).buckets;
  check("a credit exactly at the deadline is settled, one second later is late", atDeadline("2026-12-23T17:00:00Z").settled === "100" && atDeadline("2026-12-23T17:00:01Z").late === "100");
  check("an unreadable credit time is unknown, not late", obligationView(due, [leg({ credited_at: "soon" })], [], { at }).buckets.unknown === "100");
  const twice = obligationView(due, [leg({ amount: "50", credited_at: "2026-12-19T00:00:00Z" }), leg({ amount: "50", credited_at: "2026-12-19T00:00:00Z" })], [], { at });
  check("one receipt listed twice is counted once", twice.spendable_by_deadline === "50" && twice.shortfall === "50", twice);
  const clash = obligationView(due, [leg({ credited_at: "2026-12-19T00:00:00Z" }), leg({ amount: "60", credited_at: "2026-12-19T00:00:00Z" })], [], { at });
  check("one receipt listed with two amounts leaves the obligation unvalued", clash.shortfall === null && clash.spendable_by_deadline === "0" && clash.rows[0].reason === "conflicting_leg", clash);
  const via = (route) => settlementWindow("2026-12-21T12:00:00Z", { ...usdRoute, ...route });
  check("a route with crossed, negative or fractional day bounds is unknown", [{ min_bd: 3, max_bd: 1 }, { min_bd: -1 }, { max_bd: 0.5 }].every((r) => via(r).reason === "route_bounds_invalid"));
  check("without a holiday calendar the window is unknown, not weekends only", via({ calendar: null }).reason === "holiday_calendar_missing");
  check("past the dates a calendar covers the window is unknown", via({ calendar: { ...NY, covers: { from: "2026-01-01", to: "2026-12-21" } } }).reason === "outside_holiday_calendar"
    && via({ calendar: { ...NY, covers: { from: "2026-01-01", to: "2026-12-22" } } }).state === "bounded");
  const restate = (restated_at) => obligationView({ ...due, ccy: "USD" }, [{ id: "e", ccy: "EUR", amount: "10", credited_at: "2026-12-19T00:00:00Z" }],
    [quote(), quote({ version: "fx_test_r", bid: "1.05", as_of: "2026-12-21T00:00:00Z" }), quote({ version: "fx_test_z", bid: "9", ask: "9", as_of: "2030-01-01T00:00:00Z" })], { at, rate_view: "restated", restated_at }).buckets.settled;
  check("a dated restatement uses only what was known by its own date", restate("2026-12-22T00:00:00Z") === "21/2" && restate(null) === "90");
  const pair = [{ ...due, id: "b" }, { ...due, id: "a" }];
  const cash = { ccy: "USD", amount: "100" };
  check("obligations due together share one balance the same way in either order",
    JSON.stringify(shareBalance(cash, pair, [], { at })) === JSON.stringify(shareBalance(cash, [...pair].reverse(), [], { at })));
  check("one obligation listed twice is paid once", shareBalance(cash, [due, due], [], { at }).length === 1);
}
{
  // Independent oracle: Python Fraction and zoneinfo, frozen, so this suite needs no Python.
  const { cases } = JSON.parse(readFileSync(new URL("./fixtures/risk-fx-treasury-oracle.json", import.meta.url), "utf8"));
  const wrong = [], reordered = [];
  const read = (c) => {
    const v = obligationView(c.obligation, c.legs, c.rates, { at: c.at });
    return JSON.stringify({ view: { due_utc: v.due_utc, legs: Object.fromEntries(v.rows.map((r) => [r.leg, r.bucket])), buckets: v.buckets, spendable: v.spendable_by_deadline, shortfall: v.shortfall },
      share: shareBalance(c.balance, c.obligations, c.rates, { at: c.at }).map((o) => (o.state ? { id: o.obligation, reason: o.reason, after: o.after_unvalued ?? [] } : { id: o.obligation, used: o.used, short: o.short_in_balance_ccy, after: o.after_unvalued ?? [] })) });
  };
  for (const c of cases) {
    const got = read(c);
    if (got !== JSON.stringify(c.expected)) wrong.push({ id: c.id, got, expected: c.expected });
    if (got !== read({ ...c, legs: [...c.legs].reverse(), rates: [...c.rates].reverse(), obligations: [...c.obligations].reverse() })) reordered.push(c.id);
  }
  check(`the Python oracle agrees on all ${cases.length} cases`, cases.length === 120 && wrong.length === 0, wrong[0]);
  check("reversing every input list changes no case", reordered.length === 0, reordered);
  const seen = JSON.stringify(cases.map((c) => c.expected));
  check("the oracle cases reach every bucket and refusal", ["no_fx_route", "invalid_rate", "conflicting_rates"].every((r) => seen.includes(r))
    && ["settled", "guaranteed_by_deadline", "conditional", "restricted", "late", "unknown"].every((b) => cases.some((c) => Object.values(c.expected.view.legs).includes(b))));
}
{
  // A transfer that should have arrived, and a bill nobody can value (version 4).
  const route = { id: "r", tz: "UTC", cutoff: "15:00", credit_time: "17:00", min_bd: 0, max_bd: 1, calendar: { holidays: [] }, guaranteed: true };
  const bill = (id, date, ccy = "USD", amount = "100") => ({ id, ccy, amount, due_local: { date, time: "17:00", tz: "UTC" } });
  // Tuesday 1 December: credited by Wednesday 2 December, 17:00.
  const leg = (more = {}) => ({ id: "l", ccy: "USD", amount: "100", instruction_at: "2026-12-01T10:00:00Z", route, ...more });
  const v = (l, at, more) => obligationView(bill("o", "2026-12-18"), [l], [], { at, ...more });
  const before = v(leg(), "2026-12-02T16:59:59.999Z"), on = v(leg(), "2026-12-02T17:00:00Z"), after = v(leg(), "2026-12-17T00:00:00Z");
  check("a guaranteed transfer is spendable until its latest credit time, and from then only with a receipt on record",
    before.spendable_by_deadline === "100" && [on, after].every((x) => x.spendable_by_deadline === "0" && x.shortfall === "100" && x.buckets.unknown === "100" && x.rows[0].reason === "receipt_overdue"), [before, on, after]);
  const got = v(leg({ credited_at: "2026-12-02T09:00:00Z" }), "2026-12-17T00:00:00Z"), hoped = v(leg({ route: { ...route, guaranteed: false } }), "2026-12-17T00:00:00Z");
  check("with the receipt it is settled; without a guarantee an overdue transfer is unknown too, not conditional", got.buckets.settled === "100" && hoped.buckets.unknown === "100" && hoped.buckets.conditional === "0", [got, hoped]);
  const re = [v(leg(), "2026-12-17T00:00:00Z", { rate_view: "restated" }), v(leg(), "2026-12-01T12:00:00Z", { rate_view: "restated", restated_at: "2026-12-03T00:00:00Z" })];
  check("a restated view applies the same rule, at its own cutoff when it has one", re.every((x) => x.rows[0].reason === "receipt_overdue"), re);
  const missed = obligationView(bill("o", "2026-12-01"), [leg({ route: { ...route, min_bd: 1, max_bd: 2 } })], [], { at: "2026-12-17T00:00:00Z" });
  check("one that could not arrive before the deadline stays late", missed.buckets.late === "100", missed);

  const share = (list) => shareBalance({ ccy: "USD", amount: "100" }, list, [], { at: "2026-12-16T00:00:00Z" });
  const rows = share([bill("late", "2026-12-20"), bill("chf", "2026-12-17", "CHF"), bill("first", "2026-12-16", "USD", "30")]);
  check("a bill nobody can value takes nothing, and every later bill says so", rows.map((r) => r.obligation).join() === "first,chf,late" && !("after_unvalued" in rows[0]) && rows[1].reason === "no_fx_route" && !("used" in rows[1])
    && rows[2].used === "70" && rows[2].after_unvalued.join() === "chf", rows);
  const clash = [bill("x", "2026-12-20"), bill("m", "2026-12-18"), bill("x", "2026-12-17")];
  check("a bill listed with two dates counts from the earlier one, in either order", [clash, [...clash].reverse()].every((l) => { const r = share(l); return r[0].reason === "conflicting_obligation" && r[1].obligation === "m" && r[1].after_unvalued.join() === "x"; }), share(clash));
}
{
  const route = { id: "r", tz: "UTC", cutoff: "15:00", credit_time: "17:00", min_bd: 0, max_bd: 1, guaranteed: true, calendar: { holidays: [] } };
  const o = { id: "o", ccy: "USD", amount: "10", due_local: { date: "2026-03-13", time: "18:00", tz: "UTC" } };
  const see = (at, more = {}) => obligationView(o, [{ id: "l", ccy: "USD", amount: "10", instruction_at: "2026-03-11T10:00:00Z", route }], [], { at, ...more });
  const plan = see("2026-03-11T09:59:59Z"), sent = see("2026-03-11T10:00:00Z");
  check("a transfer nobody has sent yet is a plan, not guaranteed money; from the moment it is sent the guarantee holds", plan.rows[0].bucket === "conditional" && plan.rows[0].reason === "not_yet_instructed" && plan.shortfall === "10" && sent.rows[0].bucket === "guaranteed_by_deadline" && sent.shortfall === "0", [plan.rows, sent.rows]);
  const later = see("2026-03-09T00:00:00Z", { rate_view: "restated", restated_at: "2026-03-11T12:00:00Z" });
  check("a restated view tests it at its own cutoff", later.rows[0].bucket === "guaranteed_by_deadline", later.rows);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
