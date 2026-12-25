// Simple liquidity, volatility and market-cap baselines (#251).
// Contract: docs/models/baselines.md.
//
// Each baseline is a registered, versioned "model" that ranks one universe on
// one decision date by a single obvious number, read only through the #245
// as-of interface (validation/lib/pit-archive.js). Pure: no I/O, no clock.
//
//   baseline(archive, { universe, decision_time, onRead }) ->
//     { baseline, version, descriptor_hash, decision_time, universe, direction,
//       ranked: [{ subject_id, value, rank }],   // rank 1 = riskiest
//       abstained: [{ subject_id, reason }],     // never ranked last
//       counts: { universe, ranked, abstained } }
//
// Comparison against a class model (same universe, dates, outcomes, paired
// interval) is the walk-forward runner's job (#248); these functions are what
// it calls. Outputs on synthetic fixtures are not ratings and support no
// conclusion about any real asset.
import { contentHash } from "./canonical.js";
import { cohortAsOf, observationsAsOf, valueAt } from "./pit-archive.js";

const DAY = 86400000;

// Versioned input descriptors. Changing any field changes descriptor_hash;
// validation/baselines/descriptors.json pins the hash per version, and the
// test fails if a descriptor changes without a new version.
export const DESCRIPTORS = Object.freeze({
  liquidity: Object.freeze({
    id: "baseline.liquidity", version: "1",
    input: { dataset: "depth_usd_2pct", unit: "USD", measure: "executable depth within 2% of mid (USD)", trade_size: "2% price impact", value_field: "value" },
    freshness: { max_age_ms: 2 * DAY },
    direction: "lower_value_is_riskier",
    abstain_when: ["no_record", "unavailable", "stale", "value_not_stored", "non_numeric"],
  }),
  volatility: Object.freeze({
    id: "baseline.volatility", version: "1",
    input: { dataset: "price_usd", unit: "USD", measure: "trailing realised volatility of daily log returns", window_days: 30, min_return_share: 0.8 },
    freshness: { max_age_ms: 2 * DAY },
    direction: "higher_value_is_riskier",
    abstain_when: ["no_record", "stale", "insufficient_returns"],
  }),
  market_cap: Object.freeze({
    id: "baseline.market_cap", version: "1",
    input: { dataset: "circulating_market_cap_usd", unit: "USD", measure: "circulating_market_cap", value_format: "cap-math exact decimal string (#163)" },
    freshness: { max_age_ms: 2 * DAY },
    direction: "lower_value_is_riskier",
    abstain_when: ["no_record", "unavailable", "stale", "not_computed", "value_not_stored"],
  }),
});

export function descriptorHash(d) {
  return contentHash(d);
}

// ── exact decimal ordering for cap values (#163 cap-math sortKey shape) ─────
const DEC_RE = /^(0|[1-9]\d*)(\.\d+)?$/;
export function capSortKey(exact) {
  if (typeof exact !== "string" || !DEC_RE.test(exact)) return null;
  const [int, frac = ""] = exact.split(".");
  if (int.length > 999 || frac.length > 96) return null;
  return String(int.length).padStart(3, "0") + int + frac.padEnd(96, "0");
}

/**
 * Rank cap results in the #163 cap-math shape ({ status, exact, sortKey? }).
 * Only "computed" and "observed-zero" are ranked; anything else abstains with
 * its status as the reason. Ordering uses sortKey, never a float.
 */
export function rankCapResults(bySubject) {
  const ok = [];
  const abstained = [];
  for (const [subject_id, r] of Object.entries(bySubject).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (!r || (r.status !== "computed" && r.status !== "observed-zero")) {
      abstained.push({ subject_id, reason: r ? `not_computed:${r.status}` : "no_record" });
      continue;
    }
    const key = r.sortKey ?? capSortKey(r.exact);
    if (!key) { abstained.push({ subject_id, reason: "non_numeric" }); continue; }
    ok.push({ subject_id, value: r.exact, key });
  }
  // lower cap is riskier: ascending
  ok.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.subject_id < b.subject_id ? -1 : 1));
  return { ranked: competitionRanks(ok, (a, b) => a.key === b.key).map(({ key, ...r }) => r), abstained };
}

function competitionRanks(sortedRiskiestFirst, equal) {
  let rank = 0;
  return sortedRiskiestFirst.map((r, i) => {
    if (i === 0 || !equal(sortedRiskiestFirst[i - 1], r)) rank = i + 1;
    return { ...r, rank };
  });
}

function universeAt(archive, universe, decision_time, onRead) {
  return cohortAsOf(archive, universe, decision_time.slice(0, 10), { knowledge_time: decision_time, onRead }).active.map((s) => s.subject_id);
}

function envelope(d, { universe, decision_time }, ranked, abstained) {
  return {
    baseline: d.id,
    version: d.version,
    descriptor_hash: descriptorHash(d),
    decision_time,
    universe,
    direction: d.direction,
    ranked,
    abstained,
    counts: { universe: ranked.length + abstained.length, ranked: ranked.length, abstained: abstained.length },
  };
}

function abstainReason(v) {
  if (v.status === "stale") return "stale";
  if (v.reason === "no_record") return "no_record";
  return v.status === "unavailable" ? "unavailable" : v.status;
}

