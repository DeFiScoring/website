// Exact lending-position measures and boundaries (#791, pilot #712).
//
//   node test/position-math.mjs
//
// Offline, synthetic legs. The reference below is computed independently in
// this file with plain BigInt fractions; it shares no code with the module.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { METHODOLOGY_VERSION, percentMul, positionMeasures, recompute, reportRecord, wadDiv } from "../worker/lib/position-math.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}

// ---- independent reference: integers in cents and basis points ----
function reference({ collateralCents, debtCents, ltBps, cShockBps = 0n, dShockBps = 0n }) {
  const c = collateralCents * (10_000n + cShockBps);          // cents × 1e4
  const d = debtCents * (10_000n + dShockBps);
  const w = c * ltBps;                                       // cents × 1e8
  const g = (a, b) => { while (b) [a, b] = [b, a % b]; return a; };
  const red = (n, m) => { const k = g(n, m); return `${n / k}/${m / k}`; };
  return { hf: red(w, d * 10_000n), ltv: red(d, c), bufferCents: (w - d * 10_000n) / 10_000n / 10_000n, weighted: w, debt: d * 10_000n };
}

const leg = (id, side, amount, price = "1", extra = {}) => ({ id, side, amount, price, price_status: "observed", ...(side === "collateral" ? { lt_bps: 8000 } : {}), ...extra });
const base = (over = {}) => ({ legs: [leg("weth", "collateral", "12500"), leg("usdc", "debt", "8000")], basis: "observed", ...over });

// ---- the issue's table ----
{
  const r = positionMeasures(base());
  check("12,500 collateral, 8,000 debt, 80% threshold → LTV 64%", r.ltv.exact === "16/25" && r.ltv.display_pct === "64.00", r.ltv);
  check("→ HF 1.25 exactly", r.health_factor.exact === "5/4" && r.health_factor.display === "1.25", r.health_factor);
  check("→ buffer 2,000 and weighted threshold 80%", r.buffer === "2000" && r.weighted_threshold.display_pct === "80.00" && r.weighted_collateral === "10000", r);
  const ref = reference({ collateralCents: 1_250_000n, debtCents: 800_000n, ltBps: 8000n });
  check("matches the independent reference (HF, LTV)", r.health_factor.exact === ref.hf && r.ltv.exact === ref.ltv, ref);
  check("carries the methodology version and observed basis", r.methodology_version === METHODOLOGY_VERSION && r.basis === "observed");
}
for (const [pct, hf, exact, buffer] of [["-15", "1.06", "17/16", "500"], ["-20", "1.00", "1/1", "0"], ["-25", "0.94", "15/16", "-500"]]) {
  const r = positionMeasures(base({ basis: "hypothetical", shocks: { collateral_pct: pct } }));
  const ref = reference({ collateralCents: 1_250_000n, debtCents: 800_000n, ltBps: 8000n, cShockBps: BigInt(pct) * 100n });
  check(`collateral ${pct}% → HF ${exact} (display ${hf}), buffer ${buffer}, equal to the reference`,
    r.health_factor.exact === exact && r.health_factor.exact === ref.hf && r.health_factor.display === hf && r.buffer === buffer, { r: r.health_factor, buffer: r.buffer, ref });
}
{
  const r = positionMeasures(base({ basis: "hypothetical", shocks: { collateral_pct: "-15" } }));
  check("at −15% the exact HF is 1.0625 (17/16) and the buffer is 500", r.health_factor.exact === "17/16" && r.buffer === "500");
  const r2 = positionMeasures(base({ basis: "hypothetical", shocks: { collateral_pct: "-15", debt_pct: "10" } }));
  check("−15% collateral with +10% debt → weighted 8,500 against debt 8,800", r2.weighted_collateral === "8500" && r2.debt === "8800" && r2.health_factor.exact === "85/88" && r2.relation === "below", r2);
  const lt = positionMeasures(base({ basis: "hypothetical", shocks: { lt_bps: 6400 } }));
  check("a threshold change alone (80% → 64%) moves HF to 1.00 exactly and is independent of price", lt.health_factor.exact === "1/1" && lt.relation === "at" && lt.eligible_collateral === "12500", lt.health_factor);
}

