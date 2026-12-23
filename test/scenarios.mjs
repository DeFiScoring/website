// Stress-lab scenario engine (#231) and exact decimals.
//
// Pure modules, no worker or D1. Every identifier, value and feed below is
// invented. The fixtures describe no customer, asset or real market.
import * as D from "../worker/lib/decimal.js";
import {
  TEMPLATES, SCENARIO_DISCLAIMER, SCENARIOS_CONTRACT_VERSION, BREACH_RULE, listTemplates, runScenario, canonicalJson,
} from "../worker/lib/scenarios.js";
import {
  SHOCK_TEMPLATES, SHOCKS_CONTRACT_VERSION, listShockTemplates, runShockScenario, runComposite, breachSearch,
  evaluationBound, assumptionsDocument,
} from "../worker/lib/scenario-shocks.js";
import { graphAsOf } from "../worker/lib/dependency-graph.js";
import { readFileSync } from "node:fs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const throwsType = (fn) => { try { fn(); return false; } catch (e) { return e instanceof TypeError || e instanceof RangeError; } };

/* ---------- decimal ---------- */
check("decimal: exact add/sub/mul", D.add("0.1", "0.2") === "0.3" && D.sub("1000", "75.025") === "924.975" &&
  D.mul("1500.5", "0.05") === "75.025" && D.mul("-2", "0.5") === "-1");
check("decimal: half-even division and rounding",
  D.div("1", "3", 4) === "0.3333" && D.div("2", "3", 4) === "0.6667" && D.round("0.125", 2) === "0.12" &&
  D.round("0.135", 2) === "0.14" && D.round("-2.5", 0) === "-2" && D.round("-3.5", 0) === "-4");
check("decimal: beyond double precision stays exact",
  D.add("123456789012345678901234567890.000000000000000001", "1") === "123456789012345678901234567891.000000000000000001");
check("decimal: numbers, exponents and junk are refused",
  throwsType(() => D.add(0.1, "1")) && throwsType(() => D.add("1e3", "1")) && throwsType(() => D.add("01", "1")) &&
  throwsType(() => D.div("1", "0")));
check("decimal: canonical spelling", D.normalize("1.500") === "1.5" && D.normalize("-0.0") === "0" && D.sub("1", "1") === "0");

/* ---------- fixtures ---------- */
const id = (prefix, tag) => `${prefix}_${tag.padStart(26, "0")}`;
const STABLE = id("ast", "s1");       // invented pegged asset
const WRAP = id("ast", "w1");         // invented wrapper of STABLE
const OTHER = id("ast", "x1");        // invented volatile asset
const NOBODY = id("ast", "n1");       // held by no position
const FEED = "feed:synthetic-x1-usd";

const LEGS = [
  { position_id: "pos_direct", path: [STABLE], underlying_id: STABLE, direct: true, value: "1000.00", status: "observed" },
  { position_id: "pos_wrapped", path: [WRAP, STABLE], underlying_id: STABLE, direct: false, value: "500.50", status: "observed" },
  { position_id: "pos_other", path: [OTHER], underlying_id: OTHER, direct: true, value: "2000", status: "observed" },
  { position_id: "pos_unpriced", path: [WRAP, STABLE], underlying_id: STABLE, direct: false, value: null, status: "unpriced" },
  { position_id: "pos_loan", path: [OTHER], underlying_id: OTHER, direct: true, value: "1000", status: "observed",
    oracle_feeds: [FEED], lending: { collateral_value: "3000", debt_value: "2000", liquidation_threshold: "0.8" } },
];
const INPUTS = {
  snapshot_ids: ["snap_prices_b", "snap_prices_a"], registry_version: "reg-fixture-1",
  legs: LEGS, evidence: { depth: { [STABLE]: { value: "1000", as_of: "2026-01-01T00:00:00Z", source: "fixture" } } },
};
const base = (template_id, parameters, extra = {}) => ({
  template_id, template_version: 1, subject: { type: "portfolio", id: "pf_fixture" },
  as_of: "2026-01-01T00:00:00Z", parameters, ...extra,
});
const metric = (run, m) => run.results.find((r) => r.metric === m);

/* ---------- templates ---------- */
{
  const list = listTemplates();
  check("three active templates, each with parameters, bounds, horizon and not_modelled",
    eq(list.map((t) => `${t.id}@${t.version}`), ["peg_loss@1", "liquidity_withdrawal@1", "oracle_interruption@1"]) &&
    list.every((t) => t.not_modelled.length && t.horizon.min && t.horizon.max &&
      t.parameters.filter((p) => p.kind === "decimal").every((p) => p.min && p.max && p.default && p.range && p.source)), list);
  check("template objects are frozen at the list level", Object.isFrozen(TEMPLATES));
}

/* ---------- peg loss ---------- */
{
  const r = runScenario(base("peg_loss", { asset_id: STABLE }), INPUTS);
  check("peg loss runs", r.ok, r);
  const run = r.run;
  check("peg loss: affected exposure counts the direct and the wrapped path once each (1000 + 500.5)",
    metric(run, "affected_exposure").value === "1500.5" &&
    eq(run.affected.map((a) => [a.position_id, a.direct]), [["pos_direct", true], ["pos_wrapped", false]]), run.affected);
  check("peg loss: hand-computed value change at 5% with range 2%–10%",
    eq(metric(run, "value_change"), { metric: "value_change", unit: "USD", value: "-75.025", low: "-150.05", high: "-30.01",
      range_basis: "discount 0.02–0.1 (stated parameter range)", status: "computed" }), metric(run, "value_change"));
  check("peg loss: concentration before/after (12 dp, half-even)",
    metric(run, "concentration_share_before").value === "0.333407399178" &&
    metric(run, "concentration_share_after").value === "0.322106666516" &&
    metric(run, "concentration_share_after").low === "0.310416163845" &&
    metric(run, "concentration_share_after").high === "0.328932622598", run.results);
  check("peg loss: unpriced leg is listed in excluded, not valued; run is partial",
    run.status === "partial" && eq(run.excluded.map((e) => [e.position_id, e.status]), [["pos_unpriced", "unpriced"]]), run);
  check("peg loss: run states horizon, assumptions with sources, inputs and not_modelled",
    eq(run.horizon, { value: "7", unit: "days" }) &&
    run.assumptions.some((a) => a.key === "discount" && a.value === "0.05" && a.source.includes("provisional")) &&
    eq(run.inputs, { snapshot_ids: ["snap_prices_a", "snap_prices_b"], registry_version: "reg-fixture-1" }) &&
    run.not_modelled.length === 4 && run.kind === "scenario" && run.disclaimer === SCENARIO_DISCLAIMER, run);
  const thr = runScenario(base("peg_loss", { asset_id: STABLE }, { thresholds: { concentration_share: "0.25" } }), INPUTS);
  check("peg loss: a concentration threshold above 25% is reported as a breach",
    thr.ok && thr.run.breaches.length === 1 && thr.run.breaches[0].subject === STABLE, thr);
}
{
  const r = runScenario(base("peg_loss", { asset_id: NOBODY }), INPUTS);
  check("no affected holdings: not_applicable with zero affected, not an error",
    r.ok && r.run.status === "not_applicable" && r.run.affected.length === 0 &&
    metric(r.run, "affected_exposure").value === "0", r);
}
{
  const onlyUnpriced = { ...INPUTS, legs: [LEGS[3]] };
  const r = runScenario(base("peg_loss", { asset_id: STABLE }), onlyUnpriced);
  check("peg loss with only unpriced affected legs: 422 insufficient_inputs listing them, no numbers",
    !r.ok && r.http === 422 && r.error === "insufficient_inputs" && r.missing[0].position_id === "pos_unpriced" && !("run" in r), r);
}

