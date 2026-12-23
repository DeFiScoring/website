// #851 deterministic model comparison. Synthetic inputs only.
import * as C from "../worker/lib/model-compare.js";

let pass = 0, fail = 0;
const check = (n, ok, d) => { ok ? pass++ : fail++; console.log(`${ok ? "  ✓" : "  ✗"} ${n}${ok ? "" : "  → " + JSON.stringify(d)}`); };
const base = { snapshot_hash: "sha256:s1", membership_version: 4, cutoff: 1_780_000_000_000, price_basis: "close-utc" };

console.log("compatibility before computing");
check("identical membership, cutoff and price basis: comparable", C.incompatibilities({ ...base, metric: "leverage" }, { ...base, metric: "exposure" }).length === 0, null);
const inc = C.incompatibilities({ ...base, metric: "drawdown_hist", horizon: "30d" }, { ...base, price_basis: "vwap", metric: "drawdown_hist", horizon: "90d" });
check("a different price basis and horizon are each named", inc.includes("price_basis differs") && inc.includes("horizon differs for drawdown_hist"), inc);
const rk = C.compareRankings({ leverage: { A: 3.1, B: 1.2 }, liquidity_by_size: { A: 100, B: 900 } });
check("a ranking reversal is explained, with no combined vote", rk.reversals.length === 1 && rk.combined_rank === null && /different quantities/.test(rk.reversals[0].explanation), rk);

console.log("linked return ≈ 0.9397% (ledger example)");
// Ledger example from #849: 1,040 start, external 500, close 1,557.40.
// ASSUMPTION (not stated in the issue): the book is valued at 1,034.00
// immediately before the 500 arrives; that is the value at which the linked
// return equals the issue's ≈0.9397%. The fixture states it explicitly.
const lr = C.linkedReturn([{ start: "1040", end: "1034", flow_after: "500" }, { start: "1534", end: "1557.40" }]);
check("linked return 0.9397%", lr.ok && lr.return_pct === "0.9397", lr);
check("investor P&L (17.40) and performance (0.9397%) are different quantities", lr.return_fraction !== "17.40", null);
check("an invalid capital base is refused", C.linkedReturn([{ start: "0", end: "5" }]).ok === false, null);
check("a start that ignores the flow is refused", C.linkedReturn([{ start: "1040", end: "1034", flow_after: "500" }, { start: "1034", end: "1557.40" }]).ok === false, null);
check("missing FX is refused", /missing FX EUR/.test(C.linkedReturn([{ start: "100", end: "101", currency: "EUR" }]).reason), null);
check("insufficient tail samples are refused", C.tailMeasure(Array.from({ length: 40 }, (_, i) => i - 20)).ok === false, null);
check("enough samples compute", C.tailMeasure(Array.from({ length: 300 }, (_, i) => i - 150)).ok === true, null);

