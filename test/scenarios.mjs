// Stress-lab scenario engine (#231) and exact decimals.
//
// Pure modules, no worker or D1. Every identifier, value and feed below is
// invented. The fixtures describe no customer, asset or real market.
import * as D from "../worker/lib/decimal.js";
import {
  TEMPLATES, SCENARIO_DISCLAIMER, SCENARIOS_CONTRACT_VERSION, BREACH_RULE, listTemplates, runScenario, canonicalJson,
} from "../worker/lib/scenarios.js";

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

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
