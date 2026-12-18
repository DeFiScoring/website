/* Independent oracle for the validation math (DFS-20261218-S28).
 *
 * Written from the specifications, not from the implementation:
 *   docs/models/outcomes.md            (#249) labelling, warning metrics, censoring
 *   docs/models/walk-forward.md        (#248) attribution of events to cells
 *   docs/models/baseline-comparison.md (#251) concordance
 *   docs/models/baselines.md           (#251) volatility baseline, Spearman
 * Only the input/output shapes were taken from the code, so the differential
 * harness can feed both sides identical inputs. Each algorithm is deliberately
 * different from the production one where an alternative exists (rank-sum
 * concordance instead of the pairwise loop, Welford variance instead of
 * two-pass, interval sweeps instead of per-event filters).
 *
 * Where the spec is ambiguous the oracle exposes the choice as an option and
 * the record names it as an ambiguity, not a defect.
 *
 * Offline only. No network, no imports from the modules under test.
 */

const ms = (t) => (typeof t === "number" ? t : Date.parse(t));
const finite = (x) => typeof x === "number" && Number.isFinite(x);

// ── ranks and correlation ─────────────────────────────────────────────────

/** Average (mid) ranks, 1-based, of a numeric array. */
export function midranks(values) {
  const order = values.map((v, i) => i).sort((a, b) => values[a] - values[b]);
  const r = new Array(values.length);
  let i = 0;
  while (i < order.length) {
    let j = i + 1;
    while (j < order.length && values[order[j]] === values[order[i]]) j++;
    const avg = (i + 1 + j) / 2; // mean of ranks i+1 … j
    for (let k = i; k < j; k++) r[order[k]] = avg;
    i = j;
  }
  return r;
}

/**
 * Concordance by the rank-sum (Mann–Whitney) identity:
 *   C = (R_pos − n_pos (n_pos + 1) / 2) / (n_pos · n_neg)
 * where R_pos is the sum of mid-ranks of the positive (event) severities in
 * the pooled sample. Ties contribute ½ automatically through mid-ranks.
 * Spec: baseline-comparison.md §Rule, "Metric".
 */
export function rankSumConcordance(pos, neg) {
  if (!pos.length || !neg.length) return null;
  const pooled = [...pos, ...neg];
  const r = midranks(pooled);
  let rp = 0;
  for (let i = 0; i < pos.length; i++) rp += r[i];
  return (rp - (pos.length * (pos.length + 1)) / 2) / (pos.length * neg.length);
}

/** Spearman ρ as the Pearson correlation of mid-ranks (baselines.md §Fixtures). */
export function spearmanOracle(xs, ys) {
  const rx = midranks(xs), ry = midranks(ys);
  const n = xs.length;
  const mx = rx.reduce((s, v) => s + v, 0) / n, my = ry.reduce((s, v) => s + v, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const a = rx[i] - mx, b = ry[i] - my; sxy += a * b; sxx += a * a; syy += b * b; }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null;
}

/** Hyndman–Fan type 7 quantile, written with 1-based order statistics. */
export function quantileType7(sorted, p) {
  const n = sorted.length;
  if (!n) return null;
  const h = (n - 1) * p + 1;          // 1-based position
  const lo = Math.floor(h);
  const x = (k) => sorted[Math.min(Math.max(k, 1), n) - 1];
  return x(lo) + (h - lo) * (x(lo + 1) - x(lo));
}

// ── warning metrics (outcomes.md §Warning metrics) ─────────────────────────

/**
 * Deduplicate: per subject, a warning counts only if at least `dedupe`
 * seconds have passed since the last warning that counted.
 */
export function dedupeOracle(warnings, dedupe_seconds) {
  const bySubject = new Map();
  for (const w of warnings) {
    if (!bySubject.has(w.subject)) bySubject.set(w.subject, []);
    bySubject.get(w.subject).push(ms(w.t));
  }
  const kept = [];
  for (const [subject, ts] of bySubject) {
    ts.sort((a, b) => a - b);
    let last = -Infinity;
    for (const t of ts) if (t - last >= dedupe_seconds * 1000) { kept.push({ subject, t }); last = t; }
  }
  return kept.sort((a, b) => a.t - b.t || (a.subject < b.subject ? -1 : 1));
}

