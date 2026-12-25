/* Portfolio measures beyond concentration (#522), research slice. Synthetic legs;
 * hand-computed values. Standalone: `node test/portfolio-measures.mjs`.
 */
import { runScenario } from "../worker/lib/scenarios.js";
import { lookThrough } from "../worker/lib/lookthrough.js";
import * as M from "../worker/lib/portfolio-measures.js";
import { scenarioContributions, marginalConcentration, exitCapacity, exitLadder, grossNetExposure, reconciliationGate, ADDITIVITY, TAIL_MEASURES, MEASURES_VERSION } from "../worker/lib/portfolio-measures.js";
import * as D from "../worker/lib/decimal.js";
import fs from "node:fs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const id = (prefix, tag) => `${prefix}_${tag.padStart(26, "0")}`;
const STABLE = id("ast", "s1"), WRAP = id("ast", "w1"), OTHER = id("ast", "x1");
// Same legs as test/scenarios.mjs (invented).
const LEGS = [
  { position_id: "pos_direct", path: [STABLE], underlying_id: STABLE, direct: true, value: "1000.00", status: "observed" },
  { position_id: "pos_wrapped", path: [WRAP, STABLE], underlying_id: STABLE, direct: false, value: "500.50", status: "observed" },
  { position_id: "pos_other", path: [OTHER], underlying_id: OTHER, direct: true, value: "2000", status: "observed" },
  { position_id: "pos_unpriced", path: [WRAP, STABLE], underlying_id: STABLE, direct: false, value: null, status: "unpriced" },
];
const INPUTS = { snapshot_ids: ["snap_a"], registry_version: "reg-fixture-1", legs: LEGS, evidence: {} };
const req = (template_id, parameters) => ({ template_id, template_version: 1, subject: { type: "portfolio", id: "pf_fixture" }, as_of: "2026-01-01T00:00:00Z", parameters });

// ── scenario contributions ──────────────────────────────────────────────────
const peg = runScenario(req("peg_loss", { asset_id: STABLE, discount: { value: "0.05", low: "0.02", high: "0.1" } }), INPUTS);
{
  const v = peg.ok && peg.run.results.find((r) => r.metric === "value_change");
  check("fixture: peg-loss run computes (-75.025, range -150.05 to -30.01)", v && v.value === "-75.025" && v.low === "-150.05" && v.high === "-30.01", v || peg);
}
const c = scenarioContributions(peg.run);
const byPos = Object.fromEntries(c.contributions.map((x) => [x.position_id, x]));
check("contributions: hand-computed per leg (direct 1000 × 5% = -50; wrapped 500.5 × 5% = -25.025)",
  D.cmp(byPos.pos_direct.value_change, "-50") === 0 && D.cmp(byPos.pos_wrapped.value_change, "-25.025") === 0, c.contributions);
check("contributions: ranges per leg (direct -100 to -20; wrapped -50.05 to -10.01)",
  D.cmp(byPos.pos_direct.low, "-100") === 0 && D.cmp(byPos.pos_direct.high, "-20") === 0 && D.cmp(byPos.pos_wrapped.low, "-50.05") === 0 && D.cmp(byPos.pos_wrapped.high, "-10.01") === 0);
check("contributions: value, low and high each sum exactly to the run's figure", c.status === "computed" && c.additive === true, { sums: c.sums, run: c.run_value_change });
check("contributions: the unpriced leg is listed as excluded, not given a share", c.excluded.some((e) => e.position_id === "pos_unpriced") && !byPos.pos_unpriced);
const tampered = structuredClone(peg.run); tampered.results.find((r) => r.metric === "value_change").value = "-75.02";
const levered = runScenario({ template_id: "peg_loss", template_version: 1, subject: { type: "portfolio", id: "p" }, as_of: "2026-06-01T00:00:00Z", parameters: { asset_id: "ast_l", discount: "0.2" } },
  { legs: [{ position_id: "l", path: ["ast_l"], underlying_id: "ast_l", value: "100", status: "observed", lending: { collateral_value: "1000", debt_value: "900" } }, { position_id: "s", path: ["ast_l"], underlying_id: "ast_l", value: "50", status: "observed" }] });
check("contributions: a loan's part is the loss on its collateral, and the parts still sum exactly",
  scenarioContributions(levered.run).status === "computed" && scenarioContributions(levered.run).contributions.map((x) => x.value_change).join() === "-200,-10", scenarioContributions(levered.run));