// ---- at and above display 1.00; below never does (#850) ----
{
  const at = positionMeasures({ legs: [leg("c", "collateral", "10000"), leg("d", "debt", "8000")] });
  const below = positionMeasures({ legs: [leg("c", "collateral", "10000"), leg("d", "debt", "8000.0001")] });
  const above = positionMeasures({ legs: [leg("c", "collateral", "10000"), leg("d", "debt", "7999.9999")] });
  check("a position just below the boundary displays 0.99, not 1.00; at and just above display 1.00", [at, below, above].map((r) => r.health_factor.display).join() === "1.00,0.99,1.00", [at, below, above].map((r) => r.health_factor.display));
  check("…and classify exactly as at, below and above", at.relation === "at" && below.relation === "below" && above.relation === "above");
  check("the protocol WAD value tells them apart too (1e18 at; below < 1e18 < above)",
    BigInt(at.health_factor.protocol_wad) === 10n ** 18n && BigInt(below.health_factor.protocol_wad) < 10n ** 18n && BigInt(above.health_factor.protocol_wad) > 10n ** 18n,
    [at, below, above].map((r) => r.health_factor.protocol_wad));
}

// ---- protocol rounding against an independent Aave-style computation ----
{
  const r = positionMeasures(base({ basis: "hypothetical", shocks: { collateral_pct: "-15", debt_pct: "10" } }));
  const cBase = 10_625n * 10n ** 8n, dBase = 8_800n * 10n ** 8n;
  const independent = ((cBase * 8000n + 5000n) / 10_000n * 10n ** 18n + dBase / 2n) / dBase;
  check("protocol HF (percentMul half-up, wadDiv half-up) equals an independent computation", r.health_factor.protocol_wad === independent.toString(), [r.health_factor.protocol_wad, independent.toString()]);
  check("percentMul and wadDiv round half up", percentMul(5n, 5000n) === 3n && wadDiv(2n, 3n) === 666666666666666667n);
  const multi = positionMeasures({ legs: [leg("a", "collateral", "1000", "2", { lt_bps: 8250 }), leg("b", "collateral", "500", "3", { lt_bps: 7000 }), leg("d", "debt", "2000")] });
  // Σ value = 2000 + 1500 = 3500; weighted = 1650 + 1050 = 2700; avg lt = 2700/3500 = 7714.28… bps → truncated 7714
  check("several reserves: weighted threshold is the value-weighted average (exact 27/35), protocol average truncated to 7714 bps",
    multi.weighted_threshold.exact === "27/35" && multi.health_factor.protocol_avg_lt_bps === 7714 && multi.health_factor.exact === "27/20", multi);
  check("several reserves keep per-leg assumptions (price, threshold, shock) in the result", multi.per_leg.length === 3 && multi.per_leg.every((l) => "price" in l && "shock" in l && "lt_bps" in l));
  const disabled = positionMeasures({ legs: [leg("a", "collateral", "1000"), leg("b", "collateral", "1000", "1", { collateral_enabled: false }), leg("d", "debt", "400")] });
  check("collateral not enabled is not eligible", disabled.eligible_collateral === "1000" && disabled.health_factor.exact === "2/1", disabled);
}