/**
 * Warning metrics per the spec.
 *   - An event is warned when some kept warning of the same subject lies in
 *     [start − H, start). Lead = start − earliest such warning.
 *   - Otherwise it is missed; a warning in [start, start + H] makes it "late".
 *   - A kept warning is a true alarm when an event of its subject starts in
 *     (t, t + H]. Otherwise, if it is late for an event (that event started in
 *     [t − H, t]) it is attached to that missed event (option
 *     `late_is_false_alarm` flips this reading, see ambiguity A1). Otherwise
 *     it is censored when t + H runs past the data end, else a false alarm.
 *   - `censor_before_coverage` (spec: "Events that begin before coverage
 *     starts are censored at the start"): events whose start precedes
 *     data_range.start are removed from events/missed and counted as censored.
 */
export function warningMetricsOracle({ warnings, events, horizon_seconds, dedupe_seconds = 0, data_range },
  { censor_before_coverage = true, late_is_false_alarm = false } = {}) {
  const H = horizon_seconds * 1000;
  const W = dedupeOracle(warnings, dedupe_seconds);
  const startCov = ms(data_range.start), endCov = ms(data_range.end);
  const evs = [], censoredEvents = [];
  for (const e of events) (censor_before_coverage && ms(e.start) < startCov ? censoredEvents : evs).push(e);

  const leads = [];
  let missed = 0, late = 0;
  for (const e of evs) {
    const s = ms(e.start);
    let earliest = null;
    for (const w of W) if (w.subject === e.subject && w.t >= s - H && w.t < s && (earliest === null || w.t < earliest)) earliest = w.t;
    if (earliest !== null) leads.push((s - earliest) / 1000);
    else { missed++; if (W.some((w) => w.subject === e.subject && w.t >= s && w.t <= s + H)) late++; }
  }
  let false_alarms = 0, censored = 0;
  for (const w of W) {
    // All events of the subject count for attaching a warning, including any
    // censored before coverage: a warning ahead of a real event is not false.
    const subj = events.filter((e) => e.subject === w.subject).map((e) => ms(e.start));
    if (subj.some((s) => s > w.t && s <= w.t + H)) continue;
    if (!late_is_false_alarm && subj.some((s) => s <= w.t && w.t - s <= H)) continue;
    if (w.t + H > endCov) censored++; else false_alarms++;
  }
  leads.sort((a, b) => a - b);
  return {
    counts: { events: evs.length, warned: leads.length, missed, late, warnings: W.length, false_alarms, censored_warnings: censored, censored_events: censoredEvents.length },
    lead_time_seconds: leads.length ? { n: leads.length, min: leads[0], p25: quantileType7(leads, 0.25), median: quantileType7(leads, 0.5), p75: quantileType7(leads, 0.75), max: leads[leads.length - 1] } : null,
  };
}

// ── labelling (outcomes.md §Outcomes) ──────────────────────────────────────

/**
 * Peg loss. A sample whose price is not a finite number is a gap: it ends any
 * breach and never starts one (spec: "A gap in the series ends the breach").
 * A breach that starts at sample i holds until the next sample; its end is the
 * first non-breach sample, the gap's last valid sample, or the last sample.
 */
export function pegLossOracle(series, { deviation, min_duration_seconds, reference = 1, max_gap_seconds = Infinity }) {
  const out = [];
  let run = null, prev = null;
  const flush = (end) => { if (run && (end - run) / 1000 >= min_duration_seconds) out.push({ start: run, end }); run = null; };
  for (const p of series) {
    const t = ms(p.t);
    if (!finite(p.price)) { if (run !== null) flush(prev ?? t); prev = null; continue; }
    if (prev !== null && (t - prev) / 1000 > max_gap_seconds) flush(prev);
    const breach = Math.abs(p.price - reference) / reference > deviation;
    if (breach && run === null) run = t;
    else if (!breach && run !== null) flush(t);
    prev = t;
  }
  if (run !== null && prev !== null) flush(prev);
  return out.map((e) => ({ start: new Date(e.start).toISOString(), end: new Date(e.end).toISOString() }));
}

/**
 * Generic "fall from trailing-window maximum ≥ threshold" run labeller, shared
 * by drawdown (price) and liquidity shock (depth). Non-finite or unavailable
 * readings are skipped: neither a peak nor a trough.
 */
