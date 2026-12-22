// Assurance X9 (#829): dated FX, payment calendars and unreliable settlement. Synthetic.
import { isBusinessDay, settlementWindow, convert, obligationView, shareBalance, annexRows, reconcile } from "../worker/lib/risk/fx-treasury.js";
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
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