check("contributions: a run whose figure does not reconcile is reported as such", scenarioContributions(tampered).status === "does_not_reconcile");
check("contributions: other templates are not_available, with a reason", scenarioContributions({ template: { id: "liquidity_withdrawal" } }).status === "not_available");
check("contributions: a discount of 1/3 still reconciles exactly (no float)", (() => {
  const r = runScenario(req("peg_loss", { asset_id: STABLE, discount: { value: "0.333333", low: "0.1", high: "0.9" } }), INPUTS);
  return r.ok && scenarioContributions(r.run).status === "computed";
})());

// ── marginal concentration ──────────────────────────────────────────────────
const lt = lookThrough([
  { position_id: "p1", source_id: "src_a", holder_ref: "h1", chain: "eip155:1", asset_id: STABLE, quantity: "600", value: "600" },
  { position_id: "p2", source_id: "src_a", holder_ref: "h1", chain: "eip155:1", asset_id: OTHER, quantity: "3", value: "300" },
  { position_id: "p3", source_id: "src_a", holder_ref: "h1", chain: "eip155:1", asset_id: id("ast", "y1"), quantity: "1", value: "100" },
], {});
const m = marginalConcentration(lt, "underlying", "p1");
// with: 0.36 + 0.09 + 0.01 = 0.46; without p1: (300/400)^2 + (100/400)^2 = 0.5625 + 0.0625 = 0.625; marginal = -0.165
check("marginal HHI: hand-computed (with 0.46, without 0.625, marginal -0.165)",
  m.status === "computed" && D.cmp(m.with_position, "0.46") === 0 && D.cmp(m.without_position, "0.625") === 0 && D.cmp(m.marginal, "-0.165") === 0, m);
check("marginal HHI: labelled non-additive", /non_additive/.test(m.additivity));
const sumMarginals = ["p1", "p2", "p3"].map((p) => marginalConcentration(lt, "underlying", p).marginal).reduce((a, b) => D.add(a, b), "0");
check("marginal HHI: the marginals indeed do not sum to the index (why the label exists)", D.cmp(sumMarginals, m.with_position) !== 0, sumMarginals);
check("marginal HHI: bridge dimension has no index → not_defined", marginalConcentration(lt, "bridge", "p1").status === "not_defined");

// ── exit capacity ───────────────────────────────────────────────────────────
const DEPTH = {
  [STABLE]: { usd_per_period: "1000", period: "1 day", source: "fixture", as_of: "2026-01-01T00:00:00Z" },
  [OTHER]: { usd_per_period: "300", period: "1 day", source: "fixture", as_of: "2026-01-01T00:00:00Z" },
};
const ex = exitCapacity(LEGS, DEPTH, { participation: "0.1" });
const er = Object.fromEntries(ex.rows.map((r) => [r.position_id, r]));
// direct 1000 / (1000×0.1=100) = 10; wrapped 500.5/100 = 5.005 → 6; other 2000/(300×0.1=30) = 66.67 → 67
check("exit: hand-computed periods (10, 6, 67)", er.pos_direct.periods_to_exit === "10" && er.pos_wrapped.periods_to_exit === "6" && er.pos_other.periods_to_exit === "67", ex.rows);
check("exit: the depth source and as-of travel with each row", er.pos_direct.depth_source === "fixture" && er.pos_direct.depth_as_of);
const noDepth = exitCapacity(LEGS, { [STABLE]: DEPTH[STABLE] }, { participation: "0.1" });
check("exit: a leg with no depth evidence is not_assessed, not zero or infinite time", noDepth.rows.find((r) => r.position_id === "pos_other").status === "not_assessed" && noDepth.status === "partial");
check("exit: assessed share excludes it (1500.5 / 3500.5)", D.cmp(noDepth.assessed_share, D.div("1500.5", "3500.5", 12)) === 0, noDepth.assessed_share);
check("exit: unpriced legs are not rows", !ex.rows.some((r) => r.position_id === "pos_unpriced"));
check("exit: participation is a stated assumption, and out-of-range values are refused",
  ex.assumptions[0].key === "participation" && exitCapacity(LEGS, DEPTH, { participation: "0" }).status === "invalid_request" && exitCapacity(LEGS, DEPTH, { participation: "1.5" }).status === "invalid_request");
check("exit: legs in one underlying are pooled (1500.5 / 100 → 16 periods, not 10 and 6 side by side)",
  ex.by_underlying.find((p) => p.underlying_id === STABLE).periods_to_exit === "16" && ex.by_underlying.find((p) => p.underlying_id === OTHER).periods_to_exit === "67", ex.by_underlying);
