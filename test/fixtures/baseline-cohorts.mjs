/* Synthetic cohorts for test/baselines.mjs (#251), pit-archive/1 entry shape
 * (#245). Deterministic; describes no real asset.
 *
 * 20 stablecoins b01–b20, 100 days. b01–b05 ("bad") break to a 10% peg loss on
 * days 66–70. Scenarios decide what, before the break, distinguishes them:
 *   size        — bad subjects have the smallest market caps
 *   volatility  — bad subjects have much noisier prices
 *   composite   — only a reserve ratio (which no baseline reads) declines
 * In every scenario b20 has no market-cap (supply) data at all and b19's
 * market cap was last observed on day 5 (stale).
 */
import { labelPegLoss } from "../../scripts/validation/outcomes.mjs";

export const DAY = 86400;
export const day = (d, h = 0) => new Date(Date.UTC(2026, 2, 1 + d, h)).toISOString();
export const UNIVERSE = "synthetic-baseline-20";
export const SUBJECTS = Array.from({ length: 20 }, (_, i) => `ast_b${String(i + 1).padStart(2, "0")}`);
export const BAD = SUBJECTS.slice(0, 5);
export const NO_SUPPLY = "ast_b20";
export const STALE_SUPPLY = "ast_b19";
const wiggle = (i, d) => ((((i + 3) * (d + 7) * 2654435761) >>> 0) % 1000) / 1000 - 0.5; // −0.5 … 0.5

export function buildCohort(scenario) {
  const e = [];
  SUBJECTS.forEach((s, i) => {
    const bad = BAD.includes(s);
    const amp = scenario === "volatility" && bad ? 0.012 : 0.0006 + 0.0002 * ((i * 7) % 5);
    // caps: unrelated to outcome except in the size scenario
    const cap = scenario === "size" && bad ? (1 + i) * 2e6 : 1e8 * (1 + ((i * 3) % 11));
    for (let d = 0; d < 100; d++) {
      let price = 1 + amp * wiggle(i, d);
      if (bad && d >= 66 && d <= 70) price = 0.9;
      e.push({ kind: "observation", subject_id: s, source: "feed_a", dataset: "price_usd", observed_at: day(d), ingested_at: day(d, 1), value: Number(price.toFixed(5)), status: "observed", unit: "USD" });
      if (s !== NO_SUPPLY && !(s === STALE_SUPPLY && d > 5)) {
        e.push({ kind: "observation", subject_id: s, source: "feed_a", dataset: "market_cap_usd", observed_at: day(d), ingested_at: day(d, 1), value: cap, status: "observed", unit: "USD" });
      }
      e.push({ kind: "observation", subject_id: s, source: "feed_b", dataset: "depth_usd_100000", observed_at: day(d), ingested_at: day(d, 1), value: cap / 100, status: "observed", unit: "USD" });
      const rr = scenario === "composite" && bad && d >= 20 ? 1 - 0.004 * (d - 19) : 1.02;
      e.push({ kind: "observation", subject_id: s, source: "attestor", dataset: "reserve_ratio", observed_at: day(d), ingested_at: day(d, 2), value: Number(rr.toFixed(4)), status: "observed", unit: "ratio" });
    }
    e.push({ kind: "membership", universe: UNIVERSE, subject_id: s, valid_from: day(0), valid_to: null, end_reason: null, ingested_at: day(0) });
  });
  return e;
}

export function pegOutcome(entries, s) {
  const series = entries.filter((x) => x.kind === "observation" && x.subject_id === s && x.dataset === "price_usd")
    .sort((a, b) => (a.observed_at < b.observed_at ? -1 : 1)).map((x) => ({ t: x.observed_at, price: x.value }));
  return labelPegLoss(series, { deviation: 0.05, min_duration_seconds: DAY }).map((x) => ({ ...x, subject: s }));
}

/** Synthetic class model: severity from reserve-ratio shortfall; the composite scenario rewards it. */
export const reserveModel = {
  id: "synthetic-reserve", version: "0.0.1", params_hash: "sha256:fixture-reserve",
  score(view, s) {
    const pts = view.series(s, "reserve_ratio", { since: new Date(Date.parse(view.decision_time) - 3 * DAY * 1000).toISOString() });
    if (!pts.length) return { severity: null, abstained: true, reason: "insufficient_history" };
    return { severity: Math.max(0, Math.min(100, Math.round((1.02 - pts[pts.length - 1].value) * 500))), abstained: false };
  },
};

export const ONE_REGIME = { version: "regimes-single-0.1", frozen: true, labels: ["all"], classify: () => "all" };

export function spec(overrides = {}) {
  return {
    model: reserveModel, universe: UNIVERSE, class_of: () => "stablecoin",
    folds: [{ id: "f1", train: { start: day(0), end: day(24) }, test: { start: day(40), end: day(64) } }],
    step_seconds: DAY, embargo_seconds: 15 * DAY, horizon_seconds: 14 * DAY,
    regimes: ONE_REGIME, warning_rule: { min_severity: 15, dedupe_seconds: 7 * DAY },
    outcome: { definition_version: "fixture-peg-5pct-1d", label: pegOutcome },
    min_events: 2, min_subjects: 6, data_range: { start: day(0), end: day(99) },
    ...overrides,
  };
}
