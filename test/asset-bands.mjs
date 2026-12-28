/* Asset-risk bands, onboarding thresholds and abstention (#178).
 * Standalone: `node test/asset-bands.mjs`.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  REFERENCE_BANDS, BAND_KEYS, BAND_LABELS, REASON_CODES, ABSENT_LABEL, STATES, DIMENSION_STATES, HARD_REASONS,
  ABSTENTION_CONTRACT, ABSTENTION_CONTRACT_BODY, ABSTENTION_CONTRACT_VERSION,
  bandFor, bandRanges, bandWithHysteresis, bandTableProblems, unsetThresholds, onboardingProblems, decide, aggregationProblems,
} from "../worker/lib/asset-bands.js";
import { applyOverrides } from "../worker/lib/overrides.js";
import { QUANTITIES } from "../worker/lib/quantity.js";
import { UNKNOWN_BAND, BAND_META } from "../worker/lib/bands.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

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

check("browser labelFor gives the absent label outside the scale and for non-numbers",
  [-1, 101, NaN, null, "50"].every((v) => A.labelFor(v) === ABSENT_LABEL) && A.labelFor(0) === BAND_LABELS.low);

// Parity on every valid parameter band table, not only the reference: every
// non-empty subset of band keys (kept in severity order) with floors spread
// over the scale, on every integer of the scale, for bandFor, labelFor and
// hysteresis h = 0..3 from every previous band.
const tables = [];
for (let mask = 1; mask < 1 << BAND_KEYS.length; mask++) {
  const keys = BAND_KEYS.filter((_, i) => mask & (1 << i)).reverse(); // worst first
  for (const step of [1, 7, 19]) {
    const n = keys.length;
    if ((n - 1) * step > 100) continue;
    tables.push({ scale: { min: 0, max: 100 }, bands: keys.map((key, i) => ({ key, floor: (n - 1 - i) * step })) });
  }
}
tables.push({ scale: { min: 0, max: 10 }, bands: [{ key: "high", floor: 7 }, { key: "low", floor: 0 }] });
const invalidTables = tables.filter((t) => bandTableProblems(t).length);
check(`generated parameter tables are all valid (${tables.length})`, invalidTables.length === 0, invalidTables[0]);
let tMismatch = null;
for (const t of tables) {
  for (let s = t.scale.min - 2; s <= t.scale.max + 2 && !tMismatch; s++) {
    const wk = bandFor(s, t);
    if (A.bandFor(s, t) !== wk || A.labelFor(s, t) !== (wk ? BAND_LABELS[wk] : ABSENT_LABEL)) tMismatch = { t, s, kind: "band/label" };
    for (const prevK of [null, ...t.bands.map((b) => b.key)]) for (let h = 0; h <= 3; h++) {
      if (A.bandWithHysteresis(s, prevK, h, t) !== bandWithHysteresis(s, prevK, h, t)) tMismatch = { t, s, prevK, h, kind: "hysteresis" };
    }
  }
  if (tMismatch) break;
}
check("worker and browser agree on band, label and hysteresis for every valid parameter table and every integer of its scale", !tMismatch, tMismatch);

// The class parameter drafts (S09) either name the reference table or carry a table the two halves agree on.
const draftDir = path.join(root, "docs/models/classes");
const drafts = fs.readdirSync(draftDir).map((c) => path.join(draftDir, c, "params.draft.json")).filter((f) => fs.existsSync(f));
const draftIssues = [];
for (const f of drafts) {
  const d = JSON.parse(fs.readFileSync(f, "utf8"));
  const b = d.bands ?? d.params?.bands;
  if (b === undefined || typeof b === "string") { if (b !== undefined && !/REFERENCE_BANDS/.test(b)) draftIssues.push([f, "names an unknown table"]); continue; }
  const t = { scale: d.severity_scale || REFERENCE_BANDS.scale, bands: b };
  if (bandTableProblems(t).length) { draftIssues.push([f, bandTableProblems(t)]); continue; }
  for (let s = t.scale.min; s <= t.scale.max; s++) if (A.bandFor(s, t) !== bandFor(s, t)) { draftIssues.push([f, s]); break; }
}
check(`every class parameter draft (${drafts.length}) names the reference table or carries a table both halves agree on`, drafts.length > 0 && draftIssues.length === 0, draftIssues);

// ── 1b. versioned abstention contract ───────────────────────────────────────
// Pinned: changing a reason code, its text or order, a state, a dimension state
// or the absent label changes this hash. Bump ABSTENTION_CONTRACT_VERSION, update
// docs/models/bands-and-abstention.md §5 and the browser mirror, then re-pin.
const PINNED_CONTRACT = { version: "1", hash: "df3d40cd9f247584a0f061208519bc79728605f2159de6b04b416bb209f63a60" };
check("abstention contract version and hash are pinned", ABSTENTION_CONTRACT.version === PINNED_CONTRACT.version && ABSTENTION_CONTRACT.hash === PINNED_CONTRACT.hash,
  { version: ABSTENTION_CONTRACT.version, hash: ABSTENTION_CONTRACT.hash });
check("the contract carries every reason code in precedence order, the states and the absent label",
  eq(ABSTENTION_CONTRACT.reasons.map((r) => r.code), [...REASON_CODES]) && eq(ABSTENTION_CONTRACT.states, [...STATES]) &&
  eq(ABSTENTION_CONTRACT.dimension_states, [...DIMENSION_STATES]) && ABSTENTION_CONTRACT.absent_label === ABSENT_LABEL);
check("the contract says which reasons hide dimensions", ABSTENTION_CONTRACT.reasons.filter((r) => !r.shows_dimensions).map((r) => r.code).join() === HARD_REASONS.join());
check("the stored hash is the SHA-256 of the canonical contract body", ABSTENTION_CONTRACT.hash === bytesToHex(sha256(utf8ToBytes(JSON.stringify(ABSTENTION_CONTRACT_BODY))))
  && JSON.stringify({ ...ABSTENTION_CONTRACT, hash: undefined }) === JSON.stringify(ABSTENTION_CONTRACT_BODY));
check("the contract is frozen", Object.isFrozen(ABSTENTION_CONTRACT) && (() => { try { ABSTENTION_CONTRACT.version = "2"; } catch {} return ABSTENTION_CONTRACT.version === "1"; })());
check("browser mirror names the same contract version", A.CONTRACT_VERSION === ABSTENTION_CONTRACT_VERSION);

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


// ── #525: non-compensating declaration for weighted_mean ────────────────────
const doc = (aggregation, dimensions = params.dimensions) => ({ ...params, dimensions, aggregation });
const W = { liquidity: 2, concentration: 1, governance: 1 };
check("#525: a weighted_mean document without non-compensating dimensions is refused with a named problem",
  aggregationProblems(doc({ method: "weighted_mean", weights: W })).includes("aggregation_non_compensating_undeclared"));
check("#525: an empty non-compensating list is refused the same way",
  aggregationProblems(doc({ method: "weighted_mean", weights: W, non_compensating: [] })).includes("aggregation_non_compensating_undeclared"));
check("#525: a non-compensating dimension that is not a weighted required dimension is refused",
  aggregationProblems(doc({ method: "weighted_mean", weights: W, non_compensating: ["volatility"] })).includes("aggregation_non_compensating_unknown:volatility"));
check("#525: a required dimension without a weight is refused at registration, not only at publication",
  aggregationProblems(doc({ method: "weighted_mean", weights: { liquidity: 1 }, non_compensating: ["liquidity"] })).includes("aggregation_weight_missing:governance"));
check("#525: a declared weighted_mean document is accepted", aggregationProblems(doc({ method: "weighted_mean", weights: W, non_compensating: ["governance"] })).length === 0);
check("#525: worst_of needs no declaration, and a declaration on worst_of is refused as meaningless",
  aggregationProblems(doc({ method: "worst_of" })).length === 0 &&
  aggregationProblems(doc({ method: "worst_of", non_compensating: ["liquidity"] })).includes("aggregation_non_compensating_without_weighted_mean"));
const draftAgg = drafts.map((f) => JSON.parse(fs.readFileSync(f, "utf8"))).filter((d) => d.aggregation).map((d) => aggregationProblems(d));
check("#525: no class parameter draft is invalidated by the rule", draftAgg.every((p) => p.length === 0), draftAgg);

// Held-dimension fixture: governance held at 85 by an override cap, declared non-compensating.
const held = applyOverrides(dims, [{ override_id: "ovr_fixture", kind: "cap_dimension", dimension_key: "governance", min_severity: 85, reason_code: "material_incident", expires_at: "2026-12-31T00:00:00Z" }]).dims;
const ncDoc = doc({ method: "weighted_mean", weights: W, non_compensating: ["governance"] });
const heldOut = decide({ ...base, dimensions: held }, ncDoc);
check("#525: with a declared dimension held at a minimum, the overall severity is at least the held severity (85 → Severe risk)",
  heldOut.state === "rated" && heldOut.overall.severity >= 85 && heldOut.overall.label === "Severe risk", heldOut.overall);
const meanOnly = decide({ ...base, dimensions: held }, doc({ method: "weighted_mean", weights: W }));
check("#525: the same inputs under an undeclared (historical) document keep the original mean, so old snapshots reconstruct unchanged",
  meanOnly.overall?.severity === Math.round((2 * 35 + 52 + 85) / 4), meanOnly.overall);
const ncNoEffect = decide(base, doc({ method: "weighted_mean", weights: W, non_compensating: ["governance"] }));
check("#525: when the mean is already worse than every declared dimension, the declaration changes nothing", ncNoEffect.overall?.severity === 36, ncNoEffect.overall);
const ncBad = decide(base, doc({ method: "weighted_mean", weights: W, non_compensating: ["volatility"] }));
check("#525: a malformed declaration reaching publication refuses aggregation", ncBad.state === "withheld" && ncBad.reasons[0] === "class_model_not_ready", ncBad);

// ── #186: explicitly supported (standalone) dimensions ──────────────────────
const stDoc = { ...params, dimensions: { ...params.dimensions, standalone: ["liquidity", "volatility"] } };
check("#186: standalone dimensions must be declared dimensions",
  aggregationProblems({ ...params, dimensions: { ...params.dimensions, standalone: ["peg"] } }).includes("dimensions_standalone_unknown:peg") &&
  aggregationProblems(stDoc).length === 0);
const notReady = decide({ ...base, model: { ...model, gate_passed: false } }, stDoc);
check("#186: class not ready → only the standalone dimensions are shown, overall withheld",
  notReady.state === "partially_assessed" && notReady.overall === null && eq(notReady.dimensions.map((d) => d.key), ["liquidity", "volatility"]), notReady);
check("#186: with thresholds set and in effect, standalone dimensions keep their band label", notReady.dimensions[0].label === "Moderate risk");
const notReadyUnset = decide(base, { ...stDoc, onboarding: { ...params.onboarding, effective_from: null } });
check("#186: with thresholds not in effect, standalone dimensions show severity but no band label",
  notReadyUnset.reasons[0] === "class_model_not_ready" && notReadyUnset.dimensions.every((d) => d.band === null && d.label === null) && notReadyUnset.dimensions[0].severity === 35, notReadyUnset);
const noneSt = decide({ ...base, model: { ...model, gate_passed: false } }, { ...params, dimensions: { ...params.dimensions, standalone: [] } });
check("#186: a version declaring no standalone dimension shows none while not ready", noneSt.state === "withheld" && noneSt.dimensions.length === 0, noneSt);
check("#186: the declaration does not change a rated result", eq(decide(base, stDoc), decide(base, params)));
check("#186: an excluded subject shows nothing, whatever the declaration",
  decide({ ...base, subject: { ...base.subject, excluded_by: "x" } }, stDoc).dimensions.length === 0);
check("#186: an exclusion may name a hard reason code of its own; a soft code cannot turn an exclusion into a partial result",
  decide({ ...base, subject: { ...base.subject, excluded_by: "wrapped", exclusion_reason: "subject_model_mismatch" } }, params).reasons[0] === "subject_model_mismatch" &&
  (() => { const r = decide({ ...base, subject: { ...base.subject, excluded_by: "x", exclusion_reason: "input_stale" } }, params); return r.reasons[0] === "subject_excluded" && r.dimensions.length === 0; })());
check("#186: other withholding reasons still show every declared dimension",
  decide({ ...base, history_days: 5 }, stDoc).dimensions.length === 4);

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
// #178: an assessed required dimension must be dated; undated or unparseable reads as stale, never fresh.
for (const [label, d] of [["an as_of after the decision", { state: "assessed", severity: 20, as_of: new Date(Date.parse(base.now) + 1).toISOString() }], ["no as_of", { state: "assessed", severity: 20 }], ["as_of null", { state: "assessed", severity: 20, as_of: null }], ["unparseable as_of", { state: "assessed", severity: 20, as_of: "yesterday" }]]) {
  const r = decide({ ...base, dimensions: replaceDim("governance", d) }, params);
  check(`input_stale: an assessed required dimension with ${label} is stale and withholds the overall`, r.overall === null && r.reasons[0] === "input_stale" &&
    r.dimensions.find((x) => x.key === "governance")?.state === "stale", r);
}
check("an input dated at the very moment of the decision is not from the future", decide({ ...base, dimensions: replaceDim("governance", { state: "assessed", severity: 20, as_of: base.now }) }, params).state === "rated");
check("a decision time that cannot be read rates nothing", decide({ ...base, now: "soon" }, params).overall === null);
// #178: a threshold of the wrong type compares false and would never withhold.
for (const [key, values] of Object.entries({ effective_from: ["TBD", "", 0, 20260101, "2026-13-45"], max_input_age_days: ["7", 0, -1, NaN, Infinity], min_coverage: ["0.75", 1.01, -0.1, NaN], min_sources: ["2", 1.5, -1],
  min_required_assessed: ["3", 2.5, -1], min_history_days: ["30", -1, NaN] })) {
  const r = values.map((v) => { const doc = { ...params, onboarding: { ...params.onboarding, [key]: v } }; return [decide(base, doc), onboardingProblems(doc.onboarding)]; });
  check(`a set ${key} that cannot be applied (${values.map(String).join(", ")}) is named, and the class is not ready`,
    r.every(([d, p]) => d.overall === null && d.reasons[0] === "class_model_not_ready" && eq(p, ["onboarding_value_invalid:" + key])), r);
}
check("usable and unset thresholds are no problem", onboardingProblems(params.onboarding).length === 0 && onboardingProblems(Object.fromEntries(Object.keys(params.onboarding).map((k) => [k, null]))).length === 0 &&
  onboardingProblems({ ...params.onboarding, min_coverage: 0, min_sources: 0, min_history_days: 0, min_required_assessed: 0 }).length === 0);
// Inputs that cannot be applied withhold: none of them may pass a comparison by being converted or by being unreadable.
for (const expires_at of ["soon", undefined, null]) check(`a withholding override whose expiry is ${JSON.stringify(expires_at) ?? "left out"} still withholds`,
  decide({ ...base, override: { withhold: true, reason: "x", expires_at } }, params).reasons[0] === "override_withholding");
check("an override ends at its expiry, not before", decide({ ...base, override: { withhold: true, reason: "x", expires_at: base.now } }, params).state === "rated" &&
  decide({ ...base, override: { withhold: true, reason: "x", expires_at: new Date(Date.parse(base.now) + 1).toISOString() } }, params).state === "withheld");
for (const [key, values] of Object.entries({ coverage: [1.01, "1", true, NaN, Infinity, null, undefined], sources: ["5", 2.5, true, Infinity, null, undefined], history_days: ["400", true, Infinity, null, undefined] }))
  check(`a ${key} of ${values.map(String).join(", ")} meets no threshold`, values.every((v) => { const r = decide({ ...base, [key]: v }, params); return r.overall === null && r.reasons[0] === "below_onboarding_threshold"; }));
{
  const twice = (a, b) => decide({ ...base, dimensions: [...base.dimensions.filter((d) => d.key !== "governance"), ...[a, b].map((severity) => ({ key: "governance", state: "assessed", severity, as_of: base.now }))] }, params);
  check("a dimension given twice is a conflict, in either order", eq(twice(5, 95), twice(95, 5)) && twice(5, 95).overall === null && twice(5, 95).reasons[0] === "sources_in_conflict", twice(5, 95));
}
check("the dated base input is still rated (the date rule adds no other refusal)", decide(base, params).state === "rated");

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

// ── exact boundaries: a stated minimum is met by exactly that value ─────────
{
  const states = (key, values) => values.map((v) => decide({ ...base, [key]: v }, params).state).join();
  check("history of exactly the minimum meets it, one day less does not", states("history_days", [30, 29]) === "rated,partially_assessed", states("history_days", [30, 29]));
  check("coverage and source count of exactly the minimum meet it", states("coverage", [0.75, 0.7499]) === "rated,partially_assessed" && states("sources", [2, 1]) === "rated,partially_assessed");
  const doc = (ms) => ({ ...params, dimensions: { ...params.dimensions, standalone: ["liquidity"] }, onboarding: { ...params.onboarding, effective_from: new Date(Date.parse(NOW) + ms).toISOString() } });
  const shownBand = (ms) => decide({ ...base, model: { ...model, gate_passed: false } }, doc(ms)).dimensions[0].band;
  check("thresholds take effect at their stated time, not after it", shownBand(0) !== null && shownBand(1) === null, [shownBand(0), shownBand(1)]);
  check("a shown dimension keeps the date of its data", decide(base, params).dimensions.every((d) => d.as_of === dims.find((x) => x.key === d.key).as_of));
  const table = (o) => bandTableProblems({ ...REFERENCE_BANDS, ...o });
  const { scale, bands } = REFERENCE_BANDS;
  check("a band table with a fractional limit or floor, or without a scale, is refused", table({ scale: { ...scale, max: 100.5 } }).includes("scale_invalid") && table({ scale: { ...scale, min: -0.5 } }).includes("scale_invalid")
    && table({ bands: bands.map((b, i) => (i ? b : { ...b, floor: b.floor + 0.5 })) }).join() === "floor_outside_scale" && table({ scale: undefined }).join() === "band_table_malformed");
  const weights = { liquidity: 1, concentration: 1, governance: 0 };
  check("a required dimension with a weight of 0 is not weighted", aggregationProblems({ ...params, aggregation: { method: "weighted_mean", weights, non_compensating: ["liquidity"] } }).join() === "aggregation_weight_missing:governance");
}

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
check('methodology band table uses "Not scored"', meth.includes("**Not scored** | — | [See §1.7](#when-we-do-not-produce-a-score) |"));
check("spec states the abstention contract version and hash", spec.includes("Contract version: `" + ABSTENTION_CONTRACT.version + "`") && spec.includes(ABSTENTION_CONTRACT.hash));
check("spec describes non_compensating and standalone", spec.includes("`non_compensating`") && spec.includes("`aggregation_non_compensating_undeclared`") && spec.includes("`standalone`"));
check('the legacy API value score_band: "unscored" is still documented', read("api.md").includes('"unscored"'));

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
