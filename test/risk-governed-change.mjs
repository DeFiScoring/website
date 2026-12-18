// Risk R4 (#763): reassessment of positions affected by a governed rule
// change. Synthetic deployments, positions and events; no RPC.
import {
  headroom, effectiveRules, advanceWarning, reassess, correctForRetraction, attributeHeadroom, EXCLUSION,
} from "../worker/lib/risk/governed-change.js";
import * as D from "../worker/lib/decimal.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const T = (d, h = 0) => `2026-11-${String(d).padStart(2, "0")}T${String(h).padStart(2, "0")}:00:00Z`;
const BASE = { dep_test_main: { liquidation_threshold: "0.8", ltv: "0.75" }, dep_test_other: { liquidation_threshold: "0.8", ltv: "0.75" } };
const EV = (o = {}) => ({ id: "gce_lt_1", deployment_id: "dep_test_main", asset_category: "eth_like", parameter: "liquidation_threshold",
  old: "0.8", new: "0.795", status: "executed", effective_version: "v12",
  lifecycle: { proposed_at: T(1), authorized_at: T(3), executed_at: T(5), effective_at: T(5), observed_at: T(1, 2) },
  evidence_ids: ["evd_test_gov_1"], account_modes_excluded: ["emode_stable"], ...o });
const POS = (o) => ({ deployment_id: "dep_test_main", asset_category: "eth_like", account_mode: "default", collateral: "200000", ...o });

/* ---------- 1. exact headroom ---------- */
{
  check("80%: collateral 200,000, debt 159,600 → headroom +400", JSON.stringify(headroom("200000", "159600", "0.8")) === JSON.stringify({ value: "400", status: "clear" }));
  check("79.5%: the same position → −600, a breach at an unchanged price", JSON.stringify(headroom("200000", "159600", "0.795")) === JSON.stringify({ value: "-600", status: "breach" }));
  check("debt 159,000 after the change: exact equality is marked at_threshold", headroom("200000", "159000", "0.795").status === "at_threshold");
  const ltvOnly = reassess({ event: EV({ id: "gce_ltv", parameter: "ltv", old: "0.75", new: "0.70" }), positions: [POS({ id: "p1", debt: "159600" })], base_rules: BASE, policy_revision: "pol_1", snapshot_id: "snap_1" });
  check("a borrowing-LTV-only change cannot create a threshold breach", ltvOnly.alerts.length === 0 && ltvOnly.excluded[0].reason === EXCLUSION.NOT_A_THRESHOLD_PARAMETER);
}

/* ---------- 2. lifecycle, warning window, exclusions ---------- */
{
  const r = effectiveRules(BASE.dep_test_main, [EV({ status: "proposed" }), EV({ id: "c", status: "canceled" })], { deployment_id: "dep_test_main", asset_category: "eth_like", at: T(10) });
  check("proposed and canceled events rewrite no effective state", r.rules.liquidation_threshold === "0.8" && r.applied.length === 0);
  const before = effectiveRules(BASE.dep_test_main, [EV()], { deployment_id: "dep_test_main", asset_category: "eth_like", at: T(4) });
  const after = effectiveRules(BASE.dep_test_main, [EV()], { deployment_id: "dep_test_main", asset_category: "eth_like", at: T(5) });
  check("an executed event applies only from its effective time", before.rules.liquidation_threshold === "0.8" && after.rules.liquidation_threshold === "0.795");
  const cool = advanceWarning(EV({ cooldown_secs: 86400, lifecycle: { executed_at: T(5), effective_at: T(5), observed_at: T(5, 1) } }));
  check("an execution cooldown alone gives no advance-warning window", cool.window_ms === null && cool.reason === "cooldown_only");
  const warned = advanceWarning(EV());
  check("a publicly observed proposal gives a window measured to the effective time", warned.window_ms === Date.parse(T(5)) - Date.parse(T(1)) && warned.evidence === "proposed_at");
  const run = reassess({ event: EV(), at: T(6), base_rules: BASE, policy_revision: "pol_1", snapshot_id: "snap_1", positions: [
    POS({ id: "p_hit", debt: "159600" }), POS({ id: "p_emode", debt: "159600", account_mode: "emode_stable" }),
    POS({ id: "p_other_dep", debt: "159600", deployment_id: "dep_test_other" }), POS({ id: "p_other_cat", debt: "159600", asset_category: "btc_like" }),
    POS({ id: "p_safe", debt: "100000" }) ] });
  const ex = Object.fromEntries(run.excluded.map((x) => [x.position_id, x.reason]));
  check("account-mode exception, unchanged deployment and other category are excluded with reasons",
    ex.p_emode === EXCLUSION.ACCOUNT_MODE_EXCEPTION && ex.p_other_dep === EXCLUSION.DEPLOYMENT_UNCHANGED && ex.p_other_cat === EXCLUSION.CATEGORY_UNCHANGED, run.excluded);
  check("only the affected position alerts; the safe one is assessed without an alert",
    run.alerts.length === 1 && run.alerts[0].position_id === "p_hit" && run.assessed.some((a) => a.position_id === "p_safe" && a.after.status === "clear"));
  check("the alert carries pre/post evidence and cause with all lifecycle times",
    run.alerts[0].before.value === "400" && run.alerts[0].after.value === "-600" && run.alerts[0].cause.times.effective_at === T(5) && run.alerts[0].cause.times.proposed_at === T(1) && run.alerts[0].evidence_ids[0] === "evd_test_gov_1");
  const early = reassess({ event: EV(), at: T(4), base_rules: BASE, policy_revision: "pol_1", snapshot_id: "snap_0", positions: [POS({ id: "p_hit", debt: "159600" })] });
  check("a snapshot before the effective time is not reassessed", early.excluded[0].reason === EXCLUSION.NOT_EFFECTIVE && early.alerts.length === 0);
  const again = reassess({ event: EV(), at: T(6), base_rules: BASE, policy_revision: "pol_1", snapshot_id: "snap_1", positions: [POS({ id: "p_hit", debt: "159600" })] });
  check("the job id is deterministic for policy revision, snapshot and event", again.job_id === run.job_id);
}

