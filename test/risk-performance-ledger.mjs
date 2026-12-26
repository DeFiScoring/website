// Risk R8 (#767): investor P&L, time-weighted return, rewards, wrappers, roll-forward. Synthetic.
import { readFileSync } from "node:fs";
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
// Independent reference (scripts/oracle/performance_oracle.py), frozen.
{
  const O = JSON.parse(readFileSync(new URL("./fixtures/risk-performance-oracle.json", import.meta.url), "utf8"));
  const mw = O.money_weighted.filter(({ flows, expected }) => {
    const r = moneyWeighted(flows);
    return r.withheld ? r.withheld[0] !== expected : !(Math.abs(Number(r.rate_per_period) - Number(expected)) <= 1.0001e-9 * Math.max(1, Math.abs(Number(expected))));
  });
  check(`money-weighted rate agrees with the reference on ${O.money_weighted.length} series`, !mw.length, mw.slice(0, 3));
  const tw = O.time_weighted.filter(({ opening, periods, expected }) => {
    const r = returns({ opening, periods: periods.map(([end_value, flow_after]) => ({ end_value, flow_after })) });
    return r.withheld ? r.withheld[0] !== expected : r.strategy_return !== expected[0] || r.investor_pnl !== expected[1];
  });
  check(`time-weighted return and P&L agree exactly on ${O.time_weighted.length} paths`, !tw.length, tw.slice(0, 3));
  check("a loss of 99.99% is reported as a loss, not as the search bound", moneyWeighted(["-10000", "1"]).rate_per_period === "-0.999900000");
}
// Boundaries (version 2).
{
  const roll = (o) => rollForward({ boundary_version: "bnd_test_1", opening: "100", reporting_ccy: "USD", versions: V, observed_closing: "105", lines: [{ id: "l1", kind: "income", amount: "5" }], ...o }).comparison;
  check("control: the roll-forward is comparable", roll({}).state === "comparable");
  for (const [name, o, reason] of [
    ["a misspelt kind", { lines: [{ kind: "feee", amount: "5" }] }, "unknown_line_kind"],
    ["one line id twice", { lines: [{ id: "l1", kind: "income", amount: "5" }, { id: "l1", kind: "income", amount: "5" }] }, "duplicate_line"],
    ["a zero FX rate", { lines: [{ kind: "income", amount: "5", ccy: "EUR" }], fx: { EUR: "0" } }, "invalid_fx"],
    ["a negative contribution", { lines: [{ kind: "contribution", amount: "-5" }] }, "sign_convention"],
    ["no observed closing", { observed_closing: null }, "closing_not_observed"],
  ]) check(`${name} blocks with ${reason}`, roll(o).reasons?.includes(reason), roll(o));
  check("a reward counter that falls is withheld, not negative income", rewardStep({ cumulative_before: "100", cumulative_after: "20", claimed_before: "0" }).withheld?.[0] === "counter_decreased");
  check("a negative collection is withheld", rewardStep({ cumulative_before: "0", cumulative_after: "20", claimed_before: "0", collected: "-5" }).withheld?.[0] === "invalid_collection");
  check("a negative charge cannot raise the net return", netReturn({ capital: "100", gross_gain: "10", charges: [{ kind: "fee", amount: "-5" }] }).withheld?.[0] === "sign_convention");
  check("an empty hold basket is withheld, not worth 0", holdBenchmark({ basket: {}, prices_close: {} }).withheld?.[0] === "empty_basket");
}
{
  // An independent reference in exact fractions (two BigInts, no shared code).
  // The module chains period values. This grows each payment by itself, from
  // the mark it lands on to the end, and adds the results.
  const gcd = (x, y) => { x = x < 0n ? -x : x; while (y) [x, y] = [y, x % y]; return x || 1n; };
  const fr = (n, d = 1n) => { if (d < 0n) { n = -n; d = -d; } const g = gcd(n, d); return [n / g, d / g]; };
  const add = (x, y) => fr(x[0] * y[1] + y[0] * x[1], x[1] * y[1]), mul = (x, y) => fr(x[0] * y[0], x[1] * y[1]), div = (x, y) => fr(x[0] * y[1], x[1] * y[0]);
  const minus = (x, y) => add(x, [-y[0], y[1]]), txt = ([n, d]) => (d === 1n ? `${n}` : `${n}/${d}`);
  const read = (t) => { const [n, d = "1"] = String(t).split("/"), [i, f = ""] = n.split("."); return fr(BigInt(i + f), 10n ** BigInt(f.length) * BigInt(d)); };
  let state = 767;
  const rnd = (n) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; };
  const dec = (lo, hi) => `${lo + rnd(hi - lo)}.${String(rnd(1000)).padStart(3, "0")}`;
  const bad = {}, note = (k, x) => { bad[k] ??= x; }, times = 2000;
  const seen = { fall: 0, out: 0, withheld: 0, mwr: 0, short: 0, full: 0 };
  for (let i = 0; i < times; i++) {
    const n = 1 + rnd(6), names = ["x", "y", "z"].slice(0, 1 + rnd(3)), opening = dec(1, 5000);
    const marks = Array.from({ length: n + 1 }, () => Object.fromEntries(names.map((k) => [k, dec(1, 50)])));
    const cut = [0, ...names.slice(1).map(() => rnd(101)).sort((p, q) => p - q), 100], weights = names.map((_, k) => cut[k + 1] - cut[k]);
    const basket = Object.fromEntries(names.map((k, j) => [k, `${weights[j]}/100`]));
    const grow = (from, to) => names.reduce((t, k, j) => add(t, mul(fr(BigInt(weights[j]), 100n), div(read(marks[to][k]), read(marks[from][k])))), [0n, 1n]);
    const flows = ["0"], paid = [[read(opening), 0]], held = (t) => paid.reduce((v, [m, at]) => add(v, mul(m, grow(at, t))), [0n, 1n]);
    let ratio = [1n, 1n];
    const path = [];
    // What the basket holds of each asset: every payment buys at the weights, on its own mark.
    const short = () => names.some((k, j) => weights[j] && paid.reduce((u, [m, at]) => add(u, div(m, read(marks[at][k]))), [0n, 1n])[0] < 0n);
    let sold = false;
    for (let t = 1; t <= n && !sold; t++) {
      const start = held(t - 1), end = held(t);
      ratio = mul(ratio, div(end, start));
      const f = rnd(3) === 0 ? [0n, 1n] : rnd(3) === 0 ? mul(end, fr(-BigInt(1 + rnd(8)), 10n)) : read(dec(0, 900));
      if (f[0] < 0n) seen.out++;
      flows.push(txt(f)); paid.push([f, t]); path.push({ start_value: txt(start), end_value: txt(end), flow_after: txt(f) });
      sold = short();
    }
    if (sold) {
      seen.short++;
      const b = flowMatchedBenchmark({ opening, basket, marks, flows_after: flows });
      if (b.withheld?.join() !== "benchmark_would_be_short") note("short", { i, b });
      continue;
    }
    seen.full++;
    if (ratio[0] < ratio[1]) seen.fall++;
    const closing = held(n), put = paid.reduce((v, [m]) => add(v, m), [0n, 1n]);
    const want = { closing: txt(closing), strategy_return: txt(minus(ratio, [1n, 1n])), investor_pnl: txt(minus(closing, put)) };
    const same = (r) => Object.entries(want).every(([k, v]) => r[k] === v);
    const got = returns({ opening, periods: path }), bench = flowMatchedBenchmark({ opening, basket, marks, flows_after: flows });
    if (!same(got)) note("returns", { i, got, want });
    if (!same(bench)) note("benchmark", { i, bench, want });
    const cmp = comparePerformance({ opening, periods: path }, bench);
    if (cmp.state !== "comparable" || cmp.excess_pnl !== "0" || cmp.excess_time_weighted !== "0") note("self", { i, cmp });

    const at = rnd(n), change = (p) => returns({ opening, periods: path.map((x, k) => (k === at ? { ...x, ...p } : x)) }).withheld?.join();
    if (change({ flow_after: null }) !== "missing_flow_mark" || flowMatchedBenchmark({ opening, basket, marks, flows_after: flows.map((f, k) => (k === at ? null : f)) }).withheld?.join() !== "missing_flow_mark") note("unknown", { i, at });
    else seen.withheld++;
    if (at < n - 1 && read(path[at].flow_after)[0] !== 0n && change({ flow_after: "0" }) !== "unrecorded_flow") note("dropped", { i, at, path });

    // The money-weighted rate must bracket zero: the investor's flows have opposite signs a hair on each side.
    const investor = [`-${opening}`, ...flows.slice(1).map((f) => txt(mul(read(f), [-1n, 1n])))];
    investor[n] = txt(add(read(investor[n]), held(n)));
    const m = moneyWeighted(investor);
    if (m.unique) {
      seen.mwr++;
      const worth = (g) => investor.reduce((acc, x) => add(mul(acc, g), read(x)), [0n, 1n])[0];
      const g = add(read(m.rate_per_period), [1n, 1n]), hair = [1n, 1000000000n];
      if (!(worth(minus(g, hair)) >= 0n && worth(add(g, hair)) <= 0n)) note("rate", { i, m, investor });
    }
  }
  check(`returns match the fraction reference on ${seen.full} random paths`, !bad.returns && seen.full > 1000, bad.returns);
  check("the flow-matched benchmark matches it too, on baskets of one to three assets", !bad.benchmark, bad.benchmark);
  check(`a withdrawal that would leave the benchmark short of an asset withholds it (${seen.short} paths)`, !bad.short && seen.short > 100, bad.short);
  check("a portfolio that is the benchmark has no excess", !bad.self, bad.self);
  check("one flow that is not known withholds the return and the benchmark", !bad.unknown && seen.withheld === seen.full, bad.unknown);
  check("a flow missing from the record shows as unrecorded, never as performance", !bad.dropped, bad.dropped);
  check(`the money-weighted rate brackets zero to nine places (${seen.mwr} paths)`, !bad.rate && seen.mwr > 1000, bad.rate);
  check("the paths include losses and withdrawals", seen.fall > 200 && seen.out > 200, seen);
  const gap = returns({ opening: "100", periods: [{ start_value: "100", end_value: "110", flow_after: "0" }, { start_value: "210", end_value: "210", flow_after: "0" }] });
  check("100 that arrived without a record is not a gain of 110%", gap.withheld?.join() === "unrecorded_flow" && !("strategy_return" in gap), gap);
  const none = returns({ opening: "100", periods: [{ end_value: "110" }] });
  check("a flow left out means there was none, and a stated start is optional", none.strategy_return === "1/10", none);
  let refused = null; try { pathFromReturns("100", [{ r: "0.1" }, { flow: null }]); } catch (e) { refused = e.message; }
  check("a step with neither a return nor a flow is refused, not skipped", /needs a return or a flow/.test(refused ?? ""), refused);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
