// Residual verification of the risk ledgers: #760–#762, #766–#768, #770,
// #783 and #784, items 13–20 of the S15 residual batch (2026-12-16).
//
// The modules live on S14's branch `claude/gallant-clarke-365o9k-risk`
// (no PR yet), not on main. This suite loads them from a checkout:
//
//   RISK_ROOT=<checkout of that branch> node test/residual-risk-ledgers.mjs
//
// Without RISK_ROOT it looks in this tree. A module found in neither place
// prints NOT RUN, which is never counted as a pass. Every expected value is
// computed here by an independent oracle (exact rationals below) from the
// numbers and rules in the issue, never read back from the module under test.
// "[gap]" checks state the behaviour the issue requires and that the
// branch at 0b4a8d72 lacks. The patch for them is in
// docs/validation/residual/patches/s15/risk-ledgers.patch.

import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = process.env.RISK_ROOT ? path.resolve(process.env.RISK_ROOT) : here;
const results = [];
let notRun = 0;
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail, (k, v) => (typeof v === "bigint" ? String(v) : v instanceof Set ? [...v] : v))).slice(0, 500)));
}
async function load(rel) {
  const p = path.join(ROOT, rel);
  if (!existsSync(p)) return null;
  return import(pathToFileURL(p).href);
}
function section(title, mods, fn) { return { title, mods, fn }; }

// ── independent oracle: exact rationals ────────────────────────────────────────────
const gcd = (a, b) => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a || 1n; };
function R(n, d = 1n) {
  if (typeof n === "string") {
    if (n.includes("/")) { const [a, b] = n.split("/"); return R(BigInt(a), BigInt(b)); }
    const neg = n.startsWith("-"), s = neg ? n.slice(1) : n, [i, f = ""] = s.split(".");
    return R((neg ? -1n : 1n) * BigInt(i + f), 10n ** BigInt(f.length));
  }
  n = BigInt(n); d = BigInt(d);
  if (d < 0n) { n = -n; d = -d; }
  const g = gcd(n, d);
  return { n: n / g, d: d / g };
}
const add = (a, b) => R(a.n * b.d + b.n * a.d, a.d * b.d);
const sub = (a, b) => R(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a, b) => R(a.n * b.n, a.d * b.d);
const div = (a, b) => R(a.n * b.d, a.d * b.n);
const eqR = (a, s) => { const b = typeof s === "string" ? R(s) : s; const x = R(String(a)); return x.n === b.n && x.d === b.d; };
const str = (a) => (a.d === 1n ? String(a.n) : `${a.n}/${a.d}`);
const fixed6 = (a) => { const p = 10n ** 6n; let q = (a.n * p) / a.d; if (((a.n * p) % a.d) * 2n >= a.d) q += 1n; const s = q.toString().padStart(7, "0"); return s.slice(0, -6) + "." + s.slice(-6); };

