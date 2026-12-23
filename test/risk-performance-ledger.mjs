// Risk R8 (#767): investor P&L, time-weighted return, rewards, wrappers, roll-forward. Synthetic.
import { returns, pathFromReturns, moneyWeighted, rewardStep, netReturn, wrapperAttribution, rollForward, holdBenchmark, flowMatchedBenchmark, comparePerformance, realizedFromQuote } from "../worker/lib/risk/performance-ledger.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const V = { source: "src_test_1", charges: "chg_test_1", benchmark: "bm_test_hold_1", policy: "pol_test_1" };
{
  const p = pathFromReturns("100", [{ r: "0.2" }, { flow: "900" }, { r: "-0.1" }]);
  const r = returns(p);
  check("100, +20%, add 900, −10% ends at 918", r.closing === "918", r);
  check("strategy +8% cumulative (time-weighted)", r.strategy_return === "2/25", r);
  check("investor −82", r.investor_pnl === "-82", r);
  const mw = moneyWeighted(["-100", "-900", "918"]);
  check("money-weighted is reported when uniquely defined (one sign change), and is negative", mw.unique && Number(mw.rate_per_period) < 0, mw);
  const npvAt = (r) => -100 + -900 / (1 + r) + 918 / (1 + r) ** 2;
  check("…and is a root of the flows to 1e-6", Math.abs(npvAt(Number(mw.rate_per_period))) < 1e-6, npvAt(Number(mw.rate_per_period)));
  check("money-weighted is withheld when not unique (two sign changes)", moneyWeighted(["-100", "230", "-132"]).withheld?.[0] === "money_weighted_not_unique");
  const t = rollForward({ boundary_version: "bnd_test_1", opening: "1000", reporting_ccy: "USD", versions: V, observed_closing: "995",
    lines: [{ kind: "internal_transfer", amount: "500" }, { kind: "internal_transfer", amount: "-500" }, { kind: "trading_cost", amount: "5" }] });
  check("a matched internal transfer leaves value unchanged after explicit costs", t.computed_closing === "995" && t.comparison.state === "comparable", t);
  const p2 = pathFromReturns("1000", [{ r: "0.2" }, { r: "-0.1" }]);
  check("…and does not change the time-weighted return", returns(p2).strategy_return === "2/25");
}
{
  const s = rewardStep({ cumulative_before: "100", cumulative_after: "135", claimed_before: "80" });
  check("cumulative reward 100 → 135 with 80 claimed earns 35", s.income === "35" && s.receivable === "55", s);
  const c = rewardStep({ cumulative_before: "135", cumulative_after: "135", claimed_before: "80", collected: "55" });
  check("collecting 55 extinguishes the receivable without new income", c.income === "0" && c.receivable === "0" && c.cash_in === "55", c);
  const n = netReturn({ capital: "1000", gross_gain: "100", charges: [{ kind: "trading_cost", amount: "12" }, { kind: "management_fee", amount: "8" }] });
  check("gross 100 on 1,000 less 12 trading and 8 management → 8% net", n.net === "80" && n.net_return === "2/25" && n.charges.length === 2, n);
}
{
  const w = wrapperAttribution({ shares: "10", rate_open: "1.20", rate_close: "1.212", price_open: "2000", price_close: "1900" });
  check("10 wrapper units, 1.20 → 1.212 underlying, price 2,000 → 1,900 closes at 23,028", w.close === "23028", w);
  check("reconciles to the equivalent direct position (12.12 underlying)", w.reconciles && w.direct.underlying === "303/25" && w.direct.value === "23028");
  check("share growth +240 and price drag −1,212 are exposed", w.share_growth === "240" && w.price_effect === "-1212", w);
  const b = holdBenchmark({ basket: { UNDERLYING: "12" }, prices_close: { UNDERLYING: "1900" } });
  check("same-basket hold benchmark: 12 underlying at 1,900 = 22,800", b.value === "22800");
  check("benchmark with a missing price is withheld", holdBenchmark({ basket: { X: "1" }, prices_close: {} }).withheld?.length === 1);
}
{
  const base = { boundary_version: "bnd_test_1", opening: "1000", reporting_ccy: "USD", versions: V,
    lines: [{ kind: "contribution", amount: "100" }, { kind: "income", amount: "50" }, { kind: "cost", amount: "8" }] };
  const r = rollForward({ ...base, observed_closing: "1142" });
  check("1,000 + 100 capital + 50 income − 8 costs closes at 1,142", r.computed_closing === "1142" && r.comparison.state === "comparable", r);
  check("immutable source, charges, benchmark and policy versions are attached", Object.isFrozen(r.versions) && r.versions.benchmark === "bm_test_hold_1");
  const block = (over, reason) => {
    const x = rollForward({ ...base, observed_closing: "1142", ...over });
    check(`${reason} blocks the comparison`, x.comparison.state === "blocked" && x.comparison.reasons.includes(reason), x.comparison);
  };
  block({ observed_closing: "1143" }, "closing_mismatch");
  block({ lines: [...base.lines, { kind: "income", amount: null }] }, "missing_flow_mark");
  block({ lines: [...base.lines, { kind: "income", amount: "0", owner_resolved: false }] }, "unresolved_ownership");
  block({ opening: "0", observed_closing: "142" }, "zero_starting_capital");
  block({ lines: [...base.lines, { kind: "income", amount: "10", ccy: "EUR" }] }, "missing_fx");
  block({ versions: { source: "s" } }, "versions_missing");
  const fx = rollForward({ ...base, observed_closing: "1153", lines: [...base.lines, { kind: "income", amount: "10", ccy: "EUR" }], fx: { EUR: "1.1" } });
  check("with an FX rate the EUR line converts exactly (10 × 1.1 = 11)", fx.computed_closing === "1153" && fx.comparison.state === "comparable", fx);
  check("zero starting capital also withholds time-weighted return", returns({ opening: "0", periods: [{ end_value: "5" }] }).withheld?.includes("zero_starting_capital"));
  check("a missing mark withholds time-weighted return", returns({ opening: "10", periods: [{ end_value: null }] }).withheld?.includes("missing_flow_mark"));
  check("a quoted APY never becomes realized performance", realizedFromQuote({ apy: "0.12" }).withheld[0] === "quoted_apy_is_not_realized_performance");
}
// Flow-matched benchmark (#767): 100, +20%, +900, −10% against a basket at 1 → 1.1 → 1.
{
  const path = pathFromReturns("100", [{ r: "0.2" }, { flow: "900" }, { r: "-0.1" }]);
  const b = flowMatchedBenchmark({ opening: "100", basket: { x: "1" }, marks: [{ x: "1" }, { x: "1.1" }, { x: "1" }], flows_after: ["0", "900"] });
  const c = comparePerformance(path, b);
  check("the benchmark gets the same flows: closing 10,100/11, P&L −900/11, excess 2/25 and −2/11", b.closing === "10100/11" && b.investor_pnl === "-900/11" && c.state === "comparable" && c.excess_time_weighted === "2/25" && c.excess_pnl === "-2/11", [b, c]);
  const late = flowMatchedBenchmark({ opening: "100", basket: { x: "1" }, marks: [{ x: "1" }, { x: "1.1" }, { x: "1" }], flows_after: ["0", "0", "900"] });
  check("flows at other marks withhold the comparison", comparePerformance(path, late).reasons?.join() === "flow_timing_mismatch");
  const zero = flowMatchedBenchmark({ opening: "100", basket: { x: "1" }, marks: [{ x: "1" }, { x: "0" }] });
  check("a zero benchmark price is withheld, not a crash", zero.withheld?.[0] === "invalid_benchmark_price:x@1", zero);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
