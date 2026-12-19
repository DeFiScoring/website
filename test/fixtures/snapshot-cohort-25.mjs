/* Synthetic 25-subject stablecoin cohort for test/snapshot.mjs (#179).
 * Every value here is invented for tests; none describes a real asset.
 */
import { REFERENCE_BANDS } from "../../worker/lib/asset-bands.js";
import { CARD_HEADINGS, NEGATIVE_FIXTURE_KINDS } from "../../worker/lib/class-gate.js";

export const COHORT = "synthetic-stablecoins-25";
export const SUBJECTS = Array.from({ length: 25 }, (_, i) => ({ subject_type: "asset", subject_id: `asset:synthetic/stable-${String(i + 1).padStart(2, "0")}` }));

export const PARAMS = {
  quantity: "risk_severity", direction: "higher_is_more_risk", horizon: "P30D",
  severity_scale: { min: 0, max: 100 }, bands: REFERENCE_BANDS.bands.map((b) => ({ ...b })), hysteresis: 0,
  dimensions: { required: ["peg", "concentration"], optional: [] },
  aggregation: { method: "worst_of" },
  // Synthetic thresholds for fixtures only; published thresholds are unset.
  onboarding: { min_required_assessed: 2, min_coverage: 0.5, min_sources: 2, max_input_age_days: 7, min_history_days: 30, effective_from: "2026-01-01" },
};

/** Synthetic evaluator: peg severity from price-consensus deviation, concentration from top-10 share. */
export function evaluator(params, features) {
  const by = Object.fromEntries(features.map((f) => [f.feature_key, f]));
  const dim = (key, f, fn) => {
    if (!f) return { key, state: "insufficient" };
    if (f.status === "conflicting") return { key, state: "conflicting" };
    if (f.value_text == null || !["observed", "partial", "stale"].includes(f.status)) return { key, state: "insufficient" };
    // Dated by its feature's window end: an undated dimension reads as stale (#178).
    return { key, state: "assessed", severity: Math.max(0, Math.min(100, fn(f.value_text))), as_of: f.window_end, top_features: [f.feature_key] };
  };
  return [
    dim("peg", by.price_consensus, (v) => Math.round(Math.abs(1 - Number(v)) * 2000)),
    dim("concentration", by.top10_share, (v) => Math.round(Number(v) * 100)),
  ];
}

/** Per-subject synthetic inputs for one run. `day` shifts the prices slightly. */
export function inputsFor(i, { day = 0, unavailable = new Set() } = {}) {
  const dev = ((i * 7) % 13) / 1000 + day / 10000; // 0 … 0.012
  const priceA = (1 - dev).toFixed(4);
  const priceB = (1 - dev + 0.0001).toFixed(4);
  const share = (0.2 + ((i * 11) % 50) / 100).toFixed(2);
  return {
    price: [["feed_a", unavailable.has(i) ? null : priceA], ["feed_b", unavailable.has(i) ? null : priceB]],
    share,
  };
}

export const GATE_ARTIFACTS = {
  model_card: { markdown: "# Model card: synthetic stablecoin\n\n" + CARD_HEADINGS.map((h) =>
    `## ${h}\n${h === "Validation status" ? "Not yet validated against outcomes." : `Synthetic fixture text for ${h}.`}\n`).join("\n") },
  exclusions: { items: [{ id: "algorithmic_unbacked", description: "Algorithmic stablecoins with no reserve claim.", reason_code: "subject_excluded" }] },
  source_hierarchy: { features: [{ feature: "price_consensus", sources: ["market_feed"], corroboration_min: 2, tie_break: "higher rank wins", max_age_days: null, on_disagreement: "withhold" }] },
  fixtures: { positive: { count: 1, passed: 1, failed: 0 }, negative: Object.fromEntries(NEGATIVE_FIXTURE_KINDS.map((k) => [k, { count: 1, passed: 1, failed: 0 }])) },
  confidence_rules: { labels: ["Low confidence", "Medium confidence", "High confidence"], factors: ["source_count", "coverage"],
    derivation: "Two agreeing sources and full coverage is High; otherwise Medium; one source is Low.", min_for_overall: "Medium confidence" },
};
