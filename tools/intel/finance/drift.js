/* Population and score drift (INT-048, DeFiScoring/website#1116).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 * Compares a reference window with a current window, per feature
 * (population drift) and for the score (score drift). Two statistics:
 *
 *   PSI (population stability index) = Σ_i (c_i − r_i) · ln(c_i / r_i)
 *     Binning: interior cut points are reference quantiles,
 *       cut_k = sorted_ref[ceil(k·n/B) − 1], k = 1..B−1, duplicates removed,
 *     unless explicit `edges` (ascending interior cut points) are given.
 *     A value x falls in bin j = number of cut points strictly below x, so the
 *     first bin is (−∞, cut_1] and the last (cut_last, +∞).
 *     r_i and c_i are bin shares; a share of 0 is replaced by `epsilon`
 *     (default 1e-4) before the logarithm, so empty bins stay finite.
 *   KS (two-sample Kolmogorov–Smirnov statistic), exact:
 *     max over x of |F_ref(x) − F_cur(x)| = max |i·m − j·n| / (n·m),
 *     the same construction as worker/lib/model-monitoring.js ksExact, with
 *     the numerator and denominator kept.
 *
 * Values are rounded to ROUND_DP (9) decimal places in the output; tests
 * compare hand-computed answers within TOLERANCE (1e-9). Computation is
 * deterministic: inputs are sorted copies, sums run in bin order.
 *
 * Thresholds are inputs. With no measured limit an indicator's status is
 * limit_not_set (same vocabulary as model-monitoring INDICATOR_STATUS); the
 * defaults are PENDING, exactly as model-monitoring does. Nothing here
 * claims what a "safe" PSI or KS is.
 */
import { MethodologyError, canonicalJson, digest, plainSnapshot, trySnapshot, isIsoTime } from "./methodology.js";

export const DRIFT_SCHEMA = "intel.drift-scan/2";
export const ROUND_DP = 9;
export const TOLERANCE = 1e-9;
export const DEFAULT_BINS = 10;
export const DEFAULT_EPSILON = 1e-4;
export const MAX_SAMPLES = 1000000;

/* Mirror of worker/lib/model-monitoring.js PENDING and INDICATOR_STATUS (cross-checked in tests). */
export const PENDING = Object.freeze({ value: null, pending: "to be set after baseline measurement", source: null });
export const INDICATOR_STATUS = Object.freeze({
  within_limits: "within limits", breached: "breached", limit_not_set: "limit not set", insufficient_history: "insufficient history",
});
export const DEFAULT_THRESHOLDS = Object.freeze({ psi: PENDING, ks: PENDING });

export class DriftError extends Error {
  constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.code = code; }
}

const round = (x) => Number(x.toFixed(ROUND_DP));
const asc = (a, b) => a - b;

function samples(xs, name) {
  if (!Array.isArray(xs)) throw new DriftError("samples_not_array", name);
  if (xs.length > MAX_SAMPLES) throw new DriftError("samples_too_many", name);
  for (const x of xs) if (typeof x !== "number" || !Number.isFinite(x)) throw new DriftError("non_finite_sample", name);
  return [...xs].sort(asc);
}

/** Interior cut points from reference quantiles. */
export function quantileEdges(reference, bins = DEFAULT_BINS) {
  if (!Number.isSafeInteger(bins) || bins < 2 || bins > 1000) throw new DriftError("bins_invalid");
  const s = samples(reference, "reference");
  if (!s.length) return [];
  const n = s.length;
  const cuts = [];
  for (let k = 1; k < bins; k++) cuts.push(s[Math.ceil((k * n) / bins) - 1]);
  return [...new Set(cuts)].sort(asc);
}

