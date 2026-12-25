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
    id: "baseline.liquidity", version: "2",
    input: { dataset: "depth_usd_2pct", unit: "USD", measure: "executable depth within 2% of mid (USD)", trade_size: "2% price impact", value_field: "value" },
    freshness: { max_age_ms: 2 * DAY },
    direction: "lower_value_is_riskier",
    abstain_when: ["no_record", "unavailable", "stale", "value_not_stored", "non_numeric", "negative", "unit_mismatch", "conflicting_sources"],
  }),
  volatility: Object.freeze({
    id: "baseline.volatility", version: "2",
    input: { dataset: "price_usd", unit: "USD", measure: "trailing realised volatility of daily log returns", window_days: 30, min_return_share: 0.8 },
    freshness: { max_age_ms: 2 * DAY },
    direction: "higher_value_is_riskier",
    return_rule: "both prices from one source, one day apart",
    abstain_when: ["no_record", "stale", "insufficient_returns", "unit_mismatch", "conflicting_sources"],
  }),
  market_cap: Object.freeze({
    id: "baseline.market_cap", version: "2",
    input: { dataset: "circulating_market_cap_usd", unit: "USD", measure: "circulating_market_cap", value_format: "cap-math exact decimal string (#163)" },
    freshness: { max_age_ms: 2 * DAY },
    direction: "lower_value_is_riskier",
    abstain_when: ["no_record", "unavailable", "stale", "not_computed", "value_not_stored", "non_numeric", "unit_mismatch", "conflicting_sources"],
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

const USABLE = new Set(["observed", "observed_zero"]);

/**
 * The latest value of one input, with the two questions valueAt() leaves to its caller (#251):
 * is it in the unit the descriptor states, and do the sources that report the latest time agree?
 * A source with a usable value is read before one that reports a gap at the same time.
 */
function latestInput(archive, subject_id, descriptor, decision_time, onRead, same = (a, b) => a === b) {
  const { dataset, unit } = descriptor.input;
  const rows = observationsAsOf(archive, decision_time, { subject_id, dataset, observed_before: decision_time }, { onRead });
  const last = rows.reduce((m, e) => (e.observed_at > m ? e.observed_at : m), "");
  const usable = rows.filter((e) => e.observed_at === last && USABLE.has(e.status));
  const v = valueAt(archive, { subject_id, dataset, source: usable[0]?.source ?? null }, decision_time, { max_age_ms: descriptor.freshness.max_age_ms, onRead });
  let problem = null;
  if (usable.some((e) => e.unit !== unit)) problem = "unit_mismatch";
  // Compared by hash where the licence forbids storing the value, so a hidden disagreement still counts.
  else if (usable.some((e) => (e.value === null || usable[0].value === null ? e.value_hash !== usable[0].value_hash : !same(e.value, usable[0].value)))) problem = "conflicting_sources";
  return { v, rows, problem };
}

/** Liquidity baseline: rank by point-in-time depth; shallower is riskier. */
export function liquidityBaseline(archive, { universe, decision_time, onRead = null, descriptor = DESCRIPTORS.liquidity }) {
  const ids = universeAt(archive, universe, decision_time, onRead);
  const ok = [];
  const abstained = [];
  for (const subject_id of ids) {
    const { v, problem } = latestInput(archive, subject_id, descriptor, decision_time, onRead);
    if (!USABLE.has(v.status)) { abstained.push({ subject_id, reason: abstainReason(v) }); continue; }
    if (problem) { abstained.push({ subject_id, reason: problem }); continue; }
    if (v.value === null) { abstained.push({ subject_id, reason: "value_not_stored" }); continue; }
    if (typeof v.value !== "number" || !Number.isFinite(v.value)) { abstained.push({ subject_id, reason: "non_numeric" }); continue; }
    if (v.value < 0) { abstained.push({ subject_id, reason: "negative" }); continue; }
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
  const { window_days, min_return_share } = descriptor.input;
  const ids = universeAt(archive, universe, decision_time, onRead);
  const start = new Date(Date.parse(decision_time) - window_days * DAY).toISOString();
  const ok = [];
  const abstained = [];
  for (const subject_id of ids) {
    const { v: latest, rows: known, problem } = latestInput(archive, subject_id, descriptor, decision_time, onRead);
    // A gap record on the latest date is no fresher than no record at all: the age that
    // counts is the last usable price's, or a dead feed that still reports would rank (#251).
    const carriedTooOld = latest.carried ? latest.carried.age_ms > descriptor.freshness.max_age_ms : false;
    if (latest.status === "stale" || carriedTooOld) { abstained.push({ subject_id, reason: "stale" }); continue; }
    if (latest.reason === "no_record") { abstained.push({ subject_id, reason: "no_record" }); continue; }
    if (problem) { abstained.push({ subject_id, reason: problem }); continue; }
    // Usable prices by time, then by source: a return never spans two sources, whose difference is not a price move.
    const days = new Map();
    let windowProblem = null;
    for (const e of known) {
      if (e.observed_at < start || e.status !== "observed" || !Number.isFinite(e.value) || !(e.value > 0)) continue;
      if (e.unit !== descriptor.input.unit) { windowProblem ??= "unit_mismatch"; continue; }
      const day = days.get(e.observed_at) ?? days.set(e.observed_at, new Map()).get(e.observed_at);
      if ([...day.values()].some((p) => p !== e.value)) windowProblem ??= "conflicting_sources";
      day.set(e.source, e.value);
    }
    if (windowProblem) { abstained.push({ subject_id, reason: windowProblem }); continue; }
    const times = [...days.keys()].sort();
    const rets = [];
    for (let i = 1; i < times.length; i++) {
      if (Date.parse(times[i]) - Date.parse(times[i - 1]) !== DAY) continue;
      const before = days.get(times[i - 1]);
      const after = days.get(times[i]);
      const source = [...after.keys()].find((k) => before.has(k));
      if (source !== undefined) rets.push(Math.log(after.get(source) / before.get(source)));
    }
    if (rets.length < Math.ceil(min_return_share * window_days) || rets.length < 2) { abstained.push({ subject_id, reason: "insufficient_returns" }); continue; }
    const mean = rets.reduce((s, x) => s + x, 0) / rets.length;
    const sd = Math.sqrt(rets.reduce((s, x) => s + (x - mean) ** 2, 0) / (rets.length - 1));
    ok.push({ subject_id, value: Number(sd.toFixed(12)), returns: rets.length });
  }
  ok.sort((a, b) => b.value - a.value || (a.subject_id < b.subject_id ? -1 : 1));
  return envelope(descriptor, { universe, decision_time }, competitionRanks(ok, (a, b) => a.value === b.value), abstained);
}

/** "5" and "5.000" are one cap; two values that are not decimals agree only when identical. */
const sameCap = (a, b) => a === b || (capSortKey(String(a)) !== null && capSortKey(String(a)) === capSortKey(String(b)));

/** Market-cap baseline: rank by point-in-time circulating cap; smaller is riskier. */
export function marketCapBaseline(archive, { universe, decision_time, onRead = null, descriptor = DESCRIPTORS.market_cap }) {
  const ids = universeAt(archive, universe, decision_time, onRead);
  const results = {};
  const early = [];
  for (const subject_id of ids) {
    const { v, problem } = latestInput(archive, subject_id, descriptor, decision_time, onRead, sameCap);
    if (USABLE.has(v.status)) {
      if (problem) { early.push({ subject_id, reason: problem }); continue; }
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