{
  const opaque = { position_id: "pos_opaque", path: [WRAP, "opaque"], underlying_id: null, direct: false, value: "499.5", status: "opaque" };
  const r = runScenario(base("peg_loss", { asset_id: STABLE }), { ...INPUTS, legs: [...LEGS, opaque] });
  check("an opaque leg counts in the valued denominator (5000) but is never affected",
    r.ok && metric(r.run, "affected_exposure").value === "1500.5" &&
    metric(r.run, "concentration_share_before").value === "0.3001" && !r.run.affected.some((a) => a.position_id === "pos_opaque"), r);
}

/* ---------- liquidity withdrawal ---------- */
{
  const r = runScenario(base("liquidity_withdrawal", { asset_id: STABLE }), INPUTS);
  const run = r.run;
  check("liquidity: exit capacity 1000 of 1500.5 affected; 50% withdrawal → change -500 (range -750 to -250)",
    r.ok && metric(run, "exit_capacity_before").value === "1000" &&
    eq([metric(run, "exit_capacity_change").value, metric(run, "exit_capacity_change").low, metric(run, "exit_capacity_change").high],
      ["-500", "-750", "-250"]), run?.results);
  check("liquidity: illiquid exposure after 1000.5 (range 750.5–1250.5)",
    eq([metric(run, "illiquid_exposure_after").value, metric(run, "illiquid_exposure_after").low, metric(run, "illiquid_exposure_after").high],
      ["1000.5", "750.5", "1250.5"]), run.results);
  check("liquidity: value change is reported as not modelled, never a bare number",
    metric(run, "value_change").status === "range_not_available" && metric(run, "value_change").value === null &&
    metric(run, "value_change").reason, metric(run, "value_change"));
  check("liquidity: depth evidence is stated as an assumption with its as-of and source",
    run.assumptions.some((a) => a.key === "depth" && a.as_of === "2026-01-01T00:00:00Z" && a.source === "fixture"), run.assumptions);
  const noDepth = runScenario(base("liquidity_withdrawal", { asset_id: STABLE }), { ...INPUTS, evidence: {} });
  check("liquidity with missing depth evidence: 422 insufficient_inputs naming the missing evidence",
    !noDepth.ok && noDepth.http === 422 && eq(noDepth.missing, [{ evidence: "depth", asset_id: STABLE }]), noDepth);
}

/* ---------- oracle interruption ---------- */
{
  const r = runScenario(base("oracle_interruption", { feed_id: FEED }), INPUTS);
  const run = r.run;
  check("oracle: only the lending position on the feed is affected",
    r.ok && eq(run.affected.map((a) => a.position_id), ["pos_loan"]), run?.affected);
  check("oracle: health factor 1.2 → 1.08 at 10% deviation (range 0.96–1.14)",
    metric(run, "health_factor_before:pos_loan").value === "1.2" &&
    eq([metric(run, "health_factor:pos_loan").value, metric(run, "health_factor:pos_loan").low, metric(run, "health_factor:pos_loan").high],
      ["1.08", "0.96", "1.14"]), run.results);
  check("oracle: no breach at the central value, one at the top of the range",
    eq([metric(run, "positions_breaching").value, metric(run, "positions_breaching").low, metric(run, "positions_breaching").high],
      ["0", "0", "1"]) && run.breaches.length === 0, run.results);
  const deep = runScenario(base("oracle_interruption", { feed_id: FEED, deviation: "0.2" }), INPUTS);
  check("oracle: a stated 20% deviation breaches the liquidation threshold",
    deep.ok && deep.run.breaches.length === 1 && deep.run.breaches[0].position_id === "pos_loan", deep);
  const user = runScenario(base("oracle_interruption", { feed_id: FEED }, { thresholds: { health_factor: "1.1" } }), INPUTS);
  check("oracle: a user health-factor threshold of 1.1 is breached at 1.08",
    user.ok && user.run.breaches.length === 1 && user.run.assumptions.some((a) => a.key === "health_factor_threshold" && a.source === "request"), user);
  const stale = runScenario(base("oracle_interruption", { feed_id: FEED, mode: "stale" }), INPUTS);
  check("oracle stale mode: health factor is 'range not available' with a reason",
    stale.ok && metric(stale.run, "health_factor:pos_loan").status === "range_not_available" &&
    metric(stale.run, "health_factor:pos_loan").reason, stale);
  const broken = { ...INPUTS, legs: LEGS.map((l) => l.lending ? { ...l, lending: { ...l.lending, debt_value: undefined } } : l) };
  const ins = runScenario(base("oracle_interruption", { feed_id: FEED }), broken);
  check("oracle with a lending leg missing debt: 422 insufficient_inputs",
    !ins.ok && ins.http === 422 && ins.missing[0].evidence === "lending.debt_value", ins);
  const none = runScenario(base("oracle_interruption", { feed_id: "feed:unused" }), INPUTS);
  check("oracle on an unused feed: not_applicable, zero positions", none.ok && none.run.status === "not_applicable" &&
    metric(none.run, "positions_breaching").value === "0", none);
}

/* ---------- every numeric result has a range or says why not ---------- */
{
  const runs = [
    runScenario(base("peg_loss", { asset_id: STABLE }), INPUTS),
    runScenario(base("liquidity_withdrawal", { asset_id: STABLE }), INPUTS),
    runScenario(base("oracle_interruption", { feed_id: FEED }), INPUTS),
    runScenario(base("oracle_interruption", { feed_id: FEED, mode: "stale" }), INPUTS),
    runScenario(base("peg_loss", { asset_id: NOBODY }), INPUTS),
  ].map((r) => r.run);
  const bad = runs.flatMap((run) => run.results).filter((m) =>
    !((m.low != null && m.high != null && m.range_basis && D.cmp(m.low, m.value) <= 0 && D.cmp(m.value, m.high) <= 0) ||
      (m.status === "range_not_available" && m.value === null && m.reason) ||
      (m.status === "not_defined" && m.value === null && m.low === null && m.high === null && m.reason)));
  check("every numeric result carries low ≤ value ≤ high with a basis, or 'range not available' with a reason", bad.length === 0, bad);
  const text = runs.map((run) => JSON.stringify(run).split(SCENARIO_DISCLAIMER).join("")).join("\n") +
    JSON.stringify(listTemplates());
  check("copy: outside the disclaimer, no 'forecast', 'prediction', 'expected loss' or probability",
    !/forecast|predict|expected loss|probabilit|likelihood|chance/i.test(text), text.match(/forecast|predict|expected loss|probabilit|likelihood|chance/i));
}