console.log("joint shock without reusing finite liquidity");
const js = C.jointShock([
  { id: "p1", asset_id: "ast_eth", collateral_units: "1", price: "1000", debt_usd: "700", threshold: "0.80" },
  { id: "p2", asset_id: "ast_eth", collateral_units: "1", price: "1000", debt_usd: "700", threshold: "0.80" },
], { price_shock: { ast_eth: "-0.20" }, depth: { ast_eth: "1000" } });
check("both breach after −20% (800×0.8 = 640 < 700)", js.rows.every((r) => r.driver !== "none"), js.rows);
check("first liquidation uses 700 of the 1,000 depth", js.rows[0].liquidated_usd === "700.00" && js.rows[0].shortfall_usd === "0.00", js.rows[0]);
check("second gets only the remaining 300: shortfall 400", js.rows[1].liquidated_usd === "300.00" && js.rows[1].shortfall_usd === "400.00", js.rows[1]);
check("depth is exhausted, never reused", js.depth_remaining.ast_eth === "0.00", js.depth_remaining);
check("each row states driver and denominator", js.rows.every((r) => r.driver && r.denominator === "debt_usd"), null);
check("no exclusions when every position can be valued", Array.isArray(js.exclusions) && js.exclusions.length === 0, js.exclusions);
{
  // #851: a joint shock moves collateral, debt and depth together.
  const jd = C.jointShock([
    { id: "d1", asset_id: "ast_eth", debt_asset_id: "ast_eur", collateral_units: "1", price: "1000", debt_usd: "700", threshold: "0.80" },
    { id: "d2", asset_id: "ast_eth", collateral_units: "1", price: null, debt_usd: "100", threshold: "0.80" },
  ], { price_shock: {}, debt_shock: { ast_eur: "0.25" }, depth: { ast_eth: "1000" } });
  const d1 = jd.rows.find((r) => r.id === "d1");
  check("a 25% debt shock lifts 700 to 875 owed and breaches 800 weighted collateral; the driver names the debt", d1.debt_usd === "875.00" && /debt shock/.test(d1.driver) && d1.debt_shock === "0.2500", d1);
  check("a position with no price is excluded with its reason, not valued and not safe", jd.exclusions.length === 1 && jd.exclusions[0].id === "d2" && /price/.test(jd.exclusions[0].reason) && !jd.rows.some((r) => r.id === "d2"), jd);
  check("an excluded position draws nothing from the shared depth", jd.depth_remaining.ast_eth === "125.00", jd.depth_remaining);
  const run2 = C.runModel("leverage", () => jd, { ...base, baseline: "rev-3", exclusions: jd.exclusions });
  check("the run records the exclusions next to its version and baseline", run2.ok && run2.exclusions.length === 1 && run2.model_version && run2.baseline === "rev-3", run2.exclusions);
}

console.log("no inference; pinned comparisons");
const run = C.runModel("leverage", () => ({ value: "1.85" }), { ...base, baseline: "rev-3" });
check("a deterministic run records zero inference usage", run.ok && run.inference_usage.calls === 0 && run.inference_usage.input_tokens === 0, run.inference_usage);
check("result carries version and baseline", run.model_version === "1" && run.baseline === "rev-3", run);
const r1 = C.pinComparison(null, { runs: [run.run_hash] });
const r2 = C.pinComparison(r1, { runs: [run.run_hash, "sha256:other"] });
check("saving again creates version 2 linked to version 1", r2.versions.length === 2 && r2.versions[1].prev === r1.versions[0].hash, null);
check("version 1 is unchanged and frozen", Object.isFrozen(r2.versions[0]) && r2.versions[0].hash === r1.versions[0].hash, null);
check("unknown model refused", C.runModel("vibes", () => 1, base).ok === false, null);

console.log("check 23: deterministic models compared on identical inputs (#851)");
{
  const inputs = { holdings: [{ asset: "ast_eth", qty: "2", px: "3000" }], debt: "1500" };
  const lev = (ctx) => ({ value: (Number(ctx.inputs.holdings[0].qty) * Number(ctx.inputs.holdings[0].px) / Number(ctx.inputs.debt)).toFixed(4) });
  const expo = (ctx) => ({ value: (Number(ctx.inputs.holdings[0].qty) * Number(ctx.inputs.holdings[0].px)).toFixed(2) });
  const a = C.runModel("leverage", lev, { ...base, inputs });
  const b = C.runModel("exposure", expo, { ...base, inputs });
  const again = C.runModel("leverage", lev, { ...base, inputs: JSON.parse(JSON.stringify(inputs)) });
  check("the same model on the same inputs gives the same run hash", a.run_hash === again.run_hash && a.input_hash === again.input_hash, null);
  check("each run records the membership version and the hash of the inputs it read", a.membership_version === 4 && /^sha256:/.test(a.input_hash), a);
  const ok = C.compareRuns(a, b);
  check("two models on identical inputs are compared, each with its own result", ok.ok && ok.input_hash === a.input_hash && ok.runs[0].result.value === "4.0000" && ok.runs[1].result.value === "6000.00", ok);
  const drift = C.runModel("exposure", expo, { ...base, inputs: { ...inputs, debt: "1600" } });
  const r = C.compareRuns(a, drift);
  check("same labels but different input content is refused, naming input_hash", !r.ok && r.problems.includes("input_hash differs"), r);
  const blank = C.compareRuns({ metric: "leverage" }, { metric: "exposure" });
  check("runs with no recorded basis are never treated as identical", !blank.ok && ["snapshot_hash missing", "membership_version missing", "cutoff missing", "price_basis missing"].every((x) => blank.problems.includes(x)), blank.problems);
  const nov = C.runModel("exposure", expo, { snapshot_hash: base.snapshot_hash, cutoff: base.cutoff, price_basis: base.price_basis, inputs });
  check("a run missing its membership version cannot be compared", !C.compareRuns(a, nov).ok, null);
  const d30 = C.runModel("drawdown_hist", () => ({ value: "0.1" }), { ...base, inputs, horizon: "30d" });
  const d90 = C.runModel("drawdown_hist", () => ({ value: "0.2" }), { ...base, inputs, horizon: "90d" });
  check("one model at two horizons is refused as not like-for-like", C.compareRuns(d30, d90).problems?.includes("horizon differs for drawdown_hist"), null);
}

