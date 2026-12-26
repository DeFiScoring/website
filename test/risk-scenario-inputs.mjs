// Risk R2 (#761): typed scenario-input validation, exact breach tests and
// failed reads. Synthetic legs and sources only; no network.
//
// Also records the before/after behaviour of the stress engine (scenarios.js
// on main) for the same inputs: before, a 13:00 depth reaches a noon run; after,
// runScenarioAdmitted refuses it and names the leg.
import {
  validateScenarioInputs, classifyHealth, lendingCoverage, runScenarioAdmitted, FAILURE, DEPTH_STATE, HEALTH,
} from "../worker/lib/risk/scenario-inputs.js";
import { runScenario } from "../worker/lib/scenarios.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const NOON = "2026-11-02T12:00:00Z";
const at = (h, m = 0) => `2026-11-02T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`;
const ob = (o) => ({ unit: "USD", source_id: "src_test_dex", effective_at: at(11, 55), available_at: at(11, 56), ...o });
const codesOf = (v, id) => v.rejected.find((r) => r.id === id)?.codes || [];

/* ---------- 1. time: effective and available at the cutoff ---------- */
{
  const obs = [
    ob({ id: "price_now", leg_id: "leg_a", kind: "price", value: "1.00" }),
    ob({ id: "depth_1300", leg_id: "leg_a", kind: "depth", value: "250000", effective_at: at(13), available_at: at(13, 1) }),
    ob({ id: "own_1300_a", leg_id: "leg_b", kind: "ownership", value: "0.6", holder: "h1", group: "g", effective_at: at(13), available_at: at(13, 1) }),
    ob({ id: "own_1300_b", leg_id: "leg_b", kind: "ownership", value: "0.4", holder: "h2", group: "g", effective_at: at(13), available_at: at(13, 1) }),
    ob({ id: "depth_late_pub", leg_id: "leg_c", kind: "depth", value: "10", effective_at: at(11), available_at: at(12, 30) }),
  ];
  const v = validateScenarioInputs(obs, { cutoff: NOON });
  check("noon replay: the current price is admitted", v.admitted.some((o) => o.id === "price_now"));
  check("noon replay: 13:00 depth is rejected even though the price is current",
    eq(codesOf(v, "depth_1300"), [FAILURE.AVAILABLE_AFTER_CUTOFF, FAILURE.EFFECTIVE_AFTER_CUTOFF].sort()), v.rejected);
  check("noon replay: 13:00 ownership weights are rejected", codesOf(v, "own_1300_a").includes(FAILURE.EFFECTIVE_AFTER_CUTOFF) && codesOf(v, "own_1300_b").includes(FAILURE.EFFECTIVE_AFTER_CUTOFF));
  check("a value effective at 11:00 but published at 12:30 was not available at noon", eq(codesOf(v, "depth_late_pub"), [FAILURE.AVAILABLE_AFTER_CUTOFF]));
  check("the failing leg is named for each refusal", v.legs.leg_a.state === "rejected" && v.legs.leg_b.state === "rejected" && v.legs.leg_c.state === "rejected");
  check("a leg whose only depth was rejected has depth state rejected, not zero", v.legs.leg_a.depth === DEPTH_STATE.REJECTED);
}
{
  const obs = [
    ob({ id: "undated", leg_id: "l1", kind: "price", value: "1", effective_at: undefined }),
    ob({ id: "no_avail", leg_id: "l2", kind: "price", value: "1", available_at: undefined }),
    ob({ id: "no_source", leg_id: "l3", kind: "price", value: "1", source_id: "" }),
    ob({ id: "no_unit", leg_id: "l4", kind: "price", value: "1", unit: undefined }),
    ob({ id: "conf_a", leg_id: "l5", kind: "price", value: "1.00", source_id: "src_a" }),
    ob({ id: "conf_b", leg_id: "l5", kind: "price", value: "0.98", source_id: "src_b" }),
    ob({ id: "same_a", leg_id: "l6", kind: "price", value: "1.00", source_id: "src_a" }),
    ob({ id: "same_b", leg_id: "l6", kind: "price", value: "1", source_id: "src_b" }),
    ob({ id: "older", leg_id: "l7", kind: "price", value: "0.97", effective_at: at(11), available_at: at(11, 1) }),
    ob({ id: "newer", leg_id: "l7", kind: "price", value: "0.99" }),
  ];
  const v = validateScenarioInputs(obs, { cutoff: NOON });
  check("undated input: rejected as undated", eq(codesOf(v, "undated"), [FAILURE.UNDATED]));
  check("unknown availability: rejected", eq(codesOf(v, "no_avail"), [FAILURE.AVAILABILITY_UNKNOWN]));
  check("source-free input: rejected", eq(codesOf(v, "no_source"), [FAILURE.SOURCE_MISSING]));
  check("unit-free input: rejected", eq(codesOf(v, "no_unit"), [FAILURE.UNIT_MISSING]));
  check("conflicting values at the same time: both rejected as conflicting", eq(codesOf(v, "conf_a"), [FAILURE.CONFLICTING]) && eq(codesOf(v, "conf_b"), [FAILURE.CONFLICTING]));
  check("equal values written differently (1.00 vs 1) do not conflict", !codesOf(v, "same_a").length && !codesOf(v, "same_b").length);
  check("different effective times are not a conflict", !codesOf(v, "older").length && !codesOf(v, "newer").length);
  let threw = false; try { validateScenarioInputs([], {}); } catch { threw = true; }
  check("a validation without a cutoff is refused", threw);
}

