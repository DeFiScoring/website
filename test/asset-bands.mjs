/* Asset-risk bands, onboarding thresholds and abstention (#178).
 * Standalone: `node test/asset-bands.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  REFERENCE_BANDS, BAND_KEYS, BAND_LABELS, REASON_CODES, ABSENT_LABEL, STATES,
  bandFor, bandRanges, bandWithHysteresis, bandTableProblems, unsetThresholds, decide,
} from "../worker/lib/asset-bands.js";
import { QUANTITIES } from "../worker/lib/quantity.js";
import { UNKNOWN_BAND, BAND_META } from "../worker/lib/bands.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ── 1. table and parity ─────────────────────────────────────────────────────
check("band labels are the #174 risk_severity vocabulary, lowest first",
  eq(BAND_KEYS.map((k) => BAND_LABELS[k]), [...QUANTITIES.risk_severity.labels]));
check("reference table is well-formed", bandTableProblems(REFERENCE_BANDS).length === 0, bandTableProblems(REFERENCE_BANDS));
check("reference table is not in effect", REFERENCE_BANDS.effective_from === null);
check("ranges tile 0–100 with no gaps or overlaps", (() => {
  const r = bandRanges().slice().reverse();
  return r[0].floor === 0 && r[r.length - 1].ceil === 100 && r.every((x, i) => i === 0 || x.floor === r[i - 1].ceil + 1);
})(), bandRanges());

await import("../assets/js/asset-bands.js");
const A = globalThis.DefiAssetBands;
check("browser mirror defines globalThis.DefiAssetBands", !!A);
check("browser table matches worker table", eq(A.REFERENCE, JSON.parse(JSON.stringify(REFERENCE_BANDS))), { b: A.REFERENCE });
check("browser labels match worker labels", eq(A.LABELS, { ...BAND_LABELS }));
let mismatch = null;
for (let s = -2; s <= 102 && !mismatch; s++) if (A.bandFor(s) !== bandFor(s)) mismatch = { s, browser: A.bandFor(s), worker: bandFor(s) };
check("worker and browser agree on the band of every integer from -2 to 102", !mismatch, mismatch);
const odd = [NaN, Infinity, null, undefined, "50", {}];
check("non-numeric severities have no band in either half", odd.every((v) => bandFor(v) === null && A.bandFor(v) === null));
check("browser absent label equals the worker absent label", A.ABSENT_LABEL === ABSENT_LABEL && ABSENT_LABEL === UNKNOWN_BAND.label);

// Boundaries: each floor and the value just below it.
for (const b of REFERENCE_BANDS.bands) {
  check(`floor ${b.floor} is ${b.key}`, bandFor(b.floor) === b.key);
  if (b.floor > 0) check(`${b.floor - 1} is below ${b.key}`, bandFor(b.floor - 1) !== b.key);
}

const bad = (name, t, code) => check(`table rejected: ${name}`, bandTableProblems(t).includes(code), bandTableProblems(t));
bad("ascending floors", { scale: { min: 0, max: 100 }, bands: [{ key: "low", floor: 0 }, { key: "severe", floor: 80 }] }, "floors_not_strictly_descending");
bad("bottom band not at 0", { scale: { min: 0, max: 100 }, bands: [{ key: "severe", floor: 80 }, { key: "low", floor: 10 }] }, "bottom_band_not_at_scale_min");
bad("labels in the wrong severity order", { scale: { min: 0, max: 100 }, bands: [{ key: "low", floor: 50 }, { key: "severe", floor: 0 }] }, "band_order_contradicts_severity");
bad("unknown band key", { scale: { min: 0, max: 100 }, bands: [{ key: "good", floor: 0 }] }, "unknown_band_key");

// Asset band words never reuse wallet band words.
const walletWords = BAND_META.map((b) => b.label.toLowerCase());
check("no asset band label reuses a wallet band label", !Object.values(BAND_LABELS).some((l) => walletWords.includes(l.toLowerCase())));

// ── 2. hysteresis ───────────────────────────────────────────────────────────
// Subject oscillating around the 60 boundary (elevated|high) with h = 3.
const path60 = [58, 61, 59, 62, 63, 60, 57, 56];
let prev = "elevated";
const seen = path60.map((s) => (prev = bandWithHysteresis(s, prev, 3)));
check("oscillation within ±3 of 60 does not flip the band", eq(seen.slice(0, 4), ["elevated", "elevated", "elevated", "elevated"]), seen);
check("crossing 3 points into the new band changes it", seen[4] === "high", seen);
check("falling back needs 3 points past the boundary too", seen[5] === "high" && seen[6] === "high" && seen[7] === "elevated", seen);
check("h = 0 is plain lookup", [0, 19, 20, 59, 60, 100].every((s) => bandWithHysteresis(s, "low", 0) === bandFor(s)));
check("no previous band is plain lookup", bandWithHysteresis(61, null, 5) === "high");
check("a jump across several bands is not held back", bandWithHysteresis(95, "low", 3) === "severe");

// ── 3. abstention fixtures ──────────────────────────────────────────────────
const NOW = "2026-12-09T00:00:00Z";
const params = {
  horizon: "P30D",
  severity_scale: { min: 0, max: 100 },
  bands: REFERENCE_BANDS.bands,
  hysteresis: 2,
  dimensions: { required: ["liquidity", "concentration", "governance"], optional: ["volatility"] },
  aggregation: { method: "worst_of" },
  // Synthetic thresholds for the fixtures only; the published values are unset.
  onboarding: { min_required_assessed: 3, min_coverage: 0.75, min_sources: 2, max_input_age_days: 7, min_history_days: 30, effective_from: "2026-01-01" },
};
const model = { subject_types: ["asset"], classes: ["stablecoin"], gate_passed: true, state: "active" };
const dims = [
  { key: "liquidity", state: "assessed", severity: 35, as_of: "2026-12-08T00:00:00Z" },
  { key: "concentration", state: "assessed", severity: 52, as_of: "2026-12-08T00:00:00Z" },
  { key: "governance", state: "assessed", severity: 20, as_of: "2026-12-07T00:00:00Z" },
  { key: "volatility", state: "assessed", severity: 10, as_of: "2026-12-08T00:00:00Z" },
];
const base = { now: NOW, subject: { type: "asset", class: "stablecoin" }, model, dimensions: dims, coverage: 1, sources: 3, history_days: 400 };
const replaceDim = (key, d) => dims.map((x) => (x.key === key ? { key, ...d } : x));

const ok = decide(base, params);
check("positive: a complete subject is rated", ok.state === "rated" && ok.reasons.length === 0, ok);
check("positive: overall is worst-of the dimensions (52 → Elevated risk)", ok.overall?.severity === 52 && ok.overall.label === "Elevated risk", ok.overall);
check("positive: overall states direction and horizon", ok.overall?.direction === "higher_is_more_risk" && ok.overall.horizon === "P30D");
const wm = decide(base, { ...params, aggregation: { method: "weighted_mean", weights: { liquidity: 2, concentration: 1, governance: 1 } } });
check("positive: weighted mean uses declared weights only ((70+52+20)/4 = 36 → Moderate risk)", wm.overall?.severity === 36 && wm.overall.label === "Moderate risk", wm.overall);
const wmMissing = decide(base, { ...params, aggregation: { method: "weighted_mean", weights: { liquidity: 1 } } });
check("a required dimension without a weight refuses aggregation", wmMissing.state === "withheld" && wmMissing.reasons[0] === "class_model_not_ready", wmMissing);

// One fixture per abstention code.
const cases = [
  ["subject_tombstoned", { ...base, subject: { ...base.subject, tombstoned: true } }, params],
  ["subject_excluded", { ...base, subject: { ...base.subject, excluded_by: "algorithmic_unbacked" } }, params],
  ["subject_model_mismatch", { ...base, subject: { type: "asset", class: "nft_collection" } }, params],
  ["override_withholding", { ...base, override: { withhold: true, reason: "incident under review", expires_at: "2026-12-31T00:00:00Z" } }, params],
  ["class_model_not_ready", { ...base, model: { ...model, gate_passed: false } }, params],
  ["below_onboarding_threshold", { ...base, history_days: 5 }, params],
  ["required_dimension_insufficient", { ...base, dimensions: replaceDim("governance", { state: "insufficient" }) }, params],
  ["sources_in_conflict", { ...base, dimensions: replaceDim("liquidity", { state: "assessed", severity: 35, as_of: "2026-12-08T00:00:00Z", conflict: true }) }, params],
  ["input_stale", { ...base, dimensions: replaceDim("governance", { state: "assessed", severity: 20, as_of: "2026-11-01T00:00:00Z" }) }, params],
];
check("one fixture per published reason code", eq(cases.map((c) => c[0]).sort(), [...REASON_CODES].sort()));
let withheldCount = 0, withOnePrimary = 0, overallWithMissing = 0;
for (const [code, input, p] of cases) {
  const r = decide(input, p);
  check(`${code}: withheld with primary reason ${code}`, r.state !== "rated" && r.reasons[0] === code && r.overall === null, r);
  check(`${code}: absent label is "${ABSENT_LABEL}"`, r.label === ABSENT_LABEL);
  withheldCount++;
  if (typeof r.reasons[0] === "string" && REASON_CODES.includes(r.reasons[0])) withOnePrimary++;
  if (r.overall) overallWithMissing++;
}
check("100% of withheld fixtures carry a primary reason from the published list", withOnePrimary === withheldCount);
check("no fixture yields an overall rating", overallWithMissing === 0);

// Partial publication: dimensions shown, overall withheld, missing never filled.
const partial = decide({ ...base, dimensions: dims.filter((d) => d.key !== "governance") }, params);
check("partial: missing required dimension → partially_assessed", partial.state === "partially_assessed", partial);
check("partial: assessed dimensions are shown with their band", partial.dimensions.find((d) => d.key === "liquidity")?.label === "Moderate risk");
check("partial: the missing dimension is shown as insufficient with no value",
  eq(partial.dimensions.find((d) => d.key === "governance"), { key: "governance", state: "insufficient", required: true, severity: null, band: null, label: null, as_of: null }));
check("partial: no overall rating", partial.overall === null);
check("hard exclusions show no dimensions", decide(cases[1][1], params).dimensions.length === 0);

// Thresholds that are not set → class not ready, never a rating.
const unset = { ...params, onboarding: { ...params.onboarding, min_coverage: null, effective_from: null } };
check("unsetThresholds names what is missing", eq(unsetThresholds(unset.onboarding), ["min_coverage", "effective_from"]));
const r1 = decide(base, unset);
check("meeting every threshold in a class with unset thresholds is withheld: class_model_not_ready", r1.reasons[0] === "class_model_not_ready" && !r1.overall, r1);
const r2 = decide(base, { ...params, onboarding: { ...params.onboarding, effective_from: "2027-01-01" } });
check("thresholds not yet effective → class_model_not_ready", r2.reasons[0] === "class_model_not_ready", r2);
const r3 = decide({ ...base, model: { ...model, state: "canary" } }, params);
check("a subject meeting every threshold but whose version is not active is withheld", r3.reasons[0] === "class_model_not_ready", r3);
const r4 = decide(base, { ...params, horizon: undefined });
check("a parameter document without a horizon is not ready", r4.reasons[0] === "class_model_not_ready", r4);

// Secondary reasons and precedence.
const multi = decide({ ...base, history_days: 5, dimensions: replaceDim("governance", { state: "insufficient" }), model: { ...model, gate_passed: false } }, params);
check("several reasons: primary by precedence, others secondary",
  eq(multi.reasons, ["class_model_not_ready", "below_onboarding_threshold", "required_dimension_insufficient"]), multi.reasons);
check("an expired override does not withhold",
  decide({ ...base, override: { withhold: true, reason: "x", expires_at: "2026-12-01T00:00:00Z" } }, params).state === "rated");
check("a wallet subject under an asset model is not_applicable",
  decide({ ...base, subject: { type: "wallet" } }, params).state === "not_applicable");
const pend = decide({ ...base, pending_review: true }, params);
check("pending_review withholds the overall rating while keeping dimensions", pend.state === "pending_review" && pend.overall === null && pend.dimensions.length === 4);
check("every state returned is in the published list",
  [ok, partial, r1, multi, pend].every((r) => STATES.includes(r.state)));

// Hysteresis carried into the overall band.
const near = decide({ ...base, prev_band: "high", dimensions: replaceDim("concentration", { state: "assessed", severity: 59, as_of: "2026-12-08T00:00:00Z" }) }, params);
check("overall band near a boundary respects hysteresis (59 stays High risk with h=2)", near.overall?.band === "high", near.overall);

// ── 4. docs and the single absent label ─────────────────────────────────────
const spec = read("docs/models/bands-and-abstention.md");
const meth = read("methodology.md");
check("spec lists every reason code", REASON_CODES.every((c) => spec.includes("`" + c + "`")));
check("methodology lists every reason code", REASON_CODES.every((c) => meth.includes("`" + c + "`")),
  REASON_CODES.filter((c) => !meth.includes("`" + c + "`")));
check("methodology states direction, horizon and every band label",
  /higher means more risk/i.test(meth) && /horizon/i.test(meth) && Object.values(BAND_LABELS).every((l) => meth.includes(l)));
check("methodology says onboarding thresholds are not set yet and will carry an effective date",
  /not set yet/.test(meth) && /effective date/.test(meth));
check("methodology says bands are not probabilities", /not probabilities/i.test(meth));
const surfaces = ["methodology.md", "assets/js/defi-onchain.js", "assets/js/ai-auditor.js", "assets/js/score-bands.js"];
const unscoredLabel = surfaces.filter((f) => /["*>]Unscored["*<]/.test(read(f)));
check('no surface labels the absent state "Unscored"', unscoredLabel.length === 0, unscoredLabel);
check('methodology band table uses "Not scored"', meth.includes("**Not scored** | — | See §1.7"));
check('the legacy API value score_band: "unscored" is still documented', read("api.md").includes('"unscored"'));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