/* ---------- determinism ---------- */
{
  const a = runScenario(base("peg_loss", { asset_id: STABLE }), INPUTS);
  const b = runScenario(base("peg_loss", { asset_id: STABLE }), INPUTS);
  check("same request twice: identical run and run_id", eq(a, b) && /^scn_[0-9a-f]{32}$/.test(a.run.run_id), a.run.run_id);
  const shuffled = runScenario(base("peg_loss", { asset_id: STABLE }), { ...INPUTS, legs: [...LEGS].reverse(),
    snapshot_ids: [...INPUTS.snapshot_ids].reverse() });
  check("leg and snapshot order do not change the run", eq(a, shuffled), shuffled.run.run_id);
  const other = runScenario(base("peg_loss", { asset_id: STABLE, discount: "0.06" }), INPUTS);
  check("a different parameter gives a different run_id", other.run.run_id !== a.run.run_id);
  check("canonical JSON sorts keys and drops undefined", canonicalJson({ b: 1, a: [{ d: undefined, c: 2 }] }) === '{"a":[{"c":2}],"b":1}');
}

/* ---------- bounds, versions and refused input ---------- */
{
  const atMax = runScenario(base("peg_loss", { asset_id: STABLE, discount: "1" }), INPUTS);
  check("parameter exactly at its bound is accepted (discount 1, range collapses to the value)",
    atMax.ok && eq([metric(atMax.run, "value_change").value, metric(atMax.run, "value_change").low], ["-1500.5", "-1500.5"]), atMax);
  const over = runScenario(base("peg_loss", { asset_id: STABLE, discount: "1.01" }), INPUTS);
  check("parameter beyond its bound: 400 parameter_out_of_bounds", !over.ok && over.http === 400 &&
    over.error === "parameter_out_of_bounds" && over.parameter === "discount", over);
  const badRange = runScenario(base("peg_loss", { asset_id: STABLE, discount: { value: "0.05", low: "0.06", high: "0.1" } }), INPUTS);
  check("a range that does not contain its value is refused", !badRange.ok && badRange.error === "parameter_out_of_bounds", badRange);
  const custom = runScenario(base("peg_loss", { asset_id: STABLE, discount: { value: "0.05", low: "0.04", high: "0.06" } }), INPUTS);
  check("a user-stated range is used and attributed to the request",
    custom.ok && metric(custom.run, "value_change").low === "-90.03" &&
    custom.run.assumptions.find((a) => a.key === "discount").source === "request", custom);
  const h = runScenario(base("peg_loss", { asset_id: STABLE }, { horizon: "91" }), INPUTS);
  const h90 = runScenario(base("peg_loss", { asset_id: STABLE }, { horizon: "90" }), INPUTS);
  check("horizon is bounded per template (90 ok, 91 refused)", h90.ok && !h.ok && h.parameter === "horizon", h);
  const retiredSet = [{ ...TEMPLATES[0], status: "retired" }, { ...TEMPLATES[0], version: 2 }];
  const retired = runScenario(base("peg_loss", { asset_id: STABLE }), INPUTS, { templates: retiredSet });
  check("a retired template version: 409 with the current version",
    !retired.ok && retired.http === 409 && retired.error === "template_version_retired" && retired.current_version === 2, retired);
  check("retired versions are not listed", eq(listTemplates(retiredSet).map((t) => t.version), [2]));
  const unknown = runScenario({ ...base("peg_loss", { asset_id: STABLE }), template_id: "bank_run" }, INPUTS);
  check("unknown template: 404", !unknown.ok && unknown.http === 404, unknown);
  const ticker = runScenario(base("peg_loss", { asset_id: "USDC" }), INPUTS);
  check("an asset named by ticker, not canonical id, is refused", !ticker.ok && ticker.http === 400, ticker);
  const floaty = runScenario(base("peg_loss", { asset_id: STABLE }), { ...INPUTS, legs: [{ ...LEGS[0], value: 1000 }] });
  check("a float leg value is refused", !floaty.ok && floaty.field === "inputs.legs.value", floaty);
  const dup = runScenario(base("peg_loss", { asset_id: STABLE }), { ...INPUTS, legs: [LEGS[0], LEGS[0]] });
  check("a duplicate position/path leg is refused rather than double counted", !dup.ok && dup.duplicate, dup);
  const extra = runScenario(base("peg_loss", { asset_id: STABLE, probability: "0.5" }), INPUTS);
  check("an unknown parameter is refused", !extra.ok && extra.field === "parameters.probability", extra);
  const thr = runScenario(base("peg_loss", { asset_id: STABLE }, { thresholds: { health_factor: 1.1 } }), INPUTS);
  check("a non-decimal threshold is refused", !thr.ok && thr.field === "thresholds.health_factor", thr);
}