/* ---------- 2. depth, quotes and ownership splits fail independently ---------- */
{
  const obs = [
    ob({ id: "neg_depth", leg_id: "d1", kind: "depth", value: "-5" }),
    ob({ id: "zero_depth", leg_id: "d2", kind: "depth", value: "0" }),
    ob({ id: "pos_depth", leg_id: "d3", kind: "depth", value: "1200" }),
    ob({ id: "price_only", leg_id: "d4", kind: "price", value: "1" }),
    ob({ id: "crossed", leg_id: "q1", kind: "quote", bid: "1.01", ask: "0.99" }),
    ob({ id: "zero_bid", leg_id: "q2", kind: "quote", bid: "0", ask: "1" }),
    ob({ id: "good_quote", leg_id: "q3", kind: "quote", bid: "0.99", ask: "1.01" }),
    ob({ id: "s120", leg_id: "o1", kind: "ownership", value: "1.2", holder: "h1", group: "g" }),
    ob({ id: "sneg20", leg_id: "o1", kind: "ownership", value: "-0.2", holder: "h2", group: "g" }),
    ob({ id: "s60", leg_id: "o2", kind: "ownership", value: "0.6", holder: "h1", group: "g" }),
    ob({ id: "s30", leg_id: "o2", kind: "ownership", value: "0.3", holder: "h2", group: "g" }),
    ob({ id: "s70", leg_id: "o3", kind: "ownership", value: "0.7", holder: "h1", group: "g" }),
    ob({ id: "s30b", leg_id: "o3", kind: "ownership", value: "0.3", holder: "h2", group: "g" }),
  ];
  const v = validateScenarioInputs(obs, { cutoff: NOON });
  check("negative depth fails", eq(codesOf(v, "neg_depth"), [FAILURE.NEGATIVE_DEPTH]));
  check("crossed quote (bid > ask) fails", eq(codesOf(v, "crossed"), [FAILURE.INVALID_QUOTE]));
  check("zero bid fails", eq(codesOf(v, "zero_bid"), [FAILURE.INVALID_QUOTE]));
  check("a valid quote passes", !codesOf(v, "good_quote").length);
  check("120% / −20%: each share fails its range check although the total is exactly 100%",
    eq(codesOf(v, "s120"), [FAILURE.SHARE_OUT_OF_RANGE]) && eq(codesOf(v, "sneg20"), [FAILURE.SHARE_OUT_OF_RANGE]), v.rejected);
  check("60% / 30%: in range but does not sum to 100% → shares_not_one", eq(codesOf(v, "s60"), [FAILURE.SHARES_NOT_ONE]) && eq(codesOf(v, "s30"), [FAILURE.SHARES_NOT_ONE]));
  check("70% / 30% passes", !codesOf(v, "s70").length && !codesOf(v, "s30b").length);
  check("observed zero depth and missing depth are distinct states",
    v.legs.d2.depth === DEPTH_STATE.OBSERVED_ZERO && v.legs.d4.depth === DEPTH_STATE.MISSING && v.legs.d3.depth === DEPTH_STATE.OBSERVED && v.legs.d1.depth === DEPTH_STATE.REJECTED, v.legs);
  check("each bad input fails on its own: one refusal per bad observation, no cascade onto good ones",
    v.rejected.length === 7 && v.admitted.length === 6, { rejected: v.rejected.map((r) => r.id), admitted: v.admitted.map((o) => o.id) });
}