function fallRuns(points, threshold, window_seconds) {
  const pts = points.filter((p) => finite(p.v));
  const out = [];
  let cur = null;
  // Monotone deque of indices with decreasing values for the window maximum.
  const dq = [];
  for (let i = 0; i < pts.length; i++) {
    const t = pts[i].t;
    while (dq.length && pts[dq[dq.length - 1]].v <= pts[i].v) dq.pop();
    dq.push(i);
    while ((t - pts[dq[0]].t) / 1000 > window_seconds) dq.shift();
    const peak = pts[dq[0]].v;
    const fall = peak > 0 ? (peak - pts[i].v) / peak : 0;
    if (fall >= threshold) { if (!cur) cur = { start: t, end: t, max: fall }; cur.end = t; cur.max = Math.max(cur.max, fall); }
    else if (cur) { out.push(cur); cur = null; }
  }
  if (cur) out.push(cur);
  return out;
}

export function drawdownOracle(series, { decline, window_seconds }) {
  return fallRuns(series.map((p) => ({ t: ms(p.t), v: p.price })), decline, window_seconds)
    .map((e) => ({ start: new Date(e.start).toISOString(), end: new Date(e.end).toISOString(), max_decline: Number(e.max.toFixed(6)) }));
}

export function liquidityShockOracle(series, { drop, window_seconds }) {
  return fallRuns(series.map((p) => ({ t: ms(p.t), v: p.status === "unavailable" ? NaN : p.depth })), drop, window_seconds)
    .map((e) => ({ start: new Date(e.start).toISOString(), end: new Date(e.end).toISOString() }));
}

// ── volatility baseline (baselines.md §Definitions) ────────────────────────

/**
 * Sample s.d. of daily log returns over the window ending at the decision
 * time, from raw deliveries. Latest-ingested version per observation time,
 * only versions ingested by the decision time, observed in
 * [decision − window, decision). A return needs two observations exactly one
 * day apart, both `observed` and positive. Welford's single-pass variance.
 */
export function volatilityOracle(deliveries, subject_id, { decision_time, window_days, dataset = "price_usd" }) {
  const D = ms(decision_time), start = D - window_days * 86400000;
  const byT = new Map();
  for (const d of deliveries) {
    if (d.kind && d.kind !== "observation") continue;
    if (d.subject_id !== subject_id || d.dataset !== dataset) continue;
    if (ms(d.ingested_at) > D) continue;
    const t = ms(d.observed_at);
    if (t < start || t >= D) continue;
    const p = byT.get(t);
    if (!p || ms(d.ingested_at) > ms(p.ingested_at)) byT.set(t, d);
  }
  const rows = [...byT.entries()].sort((a, b) => a[0] - b[0]);
  let n = 0, mean = 0, m2 = 0;
  for (let i = 1; i < rows.length; i++) {
    const [ta, a] = rows[i - 1], [tb, b] = rows[i];
    if (tb - ta !== 86400000) continue;
    if (a.status !== "observed" || b.status !== "observed" || !(a.value > 0) || !(b.value > 0)) continue;
    const x = Math.log(b.value / a.value);
    n++; const d1 = x - mean; mean += d1 / n; m2 += d1 * (x - mean);
  }
  return { returns: n, sd: n >= 2 ? Math.sqrt(m2 / (n - 1)) : null };
}

// ── walk-forward cell attribution (walk-forward.md §Attribution) ───────────

/**
 * Events per cell under the spec text: "An event counts in every class ×
 * regime cell in which the subject had a decision within the horizon before
 * the event's start." Option `abstention_is_decision` (default true): an
 * abstention is a decision, so an event preceded only by abstentions is still
 * attributed (and, with no warning, counted as missed).
 *   decisions: [{ subject, t, cell, abstained }]
 *   events:    [{ subject, start }]
 */
export function attributeEventsOracle(decisions, events, { horizon_seconds, data_end, abstention_is_decision = true }) {
  const H = horizon_seconds * 1000, end = ms(data_end);
  const cells = new Map();
  for (const e of events) {
    const s = ms(e.start);
    if (s > end) continue;
    for (const d of decisions) {
      if (d.subject !== e.subject) continue;
      if (!abstention_is_decision && d.abstained) continue;
      const t = ms(d.t);
      if (s > t && s - t <= H) {
        if (!cells.has(d.cell)) cells.set(d.cell, new Set());
        cells.get(d.cell).add(`${e.subject}|${e.start}`);
      }
    }
  }
  return new Map([...cells].map(([k, v]) => [k, v.size]));
}

/** Seeded PRNG (xorshift32) for the differential case generators. Not the bootstrap PRNG. */
export function xorshift(seed) {
  let x = (seed >>> 0) || 0x9e3779b9;
  return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
}