/* ---------- #567: zero exposure, leg order, breach boundary ---------- */
{
  check("contract version is 2.0.0 and is carried on the run", SCENARIOS_CONTRACT_VERSION === "2.0.0" &&
    runScenario(base("peg_loss", { asset_id: STABLE }), INPUTS).run.contract_version === "2.0.0");

  // 1. A sole zero-valued holding: no throw, a structured zero result.
  for (const status of ["observed_zero", "observed"]) {
    const leg = { position_id: "pos_zero", path: [STABLE], underlying_id: STABLE, direct: true, value: "0", status };
    let r, threw = null;
    try { r = runScenario(base("peg_loss", { asset_id: STABLE }), { ...INPUTS, legs: [leg] }); } catch (e) { threw = String(e); }
    const before = r && metric(r.run, "concentration_share_before"), after = r && metric(r.run, "concentration_share_after");
    check(`peg_loss on a sole ${status} "0" leg: ok, affected_exposure "0", shares not_defined with a reason, nothing thrown`,
      !threw && r.ok && metric(r.run, "affected_exposure").value === "0" &&
        before.status === "not_defined" && before.value === null && /zero_valued_exposure/.test(before.reason) &&
        after.status === "not_defined" && after.value === null && after.low === null && after.high === null && /zero_valued_exposure/.test(after.reason) &&
        r.run.status === "not_applicable", threw || r);
    const withThreshold = runScenario(base("peg_loss", { asset_id: STABLE }, { thresholds: { concentration_share: "0.5" } }), { ...INPUTS, legs: [leg] });
    check(`${status}: an undefined share is not compared with the concentration threshold`, withThreshold.ok && withThreshold.run.breaches.length === 0, withThreshold);
  }

  // 2. A 100% discount on a portfolio held wholly in the shocked asset.
  const whole = [LEGS[0], LEGS[1]];
  const full = runScenario(base("peg_loss", { asset_id: STABLE, discount: "1" }), { ...INPUTS, legs: whole });
  const fa = full.ok && metric(full.run, "concentration_share_after");
  check("100% discount, whole portfolio in the shocked asset: concentration_share_after is not_defined, not \"0\"",
    fa && fa.status === "not_defined" && fa.value === null && fa.reason && metric(full.run, "concentration_share_before").value === "1", fa);
  const edge = runScenario(base("peg_loss", { asset_id: STABLE, discount: { value: "0.5", low: "0.02", high: "1" } }), { ...INPUTS, legs: whole });
  const ea = edge.ok && metric(edge.run, "concentration_share_after");
  check("only the 100% bound is undefined: value kept, that bound null and named",
    ea && ea.status === "computed" && ea.value === "1" && ea.low === null && ea.high === "1" && eq(ea.undefined_bounds, ["low"]) && ea.reason, ea);

  // 3. Every permutation of three legs: byte-identical run, same run_id.
  const perms = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perms([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p])));
  const loan = (pid, coll, debt) => ({ position_id: pid, path: [OTHER], underlying_id: OTHER, direct: true, value: coll, status: "observed",
    oracle_feeds: [FEED], lending: { collateral_value: coll, debt_value: debt, liquidation_threshold: "0.8" } });
  const three = {
    peg_loss: [LEGS[0], LEGS[1], LEGS[3]],
    liquidity_withdrawal: [LEGS[0], LEGS[1], LEGS[3]],
    oracle_interruption: [loan("pos_a", "3000", "2000"), loan("pos_b", "1250", "1100"), loan("pos_c", "5000", "1000")],
  };
  const cases = [
    ["peg_loss", { asset_id: STABLE }], ["liquidity_withdrawal", { asset_id: STABLE }],
    ["oracle_interruption", { feed_id: FEED }], ["oracle_interruption", { feed_id: FEED, mode: "stale" }],
  ];
  for (const [tid, params] of cases) {
    const outs = perms(three[tid]).map((legs) => JSON.stringify(runScenario(base(tid, params, { thresholds: { health_factor: "1" } }), { ...INPUTS, legs })));
    const first = JSON.parse(outs[0]);
    check(`${tid}${params.mode ? " (" + params.mode + ")" : ""}: all ${outs.length} orderings of 3 legs give a byte-identical run and run_id`,
      first.ok && outs.every((o) => o === outs[0]), outs.find((o) => o !== outs[0])?.slice(0, 300));
  }
  const dev = runScenario(base("oracle_interruption", { feed_id: FEED, deviation: "0.2" }), { ...INPUTS, legs: three.oracle_interruption.slice().reverse() });
  check("oracle deviation: per-position results and breaches come out in canonical order",
    eq(dev.run.breaches.map((b) => b.position_id), ["pos_a", "pos_b"]) &&
      eq(dev.run.results.filter((r) => r.metric.startsWith("health_factor:")).map((r) => r.metric), ["health_factor:pos_a", "health_factor:pos_b", "health_factor:pos_c"]), dev.run.breaches);

  // insufficient_inputs lists, and refused-leg errors, are order-independent too.
  const noLending = ["pos_x", "pos_y", "pos_z"].map((pid) => ({ position_id: pid, path: [OTHER], underlying_id: OTHER, direct: true,
    value: null, status: "unpriced", oracle_feeds: [FEED], lending: { collateral_value: "1", debt_value: null, liquidation_threshold: "0.8" } }));
  const errs = perms(noLending).map((legs) => JSON.stringify(runScenario(base("oracle_interruption", { feed_id: FEED }), { ...INPUTS, legs })));
  check("oracle insufficient_inputs: the missing list is identical for every ordering", JSON.parse(errs[0]).error === "insufficient_inputs" &&
    JSON.parse(errs[0]).missing.length === 3 && errs.every((e) => e === errs[0]), errs[0]);
  const unvalued = ["pos_x", "pos_y", "pos_z"].map((pid) => ({ position_id: pid, path: [STABLE], underlying_id: STABLE, direct: true, value: null, status: "unpriced" }));
  const errs2 = perms(unvalued).map((legs) => JSON.stringify(runScenario(base("liquidity_withdrawal", { asset_id: STABLE }), { ...INPUTS, legs, evidence: {} })));
  check("liquidity insufficient_inputs: the missing list is identical for every ordering", JSON.parse(errs2[0]).missing.length === 4 && errs2.every((e) => e === errs2[0]), errs2[0]);
  const errs3 = perms(unvalued).map((legs) => JSON.stringify(runScenario(base("peg_loss", { asset_id: STABLE }), { ...INPUTS, legs })));
  check("peg_loss insufficient_inputs: the missing list is identical for every ordering", errs3.every((e) => e === errs3[0]) && JSON.parse(errs3[0]).error === "insufficient_inputs", errs3[0]);
  const dupA = { ...LEGS[0] }, dupB = { ...LEGS[2] };
  const dups = perms([dupA, dupB, { ...dupA }, { ...dupB }]).map((legs) => JSON.stringify(runScenario(base("peg_loss", { asset_id: STABLE }), { ...INPUTS, legs })));
  check("two duplicated legs: the same duplicate is named for every ordering", dups.every((e) => e === dups[0]) && JSON.parse(dups[0]).duplicate, dups[0]);
  const shapes = perms([{ position_id: "pos_ok", path: [STABLE], value: "1", status: "observed" }, { position_id: "pos_nopath_a", path: [] }, { position_id: "pos_nopath_b" }])
    .map((legs) => JSON.stringify(runScenario(base("peg_loss", { asset_id: STABLE }), { ...INPUTS, legs })));
  check("two malformed legs: the same leg is named for every ordering", shapes.every((e) => e === shapes[0]) && JSON.parse(shapes[0]).field === "inputs.legs", shapes[0]);

  // 4. Boundary (owner decision 2026-12-14: classify on exact amounts, round only the shown ratio).
  // Collateral 1250, deviation 0.1, LT 0.8: adjusted collateral 900, threshold 1.
  const at = (debt) => runScenario(base("oracle_interruption", { feed_id: FEED, deviation: { value: "0.1", low: "0.05", high: "0.2" } }),
    { ...INPUTS, legs: [loan("pos_edge", "1250", debt)] }).run;
  const table = [["899.99964", "1", false], ["900", "1", false], ["900.00036", "1", true], ["900.00045", "1", true], ["900.00046", "0.999999", true]];
  for (const [debt, shown, breach] of table) {
    const run = at(debt);
    const n = metric(run, "positions_breaching");
    check(`boundary debt ${debt}: ratio shown ${shown}, breach ${breach} (exact amounts)`,
      metric(run, "health_factor:pos_edge").value === shown && (run.breaches.length === 1) === breach &&
        n.value === (breach ? "1" : "0") && (!breach || run.breaches[0].rule === BREACH_RULE), { hf: metric(run, "health_factor:pos_edge"), breaches: run.breaches, n });
  }
  // positions_breaching low/high follow the same rule: at deviation 0.05 the
  // adjusted collateral is 950 (no breach at debt 900.00036); at 0.2 it is 800.
  const nb = metric(at("900.00036"), "positions_breaching");
  check("positions_breaching low/value/high use the exact rule at each deviation bound", nb.low === "0" && nb.value === "1" && nb.high === "1", nb);
  const lowEdge = runScenario(base("oracle_interruption", { feed_id: FEED, deviation: { value: "0.1", low: "0.1", high: "0.1" } }),
    { ...INPUTS, legs: [loan("pos_edge", "1250", "900.00036")] }).run;
  check("with the range collapsed to 0.1, low, value and high all count the exact breach", eq(["low", "value", "high"].map((k) => metric(lowEdge, "positions_breaching")[k]), ["1", "1", "1"]));
}