/* ---------- 3. exact health comparison ---------- */
{
  const h = classifyHealth({ collateral_adjusted: "0.9999996", debt: "1" });
  check("HF 0.9999996 breaches a strict below-one rule and is never displayed as 1",
    h.status === HEALTH.BREACH && h.breach && h.hf_display === "0.999999" && h.hf_exact === "0.9999996", h);
  const e = classifyHealth({ collateral_adjusted: "1500", debt: "1500" });
  check("equality is its own status and does not breach a strict rule", e.status === HEALTH.AT_THRESHOLD && !e.breach);
  check("equality breaches under an explicit at-or-below rule, and still reports at_threshold",
    classifyHealth({ collateral_adjusted: "1500", debt: "1500" }, { op: "le" }).breach && classifyHealth({ collateral_adjusted: "1500", debt: "1500" }, { op: "le" }).status === HEALTH.AT_THRESHOLD);
  const z = classifyHealth({ collateral_adjusted: "100", debt: "0" });
  check("debt zero has its own status, no ratio", z.status === HEALTH.NO_DEBT && z.hf_exact === null && !z.breach);
  const big = classifyHealth({ collateral_adjusted: "159999999999999999.999999999", debt: "160000000000000000" });
  check("exact at 18 digits: one part in 10^27 below is still a breach", big.breach);
}

/* ---------- 4. a failed loan read never manufactures a result ---------- */
{
  const loans = [
    { leg_id: "loan_ok_breach", read_status: "ok", collateral_adjusted: "900", debt: "1000" },
    { leg_id: "loan_ok_clear", read_status: "ok", collateral_adjusted: "1500", debt: "1000" },
    { leg_id: "loan_failed", read_status: "failed", collateral_adjusted: "1", debt: "999999" },
  ];
  const c = lendingCoverage(loans);
  check("failed read with stale numbers: no breach from it", !c.breaches.some((b) => b.leg_id === "loan_failed"));
  check("the portfolio is explicitly partial and may not use full-coverage language",
    c.coverage === "partial" && c.full_coverage_language === false && c.affected_exposure_scope === "assessed_loans_only" && c.unassessed[0].reason === "read_failed");
  check("affected exposure counts only assessed loans", c.affected_exposure === "1000");
  const allFailed = lendingCoverage([{ leg_id: "x", read_status: "failed", collateral_adjusted: "0", debt: "0" }]);
  check("only failed reads: affected exposure is null, never zero", allFailed.affected_exposure === null && allFailed.coverage === "partial");
  const full = lendingCoverage(loans.slice(0, 2));
  check("every loan read: complete, full-coverage language allowed", full.coverage === "complete" && full.full_coverage_language);
}

/* ---------- before / after on the stress engine ---------- */
{
  const STABLE = "ast_test_stable";
  const request = { template_id: "liquidity_withdrawal", template_version: 1, subject: { type: "portfolio", id: "pf_test" }, as_of: NOON,
    parameters: { asset_id: STABLE } };
  const legs = [{ position_id: "pos_1", path: [STABLE], underlying_id: STABLE, direct: true, value: "1000", status: "observed" }];
  const inputs = { snapshot_ids: ["snap_test"], registry_version: "reg_test", legs, evidence: { depth: { [STABLE]: { value: "250000", as_of: at(13), source: "src_test_dex" } } } };
  const before = runScenario(request, inputs);
  const tmpl = before.ok || before.error !== "unknown_template";
  check("before: the stress engine accepts 13:00 depth evidence in a noon run (no time check)", tmpl && before.ok, before);
  const obs = [ob({ id: "depth_1300", leg_id: "pos_1", kind: "depth", value: "250000", effective_at: at(13), available_at: at(13, 1) })];
  const after = runScenarioAdmitted(request, inputs, obs);
  check("after: the admitted path refuses it with 422 and names the leg and codes",
    !after.ok && after.http === 422 && after.error === "inadmissible_inputs" && after.failures[0].leg_id === "pos_1" &&
    after.failures[0].codes.includes(FAILURE.EFFECTIVE_AFTER_CUTOFF), after);
  const good = runScenarioAdmitted(request, { ...inputs, evidence: { depth: { [STABLE]: { value: "250000", as_of: at(11, 55), source: "src_test_dex" } } } },
    [ob({ id: "depth_1155", leg_id: "pos_1", kind: "depth", value: "250000" })]);
  check("after: admissible inputs run unchanged and record what was admitted", good.ok && eq(good.input_validation.admitted, ["depth_1155"]) && good.run.run_id === runScenario(request, { ...inputs, evidence: { depth: { [STABLE]: { value: "250000", as_of: at(11, 55), source: "src_test_dex" } } } }).run.run_id, good);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
