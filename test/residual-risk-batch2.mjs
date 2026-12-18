// Residual verification, S15 batch 2 (2026-12-16): S14's risk ledgers
// (#761–#771, #783, #784) and the #509 liquidation reference case.
//
//   RISK_ROOT=<checkout of claude/gallant-clarke-365o9k-risk>   (S14, no PR)
//   LIQ_ROOT=<checkout of DeFiScoring/website#704's head>        (S08, #509)
//
// A module found under neither root prints NOT RUN, never PASS. Expected
// values are the issues' own numbers, recomputed here in exact rationals.
// "[gap]" checks fail on the branch as it stands and pass with
// docs/validation/residual/patches/s15/risk-ledgers-b2.patch applied.
import path from "node:path";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RISK = process.env.RISK_ROOT ? path.resolve(process.env.RISK_ROOT) : here;
const LIQ = process.env.LIQ_ROOT ? path.resolve(process.env.LIQ_ROOT) : here;
const results = [];
let notRun = 0;
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail, (k, v) => (typeof v === "bigint" ? String(v) : v))).slice(0, 500)));
}
const load = async (root, rel) => { const p = path.join(root, rel); return existsSync(p) ? import(pathToFileURL(p).href) : null; };

// exact rationals (independent oracle)
const gcd = (a, b) => { a = a < 0n ? -a : a; b = b < 0n ? -b : b; while (b) [a, b] = [b, a % b]; return a || 1n; };
const R = (s) => { if (typeof s === "bigint") return { n: s, d: 1n }; if (String(s).includes("/")) { const [a, b] = String(s).split("/"); return norm(BigInt(a), BigInt(b)); }
  const neg = String(s).startsWith("-"), t = neg ? String(s).slice(1) : String(s), [i, f = ""] = t.split("."); return norm((neg ? -1n : 1n) * BigInt(i + f), 10n ** BigInt(f.length)); };
const norm = (n, d) => { if (d < 0n) { n = -n; d = -d; } const g = gcd(n, d); return { n: n / g, d: d / g }; };
const eqR = (a, b) => { const x = R(String(a)), y = typeof b === "object" ? b : R(String(b)); return x.n === y.n && x.d === y.d; };