/* ========================================================================= */
/* #519: dependency-failure and price-shock templates, composite, breach     */
/* search. Every id, edge and value below is invented.                       */
/* ========================================================================= */
{
  // Ids follow the registry's canonical alphabet (no i, l, o, u after the prefix).
  const CANON = "ast_c1", BRIDGED = "ast_b1", STB = "ast_s1", STB2 = "ast_s2", R2 = "ast_r2", VOL = "ast_v1";
  const BRIDGE = "ent_br1", BRIDGE2 = "ent_br2", ISSUER = "ent_ssr1", CUST = "ent_cst1", NET1 = "col_n1", NET2 = "col_n2";
  const T0 = 1_700_000_000_000;
  const prov = { source_ref: "src:fixture-edges-1", observed_at: T0, recorded_at: T0 + 1, recorded_by: "steward:fixture", evidence_locator: "fixture://edges/1" };
  let seq = 0;
  const dep = (kind, from_id, to_id, extra = {}) => ({ id: ++seq, kind, from_id, to_id, state: "current", valid_from: T0, valid_to: null, basis: "source_declared", ...prov, ...extra });
  const rel = (kind, from_id, to_id) => ({ id: 1000 + ++seq, kind, from_id, to_id, ratio: null, state: "current", valid_from: T0, valid_to: null, ...prov });
  const RELS = [rel("bridged_from", BRIDGED, CANON), rel("issued_by", STB, ISSUER), rel("custodied_by", STB, CUST), rel("custodied_by", STB2, CUST)];
  const DEPS = [
    dep("depends_on", BRIDGED, BRIDGE, { dependency_type: "bridge" }),
    dep("settles_on", R2, NET2), dep("settles_on", CANON, NET1),
    dep("depends_on", VOL, BRIDGE2, { dependency_type: "bridge", state: "closed", valid_to: T0 + 5 }),   // closed: never followed
  ];
  const VIEW = graphAsOf({ relationships: RELS, dependencies: DEPS }, T0 + 1000).view;
  const L = (position_id, path, value, status = "observed") => ({ position_id, path, underlying_id: path[path.length - 1], direct: path.length === 1, value, status });
  const SLEGS = [
    L("p_bridged", [BRIDGED, CANON], "400"),     // a bridged holding …
    L("p_canon", [CANON], "600"),                // … and its canonical form
    L("p_s1", [STB], "1000"),                    // two holdings on one custodian
    L("p_s2", [STB2], "500"),
    L("p_r2", [R2], "300"),                      // a holding on a second network
    L("p_vol", [VOL], "1200"),
    L("p_unpriced", [STB2], null, "unpriced"),
  ];
  const META = { [CANON]: { class: "native", pegged: false }, [BRIDGED]: { class: "native", pegged: false },
    [STB]: { class: "stablecoin", pegged: true }, [STB2]: { class: "stablecoin", pegged: true },
    [R2]: { class: "volatile", pegged: false }, [VOL]: { class: "volatile", pegged: false } };
  const SIN = { snapshot_ids: ["snap_b", "snap_a"], registry_version: "reg-fixture-2", legs: SLEGS, dependency_view: VIEW, asset_meta: META };
  const req = (template_id, parameters, extra = {}) => ({ template_id, template_version: 1, subject: { type: "portfolio", id: "pf_fixture" },
    as_of: "2026-01-01T00:00:00Z", parameters, ...extra });
  const m = (run, k) => run.results.find((r) => r.metric === k);
  const trio = (r) => r && [r.value, r.low, r.high];
  const allRuns = [];
  const keep = (r) => { if (r?.ok) allRuns.push(r.run ?? r.search); return r; };

  // Template listing and the unchanged #231 templates.
  check("#519: four new templates, each versioned with horizon, edge requirement, parameter classes and not_modelled",
    eq(listShockTemplates().map((t) => `${t.id}@${t.version}`), ["bridge_failure@1", "issuer_unavailability@1", "network_halt@1", "price_shock@1"]) &&
    listShockTemplates().every((t) => t.horizon.min && t.horizon.max && t.not_modelled.length && t.parameters.every((p) => ["mechanics", "behaviour"].includes(p.class))));
  check("#519: no new template sets a shock size (every size parameter has no default)",
    SHOCK_TEMPLATES.every((t) => t.parameters.filter((p) => p.kind === "decimal").every((p) => p.default == null && p.range == null)));
  check("#519: the three #231 templates are unchanged", eq(listTemplates().map((t) => `${t.id}@${t.version}`), ["peg_loss@1", "liquidity_withdrawal@1", "oracle_interruption@1"]) &&
    SCENARIOS_CONTRACT_VERSION === "2.0.0" && SHOCKS_CONTRACT_VERSION === "2.1.0");

  // Bridge failure: markdown.
  {
    const r = keep(runShockScenario(req("bridge_failure", { bridge_id: BRIDGE, mode: "markdown", markdown: { value: "0.5", low: "0.4", high: "0.6" } }), SIN));
    check("bridge failure runs", r.ok, r);
    const run = r.run;
    check("bridge failure: only the bridged representation is affected (400), not its canonical form",
      m(run, "affected_exposure").value === "400" && eq(run.affected.map((a) => a.position_id), ["p_bridged"]), run.affected);
    check("bridge failure: value change −400 × 0.5 = −200, range −240 … −160",
      eq(trio(m(run, "value_change")), ["-200", "-240", "-160"]) && m(run, "value_change").range_basis === "markdown 0.4–0.6 (stated parameter range)", m(run, "value_change"));
    check("bridge failure: total 4000 before, 3800 after (3760 … 3840)",
      m(run, "total_exposure_before").value === "4000" && eq(trio(m(run, "total_exposure_after")), ["3800", "3760", "3840"]), run.results);
    check("bridge failure: the affected node is resolved from the recorded edge, with its source",
      eq(run.affected_nodes.map((n) => [n.node, n.edge.kind, n.edge.dependency_type, n.edge.to, n.edge.source_ref]), [[BRIDGED, "depends_on", "bridge", BRIDGE, "src:fixture-edges-1"]]));
    check("bridge failure: assumptions split into mechanics and behaviour; recovery none assumed",
      run.assumptions.every((a) => ["mechanics", "behaviour"].includes(a.class)) &&
      run.assumptions.find((a) => a.key === "markdown").class === "behaviour" && run.assumptions.find((a) => a.key === `rests_on:${BRIDGED}`).class === "mechanics" &&
      run.recovery === "none assumed", run.assumptions);
    check("bridge failure: horizon, inputs (with the dependency-view version), not_modelled and the disclaimer",
      eq(run.horizon, { value: "7", unit: "days" }) && eq(run.inputs.snapshot_ids, ["snap_a", "snap_b"]) && run.inputs.dependency_view === VIEW.version &&
      run.not_modelled.length >= 3 && run.disclaimer === SCENARIO_DISCLAIMER && run.contract_version === "2.1.0");
    const rec = keep(runShockScenario(req("bridge_failure", { bridge_id: BRIDGE, mode: "markdown", markdown: "0.5", recovery: "0.25" }), SIN)).run;
    check("bridge failure with a stated recovery 0.25: −400 × 0.5 × 0.75 = −150, recovery named with its source",
      eq(trio(m(rec, "value_change")), ["-150", "-150", "-150"]) && rec.recovery.value === "0.25" && rec.recovery.source === "request", [m(rec, "value_change"), rec.recovery]);
    const nt = keep(runShockScenario(req("bridge_failure", { bridge_id: BRIDGE, mode: "non_transferable" }), SIN)).run;
    check("bridge failure non-transferable: 400 cannot move; value change not modelled, no number",
      m(nt, "non_transferable_exposure").value === "400" && m(nt, "value_change").status === "range_not_available" && m(nt, "value_change").value === null, nt.results);
    const bad = runShockScenario(req("bridge_failure", { bridge_id: BRIDGE, mode: "non_transferable", markdown: "0.5" }), SIN);
    const miss = runShockScenario(req("bridge_failure", { bridge_id: BRIDGE, mode: "markdown" }), SIN);
    check("bridge failure: markdown is refused in non-transferable mode and required in markdown mode",
      bad.error === "invalid_request" && bad.field === "parameters.markdown" && miss.error === "invalid_request" && /required/.test(miss.reason), [bad, miss]);
    const other = keep(runShockScenario(req("bridge_failure", { bridge_id: "ent_nthr", mode: "markdown", markdown: "0.5" }), SIN)).run;
    check("bridge failure on a bridge nothing rests on: not_applicable, change 0", other.status === "not_applicable" && m(other, "value_change").value === "0", other);
    const oob = runShockScenario(req("bridge_failure", { bridge_id: BRIDGE, mode: "markdown", markdown: "1.5" }), SIN);
    check("bridge failure: a markdown above 1 is out of bounds", oob.error === "parameter_out_of_bounds" && oob.parameter === "markdown", oob);
  }

  // Template not available.
  {
    const noBridge = { ...SIN, dependency_view: graphAsOf({ relationships: RELS, dependencies: DEPS.filter((d) => d.dependency_type !== "bridge") }, T0 + 1000).view };
    const r = runShockScenario(req("bridge_failure", { bridge_id: BRIDGE, mode: "markdown", markdown: "0.5" }), noBridge);
    check("no recorded bridge edge → typed template_not_available naming the missing kind, no numbers",
      !r.ok && r.error === "template_not_available" && r.http === 422 && eq(r.missing_edge_kind, ["depends_on:bridge"]) && !("results" in r) && !("run" in r), r);
    const closedOnly = runShockScenario(req("bridge_failure", { bridge_id: BRIDGE2, mode: "markdown", markdown: "0.5" }), { ...SIN, legs: [SLEGS[5]] });
    check("a closed bridge edge is not followed: the subject has no current bridge edge → template_not_available", closedOnly.error === "template_not_available", closedOnly);
    const noView = runShockScenario(req("network_halt", { network_id: NET2, halt_hours: "48" }), { ...SIN, dependency_view: undefined });
    check("no dependency view → insufficient_inputs naming it", noView.error === "insufficient_inputs" && noView.missing[0].evidence === "dependency_view", noView);
    const noCust = runShockScenario(req("issuer_unavailability", { entity_id: CUST, role: "custodian" }), { ...SIN, legs: SLEGS.filter((l) => ![STB, STB2].includes(l.path[0])) });
    check("custodian role with no custody edge → template_not_available [custodied_by, depends_on:custodian]",
      noCust.error === "template_not_available" && eq(noCust.missing_edge_kind, ["custodied_by", "depends_on:custodian"]), noCust);
  }

  // Issuer or custodian unavailability.
  {
    const r = keep(runShockScenario(req("issuer_unavailability", { entity_id: CUST, role: "custodian", discount: "0.1" }), SIN));
    const run = r.run;
    check("custodian unavailable: both holdings on the custodian (1000 + 500) are non-redeemable; the unpriced one is listed, never valued",
      r.ok && m(run, "non_redeemable_exposure").value === "1500" && eq(run.affected.map((a) => a.position_id), ["p_s1", "p_s2"]) &&
      eq(run.excluded.map((x) => [x.position_id, x.reason]), [["p_unpriced", "no_value"]]) && run.status === "partial", run);
    check("custodian unavailable with discount 0.1: change −150", eq(trio(m(run, "value_change")), ["-150", "-150", "-150"]), m(run, "value_change"));
    const nd = keep(runShockScenario(req("issuer_unavailability", { entity_id: ISSUER, role: "issuer" }), SIN)).run;
    check("issuer unavailable without a discount: 1000 non-redeemable, value change not modelled",
      m(nd, "non_redeemable_exposure").value === "1000" && m(nd, "value_change").status === "range_not_available" && nd.affected_nodes[0].edge.kind === "issued_by", nd.results);
  }

  // Network halt.
  {
    const run = keep(runShockScenario(req("network_halt", { network_id: NET2, halt_hours: "48" }), SIN)).run;
    check("network halt on the second network: only the 300 settling there is immobile; value change not modelled",
      m(run, "immobile_exposure").value === "300" && eq(run.affected.map((a) => a.position_id), ["p_r2"]) &&
      m(run, "value_change").status === "range_not_available" && run.assumptions.find((a) => a.key === "halt_hours").value === "48", run);
  }

  // Broad price shock.
  {
    const run = keep(runShockScenario(req("price_shock", { direction: "down", magnitude: { value: "0.3", low: "0.2", high: "0.4" }, classes: ["native", "volatile"] }), SIN)).run;
    check("price shock −30% on native and volatile: 400 + 600 + 300 + 1200 = 2500 affected, change −750 (−1000 … −500)",
      m(run, "affected_exposure").value === "2500" && eq(trio(m(run, "value_change")), ["-750", "-1000", "-500"]), run.results);
    const peg = keep(runShockScenario(req("price_shock", { direction: "down", magnitude: "0.1", classes: ["stablecoin", "volatile"], asset_ids: [STB] }), SIN)).run;
    check("price shock: a pegged asset is excluded unless named (s1 named, s2 excluded with the reason)",
      eq(peg.affected.map((a) => a.position_id), ["p_r2", "p_s1", "p_vol"]) && m(peg, "affected_exposure").value === "2500" &&
      eq(peg.excluded.map((x) => [x.position_id, x.reason]), [["p_s2", "pegged_not_named"], ["p_unpriced", "pegged_not_named"]]), [peg.affected, peg.excluded]);
    const up = keep(runShockScenario(req("price_shock", { direction: "up", magnitude: "0.1", asset_ids: [VOL] }), SIN)).run;
    check("price shock up 10% on one named asset: +120", eq(trio(m(up, "value_change")), ["120", "120", "120"]), m(up, "value_change"));
    const none = runShockScenario(req("price_shock", { direction: "down", magnitude: "0.1" }), SIN);
    check("price shock naming no class and no asset is refused", none.error === "invalid_request", none);
  }

  // Composite: a shared leg affected once; conservation.
  {
    const shocks = [
      { template_id: "bridge_failure", template_version: 1, parameters: { bridge_id: BRIDGE, mode: "markdown", markdown: { value: "0.5", low: "0.4", high: "0.6" } } },
      { template_id: "price_shock", template_version: 1, parameters: { direction: "down", magnitude: { value: "0.3", low: "0.2", high: "0.4" }, classes: ["native", "volatile"] } },
    ];
    const r = keep(runComposite({ subject: { type: "portfolio", id: "pf_fixture" }, as_of: "2026-01-01T00:00:00Z", shocks }, SIN));
    check("composite runs", r.ok, r);
    const run = r.run;
    const att = Object.fromEntries(run.attribution.map((a) => [a.position_id, [a.affected_by, a.also_touched_by]]));
    check("composite: the shared bridged leg is affected once, by the bridge shock; the price shock is listed as also touching it",
      eq(att.p_bridged, [0, [1]]) && eq(att.p_canon, [1, []]) && eq(att.p_vol, [1, []]) && eq(att.p_r2, [1, []]) && run.attribution.length === 4, att);
    check("composite: value change −200 + −630 = −830 (low −240 − 840 = −1080, high −160 − 420 = −580)",
      eq(trio(m(run, "value_change")), ["-830", "-1080", "-580"]) && eq(run.shocks.map((s) => s.value_change), ["-200", "-630"]), [m(run, "value_change"), run.shocks]);
    check("composite: affected 2500 counted once (not 400 + 2500), unaffected 1500, conservation holds",
      m(run, "affected_exposure").value === "2500" && m(run, "unaffected_exposure").value === "1500" &&
      run.conservation.holds && eq(trio(m(run, "total_exposure_after")), ["3170", "2920", "3420"]), run.conservation);
    check("composite: per-shock legs and already-affected counts", eq(run.shocks.map((s) => [s.status, s.legs_affected, s.legs_already_affected]), [["applied", 1, 0], ["applied", 3, 1]]));
    const swapped = keep(runComposite({ subject: { type: "portfolio", id: "pf_fixture" }, as_of: "2026-01-01T00:00:00Z", shocks: [shocks[1], shocks[0]] }, SIN)).run;
    check("composite order matters and is stated: price first takes the shared leg (−750), the bridge then changes nothing",
      m(swapped, "value_change").value === "-750" && eq(swapped.shocks.map((s) => [s.legs_affected, s.legs_already_affected, s.value_change]), [[4, 0, "-750"], [0, 1, "0"]]) &&
      swapped.not_modelled.some((x) => /affected once, by the first in order/.test(x)), swapped.shocks);
    const depeg = keep(runComposite({ subject: { type: "portfolio", id: "pf_fixture" }, as_of: "2026-01-01T00:00:00Z", shocks: [
      { template_id: "issuer_unavailability", template_version: 1, parameters: { entity_id: CUST, role: "custodian" } },
      { template_id: "peg_loss", template_version: 1, parameters: { asset_id: STB, discount: "0.2" } },
      { template_id: "network_halt", template_version: 1, parameters: { network_id: NET2, halt_hours: "24" } },
    ] }, SIN)).run;
    check("composite with the depeg leg: s1 is already non-redeemable, so the depeg changes nothing; frozen value is reported apart",
      eq(depeg.shocks.map((s) => [s.status, s.legs_affected, s.legs_already_affected, s.value_change]), [["applied", 2, 0, null], ["applied", 0, 1, "0"], ["applied", 1, 0, null]]) &&
      m(depeg, "affected_without_value_change").value === "1800" && m(depeg, "value_change").value === "0" && depeg.conservation.holds, [depeg.shocks, depeg.results]);
    const partial = keep(runComposite({ subject: { type: "portfolio", id: "pf_fixture" }, as_of: "2026-01-01T00:00:00Z", shocks }, {
      ...SIN, dependency_view: graphAsOf({ relationships: RELS, dependencies: DEPS.filter((d) => d.dependency_type !== "bridge") }, T0 + 1000).view })).run;
    check("composite partially applicable: the bridge shock is typed template_not_available with its missing kind; the price shock still runs",
      partial.status === "partially_applicable" && partial.shocks[0].status === "template_not_available" && eq(partial.shocks[0].missing_edge_kind, ["depends_on:bridge"]) &&
      !("value_change" in partial.shocks[0] && partial.shocks[0].value_change !== null) && m(partial, "value_change").value === "-750", partial.shocks);
    const one = runComposite({ subject: { type: "portfolio", id: "pf_fixture" }, as_of: "2026-01-01T00:00:00Z", shocks: [shocks[0]] }, SIN);
    check("composite needs at least two shocks", one.error === "invalid_request" && one.field === "shocks", one);
  }

  // Determinism and leg order.
  {
    const q = req("price_shock", { direction: "down", magnitude: "0.3", classes: ["native", "volatile"] });
    const a = runShockScenario(q, SIN).run, b = runShockScenario(q, { ...SIN, legs: [...SLEGS].reverse() }).run;
    check("same shock request twice (legs in any order) → identical run and run_id", canonicalJson(a) === canonicalJson(b) && /^scn_[0-9a-f]{32}$/.test(a.run_id), [a.run_id, b.run_id]);
  }

  // Breach search.
  {
    const q = req("price_shock", { direction: "down", magnitude: "0.3", classes: ["native", "volatile"] });
    const s1 = keep(breachSearch(q, SIN, { parameter: "magnitude", metric: "value_change", comparator: "lte", limit: "-500", tolerance: "0.001" })).search;
    // Hand value: 2500 × x ≥ 500 ⇔ x ≥ 0.2.
    check("breach search: loss of 500 on 2500 → smallest magnitude 0.2, found within tolerance 0.001",
      s1.status === "breach_found" && D.cmp(s1.value, "0.2") >= 0 && D.cmp(D.sub(s1.value, "0.2"), "0.001") <= 0 && D.cmp(s1.bracket.not_breached, "0.2") < 0, s1);
    check("breach search: evaluation bound for [0, 1] at tolerance 0.001 is 2 + 10 = 12, and the search stays within it",
      evaluationBound("0", "1", "0.001") === 12 && s1.evaluation_bound === 12 && s1.evaluations <= 12, s1);
    const s2 = keep(breachSearch(q, SIN, { parameter: "magnitude", metric: "value_change", comparator: "lte", limit: "-625", tolerance: "0.001" })).search;
    check("breach search: a dyadic boundary (625 / 2500 = 0.25) is returned exactly", s2.status === "breach_found" && s2.value === "0.25", s2);
    const s2b = breachSearch(q, SIN, { parameter: "magnitude", metric: "value_change", comparator: "lt", limit: "-625", tolerance: "0.001" }).search;
    check("breach search: with a strict comparator the boundary itself does not breach (value just above 0.25)", D.cmp(s2b.value, "0.25") > 0 && D.cmp(s2b.bracket.not_breached, "0.25") >= 0, s2b);
    check("breach search is deterministic", canonicalJson(breachSearch(q, SIN, { parameter: "magnitude", metric: "value_change", comparator: "lte", limit: "-500", tolerance: "0.001" })) ===
      canonicalJson(breachSearch(q, SIN, { parameter: "magnitude", metric: "value_change", comparator: "lte", limit: "-500", tolerance: "0.001" })));
    const s3 = keep(breachSearch(q, SIN, { parameter: "magnitude", metric: "value_change", comparator: "lte", limit: "-3000", tolerance: "0.001" })).search;
    check("breach search: a loss larger than the whole affected exposure → not breached within bounds", s3.status === "not_breached_within_bounds" && s3.evaluations === 2, s3);
    const s4 = breachSearch(req("bridge_failure", { bridge_id: BRIDGE, mode: "markdown", markdown: "0.5" }), SIN,
      { parameter: "recovery", metric: "value_change", comparator: "lte", limit: "-100", tolerance: "0.01" }).search;
    check("breach search refused for a parameter not declared monotone", s4.status === "search_refused" && s4.reason === "parameter_not_monotone" && s4.evaluations === 0, s4);
    const s5 = breachSearch(q, SIN, { parameter: "magnitude", metric: "value_change", comparator: "lte", limit: "-500", tolerance: "0.0000000000000000001" }).search;
    check("breach search refused when the tolerance needs more evaluations than allowed", s5.status === "search_refused" && s5.reason === "tolerance_too_fine", s5);
    // On a #231 template: oracle deviation at which pos_loan breaches (3000 × (1 − d) × 0.8 < 2000 ⇔ d > 1/6).
    const s6 = keep(breachSearch(base("oracle_interruption", { feed_id: FEED }), INPUTS,
      { parameter: "deviation", metric: "positions_breaching", comparator: "gte", limit: "1", tolerance: "0.0001" })).search;
    check("breach search on oracle_interruption@1: smallest deviation breaching the loan is just above 1/6 (within 0.0001)",
      s6.status === "breach_found" && D.cmp(s6.value, D.div("1", "6", 12)) > 0 && D.cmp(D.sub(s6.value, D.div("1", "6", 12)), "0.0001") <= 0 &&
      s6.evaluations <= evaluationBound("0", "0.9", "0.0001"), s6);
    const nb = breachSearch(req("bridge_failure", { bridge_id: BRIDGE, mode: "markdown", markdown: "0.5" }),
      { ...SIN, dependency_view: graphAsOf({ relationships: RELS, dependencies: [] }, T0 + 1000).view },
      { parameter: "markdown", metric: "value_change", comparator: "lte", limit: "-100", tolerance: "0.01" });
    check("breach search passes a template_not_available through, with no number", nb.error === "template_not_available", nb);
  }

  // Copy and the assumptions page.
  {
    const text = allRuns.map((x) => JSON.stringify(x).split(SCENARIO_DISCLAIMER).join("")).join("\n");
    check("#519 copy: no forecast, prediction, expected loss or probability outside the disclaimer, in " + allRuns.length + " outputs",
      allRuns.length >= 15 && !/forecast|predict|expected[ _]loss|probabilit|likelihood of/i.test(text.replace(/not a likelihood/g, "")) &&
      allRuns.every((x) => x.disclaimer === SCENARIO_DISCLAIMER), text.match(/forecast|predict|expected[ _]loss|probabilit/i));
    const doc = readFileSync(new URL("../docs/data-contracts/scenario-assumptions.md", import.meta.url), "utf8");
    check("the assumptions page for each template version is generated from the engine's template data (file matches the generator)",
      doc === assumptionsDocument() && SHOCK_TEMPLATES.every((t) => doc.includes(`\`${t.id}@${t.version}\``)));
  }
}