check("exit: an exact multiple takes no extra period; one unit more does",
  ["1000", "1000.01"].map((v) => exitCapacity([{ ...LEGS[0], value: v }], DEPTH, { participation: "0.1" }).by_underlying[0].periods_to_exit).join() === "10,11");
{
  const debt = exitCapacity([...LEGS, { position_id: "pos_debt", underlying_id: OTHER, value: "-900", status: "observed" }], DEPTH, { participation: "0.1" });
  check("exit: a net-negative leg is not sellable and does not change the shares", JSON.stringify(debt) === JSON.stringify(ex), debt);
  check("exit: no sellable leg → not_assessed, not computed", exitCapacity([], DEPTH, { participation: "0.1" }).status === "not_assessed");
  check("exit: a depth that is not a decimal string is not evidence", exitCapacity([LEGS[0]], { [STABLE]: { usd_per_period: "n/a" } }, { participation: "0.1" }).rows[0].reason === "depth_not_positive");
  // Splitting one holding into n positions must not change what can be sold.
  const split = (n) => exitLadder(Array.from({ length: n }, (_, i) => ({ ...LEGS[0], position_id: "p" + i, value: D.div("1000", String(n), 6) })), { [STABLE]: { rungs: { "10": "3000" } } }, { ladder: ["10"], participation: "0.1" }).by_size[0].exitable_one_period;
  check("exit: splitting a holding into 1, 2, 5 or 10 positions leaves the exitable value at 300", [1, 2, 5, 10].every((n) => D.cmp(split(n), "300") === 0), [1, 2, 5, 10].map(split));
}

{
  // Independent reference (scripts/oracle/capacity_oracle.py), frozen.
  const cases = JSON.parse(fs.readFileSync(new URL("./fixtures/shared-capacity-oracle.json", import.meta.url), "utf8")).exit;
  const off = cases.filter((c) => {
    const legs = c.legs.map(([position_id, underlying_id, value]) => ({ position_id, underlying_id, value, status: "observed" }));
    const all = exitCapacity(legs, Object.fromEntries(Object.entries(c.depth).map(([a, d]) => [a, { usd_per_period: d }])), { participation: c.participation });
    const lad = exitLadder(legs, Object.fromEntries(Object.entries(c.depth).map(([a, d]) => [a, { rungs: { "10": d } }])), { ladder: ["10"], participation: c.participation });
    return JSON.stringify(Object.fromEntries(all.by_underlying.map((p) => [p.underlying_id, p.periods_to_exit]))) !== JSON.stringify(c.periods)
      || D.cmp(lad.by_size[0].exitable_one_period, c.exitable_one_period) !== 0;
  });
  check(`exit: pooled periods and exitable value agree exactly with the reference on ${cases.length} portfolios`, !off.length, off[0]);
}

// ── exit capacity on a size ladder ──────────────────────────────────────────
const LADDER = ["1000000", "10000", "100000"];
const LDEPTH = { [STABLE]: { period: "1 day", source: "fixture", as_of: "2026-01-01T00:00:00Z", rungs: { "10000": "1000", "100000": "400", "1000000": "100" } } };
const lad = exitLadder(LEGS, LDEPTH, { ladder: LADDER, participation: "0.1" });
const lr = Object.fromEntries(lad.rows.map((r) => [r.position_id, r]));
const rung = (pid, size) => lr[pid].rungs.find((x) => x.size === size);
check("ladder: sizes in ascending order", lad.by_size.map((x) => x.size).join() === "10000,100000,1000000");
check("ladder: hand-computed periods for the direct leg (10, 25, 100) and the wrapped leg (6, 13, 51)",
  ["10000", "100000", "1000000"].map((z) => rung("pos_direct", z).periods_to_exit).join() === "10,25,100" &&
  ["10000", "100000", "1000000"].map((z) => rung("pos_wrapped", z).periods_to_exit).join() === "6,13,51", lad.rows);
check("ladder: share exitable in one period exact (0.1, 0.04, 0.01; wrapped 100/500.5)",
  D.cmp(rung("pos_direct", "10000").share_exitable_one_period, "0.1") === 0 && D.cmp(rung("pos_direct", "100000").share_exitable_one_period, "0.04") === 0 &&
  D.cmp(rung("pos_direct", "1000000").share_exitable_one_period, "0.01") === 0 && rung("pos_wrapped", "10000").share_exitable_one_period === D.div("100", "500.5", 12));
check("ladder: the leg without depth is not_assessed at every size, never 0 or infinite",
  lr.pos_other.status === "not_assessed" && lr.pos_other.rungs.every((x) => x.status === "not_assessed" && !("periods_to_exit" in x)) && lad.status === "partial");