console.log("evidence coverage and immutable comparisons");
{
  const inputs = { rows: [{ value: "100" }] };
  const complete = { ...base, inputs, baseline: "view-complete", exclusions: [],
    coverage: { ok: 2, unread: 0, absent: 0 } };
  const partial = { ...complete, baseline: "view-partial", exclusions: [{ kind: "wallet", key: "test-wallet", reason: "unread" }],
    coverage: { ok: 1, unread: 1, absent: 0 } };
  const model = (ctx) => ({ value: ctx.inputs.rows[0].value });
  const a = C.runModel("leverage", model, complete);
  const b = C.runModel("exposure", model, partial);
  const diff = C.compareRuns(a, b);
  check("different baseline, exclusions and coverage are named even when input hashes match",
    !diff.ok && ["baseline differs", "exclusions differs", "coverage differs"].every((p) => diff.problems.includes(p)), diff);
  const same = C.runModel("exposure", model, { ...complete, coverage: { absent: 0, unread: 0, ok: 2 } });
  check("equal coverage with different object key order is comparable", C.compareRuns(a, same).ok, null);
  const noCoverage = C.runModel("exposure", model, { ...complete, coverage: undefined });
  check("one run without recorded coverage cannot be compared to a covered run",
    C.compareRuns(a, noCoverage).problems?.includes("coverage missing"), null);
  const noHashA = C.runModel("leverage", () => "1", base);
  const noHashB = C.runModel("exposure", () => "2", base);
  check("two label-only runs may be preflighted but cannot establish identical inputs",
    C.incompatibilities(noHashA, noHashB).length === 0 &&
    C.compareRuns(noHashA, noHashB).problems?.includes("input_hash missing"), null);
  check("a failed or unexecuted model cannot become a comparison",
    C.compareRuns(a, { ...same, ok: false }).ok === false, null);
  check("modified stored result cannot be compared under its original digest",
    C.compareRuns(a, { ...same, result: { value: "0" } }).problems?.includes("second run hash mismatch"), null);
  const result = { value: "1.00", nested: { rows: ["synthetic"] } };
  const run = C.runModel("leverage", () => result, complete);
  result.nested.rows[0] = "changed";
  complete.coverage.ok = 1;
  check("run evidence is detached and deeply frozen",
    run.result.nested.rows[0] === "synthetic" && run.coverage.ok === 2 && Object.isFrozen(run.result.nested.rows), run);
  const comparison = C.compareRuns(a, same);
  const pinned = C.pinComparison(null, comparison);
  const hash = pinned.versions[0].hash;
  try { comparison.runs[0].result.value = "0"; } catch {}
  check("a pinned comparison owns immutable nested evidence",
    pinned.versions[0].hash === hash && pinned.versions[0].comparison.runs[0].result.value === "100" &&
    Object.isFrozen(pinned.versions[0].comparison.runs), pinned);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