/* ---------- holdings with debt (#231, #519) ---------- */
{
  // Whole cents as integers, no code from worker/lib: the loss is taken on the
  // collateral, the debt stays as it is.
  const A1 = "ast_lev1", B1 = "ast_lev2", cents = (n) => (n < 0n ? "-" : "") + String((n < 0n ? -n : n) / 100n) + "." + String((n < 0n ? -n : n) % 100n).padStart(2, "0");
  let seed = 231519; const rnd = (n) => { seed = (seed * 48271) % 2147483647; return Math.floor((seed / 2147483647) * n); };
  const leg = (id, asset, value, lending) => ({ position_id: id, path: [asset], underlying_id: asset, direct: true, value, status: "observed", unit: "USD", ...(lending ? { lending } : {}) });
  const request = (extra) => ({ template_version: 1, subject: { type: "portfolio", id: "p" }, as_of: "2026-06-01T00:00:00Z", ...extra });
  const metric = (r, m) => r.run.results.find((x) => x.metric === m)?.value;
  const price = (legs, f) => runShockScenario(request({ template_id: "price_shock", parameters: { direction: "down", magnitude: f, asset_ids: [A1] } }), { legs });
  const peg = (legs, f) => runScenario(request({ template_id: "peg_loss", parameters: { asset_id: A1, discount: f } }), { legs });
  const wrong = [];
  let withDebt = 0;
  for (let k = 0; k < 400; k++) {
    let total = 0n, moved = 0n; const legs = [];
    for (let i = 0; i <= rnd(5); i++) {
      const mine = rnd(3) > 0, c = BigInt(rnd(1e8)), d = rnd(2) ? BigInt(rnd(1e8)) : 0n, loan = rnd(3) > 0, net = loan ? c - d : c;
      legs.push(leg("p" + i, mine ? A1 : B1, cents(net), loan ? { collateral_value: cents(c), debt_value: cents(d), liquidation_threshold: "0.8" } : null));
      total += net; if (mine) { moved += c; if (loan && d) withDebt++; }
    }
    const pct = BigInt(rnd(101)), f = cents(pct), loss = moved * pct; // in hundredths of a cent
    const want = (n) => D.div(String(n), "10000", 8);
    for (const [name, r] of [["price", price(legs, f)], ["peg", peg(legs, f)]]) {
      if (!legs.some((l) => l.underlying_id === A1)) continue;
      const after = metric(r, "total_exposure_after");
      if (D.cmp(metric(r, "value_change"), want(-loss)) !== 0 || (after != null && D.cmp(after, want(total * 100n - loss)) !== 0)) wrong.push([name, legs, f, metric(r, "value_change"), want(-loss)]);
    }
  }
  check(`debt: 400 portfolios, ${withDebt} shocked loans: the loss is on the collateral, exactly, in both templates`, withDebt > 100 && !wrong.length, wrong[0]);

  const loan = [leg("loan", A1, "100", { collateral_value: "1000", debt_value: "900", liquidation_threshold: "0.95" })];
  const one = price(loan, "0.2"), two = peg(loan, "0.2");
  check("debt: 1,000 of collateral against 900 of debt loses 200 in a 20% fall, not 20, and ends at -100", metric(one, "value_change") === "-200" && metric(one, "total_exposure_after") === "-100" && metric(two, "value_change") === "-200", one);
  check("debt: the run says that debt was held constant and shows the amount that moved", [one, two].every((r) => r.run.assumptions.filter((a) => a.key === "debt_held_constant").length === 1 && r.run.affected[0].shocked_value === "1000" && r.run.affected[0].value === "100"));
  check("debt: a share of a negative total is not defined, never a number", two.run.results.find((x) => x.metric === "concentration_share_after").status === "not_defined");
  const off = [leg("bad", A1, "100", { collateral_value: "1000", debt_value: "800" }), leg("ok", A1, "50")];
  check("debt: a loan whose fields do not add up is left out by name, and the run is partial", [price(off, "0.2"), peg(off, "0.2")].every((r) => r.run.status === "partial" && metric(r, "value_change") === "-10" && r.run.excluded[0].reason === "lending_fields_do_not_reconcile"));
  check("debt: alone, such a loan gives no figure", peg(off.slice(0, 1), "0.2").error === "insufficient_inputs");
  const both = runComposite(request({ shocks: [{ template_id: "price_shock", template_version: 1, parameters: { direction: "down", magnitude: "0.2", asset_ids: [A1] } }, { template_id: "peg_loss", template_version: 1, parameters: { asset_id: A1, discount: "0.5" } }] }), { legs: loan });
  check("debt: a composite run takes the same loss, once", metric(both, "value_change") === "-200" && both.run.conservation.holds && both.run.assumptions.filter((a) => a.key === "debt_held_constant").length === 1, both);
  const plain = [leg("spot", A1, "100")];
  check("no debt: nothing is added to the run", !JSON.stringify([price(plain, "0.2"), peg(plain, "0.2")]).match(/debt_held_constant|shocked_value/));
  const found = breachSearch(request({ template_id: "price_shock", parameters: { direction: "down", asset_ids: [A1] } }), { legs: loan }, { parameter: "magnitude", metric: "total_exposure_after", comparator: "lte", limit: "0", tolerance: "0.0001" });
  check("debt: the search finds the fall that wipes out the position: about 10%, not 100%", found.ok && found.search.status === "breach_found" && D.cmp(found.search.value, "0.1") >= 0 && D.cmp(found.search.value, "0.1001") <= 0, found);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