/* ---------- 3. duplicates, retraction, unknown version ---------- */
{
  const seen = new Set();
  const input = { event: EV(), at: T(6), base_rules: BASE, policy_revision: "pol_1", snapshot_id: "snap_1", positions: [POS({ id: "p_hit", debt: "159600" })], seen };
  const a = reassess(input), b = reassess(input);
  check("replaying a duplicate creates no second alert", a.alerts.length === 1 && b.alerts.length === 0);
  const frozen = JSON.stringify(a);
  const c = correctForRetraction(a, { id: "ret_1", reason: "governance vote reversed (synthetic)" }, { ...input, seen: new Set() });
  check("a retraction produces a linked correction and re-evaluation; the original report is preserved",
    JSON.stringify(c.original) === frozen && c.correction.corrects === a.job_id && c.correction.withdrawn_alerts[0] === a.alerts[0].id &&
    c.correction.reevaluation.alerts.length === 0 && c.correction.reevaluation.excluded[0].reason === EXCLUSION.NOT_EFFECTIVE);
  const unk = reassess({ ...input, event: EV({ effective_version: null }), seen: new Set() });
  check("unknown effective version suspends the affected decision (no alert, no clear)", unk.suspended[0].reason === "effective_version_unknown" && unk.alerts.length === 0 && unk.assessed.length === 0);
  const er = effectiveRules(BASE.dep_test_main, [EV({ effective_version: null })], { deployment_id: "dep_test_main", asset_category: "eth_like", at: T(10) });
  check("…and is not applied to effective rules, but is listed", er.rules.liquidation_threshold === "0.8" && er.unknown_version[0] === "gce_lt_1");
}

/* ---------- 4. simultaneous price and rule change ---------- */
{
  const x = { units: "100", debt: "150000", price_before: "2000", price_after: "1950", lt_before: "0.8", lt_after: "0.795" };
  const seq = attributeHeadroom(x);
  const sum = D.add(seq.components.price, seq.components.rule);
  check("sequential (price → rule): components reconcile exactly to the total", D.cmp(sum, seq.total) === 0 && seq.total === "-4975", seq);
  const rev = attributeHeadroom(x, { order: ["rule", "price"] });
  check("the order changes the split but not the total, and is recorded", rev.total === seq.total && rev.components.price !== seq.components.price && rev.order[0] === "rule");
  const int = attributeHeadroom(x, { method: "interaction" });
  check("interaction method: price + rule + interaction = total, interaction explicit",
    D.cmp(D.add(D.add(int.components.price, int.components.rule), int.components.interaction), int.total) === 0 && int.components.interaction === "25", int);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