/* Number of cut points strictly below x (binary search). */
function binOf(x, edges) {
  let lo = 0, hi = edges.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (edges[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}

/* PSI from the bin counts: also how a stored record is checked. */
function psiTerms(rc, cc, nr, nc, epsilon) {
  return rc.map((r, i) => {
    const rs = Math.max(r / nr, epsilon), cs = Math.max(cc[i] / nc, epsilon);
    return (cs - rs) * Math.log(cs / rs);
  });
}

/** PSI with its bins. { value, bins: [{ upper, ref_count, cur_count, term }], edges, epsilon } */
export function psi(reference, current, { bins = DEFAULT_BINS, edges = null, epsilon = DEFAULT_EPSILON } = {}) {
  const r = samples(reference, "reference"), c = samples(current, "current");
  if (!r.length || !c.length) return { value: null, bins: [], edges: [], epsilon };
  if (!(typeof epsilon === "number" && epsilon > 0 && epsilon < 1)) throw new DriftError("epsilon_invalid");
  let cuts;
  if (edges != null) {
    const e = samples(edges, "edges");
    if (e.some((x, i) => i && x <= e[i - 1]) || e.length !== edges.length || e.some((x, i) => x !== edges[i])) throw new DriftError("edges_not_ascending");
    cuts = e;
  } else cuts = quantileEdges(r, bins);
  const k = cuts.length + 1;
  const rc = new Array(k).fill(0), cc = new Array(k).fill(0);
  for (const x of r) rc[binOf(x, cuts)]++;
  for (const x of c) cc[binOf(x, cuts)]++;
  const terms = psiTerms(rc, cc, r.length, c.length, epsilon);
  const out = terms.map((term, i) => ({ upper: i < cuts.length ? cuts[i] : null, ref_count: rc[i], cur_count: cc[i], term: round(term) }));
  return { value: round(terms.reduce((x, y) => x + y, 0)), bins: out, edges: cuts, epsilon };
}

/** Exact two-sample KS. { value, numerator, denominator } (value null when a side is empty). */
export function ks(reference, current) {
  const a = samples(reference, "reference"), b = samples(current, "current");
  if (!a.length || !b.length) return { value: null, numerator: null, denominator: null };
  const xs = [...new Set([...a, ...b])].sort(asc);
  let i = 0, j = 0, best = 0;
  for (const x of xs) {
    while (i < a.length && a[i] <= x) i++;
    while (j < b.length && b[j] <= x) j++;
    best = Math.max(best, Math.abs(i * b.length - j * a.length));
  }
  const den = a.length * b.length;
  return { value: round(best / den), numerator: best, denominator: den };
}

/* Exactly PENDING (same keys and values); anything else is read as a limit. */
export const isPending = (l) => l != null && typeof l === "object" && canonicalJson(l) === canonicalJson(PENDING);

/* Problems with one limit. A limit is exactly PENDING, or exactly { max: number >= 0, source: non-empty string }. */
export function limitProblems(l) {
  if (l == null || typeof l !== "object" || Array.isArray(l)) return ["limit_missing"];
  if (isPending(l)) return [];
  const p = Object.keys(l).filter((k) => k !== "max" && k !== "source").sort().map((k) => `limit_unknown_field:${k}`);
  if (typeof l.max !== "number" || !Number.isFinite(l.max) || l.max < 0) p.push("limit_max_invalid");
  if (typeof l.source !== "string" || !l.source.trim()) p.push("limit_without_source");
  return p;
}

/** The status the documented rule gives a statistic. The gate recomputes it, so a stored status is not trusted. */
export function indicatorStatus(value, limit, n_ref, n_cur, min_samples) {
  if (value === null || n_ref < min_samples || n_cur < min_samples) return "insufficient_history";
  if (isPending(limit)) return "limit_not_set";
  return value > limit.max ? "breached" : "within_limits";
}

/**
 * driftScan({ reference: { window, score: [], features: { k: [] } }, current: { … }, thresholds, bins, epsilon, min_samples })
 * thresholds: { psi: PENDING | { max, source }, ks: …, per_indicator?: { "<indicator>": { psi?, ks? } } }
 *   A per-indicator limit replaces the global limit for that statistic only;
 *   every limit, global or per indicator, must be exactly PENDING or
 *   { max, source } (threshold_invalid otherwise). per_indicator may only
 *   name indicators present in the scan.
 * reference/current: { window?: { start, end } (round-trip ISO), score?: [],
 *   features?: { <key>: [] } }; nothing else.
 * Indicators: score, feature:<key> (keys sorted). Each has psi, ks and a
 * status per statistic. Returns a frozen result with drift_hash; never throws
 * (invalid input → { valid: false, problem }).
 */
export function driftScan(input) {
  const s = trySnapshot(input, { maxNodes: MAX_SAMPLES * 4 + 1000 });
  const base = { schema: DRIFT_SCHEMA };
  if (!s.ok) return seal({ ...base, valid: false, problem: s.problem, indicators: [] });
  if (!s.value || typeof s.value !== "object" || Array.isArray(s.value)) return seal({ ...base, valid: false, problem: "not_an_object", indicators: [] });
  const { reference, current, thresholds = DEFAULT_THRESHOLDS, bins = DEFAULT_BINS, epsilon = DEFAULT_EPSILON, min_samples = 1 } = s.value;
  try {
    for (const side of [reference, current]) {
      if (!side || typeof side !== "object" || Array.isArray(side)) throw new DriftError("windows_missing");
      if (Object.keys(side).some((k) => !["window", "score", "features"].includes(k))) throw new DriftError("window_unknown_field");
      if (side.window != null && (!isIsoTime(side.window.start) || !isIsoTime(side.window.end) || Date.parse(side.window.start) > Date.parse(side.window.end) || Object.keys(side.window).length !== 2)) throw new DriftError("window_invalid");
      if (side.score != null && !Array.isArray(side.score)) throw new DriftError("samples_not_array", "score");
      if (side.features != null && (typeof side.features !== "object" || Array.isArray(side.features))) throw new DriftError("features_not_object");
      for (const v of Object.values(side.features || {})) if (!Array.isArray(v)) throw new DriftError("samples_not_array", "feature");
    }
    if (!Number.isSafeInteger(min_samples) || min_samples < 1) throw new DriftError("min_samples_invalid");
    if (!thresholds || typeof thresholds !== "object" || Array.isArray(thresholds)) throw new DriftError("threshold_invalid", "thresholds");
    if (Object.keys(thresholds).some((k) => !["psi", "ks", "per_indicator"].includes(k))) throw new DriftError("threshold_invalid", "unknown_field");
    for (const t of [thresholds.psi, thresholds.ks]) if (limitProblems(t).length) throw new DriftError("threshold_invalid", limitProblems(t).join(","));
    const per = thresholds.per_indicator ?? {};
    if (typeof per !== "object" || Array.isArray(per)) throw new DriftError("threshold_invalid", "per_indicator");
    for (const [name, lim] of Object.entries(per)) {
      if (!lim || typeof lim !== "object" || Array.isArray(lim) || Object.keys(lim).some((k) => k !== "psi" && k !== "ks")) throw new DriftError("threshold_invalid", name);
      for (const st of ["psi", "ks"]) if (lim[st] !== undefined && limitProblems(lim[st]).length) throw new DriftError("threshold_invalid", `${name}:${st}`);
    }
    const pairs = [];
    if (reference.score || current.score) pairs.push(["score", reference.score || [], current.score || []]);
    const keys = [...new Set([...Object.keys(reference.features || {}), ...Object.keys(current.features || {})])].sort();
    for (const k of keys) pairs.push([`feature:${k}`, reference.features?.[k] || [], current.features?.[k] || []]);
    for (const name of Object.keys(per)) if (!pairs.some(([n]) => n === name)) throw new DriftError("threshold_invalid", `unknown_indicator:${name}`);
    const indicators = pairs.map(([name, r, c]) => {
      const lim = { psi: per[name]?.psi ?? thresholds.psi, ks: per[name]?.ks ?? thresholds.ks };
      const p = psi(r, c, { bins, epsilon });
      const k = ks(r, c);
      return {
        indicator: name, n_reference: r.length, n_current: c.length,
        psi: { value: p.value, edges: p.edges, bins: p.bins, status: indicatorStatus(p.value, lim.psi, r.length, c.length, min_samples), limit: lim.psi ?? null },
        ks: { ...k, status: indicatorStatus(k.value, lim.ks, r.length, c.length, min_samples), limit: lim.ks ?? null },
      };
    });
    const breached = indicators.flatMap((i) => ["psi", "ks"].filter((st) => i[st].status === "breached").map((st) => `${i.indicator}:${st}`));
    return seal({
      ...base, valid: true, reference_window: reference.window ?? null, current_window: current.window ?? null,
      method: { bins, epsilon, min_samples, binning: "reference quantiles", round_dp: ROUND_DP },
      indicators, breached,
    });
  } catch (e) {
    if (e instanceof DriftError) return seal({ ...base, valid: false, problem: e.code, indicators: [] });
    if (e instanceof MethodologyError) return seal({ ...base, valid: false, problem: `result_${e.code}`, indicators: [] });
    throw e;
  }
}

function seal(r) {
  const body = plainSnapshot(r, { maxNodes: MAX_SAMPLES * 4 + 1000 });
  return Object.freeze({ ...body, drift_hash: digest(body) });
}

/* Is each value what its stored counts give? */
function valueProblems(i, epsilon) {
  const p = [], count = (x) => Number.isSafeInteger(x) && x >= 0, { psi: s, ks: k, n_reference: nr, n_current: nc } = i;
  if (!count(nr) || !count(nc)) return ["malformed"];
  if (!nr || !nc) return [...(s.value === null ? [] : [`value:${i.indicator}:psi`]), ...(k.value === null ? [] : [`value:${i.indicator}:ks`])];
  const bins = s.bins, sum = (f) => bins.reduce((n, b) => n + b[f], 0);
  if (!Array.isArray(bins) || !bins.length || !Array.isArray(s.edges) || bins.some((b) => !b || !count(b.ref_count) || !count(b.cur_count))) return ["malformed"];
  if (sum("ref_count") !== nr || sum("cur_count") !== nc || bins.length !== s.edges.length + 1 || bins.some((b, j) => b.upper !== (s.edges[j] ?? null))) p.push(`value:${i.indicator}:psi`);
  else if (s.value === null || Math.abs(s.value - psiTerms(bins.map((b) => b.ref_count), bins.map((b) => b.cur_count), nr, nc, epsilon).reduce((x, y) => x + y, 0)) > TOLERANCE) p.push(`value:${i.indicator}:psi`);
  // The two distributions are at least this far apart at a bin edge, so KS cannot be smaller.
  let r = 0, c = 0, least = 0;
  for (const b of bins) { r += b.ref_count; c += b.cur_count; least = Math.max(least, Math.abs(r * nc - c * nr)); }
  if (!count(k.numerator) || k.denominator !== nr * nc || k.numerator > k.denominator || k.numerator < least || k.value !== round(k.numerator / k.denominator)) p.push(`value:${i.indicator}:ks`);
  return p;
}

/**
 * Problems with a stored scan that its hash cannot show: a hash proves the
 * record is unchanged since hashing, not that driftScan wrote it. Checks the
 * shape, that every value follows from the counts stored beside it, and that
 * every status follows from its value, limit and sample sizes. Counts that were
 * changed together and still agree need the samples to be found out.
 */
export function driftRecordProblems(d) {
  const num = (x) => typeof x === "number" && Number.isFinite(x);
  const obj = (o) => !!o && typeof o === "object" && !Array.isArray(o);
  if (!Array.isArray(d?.indicators) || !obj(d.method) || !num(d.method.min_samples) || !num(d.method.epsilon)) return ["malformed"];
  const p = [], names = new Set();
  for (const i of d.indicators) {
    if (!obj(i) || typeof i.indicator !== "string" || names.has(i.indicator) || !num(i.n_reference) || !num(i.n_current)) { p.push("malformed"); continue; }
    names.add(i.indicator);
    if (obj(i.psi) && obj(i.ks)) p.push(...valueProblems(i, d.method.epsilon));
    for (const st of ["psi", "ks"]) {
      const s = i[st];
      if (!obj(s) || !(s.value === null || num(s.value)) || limitProblems(s.limit).length) { p.push("malformed"); continue; }
      if (s.status !== indicatorStatus(s.value, s.limit, i.n_reference, i.n_current, d.method.min_samples)) p.push(`status:${i.indicator}:${st}`);
    }
  }
  return [...new Set(p)];
}

/** Recompute drift_hash. */
export function verifyDrift(r) {
  const s = trySnapshot(r, { maxNodes: MAX_SAMPLES * 4 + 1000 });
  if (!s.ok || !s.value?.drift_hash) return false;
  const body = { ...s.value };
  delete body.drift_hash;
  return digest(body) === r.drift_hash;
}
