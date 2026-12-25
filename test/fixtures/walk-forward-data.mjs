/* Synthetic archive for test/walk-forward.mjs (#248) in the pit-archive/1
 * entry shape (#245). Deterministic, no randomness. Describes no real asset.
 *
 * 16 stablecoins (s01–s16) and 8 protocol tokens (t01–t08), daily prices for
 * 120 days. s13–s16 drift to a 2% deviation on days 60–64, break to 10% on
 * days 66–70, and are delisted on day 75 (membership ends, learned that day).
 * s05 has a one-day 2.5% dip on day 40 with no event. A planted leak dataset
 * `future_outcome` carries the outcome for each day but is only ingested 30
 * days later.
 */
import { labelPegLoss } from "../../scripts/validation/outcomes.mjs";

export const DAY = 86400;
export const day = (d, h = 0) => new Date(Date.UTC(2026, 0, 1 + d, h)).toISOString();
export const UNIVERSE = "synthetic-top-24";
export const STABLES = Array.from({ length: 16 }, (_, i) => `ast_s${String(i + 1).padStart(2, "0")}`);
export const TOKENS = Array.from({ length: 8 }, (_, i) => `ast_t${String(i + 1).padStart(2, "0")}`);
export const BAD = STABLES.slice(12);
export const classOf = (s) => (s.startsWith("ast_s") ? "stablecoin" : "protocol_token");

function stablePrice(i, d) {
  const s = STABLES[i];
  if (BAD.includes(s)) {
    if (d >= 60 && d <= 64) return 1 - 0.004 * (d - 59);       // 0.996 … 0.980
    if (d >= 66 && d <= 70) return 0.9;
    if (d === 65 || (d > 70 && d < 75)) return 0.97;
  }
  if (s === "ast_s05" && d === 40) return 0.975;
  return 1 - (((i + 1) * (d + 3)) % 7) / 2500;                  // within 0.3%
}

export function buildEntries() {
  const entries = [];
  for (let d = 0; d < 120; d++) {
    STABLES.forEach((s, i) => entries.push({ kind: "observation", subject_id: s, source: "feed_a", dataset: "price_usd",
      observed_at: day(d), ingested_at: day(d, 1), value: Number(stablePrice(i, d).toFixed(4)), status: "observed", unit: "USD" }));
    TOKENS.forEach((s, i) => entries.push({ kind: "observation", subject_id: s, source: "feed_a", dataset: "price_usd",
      observed_at: day(d), ingested_at: day(d, 1), value: Number((10 + ((i * 3 + d) % 11) / 10).toFixed(2)), status: "observed", unit: "USD" }));
  }
  for (const s of [...STABLES, ...TOKENS]) {
    entries.push({ kind: "membership", universe: UNIVERSE, subject_id: s, valid_from: day(0), valid_to: null, end_reason: null, ingested_at: day(0) });
  }
  for (const s of BAD) {
    entries.push({ kind: "membership", universe: UNIVERSE, subject_id: s, valid_from: day(0), valid_to: day(75), end_reason: "delisted", ingested_at: day(75, 2) });
  }
  // Planted leak: the outcome, observed "as of" each day but only knowable 30 days later.
  for (const s of BAD) for (let d = 50; d < 70; d++) {
    entries.push({ kind: "observation", subject_id: s, source: "labeller", dataset: "future_outcome",
      observed_at: day(d), ingested_at: day(d + 30), value: 1, status: "observed", unit: "flag" });
  }
  return entries;
}

/** Outcome labelling (#249) from the full archive: peg loss beyond 5% for at least one day. */
export function pegOutcome(entries, s) {
  if (classOf(s) !== "stablecoin") return [];
  const latest = new Map();
  for (const e of entries) {
    if (e.kind !== "observation" || e.subject_id !== s || e.dataset !== "price_usd") continue;
    const p = latest.get(e.observed_at);
    if (!p || e.ingested_at > p.ingested_at) latest.set(e.observed_at, e);
  }
  const series = [...latest.values()].sort((a, b) => (a.observed_at < b.observed_at ? -1 : 1)).map((e) => ({ t: e.observed_at, price: e.value }));
  return labelPegLoss(series, { deviation: 0.05, min_duration_seconds: DAY }).map((e) => ({ ...e, subject: s }));
}

/** Synthetic model: severity = max |1 − price| over the last 3 known days × 1000, clamped; abstains off-class or on thin data. */
export const peggedModel = {
  id: "synthetic-peg", version: "0.0.1", params_hash: "sha256:fixture",
  score(view, s) {
    if (classOf(s) !== "stablecoin") return { severity: null, abstained: true, reason: "not_applicable" };
    const since = new Date(Date.parse(view.decision_time) - 4 * DAY * 1000).toISOString();
    const pts = view.series(s, "price_usd", { since });
    if (pts.length < 3) return { severity: null, abstained: true, reason: "insufficient_history" };
    const dev = Math.max(...pts.slice(-3).map((p) => Math.abs(1 - p.value)));
    return { severity: Math.min(100, Math.round(dev * 1000)), abstained: false };
  },
};

export const REGIMES = {
  version: "regimes-0.1", frozen: true, labels: ["calm", "stress"], params: { deviation: 0.01, share: 0.2 },
  classify(view, members, params) {
    const stables = members.filter((s) => classOf(s) === "stablecoin");
    let off = 0;
    for (const s of stables) {
      const pts = view.series(s, "price_usd", { since: new Date(Date.parse(view.decision_time) - DAY * 1000).toISOString() });
      if (pts.length && Math.abs(1 - pts[pts.length - 1].value) > params.deviation) off++;
    }
    return stables.length && off / stables.length >= params.share ? "stress" : "calm";
  },
};

export function baseSpec(overrides = {}) {
  return {
    model: peggedModel, universe: UNIVERSE, class_of: classOf,
    folds: [
      { id: "f1", train: { start: day(0), end: day(29) }, test: { start: day(45), end: day(74) } },
      { id: "f2", train: { start: day(0), end: day(59) }, test: { start: day(75), end: day(104) } },
    ],
    step_seconds: DAY, embargo_seconds: 15 * DAY, horizon_seconds: 14 * DAY,
    regimes: REGIMES, warning_rule: { min_severity: 15, dedupe_seconds: 7 * DAY },
    outcome: { definition_version: "fixture-peg-5pct-1d", label: pegOutcome },
    min_events: 2, min_subjects: 6,
    data_range: { start: day(0), end: day(119) },
    ...overrides,
  };
}
