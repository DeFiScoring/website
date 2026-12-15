/* Portfolio measures beyond concentration (#522), research slice. Synthetic legs;
 * hand-computed values. Standalone: `node test/portfolio-measures.mjs`.
 */
import { runScenario } from "../worker/lib/scenarios.js";
import { lookThrough } from "../worker/lib/lookthrough.js";
import { scenarioContributions, marginalConcentration, exitCapacity, MEASURES_VERSION } from "../worker/lib/portfolio-measures.js";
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

// ── wording ─────────────────────────────────────────────────────────────────
const text = JSON.stringify([c, m, ex]) + fs.readFileSync(new URL("../docs/models/research/portfolio-measures.md", import.meta.url), "utf8").replace(/## Wording[\s\S]*?(?=\n## |$)/, "");
check("no forecast, probability or expected-loss wording in outputs or spec", !/\b(forecast|probabilit|expected loss|will lose|predict)/i.test(text));
check("version is a research tag", /research/.test(MEASURES_VERSION));

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