const s10k = lad.by_size[0];
check("ladder: per size, assessed share excludes the no-depth leg (1500.5 / 3500.5) and exitable value is 100, because both legs share one depth",
  s10k.assessed_share === D.div("1500.5", "3500.5", 12) && D.cmp(s10k.exitable_one_period, "100") === 0 && s10k.not_assessed === 1, s10k);
check("ladder: a leg exitable in full in one period has share 1 and 1 period",
  (() => { const r = exitLadder([LEGS[0]], { [STABLE]: { rungs: { "10": "100000" } } }, { ladder: ["10"], participation: "0.1" }); return r.rows[0].rungs[0].share_exitable_one_period === "1" && r.rows[0].rungs[0].periods_to_exit === "1" && r.status === "computed"; })());
check("ladder: a missing size is not_assessed for that size only (leg partial)",
  exitLadder([LEGS[0]], { [STABLE]: { rungs: { "10000": "1000" } } }, { ladder: ["10000", "100000"], participation: "0.1" }).rows[0].status === "partial");
check("ladder: bad ladder or participation refused",
  exitLadder(LEGS, LDEPTH, { ladder: [], participation: "0.1" }).status === "invalid_request" && exitLadder(LEGS, LDEPTH, { ladder: ["-1"], participation: "0.1" }).status === "invalid_request" &&
  exitLadder(LEGS, LDEPTH, { ladder: LADDER, participation: 0.1 }).status === "invalid_request");

// ── gross, net and levered exposure ─────────────────────────────────────────
const prow = (position_id, asset_id, value, lending) => ({ position_id, source_id: "src_a", holder_ref: "h_" + position_id, chain: "eip155:1", asset_id, quantity: "1", value, ...(lending ? { lending } : {}) });
const levLt = lookThrough([prow("p_direct", STABLE, "1000"), prow("p_loan", OTHER, "1000", { collateral_value: "3000", debt_value: "2000", liquidation_threshold: "0.8" })], {});
const lev = grossNetExposure(levLt.legs, { valued_total: levLt.totals.valued });
check("levered: gross 4000, debt 2000, net 2000 = look-through total, leverage 2",
  lev.status === "computed" && D.cmp(lev.gross, "4000") === 0 && D.cmp(lev.debt, "2000") === 0 && D.cmp(lev.net, levLt.totals.valued) === 0 && D.cmp(lev.leverage, "2") === 0 && lev.reconciliation.reconciles, lev);
const reuseLt = lookThrough([
  prow("p_loop1", STABLE, "400", { collateral_value: "1000", debt_value: "600", liquidation_threshold: "0.8" }),
  prow("p_loop2", OTHER, "300", { collateral_value: "600", debt_value: "300", liquidation_threshold: "0.8", reuse_of: "p_loop1", reused_value: "600" }),
  prow("p_held", OTHER, "300"),
], {});
const ru = grossNetExposure(reuseLt.legs, { valued_total: reuseLt.totals.valued });
check("reuse: gross 1900, debt 900, net 1000 = look-through total exactly, leverage 1.9",
  ru.status === "computed" && D.cmp(ru.gross, "1900") === 0 && D.cmp(ru.debt, "900") === 0 && D.cmp(ru.net, "1000") === 0 && D.cmp(reuseLt.totals.valued, "1000") === 0 && D.cmp(ru.leverage, "1.9") === 0, ru);
check("reuse: the chain is stated (p_loop1 → p_loop2, depth 1, 600 reused)",
  ru.reuse_chains.length === 1 && ru.reuse_chains[0].chain.join() === "p_loop1,p_loop2" && ru.reuse_chains[0].depth === 1 && D.cmp(ru.reused_collateral, "600") === 0);
const badNet = grossNetExposure([{ position_id: "x", value: "999", lending: { collateral_value: "3000", debt_value: "2000" } }]);
check("gross/net: a leg whose value is not collateral − debt withholds the figure", badNet.status === "withheld" && badNet.gross === null && badNet.problems[0].code === "net_not_collateral_minus_debt");
const overReuse = grossNetExposure(reuseLt.legs.map((l) => l.position_id === "p_loop2" ? { ...l, lending: { ...l.lending, reused_value: "601" } } : l));
check("gross/net: reused value above the source's debt is refused", overReuse.status === "withheld" && overReuse.problems.some((p) => p.code === "reused_value_out_of_bounds"));
const loopy = grossNetExposure([
  { position_id: "a", value: "1", lending: { collateral_value: "2", debt_value: "1", reuse_of: "b", reused_value: "1" } },
  { position_id: "b", value: "1", lending: { collateral_value: "2", debt_value: "1", reuse_of: "a", reused_value: "1" } },
]);
const shared = (b, c) => grossNetExposure([["src", "50", "150", "100"], ["b", "80", "80", "0", b], ["c", "80", "80", "0", c]]
  .map(([position_id, value, collateral_value, debt_value, reused_value]) => ({ position_id, value, lending: { collateral_value, debt_value, ...(reused_value ? { reuse_of: "src", reused_value } : {}) } })));