/** Liquidity baseline: rank by point-in-time depth; shallower is riskier. */
export function liquidityBaseline(archive, { universe, decision_time, onRead = null, descriptor = DESCRIPTORS.liquidity }) {
  const ids = universeAt(archive, universe, decision_time, onRead);
  const ok = [];
  const abstained = [];
  for (const subject_id of ids) {
    const v = valueAt(archive, { subject_id, dataset: descriptor.input.dataset }, decision_time, { max_age_ms: descriptor.freshness.max_age_ms, onRead });
    if (v.status !== "observed" && v.status !== "observed_zero") { abstained.push({ subject_id, reason: abstainReason(v) }); continue; }
    if (v.value === null) { abstained.push({ subject_id, reason: "value_not_stored" }); continue; }
    if (typeof v.value !== "number" || !Number.isFinite(v.value)) { abstained.push({ subject_id, reason: "non_numeric" }); continue; }
    ok.push({ subject_id, value: v.value });
  }
  ok.sort((a, b) => a.value - b.value || (a.subject_id < b.subject_id ? -1 : 1));
  return envelope(descriptor, { universe, decision_time }, competitionRanks(ok, (a, b) => a.value === b.value), abstained);
}

/**
 * Volatility baseline: sample standard deviation of daily log returns over
 * the window ending at decision time. Returns need two consecutive usable
 * daily observations; a gap breaks the pair rather than being bridged.
 */
export function volatilityBaseline(archive, { universe, decision_time, onRead = null, descriptor = DESCRIPTORS.volatility }) {
  const { window_days, min_return_share, dataset } = descriptor.input;
  const ids = universeAt(archive, universe, decision_time, onRead);
  const start = new Date(Date.parse(decision_time) - window_days * DAY).toISOString();
  const ok = [];
  const abstained = [];
  for (const subject_id of ids) {
    const latest = valueAt(archive, { subject_id, dataset }, decision_time, { max_age_ms: descriptor.freshness.max_age_ms, onRead });
    // A gap record on the latest date is no fresher than no record at all: the age that
    // counts is the last usable price's, or a dead feed that still reports would rank (#251).
    const carriedTooOld = latest.carried ? latest.carried.age_ms > descriptor.freshness.max_age_ms : false;
    if (latest.status === "stale" || carriedTooOld) { abstained.push({ subject_id, reason: "stale" }); continue; }
    if (latest.reason === "no_record") { abstained.push({ subject_id, reason: "no_record" }); continue; }
    const rows = observationsAsOf(archive, decision_time, { subject_id, dataset, observed_before: decision_time }, { onRead })
      .filter((e) => e.observed_at >= start)
      .sort((a, b) => (a.observed_at < b.observed_at ? -1 : 1));
    const rets = [];
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1];
      const b = rows[i];
      if (Date.parse(b.observed_at) - Date.parse(a.observed_at) !== DAY) continue;
      if (a.status !== "observed" || b.status !== "observed" || !(a.value > 0) || !(b.value > 0)) continue;
      rets.push(Math.log(b.value / a.value));
    }
    if (rets.length < Math.ceil(min_return_share * window_days) || rets.length < 2) { abstained.push({ subject_id, reason: "insufficient_returns" }); continue; }
    const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / (rets.length - 1));
    ok.push({ subject_id, value: Number(sd.toFixed(12)), returns: rets.length });
  }
  ok.sort((a, b) => b.value - a.value || (a.subject_id < b.subject_id ? -1 : 1));
  return envelope(descriptor, { universe, decision_time }, competitionRanks(ok, (a, b) => a.value === b.value), abstained);
}

/** Market-cap baseline: rank by point-in-time circulating cap; smaller is riskier. */
export function marketCapBaseline(archive, { universe, decision_time, onRead = null, descriptor = DESCRIPTORS.market_cap }) {
  const ids = universeAt(archive, universe, decision_time, onRead);
  const results = {};
  const early = [];
  for (const subject_id of ids) {
    const v = valueAt(archive, { subject_id, dataset: descriptor.input.dataset }, decision_time, { max_age_ms: descriptor.freshness.max_age_ms, onRead });
    if (v.status === "observed" || v.status === "observed_zero") {
      if (v.value === null) { early.push({ subject_id, reason: "value_not_stored" }); continue; }
      results[subject_id] = { status: v.status === "observed_zero" ? "observed-zero" : "computed", exact: String(v.value) };
    } else if (v.status === "stale") {
      early.push({ subject_id, reason: "stale" });
    } else {
      results[subject_id] = v.reason === "no_record" ? null : { status: v.reason || v.status };
    }
  }
  const { ranked, abstained } = rankCapResults(results);
  const all = [...early, ...abstained].sort((a, b) => (a.subject_id < b.subject_id ? -1 : 1));
  return envelope(descriptor, { universe, decision_time }, ranked, all);
}

export const BASELINES = Object.freeze({
  liquidity: liquidityBaseline,
  volatility: volatilityBaseline,
  market_cap: marketCapBaseline,
});

/** Spearman rank correlation (average ranks for ties). Used by fixture checks. */
export function spearman(xs, ys) {
  const rank = (v) => {
    const idx = v.map((x, i) => [x, i]).sort((a, b) => a[0] - b[0]);
    const r = new Array(v.length);
    for (let i = 0; i < idx.length;) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
      for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
      i = j + 1;
    }
    return r;
  };
  const rx = rank(xs), ry = rank(ys);
  const n = xs.length;
  const mx = rx.reduce((s, x) => s + x, 0) / n, my = ry.reduce((s, x) => s + x, 0) / n;
  let num = 0, dx = 0, dy = 0;
  for (let i = 0; i < n; i++) { num += (rx[i] - mx) * (ry[i] - my); dx += (rx[i] - mx) ** 2; dy += (ry[i] - my) ** 2; }
  return dx && dy ? num / Math.sqrt(dx * dy) : 0;
}