const S = (title, root, mods, fn) => ({ title, root, mods, fn });
const SECTIONS = [
  S("3/21. #767 internal transfers and sign conventions", RISK, ["worker/lib/risk/performance-ledger.js"], async ([P]) => {
    const V = { source: "s", charges: "c", benchmark: "b", policy: "p" };
    const rf = (lines, observed) => P.rollForward({ boundary_version: "bnd_1", opening: "1000", reporting_ccy: "USD", versions: V, observed_closing: observed, lines });
    check("a matched internal transfer (+500/−500) leaves 1,000 unchanged after a 5 cost: 995",
      rf([{ kind: "internal_transfer", amount: "500" }, { kind: "internal_transfer", amount: "-500" }, { kind: "trading_cost", amount: "5" }], "995").computed_closing === "995");
    const un = rf([{ kind: "internal_transfer", amount: "500" }], "1000");
    check("[gap] an unmatched internal transfer (+500 with no −500) blocks the comparison instead of vanishing",
      un.comparison.state === "blocked" && un.comparison.reasons.includes("unmatched_internal_transfer"), un.comparison);
    const ret = P.returns(P.pathFromReturns("1000", [{ r: "0.1" }, { flow: "-500" }, { r: "0" }]));
    check("returns(): a withdrawal is a negative flow (1,000 +10% then −500 → 600)", ret.closing === "600" && ret.contributed === "500");
    const wd = rf([{ kind: "withdrawal", amount: "-500" }], "500");
    check("[gap] a withdrawal written with the returns() sign (−500) is not turned into an inflow (+500); mixed signs block",
      wd.computed_closing !== "1500" && wd.comparison.state === "blocked" && wd.comparison.reasons.includes("sign_convention"), wd);
    check("a withdrawal stated as a positive outflow (500) closes at 500", rf([{ kind: "withdrawal", amount: "500" }], "500").computed_closing === "500");
    check("investor flows: 100 + 900 deposit, 918 closing → −82 with TWR +8%", (() => { const r = P.returns(P.pathFromReturns("100", [{ r: "0.2" }, { flow: "900" }, { r: "-0.1" }])); return r.investor_pnl === "-82" && eqR(r.strategy_return, "0.08"); })());
  }),
  S("22. #767 benchmark uses the same period and cash-flow timing", RISK, ["worker/lib/risk/performance-ledger.js"], async ([P]) => {
    const path_ = P.pathFromReturns("100", [{ r: "0.2" }, { flow: "900" }, { r: "-0.1" }]);
    const fm = P.flowMatchedBenchmark?.({ opening: "100", basket: { B: "1" }, marks: [{ B: "1" }, { B: "1.1" }, { B: "1" }], flows_after: ["0", "900", "0"] });
    check("flow-matched benchmark exists and is comparable on the same marks", P.comparePerformance?.(path_, fm)?.state === "comparable");
    const short = P.flowMatchedBenchmark?.({ opening: "100", basket: { B: "1" }, marks: [{ B: "1" }, { B: "1.1" }], flows_after: ["0", "900"] });
    check("a benchmark over a shorter period (one sub-period against two) is refused", P.comparePerformance?.(path_, short)?.reasons?.includes("flow_timing_mismatch"));
  }),
  S("6/9/10/11. #761 common cutoff, timestamps first, units, eligibility", RISK, ["worker/lib/risk/scenario-inputs.js"], async ([V]) => {
    const NOON = "2026-11-02T12:00:00Z", at = (h, m = 0) => `2026-11-02T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`;
    const ob = (o) => ({ unit: "USD", source_id: "src_1", effective_at: at(11, 55), available_at: at(11, 56), ...o });
    const loans = V.validateScenarioInputs([ob({ id: "ln_a", leg_id: "a", kind: "loan", read_status: "ok", collateral_adjusted: "100", debt: "90" }),
      ob({ id: "ln_b", leg_id: "b", kind: "loan", read_status: "ok", collateral_adjusted: "100", debt: "90", effective_at: at(12, 1), available_at: at(12, 2) })], { cutoff: NOON });
    check("6: loans are valued at one cutoff: a loan read at 12:01 is rejected for the noon decision, the 11:55 one admitted",
      loans.admitted.map((o) => o.id).join() === "ln_a" && loans.rejected[0]?.codes.includes("effective_after_cutoff"));
    let threw = null, out;
    try { out = V.validateScenarioInputs([ob({ id: "d", leg_id: "a", kind: "depth", value: "not-a-number", effective_at: at(13) })], { cutoff: NOON }); } catch (e) { threw = e.message; }
    check("9: a late observation with a malformed quantity is rejected for both, without the quantity being computed (no throw)",
      !threw && out.rejected[0].codes.includes("effective_after_cutoff") && out.rejected[0].codes.includes("not_decimal"), threw ?? out.rejected);
    const mixed = V.validateScenarioInputs([ob({ id: "p1", leg_id: "a", kind: "price", value: "1", unit: "USD" }), ob({ id: "p2", leg_id: "a", kind: "price", value: "0.0005", unit: "ETH", effective_at: at(11, 50) })], { cutoff: NOON });
    check("10: one leg priced in USD and in ETH is refused as unit_mismatch", mixed.rejected.length === 2 && mixed.rejected.every((r) => r.codes.includes("unit_mismatch")), mixed.rejected);
    const cov = V.lendingCoverage([{ leg_id: "ok_breach", read_status: "ok", collateral_adjusted: "900", debt: "1000" }, { leg_id: "failed", read_status: "failed", collateral_adjusted: "1", debt: "999999" }]);
    check("11: a loan that fails eligibility (failed read) is excluded from stressed exposure: 1,000, not 1,000,999",
      cov.affected_exposure === "1000" && cov.unassessed[0].leg_id === "failed" && cov.affected_exposure_scope === "assessed_loans_only");
  }),
  S("12–14. #762 market impact, repayment within proceeds, residual debt", RISK, ["worker/lib/risk/liquidation-journal.js"], async ([J]) => {
    const one = J.swapExactIn({ x: "100", y: "9000", fee: "0" }, "4.8");
    const spot = R("90");
    check("12: selling 4.8 into 100 × 9,000 returns 54,000/131 (≈ 412.21), below 4.8 × spot 90 = 432: impact is applied",
      eqR(one.out, "54000/131") && (54000n * 1n < 432n * 131n) && spot.n === 90n);
    const forced = J.evaluateSale({ pool: { x: "100", y: "500", fee: "0" }, amount: "4.8", repay: "400", gas: "0" });
    check("13: a sale whose proceeds (2,400/104.8 ≈ 22.9) cannot cover repayment 400 is not executed", forced.executed === false);
    const j = J.openJournal({ collateral: "10", debt: "800", price: "90" }, { version: "r1", close_factor: "0.5", liquidation_threshold: "0.8", bonus: "0.1", treasury_share_of_bonus: "0.2" });
    const a = J.applyLiquidation(j, { id: "e1", repay: "400" });
    const rep = J.report(a.journal);
    check("14: after repaying 400 of 800, 400 live debt remains on the journal and in the report", eqR(a.journal.position.debt, "400") && eqR(rep.live_debt.value, "400"));
    const nf = J.applyLiquidation(j, { id: "e2", repay: "400" }, { sale: forced });
    check("14: a refused sale leaves the full 800 debt and collateral untouched", nf.outcome === "not_executed" && eqR(nf.journal.position.debt, "800"));
  }),
  S("12–14/30. #509 reference case (S08's #704)", LIQ, ["validation/lib/liquidation-reference.js"], async ([L]) => {
    const r2 = L.simulate(L.REFERENCE_SCENARIOS.R2_depth_exhausted());
    check("30: R2 reproduces the hand-computed table: shortfall 228.75, reserve 50, bad debt 178.75",
      r2.results.shortfall === "228.75" && r2.results.reserve_drawdown === "50" && r2.results.bad_debt === "178.75", r2.results);
    check("30: the run is deterministic (same inputs, same output)", JSON.stringify(L.simulate(L.REFERENCE_SCENARIOS.R2_depth_exhausted())) === JSON.stringify(r2));
    check("13: reserve drawdown never exceeds the reserve (min(50, 228.75))", eqR(r2.results.reserve_drawdown, "50"));
    check("14: bad debt is the shortfall left after the reserve, and debt stays on the positions", eqR(r2.results.bad_debt, "178.75") && r2.results.positions_after.some((p) => !eqR(p.debt, "0")));
    const r1 = L.simulate(L.REFERENCE_SCENARIOS.R1_all_clear());
    const l1 = r1.liquidations[0];
    // A sells 5.833… collateral at p = 90: first 5 at 0.98 × 90, the rest at 0.97 × 90.
    check("12: proceeds walk the depth ladder at each level's price (market impact), not at the oracle price",
      l1 && R(l1.proceeds).n * R(l1.seize).d < R("90").n * R(l1.seize).n * R(l1.proceeds).d, l1);
    check("R5 missing depth is insufficient, never a number", L.simulate(L.REFERENCE_SCENARIOS.R5_missing_depth()).state === "insufficient");
    check("49: the output says it is a scenario result, not a probability or forecast", /not a probability or forecast/.test(r2.basis));
  }),
  S("15. #763 rule-effective times affect only exposed positions", RISK, ["worker/lib/risk/governed-change.js"], async ([G]) => {
    const T = (d, h = 0) => `2026-11-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00Z`;
    const BASE = { dep_main: { liquidation_threshold: "0.8", ltv: "0.75" }, dep_other: { liquidation_threshold: "0.8", ltv: "0.75" } };
    const EV = (o = {}) => ({ id: "gce_1", deployment_id: "dep_main", asset_category: "eth_like", parameter: "liquidation_threshold", old: "0.8", new: "0.795", status: "executed", effective_version: "v12",
      lifecycle: { proposed_at: T(1), authorized_at: T(3), executed_at: T(5), effective_at: T(5), observed_at: T(1, 2) }, evidence_ids: ["evd_1"], account_modes_excluded: ["emode_stable"], ...o });
    const POS = (o) => ({ deployment_id: "dep_main", asset_category: "eth_like", account_mode: "default", collateral: "200000", ...o });
    check("headroom 200,000 × 0.8 − 159,600 = +400; at 0.795 = −600", JSON.stringify(G.headroom("200000", "159600", "0.8")) === '{"value":"400","status":"clear"}' && G.headroom("200000", "159600", "0.795").value === "-600");
    const at5 = G.reassess({ event: EV(), at: T(5), base_rules: BASE, policy_revision: "pol", snapshot_id: "s5", positions: [POS({ id: "p", debt: "159600" })] });
    check("a snapshot exactly at the effective time is reassessed (the rule applies from that instant)", at5.alerts.length === 1, at5.excluded);
    const r = G.reassess({ event: EV(), at: T(6), base_rules: BASE, policy_revision: "pol", snapshot_id: "s6", positions: [POS({ id: "hit", debt: "159600" }), POS({ id: "other", debt: "159600", deployment_id: "dep_other" }), POS({ id: "btc", debt: "159600", asset_category: "btc_like" })] });
    check("positions on another deployment or category are excluded with reasons, only the exposed one alerts", r.alerts.map((a) => a.position_id).join() === "hit" && r.excluded.length === 2);
  }),
  S("16/17. #764 exact share class, recoverability apart from NAV", RISK, ["worker/lib/risk/claim-dossier.js"], async ([C]) => {
    const cutoff = "2026-12-10T00:00:00Z";
    const hist = (cat) => [{ category: cat, effective_at: "2026-01-01T00:00:00Z", recorded_at: "2026-01-01T00:00:00Z" }];
    const att = { assets_at: "2026-12-09T00:00:00Z", reviewer: "rev_a", vintage: "2026-12-09", liabilities: true, priority: true, segregation: "segregated", seniority: "senior", net_backing: "1.02", recovery_low_pct: "90", recovery_high_pct: "100" };
    const d = (inst) => ({ instrument: inst, holder: { id: "h", category_history: hist("qualified_purchaser"), verified: true }, balance: "100000", register: { status: "consistent", reviewer: "rev_a", vintage: "2026-12-09" },
      attestation: att, nav: { as_of: "2026-12-09T12:00:00Z", max_age_hours: 24 }, freeze: { applies: false }, permission: { expires_at: "2027-01-01T00:00:00Z" }, agreement: { available: true },
      payment_destination: "acct_1", remedies: "doc", data_rights: { redistribution: "not_permitted" } });
    const classA = C.evaluateDossier(d({ id: "ins_rwa_A", kind: "rwa_share", eligible_categories: ["qualified_purchaser"], route_limit: "500000" }), { cutoff });
    const classB = C.evaluateDossier(d({ id: "ins_rwa_B", kind: "rwa_share", eligible_categories: ["onboarded_institution"], route_limit: "500000" }), { cutoff });
    check("16: the same holder is eligible in share class A and ineligible in class B of one fund", classA.decisions.redemption.state === "eligible" && classB.decisions.redemption.state === "ineligible");
    check("17: recovery is a stated range (90–100%), not the NAV or net backing (102%)", classA.decisions.recovery.state === "supported" && classA.decisions.recovery.low_pct === "90" && classA.decisions.recovery.high_pct === "100");
    const stale = C.evaluateDossier({ ...d({ id: "ins_rwa_A", kind: "rwa_share", eligible_categories: ["qualified_purchaser"], route_limit: "500000" }), nav: { as_of: "2026-12-01T00:00:00Z", max_age_hours: 24 } }, { cutoff });
    check("17: a stale NAV suspends recovery rather than reporting it", stale.decisions.recovery.state === "suspended");
  }),
  S("18. #765 cross-chain claims stay pending until every criterion passes", RISK, ["worker/lib/risk/bridge-ledger.js"], async ([B]) => {
    const base = { route_version: "rv_1", source_event: "src_ev_1", message_id: "msg_1", beneficiary: "0xbene" };
    const mk = () => B.openLedger({ route_version: "rv_1", source_chain: "chainA", destination_chain: "chainB", token: "XUSD", opening: { source: "10000", destination: "1000" }, policy: { supported_destinations: ["chainB"] } });
    const L = mk();
    B.send(L, { ...base, amount: "6000", at: "2026-12-01T00:00:00Z" });
    B.receipt(L, { ...base, origin_finalized: false, destination_seen: true, recipient: "0xbene", token: "XUSD", receipt_id: "r0", at: "2026-12-01T00:30:00Z" });
    check("[gap] not finalized at origin: still pending, nothing usable", B.balances(L).pending === "6000" && B.balances(L).usable === "1000", B.balances(L));
    B.receipt(L, { ...base, origin_finalized: true, destination_seen: true, receipt_id: "r_norecip", at: "2026-12-01T00:40:00Z" });
    check("[gap] a receipt that does not show the recipient and token is not verified delivery", B.balances(L).pending === "6000", B.balances(L));
    B.receipt(L, { ...base, origin_finalized: true, destination_seen: true, recipient: "0xbene", token: "XUSD", receipt_id: "r1", at: "2026-12-01T01:00:00Z" });
    check("finality, delivery and a matching receipt: 6,000 moves to usable (7,000)", B.balances(L).usable === "7000" && B.balances(L).pending === "0");
    check("token receipt is not bank credit", [...L.claims.values()][0].bank_credit === false);
  }),
  S("19/20. #766 restricted cash and shared liquidity", RISK, ["worker/lib/risk/cash-allocator.js"], async ([C]) => {
    const D = (d, h = 17) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
    const r = C.allocate({ currency: "USD", sources: [{ id: "payroll_only", kind: "cash", amount: "50000", uses: ["payroll"] }],
      bills: [{ id: "debt", category: "debt", amount: "10000", due_at: D(1) }] });
    check("19: payroll-only cash is never used for a debt bill (short 10,000)", r.bills[0].shortfall === "10000" && r.bills[0].sources.length === 0);
    const s = C.allocate({ currency: "USD", resources: { q1: { cap: "30000" } }, sources: [
      { id: "ra", kind: "receipt", amount: "30000", bank_credit_at: D(1, 0), resource_id: "q1" }, { id: "rb", kind: "receipt", amount: "30000", bank_credit_at: D(1, 0), resource_id: "q1" }],
      bills: [{ id: "b1", category: "x", amount: "20000", due_at: D(2) }, { id: "b2", category: "x", amount: "20000", due_at: D(3) }] });
    const cov = s.bills.reduce((a, b) => a + Number(b.covered), 0);
    check("20 (fixed by the batch-1 patch): one 30k shared queue across two dated bills covers 30k in total (b1 20k, b2 10k)", cov === 30000 && s.bills[0].covered === "20000" && s.bills[1].covered === "10000", s.bills);
  }),
  S("24/25. #769 pending withdrawals and restaking", RISK, ["worker/lib/risk/staking-ledger.js"], async ([K]) => {
    const s = K.openStake({ id: "stk_1", holder: "0xa", shares: "80", rate: "1.25", operator: "op_1", product_version: "pv_1" });
    K.requestWithdrawal(s, { receipt_id: "wr_1", shares: "80", requested_at: "2026-12-01T00:00:00Z" });
    const e = K.exposure(s);
    check("24: a requested withdrawal is a queued receipt, not a completed exit: exposure 100 stays, nothing finalized",
      e.economic_exposure === "100" && s.receipts[0].state === "queued" && s.receipts[0].finalized_at === null);
    const a = K.restakingAllocation({ underlying: "100", operators: [{ id: "op1", allocated: "100" }, { id: "op2", allocated: "60" }] });
    check("[gap] 25: restaking to two operators states one economic exposure of 100 (the 160 allocated is not added capital)",
      a.economic_exposure === "100" && a.allocated === "160" && a.over_allocated === true, a);
  }),
  S("27–29. #771 margin settlement, conversion risk, off-exchange delays", RISK, ["worker/lib/risk/synthetic-leverage.js"], async ([X]) => {
    const s = X.stressMatched({ underlying_qty: "10", price: "2000", funding_rate_per_day: "0.001", days: 5, margin: "500", custodian_claim: "3000", release_delay_days: 4, settlement_due_days: 2 });
    check("funding 20,000 × 0.1% × 5 = 100; margin 400; release on day 4 misses settlement on day 2", s.funding_cost === "100" && s.margin_after_funding === "400" && s.custodian.missed_settlement === true);
    check("[gap] 27: the result keeps its settlement assumptions (funding rate, days, settlement due day)",
      s.assumptions?.settlement_due_days === 2 && s.assumptions?.funding_rate_per_day === "0.001" && s.assumptions?.days === 5, s.assumptions);
    check("[gap] 29: the off-exchange release delay is in the result (4 days, 2 days late)", s.custodian.release_delay_days === 4 && s.custodian.days_late === 2, s.custodian);
    const edges = [{ from: "wallet", to: "pt_mkt", kind: "buy", amount: "100" }, { from: "pt_mkt", to: "lend_mkt", kind: "collateral", amount: "100" },
      { from: "lend_mkt", to: "wallet2", kind: "borrow", amount: "70" }, { from: "wallet2", to: "pt_mkt2", kind: "buy", amount: "70" }, { from: "pt_mkt2", to: "lend_mkt", kind: "collateral", amount: "70" }];
    const pre = X.tracePtLoop({ edges, discount: "0.05", expired: false, conversion_evidence: true, start: "wallet" });
    const noev = X.tracePtLoop({ edges, discount: "0.05", expired: true, conversion_evidence: false, start: "wallet" });
    check("28: before expiry the PT is valued at the maturity discount (170 × 0.95 = 161.5)", eqR(pre.pt_value, "323/2"));
    check("28: after expiry without conversion evidence the value is unresolved, never face", noev.pt_value === null);
    check("[gap] 49: the stress result states it is not a forecast", typeof s.disclaimer === "string" && /not a forecast/.test(s.disclaimer), s.disclaimer);
  }),
  S("47. #783 due dates apart from expected settlement", RISK, ["worker/lib/risk/cash-allocator.js", "worker/lib/risk/pro-report-sections.js"], async ([C, P]) => {
    const D = (d, h = 0) => new Date(Date.UTC(2026, 11, d, h)).toISOString();
    const alloc = C.allocate({ currency: "USD", sources: [{ id: "rcpt_cond", kind: "receipt", amount: "1000", bank_credit_at: D(1, 9), scenario: "early" }],
      bills: [{ id: "bill", category: "x", amount: "1000", due_at: D(1, 17) }] }, { scenarios: ["early"] });
    const sec = P.treasurySection(alloc, { policy_version: "p", settlement_tz: "UTC", as_of: D(1), cutoffs: {}, scenario_label: "early" });
    const row = sec.rows[0];
    check("the row gives the due date and, separately, a conditional (not settled) status", row.due_at === D(1, 17) && row.status === "covered_conditional" && row.settled_display === false, row);
  }),
  S("48. #784 attribution reconciles net returns to the bridge", RISK, ["worker/lib/risk/pro-report-sections.js", "worker/lib/risk/performance-ledger.js"], async ([S2, P]) => {
    const ret = P.returns(P.pathFromReturns("100", [{ r: "0.2" }, { flow: "900" }, { r: "-0.1" }]));
    const sec = S2.performanceSection({ window: {}, reporting_ccy: "USD", benchmark_version: "b", fx_version: "f", opening: "100", flows: [{ kind: "deposit", amount: "900" }], returns: ret });
    const line = (k) => sec.rows.find((r) => r.line === k)?.amount;
    check("opening 100 + deposit 900 + investment result −82 = closing 918, and net P&L equals the investment result",
      sec.reconciles === true && line("investment_result") === "-82" && line("investor_pnl") === "-82" && line("closing") === "918", sec.rows);
  }),
];

for (const s of SECTIONS) {
  console.log(`\n── ${s.title}`);
  const mods = await Promise.all(s.mods.map((m) => load(s.root, m)));
  if (mods.some((m) => !m)) { notRun++; console.log(`NOT RUN  ${s.mods.filter((_, i) => !mods[i]).join(", ")} not found under ${s.root}`); continue; }
  try { await s.fn(mods); } catch (e) { check(`${s.title}: ran without throwing`, false, e.stack?.split("\n").slice(0, 3).join(" | ")); }
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed, ${notRun} section(s) not run`);
process.exit(failed ? 1 : 0);
