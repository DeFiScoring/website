// Liquidation cascade research prototype (#509 gap-fill, DFS-20261218-S22).
// Spec: docs/models/research/liquidation-cascade.md. SYNTHETIC fixtures only.
//
// 1. #704's published reference table (R1–R5) is reproduced with impact and replenishment at zero.
// 2. When #704's validation/lib/liquidation-reference.js is present, a differential run compares it with the
//    cascade on the reference scenarios and on seeded single-market cases. Otherwise that block prints NOT RUN.
// 3. C1–C5 pin the hand-computed values in the spec.
// 4. Attribution identity, depth conservation, ablations, the results[] envelope and abstention.
// 5. An independent Python oracle (scripts/oracle/liquidation_cascade_oracle.py) recomputes every fixture and
//    seeded random cases. Exact rationals must be equal after reduction. Without python3 that block is NOT RUN.
//    ORACLE_SEED and ORACLE_RANDOM_PER_FN widen the sweep (defaults 20261218 and 40, as in #987).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  runCascade, attribute, ablate, envelope, checkInput, referenceInput, fromReferenceMarket, CASCADE_FIXTURES,
  CASCADE_VERSION, ABLATIONS, RESULT_METRICS, MAX_BOUNDS, rangeBasis, sameRational, fmt, rat, BASIS,
} from "../validation/lib/liquidation-cascade.js";
import { lintReportText } from "../scripts/validation/walk-forward.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0, notRun = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail).slice(0, 600)}`}`); }
}
const skip = (name, why) => { notRun++; console.log(`NOT RUN ${name} (${why})`); };
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const canon = (x) => JSON.stringify(x, (_k, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
const strip = (x) => { const c = JSON.parse(JSON.stringify(x)); delete c.basis; return c; };

// ── 1. #704's reference table, restated ───────────────────────────────────
const R = {
  R1: runCascade(referenceInput()),
  R2: runCascade(referenceInput({ price_path: ["100", "60", "60"] })),
  R3: runCascade(referenceInput({ oracle_delay_steps: 1 })),
  R4: runCascade(referenceInput({ params: { gas_cost: "10" } })),
  R5: runCascade(referenceInput({ depth: null })),
};
const row = (r) => { const m = r.markets.M; return [m.shortfall, m.reserve_drawdown, m.bad_debt, m.liquidations, m.refused_attempts,
  `${m.positions_not_profitably_liquidatable}/${m.positions_eligible}`, m.liquidation_delay_steps.map((d) => `${d.position}${d.steps}`).join(","), r.baseline_single_step.positions_breaching]; };
// Copied from the table in docs/models/lending-liquidation.md (#704), hand-computed there.
const TABLE_704 = {
  R1: ["0", "0", "0", 2, 0, "0/2", "B0,C0", 2],
  R2: ["228.75", "50", "178.75", 1, 5, "3/3", "B0", 3],
  R3: ["0", "0", "0", 2, 0, "0/2", "B1,C1", 2],
  R4: ["0", "0", "0", 1, 2, "1/2", "B0", 2],
};
for (const k of Object.keys(TABLE_704)) check(`#704 table ${k} reproduced with zero impact and zero replenishment`, canon(row(R[k])) === canon(TABLE_704[k]), row(R[k]));
check("#704 R5: missing depth is insufficient, names the input and carries no number",
  R.R5.state === "insufficient" && R.R5.missing.includes("assets.X.depth") && !("totals" in R.R5));
check("#704 R1 end state: positions after and depth remaining as hand-computed",
  canon(R.R1.markets.M.positions_after) === canon([{ id: "A", collateral: "10", debt: "600" }, { id: "B", collateral: "5.625", debt: "375" }, { id: "C", collateral: "2.25", debt: "150" }]) &&
  canon(R.R1.assets.X.depth_remaining) === canon(["0", "1.875"]));
check("#704 R2 step 1 refusals: C and A depth_exhausted with 1.1875 and 3.8125 unsold",
  R.R2.refusals.filter((x) => x.step === 1).map((x) => `${x.position}:${x.reason}:${x.unsold}`).join(",") === "C:depth_exhausted:1.1875,A:depth_exhausted:3.8125");
check("#704 R4: C refused as unprofitable with proceeds 153.3375 at both steps",
  R.R4.refusals.length === 2 && R.R4.refusals.every((x) => x.position === "C" && x.reason === "unprofitable" && x.proceeds === "153.3375"));

// ── seeded generator (mulberry32), shared by the differential and oracle blocks ──
const SEED = Number(process.env.ORACLE_SEED || 20261218);
const N_RANDOM = Number(process.env.ORACLE_RANDOM_PER_FN || 40);
function rng(seed) { let a = seed >>> 0; return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
const int = (r, a, b) => a + Math.floor(r() * (b - a + 1));
function randomInput(r, { markets: nM = int(r, 1, 3), assets: nA = int(r, 1, 2), impact = true, replenish = true } = {}) {
  const T = int(r, 2, 4);
  const assets = {};
  for (let i = 0; i < nA; i++) {
    const p0 = int(r, 80, 120);
    const pathv = [String(p0)];
    for (let t = 1; t <= T; t++) pathv.push(String(Math.max(20, p0 - int(r, 0, 60))));
    const fr = ["1", "0.99", "0.98", "0.95", "0.9"].slice(int(r, 0, 2));
    const levels = int(r, 1, 3);
    assets[`X${i}`] = {
      price_path: pathv,
      depth: r() < 0.08 ? "infinite" : fr.slice(0, levels).map((f) => ({ quantity: String(int(r, 1, 12)), price_fraction: f })),
      impact_per_unit: impact ? pick(r, ["0", "1/100", "1/50", "1/40"]) : "0",
      replenish_rate: replenish ? pick(r, ["0", "1/4", "1/2", "1"]) : "0",
    };
  }
  const markets = [];
  for (let j = 0; j < nM; j++) {
    const LT = pick(r, ["0.75", "0.8", "0.85"]);
    const asset = `X${int(r, 0, nA - 1)}`;
    const p0 = Number(assets[asset].price_path[0]);
    const positions = [];
    for (let k = 0, n = int(r, 1, 3); k < n; k++) {
      const c = int(r, 1, 12);
      positions.push({ id: String.fromCharCode(65 + k), collateral: String(c), debt: String(Math.max(1, Math.round(c * p0 * Number(LT) * (0.6 + 0.5 * r())))) });
    }
    markets.push({ id: `M${j + 1}`, collateral_asset: asset, oracle_delay_steps: int(r, 0, 2),
      params: { liquidation_threshold: LT, close_factor: pick(r, ["0.5", "1"]), liquidation_bonus: pick(r, ["0.05", "0.1"]), gas_cost: pick(r, ["0", "1", "5"]), reserve: pick(r, ["0", "20", "50"]) },
      positions });
  }
  // Keep only the assets a market uses, so path-length checks see the same set in both implementations.
  const used = new Set(markets.map((m) => m.collateral_asset));
  for (const k of Object.keys(assets)) if (!used.has(k)) delete assets[k];
  return { schema: "liquidation-cascade-input/1", assets, markets };
}

// ── 2. differential against #704's reference, when present ────────────────
const refPath = path.join(root, "validation/lib/liquidation-reference.js");
if (fs.existsSync(refPath)) {
  const ref = await import(pathToFileURL(refPath).href);
  const cmpRef = (refMarket) => {
    const a = ref.simulate(refMarket), b = runCascade(fromReferenceMarket(refMarket));
    if (a.state !== "computed" || b.state !== "computed") return a.state === b.state;
    const m = b.markets.M;
    return canon([a.results.shortfall, a.results.reserve_drawdown, a.results.bad_debt, a.results.liquidations, a.results.refused_attempts,
      a.results.positions_eligible, a.results.positions_not_profitably_liquidatable, a.results.liquidation_delay_steps, a.results.depth_remaining,
      a.results.positions_after, a.baseline_single_step.positions_breaching,
      a.liquidations.map((x) => [x.step, x.position, x.repay, x.seize, x.proceeds]), a.refusals.map((x) => [x.step, x.position, x.reason])]) ===
      canon([m.shortfall, m.reserve_drawdown, m.bad_debt, m.liquidations, m.refused_attempts, m.positions_eligible, m.positions_not_profitably_liquidatable,
        m.liquidation_delay_steps, b.assets.X.depth_remaining, m.positions_after, b.baseline_single_step.positions_breaching,
        b.liquidations.map((x) => [x.step, x.position, x.repay, x.seize, x.proceeds]), b.refusals.map((x) => [x.step, x.position, x.reason])]);
  };
  check("differential vs #704 reference: R1–R5 agree field by field", Object.values(ref.REFERENCE_SCENARIOS).every((fn) => cmpRef(fn())));
  const r = rng(SEED + 704);
  const bad = [];
  for (let i = 0; i < N_RANDOM; i++) {
    const c = randomInput(r, { markets: 1, assets: 1, impact: false, replenish: false });
    const a = c.assets[c.markets[0].collateral_asset];
    if (a.depth === "infinite") continue; // #704 has no infinite-depth form
    const refMarket = { params: c.markets[0].params, price_path: a.price_path, oracle_delay_steps: c.markets[0].oracle_delay_steps, depth: a.depth, positions: c.markets[0].positions };
    if (!cmpRef(refMarket)) bad.push(i);
  }
  check(`differential vs #704 reference: ${N_RANDOM} seeded single-market cases (seed ${SEED + 704}) agree`, bad.length === 0, bad);
} else {
  skip("differential vs #704 reference", "validation/lib/liquidation-reference.js is not on this checkout; it arrives with #704");
}

// ── 3. hand-computed fixtures C1–C5 ───────────────────────────────────────
const C = Object.fromEntries(Object.entries(CASCADE_FIXTURES).map(([k, fn]) => [k, runCascade(fn())]));
const tot = (r) => [r.totals.shortfall, r.totals.reserve_drawdown, r.totals.bad_debt, r.totals.liquidations, r.totals.refused_attempts];
const mk = (r, id) => [r.markets[id].shortfall, r.markets[id].reserve_drawdown, r.markets[id].bad_debt];

check("C1 shared depth: M1 liquidates B at step 1 and M2 finds 2.375 units left (depth_exhausted)",
  canon(tot(C.C1_shared_depth)) === canon(["118.75", "100", "18.75", 1, 3]) &&
  canon(mk(C.C1_shared_depth, "M1")) === canon(["68.75", "50", "18.75"]) && canon(mk(C.C1_shared_depth, "M2")) === canon(["50", "50", "0"]) &&
  C.C1_shared_depth.refusals.map((x) => `${x.step}${x.market}:${x.reason}`).join(",") === "1M2:depth_exhausted,2M1:depth_exhausted,2M2:depth_exhausted", tot(C.C1_shared_depth));
check("C2 impact: marks 100, 80, 60; terminal valuation 140/3; shortfall 65.625; bad debt 15.625",
  canon(C.C2_impact.assets.X.marks) === canon(["100", "80", "60"]) && C.C2_impact.assets.X.terminal_valuation_price === "140/3" &&
  canon(tot(C.C2_impact)) === canon(["65.625", "50", "15.625", 2, 0]) &&
  canon(C.C2_impact.liquidations.map((x) => [x.step, x.repay, x.seize, x.proceeds])) === canon([[1, "350", "4.59375", "360.15"], [2, "175", "3.0625", "180.075"]]) &&
  canon(C.C2_impact.markets.M.positions_after) === canon([{ id: "P", collateral: "2.34375", debt: "175" }]), C.C2_impact);
check("C3 replenishment: step-2 refill of 2.5 and 0.78125 lets B be liquidated again; shortfall 238.125 > #704 R2's 228.75",
  canon(tot(C.C3_replenishment)) === canon(["238.125", "50", "188.125", 2, 4]) &&
  canon(C.C3_replenishment.assets.X.depth_accounting.map((l) => [l.replenished, l.sold, l.remaining])) === canon([["2.5", "7.5", "0"], ["0.78125", "2.34375", "1.4375"]]) &&
  canon(C.C3_replenishment.markets.M.positions_after.find((x) => x.id === "B")) === canon({ id: "B", collateral: "0.15625", debt: "187.5" }), tot(C.C3_replenishment));
check("C4 shared impact: both step-1 sales move the step-2 mark to 40; each market shortfall 133.75, bad debt 83.75",
  canon(C.C4_shared_impact.assets.X.marks) === canon(["100", "80", "40"]) && canon(tot(C.C4_shared_impact)) === canon(["267.5", "100", "167.5", 2, 2]) &&
  ["M1", "M2"].every((id) => canon(mk(C.C4_shared_impact, id)) === canon(["133.75", "50", "83.75"])), tot(C.C4_shared_impact));
check("C5: a mark the impact model drives below zero is out_of_domain and carries no number",
  C.C5_out_of_domain.state === "out_of_domain" && !("totals" in C.C5_out_of_domain) && /mark price at step 2/.test(C.C5_out_of_domain.problems[0]));

// ── 4a. attribution ───────────────────────────────────────────────────────
const at1 = attribute(CASCADE_FIXTURES.C1_shared_depth()), at4 = attribute(CASCADE_FIXTURES.C4_shared_impact());
check("C1 attribution: isolated runs overstate shortfall by 18.75 (M2 indirect −18.75)",
  at1.totals.shortfall.isolated_sum === "137.5" && at1.totals.shortfall.joint === "118.75" && at1.totals.shortfall.isolation_error === "18.75" &&
  at1.markets.M2.shortfall.indirect === "-18.75" && at1.markets.M1.shortfall.indirect === "0", at1);
check("C4 attribution: isolated runs understate bad debt by 136.25 (each market indirect +68.125)",
  at4.totals.bad_debt.isolated_sum === "31.25" && at4.totals.bad_debt.joint === "167.5" && at4.totals.bad_debt.isolation_error === "-136.25" &&
  ["M1", "M2"].every((id) => at4.markets[id].bad_debt.direct === "15.625" && at4.markets[id].bad_debt.indirect === "68.125"), at4.totals);
check("C1 and C4: the sign of the isolation error differs, so shared markets must be run jointly",
  rat(at1.totals.shortfall.isolation_error).n > 0n && rat(at4.totals.shortfall.isolation_error).n < 0n);

// ── 4b. invariants over fixtures and seeded cases ─────────────────────────
const inv = rng(SEED + 1);
const sample = [...Object.values(CASCADE_FIXTURES).map((fn) => fn()), ...Array.from({ length: N_RANDOM }, () => randomInput(inv))];
const runs = sample.map((x) => [x, runCascade(x)]).filter(([, r]) => r.state === "computed");
check(`seeded sample: at least half of ${sample.length} inputs compute (generator sanity)`, runs.length * 2 >= sample.length, runs.length);
const sumR = (xs) => xs.reduce((a, b) => R_add(a, rat(b)), rat(0));
function R_add(a, b) { return rat(fmt({ n: a.n * b.d + b.n * a.d, d: a.d * b.d })); }
check("depth conservation: per level sold = capacity + replenished − remaining, and Σ sold = units sold",
  runs.every(([, r]) => Object.values(r.assets).every((a) => a.depth_remaining === "infinite" ||
    (a.depth_accounting.every((l) => sameRational(l.sold, fmt(R_add(R_add(rat(l.capacity), rat(l.replenished)), rat("-" + l.remaining))))) &&
      sameRational(sumR(a.depth_accounting.map((l) => l.sold)), a.units_sold)))));
check("depth is never negative and never above capacity",
  runs.every(([, r]) => Object.values(r.assets).every((a) => a.depth_remaining === "infinite" ||
    a.depth_accounting.every((l) => rat(l.remaining).n >= 0n && rat(fmt(R_add(rat(l.capacity), rat("-" + l.remaining)))).n >= 0n))));
check("units sold per asset = Σ seized collateral of executed liquidations on markets using it",
  runs.every(([x, r]) => Object.entries(r.assets).every(([k, a]) => sameRational(a.units_sold,
    sumR(r.liquidations.filter((e) => x.markets.find((m) => m.id === e.market).collateral_asset === k).map((e) => e.seize))))));
check("totals = Σ per-market values; reserve drawdown ≤ reserve; bad debt ≥ 0",
  runs.every(([x, r]) => ["shortfall", "reserve_drawdown", "bad_debt"].every((f) => sameRational(r.totals[f], sumR(Object.values(r.markets).map((m) => m[f])))) &&
    x.markets.every((m) => rat(fmt(R_add(rat(m.params.reserve), rat("-" + r.markets[m.id].reserve_drawdown)))).n >= 0n && rat(r.markets[m.id].bad_debt).n >= 0n)));
check("every executed liquidation repays no more than it covers: proceeds − gas ≥ repay (profitability rule on)",
  runs.every(([x, r]) => r.liquidations.every((e) => { const g = x.markets.find((m) => m.id === e.market).params.gas_cost; return rat(fmt(R_add(R_add(rat(e.proceeds), rat("-" + g)), rat("-" + e.repay)))).n >= 0n; })));
const idOk = sample.slice(0, 30).map(attribute).filter((a) => a.state === "computed");
check("attribution identity Σ(direct + indirect) = joint holds exactly on every computed sample", idOk.length > 0 && idOk.every((a) => Object.values(a.totals).every((t) => t.identity_holds)), idOk.length);
check("one market: indirect is exactly zero", runs.filter(([x]) => x.markets.length === 1).slice(0, 15).every(([x]) => {
  const a = attribute(x); return a.state === "computed" && Object.values(a.totals).every((t) => rat(t.indirect).n === 0n); }));
check("determinism: the same input gives byte-identical output", runs.slice(0, 20).every(([x, r]) => canon(runCascade(JSON.parse(JSON.stringify(x)))) === canon(r)));
check("order invariance: reversing markets and positions changes nothing", runs.slice(0, 20).every(([x, r]) => {
  const y = JSON.parse(JSON.stringify(x)); y.markets.reverse(); for (const m of y.markets) m.positions.reverse();
  return canon(runCascade(y)) === canon(r); }));

// ── 4c. ablations ─────────────────────────────────────────────────────────
const ab = (fx) => { const a = ablate(fx()); return Object.fromEntries(a.variants.map((v) => [v.variant, v])); };
const a2 = ab(CASCADE_FIXTURES.C2_impact), a3 = ab(CASCADE_FIXTURES.C3_replenishment), a4 = ab(CASCADE_FIXTURES.C4_shared_impact);
check("ablations: every variant is listed once, in order", canon(ablate(CASCADE_FIXTURES.C2_impact()).variants.map((v) => v.variant)) === canon(ABLATIONS));
check("C2 no_impact: shortfall 0 (impact alone creates the 65.625)", a2.no_impact.totals.shortfall === "0" && a2.no_impact.delta_vs_full.shortfall === "-65.625");
check("C3 no_replenishment: equals #704 R2 (228.75, 178.75)", a3.no_replenishment.totals.shortfall === "228.75" && a3.no_replenishment.totals.bad_debt === "178.75");
check("C4 isolated_markets: 2 × C2 (131.25 shortfall, 31.25 bad debt)", a4.isolated_markets.totals.shortfall === "131.25" && a4.isolated_markets.totals.bad_debt === "31.25");
check("ablations carry the single-step baseline unchanged", ablate(CASCADE_FIXTURES.C3_replenishment()).baseline_single_step.positions_breaching === 3);

// ── 4d. results[] envelope ────────────────────────────────────────────────
const env0 = envelope(CASCADE_FIXTURES.C2_impact(), []);
check("envelope with no bounds: every row exact, low = value = high",
  env0.results.every((x) => x.status === "computed" && x.low === x.value && x.high === x.value && x.range_basis === "exact: does not depend on a ranged parameter"));
const env = envelope(CASCADE_FIXTURES.C2_impact(), [{ path: "assets.X.impact_per_unit", low: "0", high: "0.1" }, { path: "markets.M.params.liquidation_bonus", low: "0.02", high: "0.1" }]);
check("envelope rows have the scenario engine shape {metric, unit, value, low, high, range_basis, status}",
  env.state === "computed" && env.results.length === RESULT_METRICS.length &&
  env.results.every((x) => canon(Object.keys(x).sort()) === canon(["high", "low", "metric", "range_basis", "status", "unit", "value"])));
check("envelope: 9 grid runs for 2 bounds, low ≤ value ≤ high, basis states it is not a confidence interval",
  env.grid_runs === 9 && env.results.every((x) => rat(x.low).n * rat(x.value).d <= rat(x.value).n * rat(x.low).d && rat(x.value).n * rat(x.high).d <= rat(x.high).n * rat(x.value).d) &&
  env.results.every((x) => x.range_basis === rangeBasis(2) && /not a confidence interval/.test(x.range_basis)));
check("envelope: C2 shortfall ranges from 0 (no impact) upward", env.results[0].low === "0" && rat(env.results[0].high).n * 1n > 0n);
const envOod = envelope(CASCADE_FIXTURES.C2_impact(), [{ path: "assets.X.impact_per_unit", low: "0", high: "0.25" }]);
check("envelope: a grid point out of domain withholds the range (range_not_available, no partial range)",
  envOod.results.every((x) => x.status === "range_not_available" && x.low === null && x.high === null && x.value !== null && /1 of 3 grid runs abstained/.test(x.reason)), envOod);
check("envelope: a stated value outside its bounds is invalid",
  envelope(CASCADE_FIXTURES.C2_impact(), [{ path: "assets.X.impact_per_unit", low: "0.1", high: "0.2" }]).state === "invalid" &&
  envelope(CASCADE_FIXTURES.C2_impact(), [{ path: "markets.M.oracle_delay_steps", low: 1, high: 2 }]).state === "invalid");
check(`envelope: more than ${MAX_BOUNDS} bounds is invalid; an unknown path is invalid`,
  envelope(CASCADE_FIXTURES.C2_impact(), Array.from({ length: 6 }, () => ({ path: "assets.X.impact_per_unit", low: "0", high: "0.1" }))).state === "invalid" &&
  envelope(CASCADE_FIXTURES.C2_impact(), [{ path: "assets.Y.impact_per_unit", low: "0", high: "0.1" }]).state === "invalid");

// ── 4e. abstention ────────────────────────────────────────────────────────
const without = (mut) => { const c = CASCADE_FIXTURES.C2_impact(); mut(c); return runCascade(c); };
check("no defaults: missing impact_per_unit or replenish_rate is insufficient and named",
  without((c) => { delete c.assets.X.impact_per_unit; }).missing?.includes("assets.X.impact_per_unit") &&
  without((c) => { c.assets.X.replenish_rate = null; }).missing?.includes("assets.X.replenish_rate"));
check("missing market parameter, positions or delay is insufficient and named",
  without((c) => { c.markets[0].params.liquidation_bonus = null; }).missing?.includes("markets.M.params.liquidation_bonus") &&
  without((c) => { c.markets[0].positions = []; }).missing?.includes("markets.M.positions") &&
  without((c) => { delete c.markets[0].oracle_delay_steps; }).missing?.includes("markets.M.oracle_delay_steps"));
check("invalid inputs are refused with a reason: fraction > 1, rising ladder, price ≤ 0, ρ > 1, unknown asset, duplicate market, path lengths differ",
  [(c) => { c.assets.X.depth[0].price_fraction = "1.1"; }, (c) => { c.assets.X.depth = [{ quantity: "1", price_fraction: "0.9" }, { quantity: "1", price_fraction: "0.95" }]; },
    (c) => { c.assets.X.price_path[1] = "0"; }, (c) => { c.assets.X.replenish_rate = "2"; }, (c) => { c.markets[0].collateral_asset = "Y"; },
    (c) => { c.markets.push({ ...c.markets[0] }); },
    (c) => { c.assets.Y = { ...c.assets.X, price_path: ["1", "1"] }; c.markets.push({ ...c.markets[0], id: "N", collateral_asset: "Y" }); }]
    .every((mut) => { const r = without(mut); return r.state === "invalid" && r.problems.length > 0 && !("totals" in r); }));
check("abstaining runs carry no figure, and attribution/ablation/envelope abstain with them",
  attribute(CASCADE_FIXTURES.C5_out_of_domain()).state === "out_of_domain" &&
  ablate(CASCADE_FIXTURES.C5_out_of_domain()).state === "out_of_domain" && envelope(CASCADE_FIXTURES.C5_out_of_domain()).state === "out_of_domain");
check("checkInput is pure: it does not change its input", (() => { const c = CASCADE_FIXTURES.C3_replenishment(), s = canon(c); checkInput(c); runCascade(c); return canon(c) === s; })());

// ── 5. independent Python oracle ──────────────────────────────────────────
const py = spawnSync("python3", ["--version"], { encoding: "utf8" });
if (py.status !== 0) skip("Python oracle cross-check", "python3 not available");
else {
  const orc = rng(SEED);
  const cases = [];
  for (const [k, fn] of Object.entries(CASCADE_FIXTURES)) {
    cases.push({ id: `${k}:run`, op: "run", input: fn() }, { id: `${k}:attribute`, op: "attribute", input: fn() }, { id: `${k}:ablate`, op: "ablate", input: fn() });
  }
  for (const k of ["R1", "R2", "R3", "R4"]) cases.push({ id: `ref-${k}:run`, op: "run", input: { R1: referenceInput(), R2: referenceInput({ price_path: ["100", "60", "60"] }), R3: referenceInput({ oracle_delay_steps: 1 }), R4: referenceInput({ params: { gas_cost: "10" } }) }[k] });
  cases.push({ id: "C2:envelope", op: "envelope", input: CASCADE_FIXTURES.C2_impact(), bounds: [{ path: "assets.X.impact_per_unit", low: "0", high: "0.1" }, { path: "markets.M.params.liquidation_bonus", low: "0.02", high: "0.1" }] });
  cases.push({ id: "C2:envelope-ood", op: "envelope", input: CASCADE_FIXTURES.C2_impact(), bounds: [{ path: "assets.X.impact_per_unit", low: "0", high: "0.25" }] });
  for (let i = 0; i < N_RANDOM; i++) {
    const x = randomInput(orc);
    cases.push({ id: `rand${i}:run`, op: "run", input: x });
    if (i % 4 === 0) cases.push({ id: `rand${i}:attribute`, op: "attribute", input: x }, { id: `rand${i}:ablate`, op: "ablate", input: x });
    if (i % 8 === 0) { const mid = x.markets[0].id, a = x.markets[0].collateral_asset;
      cases.push({ id: `rand${i}:envelope`, op: "envelope", input: x, bounds: [{ path: `assets.${a}.impact_per_unit`, low: "0", high: "1/20" }, { path: `markets.${mid}.oracle_delay_steps`, low: 0, high: 2 }] }); }
  }
  const res = spawnSync("python3", ["-I", path.join(root, "scripts/oracle/liquidation_cascade_oracle.py")], { input: JSON.stringify(cases), encoding: "utf8", maxBuffer: 1 << 28 });
  if (res.status !== 0) check("Python oracle ran", false, res.stderr);
  else {
    const out = JSON.parse(res.stdout);
    const js = (c) => c.op === "run" ? runCascade(c.input) : c.op === "attribute" ? attribute(c.input) : c.op === "ablate" ? ablate(c.input) : envelope(c.input, c.bounds);
    const diffs = [];
    const states = {};
    for (const c of cases) {
      const a = strip(js(c)), b = out[c.id];
      states[a.state] = (states[a.state] || 0) + 1;
      if (canon(a) !== canon(b)) diffs.push({ id: c.id, js: canon(a).slice(0, 300), py: canon(b).slice(0, 300) });
    }
    check(`Python oracle agrees exactly on ${cases.length} cases (fixtures, #704 table, envelope, ${N_RANDOM} seeded inputs, seed ${SEED})`, diffs.length === 0, diffs.slice(0, 3));
    check("the seeded oracle sample exercises computed and abstaining states", (states.computed || 0) > 0 && Object.keys(states).length >= 2, states);
  }
}

// ── 6. wording, scope and documentation ───────────────────────────────────
const doc = read("docs/models/research/liquidation-cascade.md");
const src = read("validation/lib/liquidation-cascade.js");
check("no output or doc text trips the walk-forward language lint", lintReportText([BASIS, rangeBasis(2), ...doc.split("\n")]).length === 0, lintReportText(doc.split("\n")));
check("the basis says scenario result, not a probability, forecast or expected loss", /scenario result/.test(BASIS) && /not a probability, forecast or expected loss/.test(BASIS));
check("every computed output carries the version and the basis", runs.slice(0, 10).every(([, r]) => r.version === CASCADE_VERSION && r.basis === BASIS));
check("the prototype makes no network call and reads no environment", !/\bfetch\(|https?:\/\/|process\.env/.test(src));
check("the spec labels the fixtures synthetic and states the hand-computed values",
  /\*\*synthetic\*\*/.test(doc) && ["65.625", "140/3", "238.125", "136.25", "118.75", "18.75", "133.75", "4.59375", "0.15625"].every((v) => doc.includes(v)));
check("the spec records research-only vs implemented capabilities and names its oracle and suite",
  /## Research-only vs implemented/.test(doc) && doc.includes("scripts/oracle/liquidation_cascade_oracle.py") && doc.includes("test/liquidation-cascade.mjs"));
check("the spec does not edit #704's baseline: it links it as the baseline of record", /baseline of record/.test(doc) && doc.includes("lending-liquidation.md"));

console.log(`\nNOT RUN: ${notRun}`);
console.log(`${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