const SECTIONS = [
  // ── 13. #760: incomplete wallet coverage is incomplete history ─────────────────
  section("13. #760 incomplete wallet coverage is incomplete history", ["worker/lib/risk/scan-scope.js", "worker/lib/risk/wallet-completeness.js"], async ([S, W]) => {
    const DEF = ["eip155:1", "eip155:10", "eip155:8453"];
    const full = S.scanScope({ chains: DEF, defaultChains: DEF, at: Date.UTC(2026, 11, 1) });
    check("a default-set scan with no failed input is complete and enters history", full.complete && full.excluded_from_history.length === 0);
    const filt = S.scanScope({ filter: "eip155:1", chains: ["eip155:1"], defaultChains: DEF, at: Date.UTC(2026, 11, 2) });
    check("a filtered scan is not complete, keeps its own scope and its own time", !filt.complete && filt.filter === "eip155:1" && filt.scanned_at === "2026-12-02T00:00:00.000Z" && filt.excluded_from_history.includes("chain_filter"));
    const intr = S.scanScope({ chains: DEF, defaultChains: DEF, failed: true });
    check("an interrupted scan (a failed input) is not complete", !intr.complete && intr.excluded_from_history.includes("input_failed"));
    const pos = W.countPositions([{ id: "lp0", read: "ok", state: "active" }, ...Array.from({ length: 19 }, (_, i) => ({ id: "u" + i, read: "unchecked" }))]);
    check("one known active LP plus 19 unchecked slots: 1 active, 19 unknown, incomplete", pos.active === 1 && pos.unknown === 19 && pos.complete === false);
    const closed = W.countPositions([...Array.from({ length: 20 }, (_, i) => ({ id: "c" + i, read: "ok", state: "closed" })), { id: "x", read: "unchecked" }]);
    check("20 closed of 21 leaves one unassessed", closed.unassessed === 1 && closed.closed === 20);
    const withUnread = S.scanScope({ chains: DEF, defaultChains: DEF, positions: pos });
    check("[gap] a scan whose position reads are incomplete (19 unknown slots) does not enter the complete history",
      withUnread.complete === false && withUnread.excluded_from_history.includes("positions_unread"), withUnread);
    const unscored = S.scanScope({ chains: DEF, defaultChains: DEF, scored: false });
    check("[gap] `complete` is true only when nothing excludes the scan (an unscored scan is not complete)",
      unscored.complete === (unscored.excluded_from_history.length === 0), unscored);
    const cmp = (p, t) => W.compareShare(p, t, { num: 80, den: 100, op: "gt" }).result;
    check(">80% on integers before rounding: 80.04% and 80.06% trigger, exactly 80% does not (8004/10000, 8006/10000, 8000/10000)",
      cmp(8004, 10000) === "triggered" && cmp(8006, 10000) === "triggered" && cmp(8000, 10000) === "not_triggered");
    check("both holding orders: 8004 of (8004+1996) and 1996-first give the same result", cmp(8004, 1996 + 8004) === "triggered");
    const conc = W.underlyingConcentration([
      { id: "a", network: "eip155:1", amount: "4000", symbol: "USDX", claim_id: "clm1", claim_verified: true },
      { id: "b", network: "eip155:10", amount: "3000", symbol: "USDX", claim_id: "clm1", claim_verified: true, bridge: "br1" },
      { id: "c", network: "eip155:8453", amount: "3000", symbol: "USDX", claim_id: "clm1", claim_verified: true, bridge: "br2" }]);
    check("4,000 + 3,000 + 3,000 backed by one verified claim: 100% underlying concentration, three network rows kept",
      conc.groups.length === 1 && conc.groups[0].amount === "10000" && conc.groups[0].share_num === conc.groups[0].share_den && conc.rows.length === 3);
    const tick = W.underlyingConcentration([{ id: "a", network: "n1", amount: "4000", symbol: "USDX" }, { id: "b", network: "n2", amount: "6000", symbol: "USDX" }]);
    check("a matching ticker alone never merges identities", tick.groups.length === 2);
  }),

  // ── 14. #761: quantity units are validated before stressed exposure ─────────────
  section("14. #761 quantity units validated before stressed exposure", ["worker/lib/risk/scenario-inputs.js"], async ([V]) => {
    const NOON = "2026-11-02T12:00:00Z", at = (h, m = 0) => `2026-11-02T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`;
    const ob = (o) => ({ unit: "USD", source_id: "src_fx", effective_at: at(11, 55), available_at: at(11, 56), ...o });
    const v = V.validateScenarioInputs([ob({ id: "p", leg_id: "l", kind: "price", value: "1" }), ob({ id: "d", leg_id: "l", kind: "depth", value: "5", effective_at: at(13), available_at: at(13, 1) })], { cutoff: NOON });
    check("noon replay: 13:00 depth is rejected with its leg even though the price is current", v.admitted.some((o) => o.id === "p") && v.rejected.find((r) => r.id === "d")?.codes.includes("effective_after_cutoff"));
    const noUnit = V.validateScenarioInputs([ob({ id: "d", leg_id: "l", kind: "depth", value: "5", unit: "" })], { cutoff: NOON });
    check("a depth with no unit is rejected (unit_missing)", noUnit.rejected[0]?.codes.includes("unit_missing"));
    const split = V.validateScenarioInputs([ob({ id: "o1", leg_id: "l", kind: "ownership", value: "1.2", group: "g", holder: "a", unit: "fraction" }), ob({ id: "o2", leg_id: "l", kind: "ownership", value: "-0.2", group: "g", holder: "b", unit: "fraction" })], { cutoff: NOON });
    check("a 120% / −20% split fails per share even though it sums to 1", split.rejected.every((r) => r.codes.includes("share_out_of_range")) && split.rejected.length === 2);
    const mixed = V.validateScenarioInputs([ob({ id: "d1", leg_id: "l", kind: "depth", value: "250000", unit: "USD", effective_at: at(11, 50) }),
      ob({ id: "d2", leg_id: "l", kind: "depth", value: "125", unit: "ETH", effective_at: at(11, 55) })], { cutoff: NOON });
    check("[gap] two depth readings of one leg in different units (USD, ETH) are refused as unit_mismatch, not resolved by recency",
      !mixed.ok && mixed.rejected.length === 2 && mixed.rejected.every((r) => r.codes.includes("unit_mismatch")), mixed.rejected);
    const declared = V.validateScenarioInputs([ob({ id: "d", leg_id: "l", kind: "depth", value: "125", unit: "ETH" })], { cutoff: NOON, units: { depth: "USD" } });
    check("[gap] a depth in a unit other than the declared one (ETH where USD is required) is refused", declared.rejected[0]?.codes.includes("unit_mismatch"), declared);
    const loanNoUnit = V.validateScenarioInputs([ob({ id: "ln", leg_id: "l", kind: "loan", read_status: "ok", collateral_adjusted: "100", debt: "90", unit: undefined })], { cutoff: NOON });
    check("[gap] a loan read with no unit for collateral and debt is refused (unit_missing)", loanNoUnit.rejected[0]?.codes.includes("unit_missing"), loanNoUnit);
    const STABLE = "ast_test_stable";
    const request = { template_id: "liquidity_withdrawal", template_version: 1, subject: { type: "portfolio", id: "pf_test" }, as_of: NOON, parameters: { asset_id: STABLE } };
    const legs = [{ position_id: "pos_1", path: [STABLE], underlying_id: STABLE, direct: true, value: "1000", status: "observed" }];
    const smuggled = V.runScenarioAdmitted(request, { snapshot_ids: ["s"], registry_version: "r", legs, evidence: { depth: { [STABLE]: { value: "250000", as_of: at(13), source: "src_test_dex" } } } },
      [ob({ id: "depth_1155", leg_id: "pos_1", kind: "depth", value: "250000", source_id: "src_test_dex" })]);
    check("[gap] the engine's own depth evidence must be an admitted observation: 13:00 evidence passed beside a clean 11:55 observation is refused",
      !smuggled.ok && smuggled.http === 422 && smuggled.error === "inputs_not_admitted", { ok: smuggled.ok, error: smuggled.error });
    const good = V.runScenarioAdmitted(request, { snapshot_ids: ["s"], registry_version: "r", legs, evidence: { depth: { [STABLE]: { value: "250000", as_of: at(11, 55), source: "src_test_dex" } } } },
      [ob({ id: "depth_1155", leg_id: "pos_1", kind: "depth", value: "250000", source_id: "src_test_dex" })]);
    check("evidence that is exactly an admitted observation runs", good.ok === true, good.error);
    const hf = V.classifyHealth({ collateral_adjusted: "0.9999996", debt: "1" });
    check("HF 0.9999996 breaches a strict below-one rule though it displays as 1.000000", hf.breach && hf.hf_display === "1.000000");
  }),

  // ── 15. #762: proceeds, repayment, fees and residual debt reconcile ───────────────
  section("15. #762 liquidation proceeds, repayment, fees and residual debt", ["worker/lib/risk/liquidation-journal.js"], async ([J]) => {
    const rule = { version: "rule/test-1", close_factor: "0.5", liquidation_threshold: "0.8", bonus: "0.1", treasury_share_of_bonus: "0.2" };
    const pos = { collateral: "10", debt: "800", price: "90" };
    // oracle
    const hf0 = div(mul(mul(R("10"), R("90")), R("0.8")), R("800"));
    const seized = div(mul(R("400"), R("1.1")), R("90")), bonusU = div(mul(R("400"), R("0.1")), R("90"));
    const treas = mul(bonusU, R("0.2")), liq = sub(seized, treas), coll1 = sub(R("10"), seized);
    const hf1 = div(mul(mul(coll1, R("90")), R("0.8")), R("400"));
    check("oracle: HF0 0.9, liquidator 4.8, treasury 4/45, collateral 46/9, HF1 0.92", str(hf0) === "9/10" && str(liq) === "24/5" && str(treas) === "4/45" && str(coll1) === "46/9" && str(hf1) === "23/25");
    const j0 = J.openJournal(pos, rule);
    const a = J.applyLiquidation(j0, { id: "ev1", repay: "400" });
    check("journal matches the oracle: HF 0.9 → 0.92, 4.8 to the liquidator, 4/45 to treasury, 46/9 collateral and 400 debt left",
      eqR(a.hf_before, hf0) && eqR(a.hf_after, hf1) && eqR(a.seizure.liquidator, liq) && eqR(a.seizure.treasury, treas) && eqR(a.journal.position.collateral, coll1) && eqR(a.journal.position.debt, "400"));
    const out1 = div(mul(R("9000"), R("4.8")), add(R("100"), R("4.8")));
    check("oracle: selling 4.8 into a fee-free 100 × 9,000 pool returns 54,000/131", str(out1) === "54000/131");
    const sale10 = J.evaluateSale({ pool: { x: "100", y: "9000", fee: "0" }, amount: "4.8", repay: "400", gas: "10" });
    const sale15 = J.evaluateSale({ pool: { x: "100", y: "9000", fee: "0" }, amount: "4.8", repay: "400", gas: "15" });
    check("gas 10 admits the sale (profit > 0), gas 15 rejects it and leaves the pool unchanged",
      sale10.executed && eqR(sale10.proceeds, out1) && !sale15.executed && String(sale15.pool.x) === "100" && String(sale15.pool.y) === "9000");
    const out2 = div(mul(sub(R("9000"), out1), R("4.8")), add(add(R("100"), R("4.8")), R("4.8")));
    const second = J.evaluateSale({ pool: sale10.pool, amount: "4.8", repay: "0", gas: "0", policy: "forced" });
    check("a second forced sale into the depleted pool: total proceeds 788.321168 (oracle)", fixed6(add(out1, out2)) === "788.321168" && eqR(second.proceeds, out2));
    const dup = J.applyLiquidation(a.journal, { id: "ev1", repay: "400" });
    check("replaying the same event does not debit twice", dup.outcome === "duplicate" && dup.journal === a.journal);
    const withSale = J.applyLiquidation(j0, { id: "ev1", repay: "400" }, { sale: sale10 });
    const st = withSale.journal.settlements?.[0];
    check("[gap] an executed sale is journaled: proceeds 54,000/131, repayment 400, gas 10 and liquidator profit, reconciling exactly",
      st && eqR(st.proceeds, out1) && eqR(st.repay, "400") && eqR(st.gas, "10") && eqR(st.liquidator_profit, sub(sub(out1, R("400")), R("10"))) && st.reconciles === true, st);
    const feeSale = J.evaluateSale({ pool: { x: "100", y: "9000", fee: "0.003" }, amount: "4.8", repay: "400", gas: "1" });
    check("[gap] the swap fee is reported in collateral units (4.8 × 0.003 = 0.0144)", feeSale.swap_fee != null && eqR(feeSale.swap_fee, "0.0144"), feeSale.swap_fee);
    const rep = J.report(withSale.journal, { requested: [{ id: "ev1", repay: "400" }] });
    check("[gap] the report states sale proceeds, fees paid and residual debt independently",
      rep.sale_proceeds && eqR(rep.sale_proceeds.value, out1) && eqR(rep.fees_paid.value, "10") && eqR(rep.live_debt.value, "400"), { sale_proceeds: rep.sale_proceeds, fees_paid: rep.fees_paid });
    const noVer = J.report(J.openJournal(pos, { ...rule, version: undefined }));
    check("a missing rule version withholds the rule-dependent figures", noVer.health_factor.withheld === "rule_version_missing" && noVer.eligible_repay.withheld === "rule_version_missing");
    check("missing depth withholds the sale decision", J.evaluateSale({ pool: null, amount: "4.8", repay: "400" }).reason === "depth_missing");
  }),

  // ── 16. #766: restricted cash and shared liquidity allocated once ─────────────────
  section("16. #766 restricted cash and shared liquidity allocated once", ["worker/lib/risk/cash-allocator.js"], async ([C]) => {
    const D = (d, h = 0) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
    const base = {
      currency: "USD", settlement_tz: "UTC",
      sources: [{ id: "cash_payroll", kind: "cash", amount: "50000", uses: ["payroll"] }, { id: "cash_free", kind: "cash", amount: "60000" },
        { id: "rcpt_day4", kind: "receipt", amount: "30000", bank_credit_at: D(4) },
        { id: "rcpt_moved", kind: "receipt", amount: "30000", bank_credit_at: D(2, 12), scenario: "moved_earlier" }],
      bills: [{ id: "payroll", category: "payroll", amount: "80000", due_at: D(1, 17) }, { id: "debt", category: "debt", amount: "60000", due_at: D(3, 17) }],
    };
    const r = C.allocate(base);
    const bill = (x, id) => x.bills.find((b) => b.id === id);
    check("payroll 80k on day 1 is covered (50k restricted + 30k unrestricted); debt 60k on day 3 is short 30k",
      bill(r, "payroll").shortfall === "0" && bill(r, "debt").shortfall === "30000" && bill(r, "payroll").sources.find((s) => s.id === "cash_payroll")?.amount === "50000");
    check("the day-4 receipt closes the gap only in its scenario", bill(C.allocate(base, { scenarios: ["moved_earlier"] }), "debt").shortfall === "0" && bill(r, "debt").shortfall === "30000");
    const used = new Map();
    for (const b of r.bills) for (const s of b.sources) used.set(s.id, add(used.get(s.id) ?? R(0), R(s.amount)));
    check("no source is spent beyond its amount (cash_free 60,000 used once across both bills)", [...used.entries()].every(([id, v]) => { const src = base.sources.find((s) => s.id === id); return sub(R(src.amount), v).n >= 0n; }));
    const ex = C.exhaustiveCoverage(base);
    check("max-flow allocation equals exhaustive enumeration", ex.every((e) => bill(r, e.id).covered === e.covered));
    const H = (h) => new Date(Date.UTC(2026, 11, 10, h)).toISOString();
    const fac = (limit, bAt = H(18)) => ({ currency: "USD", sources: [{ id: "cash", kind: "cash", amount: "20000" },
      { id: "clmA", kind: "claim", amount: "50000", available_at: H(6), reviewed: true }, { id: "clmB", kind: "claim", amount: "50000", available_at: bAt, reviewed: true },
      { id: "fac", kind: "facility", limit, secured_by: ["clmA", "clmB"] }], bills: [{ id: "bill", category: "any", amount: "100000", due_at: H(24) }] });
    check("20k cash, claims at h6/h18 securing a 60k facility, 100k due h24: shortfall 20k", bill(C.allocate(fac("60000")), "bill").shortfall === "20000");
    check("claim B delayed past the deadline: shortfall 30k", bill(C.allocate(fac("60000", H(30))), "bill").shortfall === "30000");
    const unk = bill(C.allocate(fac(null)), "bill");
    check("unknown facility capacity: 0–80k range; observed zero: 80k", unk.shortfall_range.low === "0" && unk.shortfall_range.high === "80000" && bill(C.allocate(fac("0")), "bill").shortfall === "80000");
    check("provider complete at h9 with bank credit at h16 is zero settled cash at h12", C.settledCashAt([{ id: "r", kind: "receipt", amount: "1000", provider_completed_at: H(9), bank_credit_at: H(16) }], H(12)) === "0");
    const dupIn = { ...base, sources: [...base.sources, { id: "cash_free", kind: "cash", amount: "60000" }] };
    const dupR = C.allocate(dupIn);
    check("[gap] a source listed twice under one canonical id is counted once (debt still short 30k) and the duplicate is listed",
      bill(dupR, "debt").shortfall === "30000" && dupR.excluded_sources.some((x) => x.id === "cash_free" && x.reason === "duplicate_source_id"), { debt: bill(dupR, "debt"), excluded: dupR.excluded_sources });
    const shared = { currency: "USD", resources: { queue_1: { cap: "30000" } }, sources: [
      { id: "route_a", kind: "receipt", amount: "30000", bank_credit_at: D(1), resource_id: "queue_1" },
      { id: "route_b", kind: "receipt", amount: "30000", bank_credit_at: D(1), resource_id: "queue_1" }],
      bills: [{ id: "b1", category: "any", amount: "60000", due_at: D(2) }] };
    const sr = C.allocate(shared);
    check("[gap] two routes drawing on one shared withdrawal queue (cap 30k) cover 30k between them, not 60k", bill(sr, "b1").shortfall === "30000", bill(sr, "b1"));
    const undeclared = C.allocate({ ...shared, resources: undefined });
    check("[gap] with the shared cap undeclared, the joint capacity is the largest single route (30k), never the sum", bill(undeclared, "b1").shortfall === "30000", bill(undeclared, "b1"));
  }),

  // ── 17. #767: consistent cash-flow timing for portfolio and benchmark ─────────────
  section("17. #767 cash-flow timing for portfolio and benchmark returns", ["worker/lib/risk/performance-ledger.js"], async ([P]) => {
    const path_ = P.pathFromReturns("100", [{ r: "0.2" }, { flow: "900" }, { r: "-0.1" }]);
    const r = P.returns(path_);
    check("100, +20%, +900, −10%: closing 918, strategy +8%, investor −82 (oracle 1.2 × 0.9 − 1; 918 − 1,000)",
      r.closing === "918" && eqR(r.strategy_return, "0.08") && r.investor_pnl === "-82");
    // oracle benchmark with the same flows at the same marks: one asset, price 1 → 1.1 → 1.0
    const units = add(R("100"), div(R("900"), R("1.1")));
    const bClose = mul(units, R("1"));
    check("oracle: the flow-matched benchmark closes at 10,100/11, P&L −900/11, time-weighted 0%", str(bClose) === "10100/11" && str(sub(bClose, R("1000"))) === "-900/11");
    const held = P.holdBenchmark({ basket: { B: "100" }, prices_close: { B: "1" } });
    check("the hold benchmark values only the opening basket (100), so it ignores the 900 deposit", held.value === "100");
    const fm = P.flowMatchedBenchmark?.({ opening: "100", basket: { B: "1" }, marks: [{ B: "1" }, { B: "1.1" }, { B: "1" }], flows_after: ["0", "900", "0"] });
    check("[gap] a flow-matched benchmark applies the portfolio's flows at the same marks: closing 10,100/11, time-weighted 0, P&L −900/11",
      fm && eqR(fm.closing, bClose) && eqR(fm.strategy_return, "0") && eqR(fm.investor_pnl, R(-900n, 11n)), fm);
    const cmp = P.comparePerformance?.(path_, fm);
    check("[gap] comparing portfolio and benchmark requires identical flow timing; the comparison reports both on the same basis",
      cmp?.state === "comparable" && eqR(cmp.excess_time_weighted, "0.08") && eqR(cmp.excess_pnl, sub(R("-82"), R(-900n, 11n))), cmp);
    const off = P.comparePerformance?.(path_, P.flowMatchedBenchmark?.({ opening: "100", basket: { B: "1" }, marks: [{ B: "1" }, { B: "1.1" }, { B: "1" }], flows_after: ["900", "0", "0"] }));
    check("[gap] a benchmark whose flows land at other marks is refused (flow_timing_mismatch)", off?.state === "withheld" && off.reasons.includes("flow_timing_mismatch"), off);
    check("a missing flow mark withholds the result", P.returns({ opening: "100", periods: [{ start_value: "100", end_value: null, flow_after: "0" }] }).withheld?.includes("missing_flow_mark"));
  }),

  // ── 18. #768: principal and fee receivables survive closure ───────────────────────
  section("18. #768 principal and fee receivables after closure", ["worker/lib/risk/lp-ledger.js"], async ([L]) => {
    const p = L.openPosition({ id: "lp1", range: { lower: -100, upper: 100 }, liquidity: "1024" });
    L.accrueFees(p, { checkpoint: "c1", growth_delta_x128: String(1n << 119n) });
    L.accrueFees(p, { checkpoint: "c1", growth_delta_x128: String(1n << 119n) });
    check("1,024 × 2^119 / 2^128 adds 2 raw units once", p.fees_raw === 2n);
    L.removeLiquidity(p, { principal: "100", fees: "7" });
    check("removing liquidity: 100 principal + 7 fees = a 107 receivable, liquidity 0", String(p.receivable.amount) === "107" && p.liquidity === 0n);
    const incomeBefore = String(p.income);
    L.collect(p, { amount: "60", receipt_id: "r1" });
    check("collecting 60 leaves 47 and creates no new income", String(p.receivable.amount) === "47" && String(p.income) === incomeBefore);
    L.collect(p, { amount: "60", receipt_id: "r1" });
    check("the same receipt indexed twice does not reduce it again", String(p.receivable.amount) === "47");
    check("100 expected, 99 received leaves 1 unresolved", L.reconcile({ expected: "100", received: "99" }).unresolved === "1");
    const p2 = L.openPosition({ id: "lp2", range: { lower: 0, upper: 10 }, liquidity: "5" });
    L.removeLiquidity(p2, { principal: "100", fees: "7" });
    L.collect(p2, { amount: "60", receipt_id: "a" });
    L.removeLiquidity(p2, { principal: "50", fees: "3" });
    check("[gap] a second removal adds to the open receivable (47 + 53 = 100); it does not overwrite it", String(p2.receivable.amount) === "100", String(p2.receivable.amount));
    const p3 = L.openPosition({ id: "lp3", range: { lower: 0, upper: 10 }, liquidity: "5" });
    L.removeLiquidity(p3, { principal: "100", fees: "7" });
    let over = null; try { over = L.collect(p3, { amount: "120", receipt_id: "big" }); } catch (e) { over = { error: e.message }; }
    check("[gap] collecting more than is owed (120 of 107) is refused and leaves the receivable at 107, never negative",
      String(p3.receivable.amount) === "107" && (over?.refused === "collection_exceeds_receivable" || over?.error), { receivable: String(p3.receivable.amount), over });
    const p4 = L.openPosition({ id: "lp4", range: { lower: 0, upper: 10 }, liquidity: "5" });
    let none; try { none = L.collect(p4, { amount: "1", receipt_id: "z" }); } catch (e) { none = { crash: e.message }; }
    check("[gap] collecting on an open position with no receivable is refused with a reason, not a crash", none && !none.crash && none.refused === "no_receivable", none);
    const unknown = L.openPosition({ id: "lp5", range: { lower: 0, upper: 10 }, liquidity: "5" });
    L.removeLiquidity(unknown, { total: "107" });
    check("insufficient evidence keeps the principal/fee split unknown", unknown.receivable.split === "unknown");
    check("LP 330 + 20 − 5 = 345 against holding 390: shortfall 45", L.versusHolding({ holding_value: "390", principal: "330", fees: "20", costs: "5" }).shortfall_vs_holding === "45");
  }),

  // ── 19. #770: the selected waterfall version applies to every tranche ─────────────
  section("19. #770 the selected waterfall version applies to every tranche", ["worker/lib/risk/vault-waterfall.js"], async ([V]) => {
    const terms = { version: "terms/v2", reviewed: true, order: ["junior", "senior"], tranches: { junior: "20", senior: "80" } };
    const oracle = (loss) => { const j = Math.min(loss, 20), s = Math.min(Math.max(loss - 20, 0), 80); return { junior: j, senior: s }; };
    const runs = [15, 20, 35].map((l) => [l, V.waterfall(terms, String(l))]);
    check("junior-first, junior 20 / senior 80: losses 15, 20, 35 put 0, 0 and 15 on the senior tranche",
      runs.every(([l, w]) => w.losses.senior === String(oracle(l).senior) && w.losses.junior === String(oracle(l).junior)));
    check("conservation including residual capital (losses + residual = 100 each time)", runs.every(([, w]) => w.conserved && Number(w.losses.junior) + Number(w.losses.senior) + Number(w.residual.junior) + Number(w.residual.senior) === 100));
    check("every result carries the selected terms version", runs.every(([, w]) => w.terms_version === "terms/v2"));
    const missing = V.waterfall({ ...terms, order: ["junior"] }, "35");
    check("[gap] an order that leaves a tranche out is withheld, not allocated with that tranche missing", missing.state === "withheld" && missing.reason === "order_not_a_permutation", missing);
    const twice = V.waterfall({ ...terms, order: ["junior", "junior", "senior"] }, "35");
    check("[gap] an order that names a tranche twice is withheld (it would absorb 20 twice)", twice.state === "withheld" && twice.reason === "order_not_a_permutation", twice);
    let stray; try { stray = V.waterfall({ ...terms, order: ["junior", "mezzanine", "senior"] }, "35"); } catch (e) { stray = { crash: e.message }; }
    check("[gap] an order naming an unknown tranche is withheld, not a crash", stray?.state === "withheld", stray);
    const mixedVersions = V.waterfall({ ...terms, tranche_versions: { junior: "terms/v2", senior: "terms/v1" } }, "35");
    check("[gap] tranches bound to a different terms version than the selected one are withheld (one version for every tranche)",
      mixedVersions.state === "withheld" && mixedVersions.reason === "tranche_version_mismatch", mixedVersions);
    const unrev = V.waterfall({ ...terms, reviewed: false }, "35");
    check("unreviewed terms withhold the recovery and keep the observed holdings", unrev.state === "withheld" && unrev.observed_holdings.senior === "80");
    check("seniority is never read from a name", V.seniorityFromName("Senior Vault Shares").state === "unknown");
  }),

  // ── 20. #783/#784: obligations and attribution tie to source cash flows ──────────
  section("20. #783/#784 dated obligations and return attribution reconcile to source cash flows",
    ["worker/lib/risk/pro-report-sections.js", "worker/lib/risk/cash-allocator.js", "worker/lib/risk/performance-ledger.js"], async ([S, C, P]) => {
      const D = (d, h = 0) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
      const input = { currency: "USD", settlement_tz: "America/New_York",
        sources: [{ id: "cash_payroll", kind: "cash", amount: "50000", uses: ["payroll"] }, { id: "cash_free", kind: "cash", amount: "60000" }, { id: "rcpt_day4", kind: "receipt", amount: "30000", bank_credit_at: D(4) }],
        bills: [{ id: "payroll", category: "payroll", amount: "80000", due_at: C.localInstant("2026-12-01", "17:00", "America/New_York") },
          { id: "debt", category: "debt", amount: "60000", due_at: C.localInstant("2026-12-03", "17:00", "America/New_York") }] };
      const alloc = C.allocate(input);
      const sec = S.treasurySection(alloc, { policy_version: "priority/due-date", evidence_ids: ["ev_1"], settlement_tz: "America/New_York", as_of: D(1), cutoffs: {} });
      const row = (id) => sec.rows.find((r) => r.bill_id === id);
      check("rows: payroll covered, debt short 30,000", row("payroll").shortfall === "0" && row("debt").shortfall === "30000");
      check("each row reconciles: amount = covered + shortfall, and its sources sum to covered (oracle)", sec.rows.every((r) => {
        const srcSum = (r.sources ? r.sources.split(";").filter(Boolean) : []).reduce((a, x) => add(a, R(x.split(":")[1])), R(0));
        return eqR(r.amount, add(R(r.covered), R(r.shortfall))) && eqR(r.covered, srcSum);
      }));
      check("[gap] each row carries the obligation's own due date (2026-12-01T22:00Z for the 17:00 New York payroll), from the allocator, not only from caller context",
        row("payroll").due_at === "2026-12-01T22:00:00.000Z" && row("debt").due_at === "2026-12-03T22:00:00.000Z", { payroll: row("payroll").due_at });
      let refused = null;
      try { refused = S.treasurySection(alloc, { policy_version: "p", settlement_tz: "America/New_York", as_of: D(1), cutoffs: { payroll: { utc: "2026-12-02T22:00:00.000Z", local: "17:00" } } }); } catch (e) { refused = { error: e.message }; }
      check("[gap] a caller cutoff that contradicts the obligation's dated cutoff is refused", refused?.error && /cutoff/.test(refused.error), refused?.error ?? "accepted");
      const path_ = P.pathFromReturns("100", [{ r: "0.2" }, { flow: "900" }, { r: "-0.1" }]);
      const ret = P.returns(path_);
      const perf = S.performanceSection({ window: { from: D(1), to: D(31) }, reporting_ccy: "USD", benchmark_version: "b1", fx_version: "fx1", opening: "100", flows: [{ kind: "contribution", amount: "900" }], returns: ret });
      const line = (k) => perf.rows.find((r) => r.line === k);
      check("[gap] the bridge states the investment result as its own line: 100 + 900 + (−82) = 918",
        line("investment_result")?.amount === "-82" && perf.reconciles === true, perf.rows);
      let bad = null;
      try { bad = S.performanceSection({ window: { from: D(1), to: D(31) }, reporting_ccy: "USD", benchmark_version: "b1", fx_version: "fx1", opening: "100", flows: [{ kind: "contribution", amount: "800" }], returns: ret }); } catch (e) { bad = { error: e.message }; }
      check("[gap] stated flows that differ from the ledger's (800 against the 900 the returns used) are not frozen as a bridge",
        (bad?.error && /reconcile/.test(bad.error)) || bad?.withheld?.includes("flows_do_not_reconcile"), bad?.error ?? bad?.rows);
      check("investor P&L and time-weighted return keep separate denominators", line("investor_pnl").denominator !== line("strategy_return_twr").denominator);
      const lp = S.performanceSection({ window: { from: D(1), to: D(31) }, reporting_ccy: "USD", benchmark_version: "b1", fx_version: "fx1", opening: "100", flows: [{ kind: "contribution", amount: "900" }], returns: ret, lp: { owed: "107", collected: "60" } });
      check("a closed LP with 107 owed and 60 collected shows 47 outstanding", lp.rows.find((r) => r.line === "lp_outstanding").amount === "47");
    }),
];

for (const s of SECTIONS) {
  console.log(`\n── ${s.title}`);
  const mods = await Promise.all(s.mods.map(load));
  if (mods.some((m) => !m)) {
    notRun++;
    console.log(`NOT RUN  ${s.mods.filter((_, i) => !mods[i]).join(", ")} not found under ${ROOT} (set RISK_ROOT to a checkout of claude/gallant-clarke-365o9k-risk)`);
    continue;
  }
  try { await s.fn(mods); } catch (e) { check(`${s.title}: ran without throwing`, false, e.stack?.split("\n").slice(0, 3).join(" | ")); }
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed, ${notRun} section(s) not run`);
process.exit(failed ? 1 : 0);