check("gross/net: two positions may share one borrowing up to its size, and not beyond it",
  shared("60", "40").status === "computed" && D.cmp(shared("60", "40").reused_collateral, "100") === 0
  && shared("60", "41").status === "withheld" && shared("60", "41").problems.some((x) => x.code === "reused_more_than_borrowed" && x.reused_by.join() === "b,c"), shared("60", "41"));
check("gross/net: a reuse loop terminates and is reported", loopy.status === "withheld" && loopy.problems.some((p) => p.code === "reuse_cycle"));
check("gross/net: totals that do not reconcile withhold the figure", grossNetExposure(levLt.legs, { valued_total: "2000.01" }).status === "withheld");

// ── additivity rules, reconciliation gate, tail table ───────────────────────
check("additivity: every figure has a rule; HHI, leverage, exit periods and tail are non-additive",
  Object.values(ADDITIVITY).every((r) => typeof r.additive === "boolean" && r.rule) &&
  ["concentration_index", "leverage", "exit_periods", "tail_measure"].every((k) => ADDITIVITY[k].additive === false));
const gOk = reconciliationGate({ figure_id: "net_exposure", status: lev.status, reconciles: lev.reconciliation.reconciles }, levLt);
check("gate: a reconciling figure on a fully valued look-through is computed, with a proposed metric id",
  gOk.status === "computed" && gOk.proposed_metric_id === "portfolio.measure.net_exposure" && D.cmp(gOk.coverage.opaque_share, "0") === 0, gOk);
const ltUnpriced = lookThrough([prow("p1", STABLE, "10"), { ...prow("p2", OTHER, null), quantity: "1" }], {});
const gPart = reconciliationGate({ figure_id: "net_exposure", status: "computed", reconciles: true }, ltUnpriced);
check("gate: unpriced present → partial, coverage stated", gPart.status === "partial" && gPart.coverage.unpriced === 1 && gPart.proposed_metric_id);
const gNo = reconciliationGate({ figure_id: "gross_exposure", status: badNet.status, reconciles: false }, levLt);
check("gate: a figure that does not reconcile is withheld, no metric id", gNo.status === "withheld" && gNo.proposed_metric_id === null && gNo.reason);
check("gate: a figure with no additivity rule is withheld", reconciliationGate({ figure_id: "made_up", status: "computed", reconciles: true }, levLt).status === "withheld");
const broken = { ...levLt, legs: levLt.legs.map((l, i) => (i ? l : { ...l, value: "1" })) };
check("gate: legs that do not sum to the valued total withhold everything", reconciliationGate({ figure_id: "net_exposure", status: "computed", reconciles: true }, broken).status === "withheld");
check("gate: not_assessed stays not_assessed", reconciliationGate({ figure_id: "exit_periods", status: "not_assessed", reconciles: true }, levLt).status === "not_assessed");
const spec = fs.readFileSync(new URL("../docs/models/research/portfolio-measures.md", import.meta.url), "utf8");
check("tail table: every measure deferred, each check listed in the spec, none adopted",
  TAIL_MEASURES.every((t) => t.status === "deferred" && t.checks.every((c) => spec.includes(`| ${c} |`))));
check("tail: no tail figure is implemented (no VaR / shortfall / tail function exported)",
  !Object.entries(M).some(([k, v]) => typeof v === "function" && /var\b|VaR|shortfall|tail/i.test(k)));

// ── wording ─────────────────────────────────────────────────────────────────
const text = JSON.stringify([c, m, ex, lad, lev, ru, gOk, gPart, ADDITIVITY, TAIL_MEASURES]) + fs.readFileSync(new URL("../docs/models/research/portfolio-measures.md", import.meta.url), "utf8").replace(/## Wording[\s\S]*?(?=\n## |$)/, "");
check("no forecast, probability or expected-loss wording in outputs or spec", !/\b(forecast|probabilit|expected loss|will lose|predict)/i.test(text));
check("version is a research tag", /research/.test(MEASURES_VERSION));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