// ---- explicit outcomes ----
{
  const unknown = positionMeasures({ legs: [leg("c", "collateral", "100", null, { price_status: "unknown" }), leg("d", "debt", "10")] });
  check("unknown price → unknown_price, no measures", unknown.outcome === "unknown_price" && unknown.health_factor === undefined, unknown);
  const stale = positionMeasures({ legs: [leg("c", "collateral", "100", "1", { price_status: "stale" }), leg("d", "debt", "10")] });
  check("stale quote → stale_input, no measures", stale.outcome === "stale_input" && stale.ltv === undefined, stale);
  const noDebt = positionMeasures({ legs: [leg("c", "collateral", "100")] });
  check("zero debt → HF not defined (no_debt), never infinity or a sentinel", noDebt.health_factor.defined === false && noDebt.health_factor.reason === "no_debt" && noDebt.relation === "no_debt" && noDebt.ltv.exact === "0/1", noDebt);
  const noColl = positionMeasures({ legs: [leg("c", "collateral", "0"), leg("d", "debt", "10")] });
  check("zero collateral → LTV not defined, HF exactly 0, below", noColl.ltv.defined === false && noColl.health_factor.exact === "0/1" && noColl.relation === "below", noColl);
  const dup = positionMeasures({ legs: [leg("c", "collateral", "100"), leg("c", "collateral", "100"), leg("d", "debt", "10")] });
  check("a duplicated leg → duplicate_input, not double-counted", dup.outcome === "duplicate_input" && dup.leg === "c");
  check("no legs → no_position", positionMeasures({ legs: [] }).outcome === "no_position");
  check("a numeric amount → invalid_input (no floats)", positionMeasures({ legs: [{ ...leg("c", "collateral", "1"), amount: 1 }] }).outcome === "invalid_input");
  check("a zero price → invalid_input, not a neutral value", positionMeasures({ legs: [leg("c", "collateral", "1", "0"), leg("d", "debt", "1")] }).outcome === "invalid_input");
  check("a shocked result labelled observed is refused (observed and hypothetical never mix)",
    positionMeasures(base({ shocks: { collateral_pct: "-15" } })).reason === "shocked_result_must_be_hypothetical");
  check("historical is its own basis", positionMeasures(base({ basis: "historical", as_of: "2026-11-01T00:00:00Z" })).basis === "historical");
  const src = fs.readFileSync(path.join(root, "worker/lib/position-math.js"), "utf8");
  check("no safety score, recommendation or credit wording in outputs", !/(safe|score|recommend|credit|buy|sell)\w*["']?\s*:/i.test(src));
  check("no Infinity or NaN anywhere in the module", !/Infinity|NaN/.test(src));
}

// ---- persisted revision ----
{
  const inputs = base({ basis: "hypothetical", shocks: { collateral_pct: "-20" } });
  const rec = reportRecord(positionMeasures(inputs), inputs);
  const round = JSON.parse(JSON.stringify(rec));
  check("a personal report persists the revision and recomputes to identical outputs", JSON.stringify(recompute(round)) === JSON.stringify(rec.outputs));
  check("a record from another methodology version is not silently recomputed", recompute({ ...round, methodology_version: "position-math/0.9.0" }).outcome === "methodology_mismatch");
}

// ---- inputs that used to pass, or throw ----
{
  const lt0 = positionMeasures(base({ shocks: { lt_bps: 0 } }));
  check("a threshold shock of 0 is a shock: refused as observed", lt0.outcome === "invalid_input" && lt0.reason === "shocked_result_must_be_hypothetical", lt0);
  const lt0h = positionMeasures(base({ basis: "hypothetical", shocks: { lt_bps: 0 } }));
  check("and computed as hypothetical, with HF 0", lt0h.outcome === "computed" && lt0h.health_factor.exact === "0/1" && lt0h.relation === "below", lt0h);
  for (const lt_bps of [20000, -1, 1.5, "8000", NaN]) {
    const r = positionMeasures(base({ basis: "hypothetical", shocks: { lt_bps } }));
    check(`a threshold shock of ${JSON.stringify(lt_bps)} (${typeof lt_bps}) → invalid_input`, r.outcome === "invalid_input" && r.reason === "lt_bps_shock", r);
  }
  for (const k of ["collateral_pct", "debt_pct"]) for (const v of ["abc", 10]) {
    const r = positionMeasures(base({ basis: "hypothetical", shocks: { [k]: v } }));
    check(`a ${k} of ${JSON.stringify(v)} → invalid_input, not an exception`, r.outcome === "invalid_input" && r.reason === `shock_${k}`, r);
  }
  for (const price_status of ["retracted", undefined, null, ""]) {
    const r = positionMeasures({ legs: [leg("c", "collateral", "100"), leg("d", "debt", "10", "1", { price_status })] });
    check(`price status ${JSON.stringify(price_status)} is never read as observed`, r.outcome === "invalid_input" && r.reason === "price_status" && r.leg === "d", r);
  }
  const dust = positionMeasures({ legs: [leg("c", "collateral", "100"), leg("d", "debt", "0.000000001")] });
  check("debt below one base unit: the exact HF stands, the protocol-rounded one is null with a reason, nothing divides by zero",
    dust.outcome === "computed" && dust.health_factor.exact === "80000000000/1" && dust.health_factor.protocol_wad === null && dust.health_factor.protocol_reason === "debt_below_base_unit" && dust.relation === "above", dust);
  const unit = positionMeasures({ legs: [leg("c", "collateral", "100"), leg("d", "debt", "0.00000001")] });
  check("one base unit of debt has a protocol-rounded HF and no reason", unit.health_factor.protocol_wad === "8000000000000000000000000000" && !("protocol_reason" in unit.health_factor), unit.health_factor);
}

// ---- display: one rounding, from the exact ratio ----
{
  const shown = (collateral, debt, lt_bps = 10000) => positionMeasures({ legs: [leg("c", "collateral", collateral, "1", { lt_bps }), leg("d", "debt", debt)] });
  const hf = (c) => shown(c, "100").health_factor.display;
  check("a health factor just under a midpoint is not rounded up: 1.01499999999 → 1.01, 0.99499999999 → 0.99", hf("101.499999999") === "1.01" && hf("99.499999999") === "0.99", [hf("101.499999999"), hf("99.499999999")]);
  check("exact midpoints still go to the even digit: 1.015 → 1.02, 1.005 → 1.00", hf("101.5") === "1.02" && hf("100.5") === "1.00", [hf("101.5"), hf("100.5")]);
  const p = shown("100000000000", "64124999999.9", 8000);
  check("LTV and threshold percentages are rounded once too: 64.1249999999% → 64.12", p.ltv.display_pct === "64.12" && shown("100000000000", "64125000000.1", 8000).ltv.display_pct === "64.13" && p.weighted_threshold.display_pct === "80.00", p.ltv);
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
