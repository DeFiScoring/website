// Market-quality flags and the return-series builder (#512).
//
// Contract: docs/data-contracts/market-quality.md (market-quality/1).
//
// Pure. Observations and registry lifecycle edges in; a series with one entry
// per expected interval, per-point state and flags, explicit gaps and applied
// ratios out. It never interpolates, never carries a value across a gap and
// never rescales a stored row: a ratio is applied to a copy, on read.
//
// Every numeric limit is configuration (RETURN_SERIES_CONFIG). Shipped limits
// are null, "to be set after baseline measurement"; a flag whose limit is null
// or whose input is not held is reported `not_evaluated`, never as passed.
// Feature functions take only a series this builder returned, and report
// used, excluded and gap counts for coverage and confidence (#174), not
// severity.

export const RETURN_SERIES_VERSION = "market-quality/1";

export const FLAGS = Object.freeze({
  REPEATED_STALE: "repeated_stale",
  THIN_LIQUIDITY: "thin_liquidity",
  VENUE_OUTAGE_GAP: "venue_outage_gap",
  INFLATED_VOLUME: "inflated_volume",
  CROSS_SOURCE_OUTLIER: "cross_source_outlier",
  LIFECYCLE_BREAK: "lifecycle_break",
});
export const POINT_STATES = Object.freeze(["used", "excluded", "gap", "adjusted"]);
// partial: the limit is set and the input is held, but some points lacked it;
// those points carry `unchecked` and are never counted as having passed.
export const FLAG_STATES = Object.freeze(["evaluated", "partial", "not_evaluated"]);
export const SERIES_STATES = Object.freeze(["sufficient", "insufficient"]);
export const LIFECYCLE_KINDS = Object.freeze(["redenominated_to", "migrated_to"]);

// Shipped configuration. Every limit is null until a baseline is measured and
// a reviewed change sets it; `change_ref` names that change (PR or issue).
export const RETURN_SERIES_CONFIG = Object.freeze({
  version: "market-quality-config/0",
  change_ref: null,
  limits: Object.freeze({
    repeated_stale_max_repeats: null,      // identical consecutive values allowed before excluding
    thin_liquidity_min_volume: null,       // traded volume in the interval, quote units
    inflated_volume_max_turnover: null,    // volume / depth at print
    cross_source_max_deviation: null,      // |primary − median(others)| / median(others)
    cross_source_min_agreeing: null,       // other sources that must agree before the primary is called an outlier
    min_points: null,                      // usable points for a sufficient series
  }),
});

const LIMIT_KEYS = Object.keys(RETURN_SERIES_CONFIG.limits);

/** Problems with a configuration; [] when usable. Unknown keys and unreviewed limits are refused. */
export function configProblems(config) {
  const p = [];
  if (!config || typeof config !== "object") return ["config_missing"];
  if (typeof config.version !== "string" || !config.version) p.push("version_missing");
  const limits = config.limits || {};
  for (const k of Object.keys(limits)) if (!LIMIT_KEYS.includes(k)) p.push(`unknown_limit:${k}`);
  for (const k of LIMIT_KEYS) {
    const v = limits[k];
    if (v === null || v === undefined) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) p.push(`bad_limit:${k}`);
  }
  // With no source that must agree, the median of sources that disagree would call the primary an outlier.
  if (limits.cross_source_min_agreeing === 0) p.push("bad_limit:cross_source_min_agreeing");
  const anySet = LIMIT_KEYS.some((k) => limits[k] !== null && limits[k] !== undefined);
  if (anySet && (typeof config.change_ref !== "string" || !config.change_ref)) p.push("limits_set_without_change_ref");
  return p;
}

const BUILT = new WeakSet();
// Decimal text only: "0x10" and "Infinity" are not observations.
const num = (v) => (typeof v === "number" ? v : typeof v === "string" && /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(v) ? Number(v) : NaN);
// One spelling per decimal, so a feed that repeats 1.0 as 1.00 is still repeating.
const spelling = (v) => { const m = /^\s*\+?0*(\d+)(?:\.(\d*?)0*)?\s*$/.exec(String(v)); return m ? m[1] + (m[2] ? "." + m[2] : "") : String(num(v)); };
// ln(b / a): the quotient of extreme prices can leave the number range although its logarithm does not.
const logReturn = (a, b) => { const r = b / a; return Number.isFinite(r) && r > 0 ? Math.log(r) : Math.log(b) - Math.log(a); };
const iso = (ms) => new Date(ms).toISOString();
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; if (s.length % 2) return s[m]; const sum = s[m - 1] + s[m]; return Number.isFinite(sum) ? sum / 2 : s[m - 1] / 2 + s[m] / 2; };
// Compared with a limit to 10 decimals, as the peg model does: 1.1 - 1.0 is 0.10000000000000009 in
// binary floats, which would put a price exactly at a limit of 0.1 beyond it.
const above = (x, limit) => Number(x.toFixed(10)) > limit;

/**
 * Build a return series.
 *   spec: { subject_id, primary_source, window_start, window_end, interval_seconds,
 *           lifecycle_edges?: [{ id, kind, from, to, ratio, effective_at, state? }],
 *           config?: RETURN_SERIES_CONFIG }
 *   observations: [{ observation_id, subject_id, source_id, observed_at, value_text,
 *                    volume_text?, depth_text? }]
 * An observation belongs to the interval [t, t + interval). Per interval the
 * primary source's latest observation is the candidate; other sources' only
 * feed the cross-source check.
 * lifecycle_edges undefined means the registry was not read: the lifecycle
 * flag is not_evaluated. [] means it was read and has no edge.
 */
export function buildReturnSeries(spec, observations) {
  const cfg = spec.config ?? RETURN_SERIES_CONFIG;
  const problems = configProblems(cfg);
  if (problems.length) return { version: RETURN_SERIES_VERSION, state: "refused", reasons: problems };
  const L = cfg.limits ?? {};
  const start = Date.parse(spec.window_start), end = Date.parse(spec.window_end), step = spec.interval_seconds * 1000;
  if (!Number.isFinite(start) || !Number.isFinite(end) || !(step > 0) || end < start) {
    return { version: RETURN_SERIES_VERSION, state: "refused", reasons: ["bad_window"] };
  }
  const edges = spec.lifecycle_edges;
  // An edge the builder cannot read or cannot apply is no evidence that nothing changed.
  const edgeProblems = lifecycleEdgeProblems(edges);
  if (edgeProblems.length) return { version: RETURN_SERIES_VERSION, state: "refused", reasons: edgeProblems };
  const edgeList = Array.isArray(edges) ? edges.filter((e) => LIFECYCLE_KINDS.includes(e.kind) && e.state !== "closed") : [];
  // The subject chain: the series is expressed in units of the last successor.
  const chain = subjectChain(spec.subject_id, edgeList);
  const unsupported = (edges || []).filter((e) => UNSUPPORTED_KINDS.includes(e.kind) && e.state !== "closed" && chain.some((c) => c.subject === e.from)
    && !(Date.parse(e.effective_at) >= end + step)).map((e) => `lifecycle_edge_unsupported:${e.kind}`);
  if (chain.cycle) unsupported.push("lifecycle_edges_cycle");
  if (unsupported.length) return { version: RETURN_SERIES_VERSION, state: "refused", reasons: [...new Set(unsupported)].sort() };
  const target = chain[chain.length - 1].subject;

  const slots = [];
  for (let t = start; t <= end; t += step) slots.push(t);
  const bySlot = new Map(slots.map((t) => [t, []]));
  // A primary print whose time cannot be read belongs to no interval. It is listed, not dropped without a word.
  const unplaced = [];
  for (const o of observations || []) {
    const at = Date.parse(o.observed_at);
    if (!Number.isFinite(at) && o.source_id === spec.primary_source && chain.some((c) => c.subject === o.subject_id)) unplaced.push({ observation_id: o.observation_id ?? null, reason: "unreadable_time" });
    if (!Number.isFinite(at) || at < start || at >= end + step) continue;
    const slot = start + Math.floor((at - start) / step) * step;
    if (bySlot.has(slot)) bySlot.get(slot).push(o);
  }

  const flagUse = Object.fromEntries(Object.values(FLAGS).map((f) => [f, { checked: 0, unchecked: 0 }]));
  const volumeFlagCounts = {};
  const hasVolumeAny = (observations || []).some((o) => num(o.volume_text) >= 0);
  const hasDepthAny = (observations || []).some((o) => num(o.depth_text) >= 0);
  const hasSecondary = (observations || []).some((o) => o.source_id !== spec.primary_source);
  const points = [];
  let prevValue = null, repeats = 0;
  for (const t of slots) {
    const inSlot = bySlot.get(t);
    const owner = ownerAt(chain, t);
    const primaries = inSlot.filter((o) => o.source_id === spec.primary_source && chain.some((c) => c.subject === o.subject_id));
    // Lifecycle: an observation of a subject that does not own this interval
    // (the old contract during a migration overlap, the successor before its
    // start) is excluded, never averaged with the owner's.
    const wrongOwner = primaries.filter((o) => o.subject_id !== owner.subject);
    const own = primaries.filter((o) => o.subject_id === owner.subject).sort((a, b) => Date.parse(a.observed_at) - Date.parse(b.observed_at));
    if (Array.isArray(edges) && primaries.length) flagUse[FLAGS.LIFECYCLE_BREAK].checked++;
    const { cand, conflict } = latestPrint(own);
    const extra = { excluded_observations: wrongOwner.map((o) => ({ observation_id: o.observation_id ?? null, subject_id: o.subject_id, reason: FLAGS.LIFECYCLE_BREAK })) };
    if (!cand) {
      points.push({ t: iso(t), state: "gap", flags: [FLAGS.VENUE_OUTAGE_GAP], value: null, observation_id: null, ...extra });
      flagUse[FLAGS.VENUE_OUTAGE_GAP].checked++;
      prevValue = null; repeats = 0;
      continue;
    }
    flagUse[FLAGS.VENUE_OUTAGE_GAP].checked++;
    const raw = num(cand.value_text);
    const flags = [];
    // Applied ratio: units of `to` per unit of `from`, multiplied along the
    // chain from the owner to the target. A price per old unit divided by it
    // is a price per target unit. The stored value_text is never changed.
    const ratio = owner.ratio_to_target;
    const value = ratio === 1 ? raw : raw / ratio;
    const vol = num(cand.volume_text), depth = num(cand.depth_text);
    const unchecked = [];
    // A redenomination edge with no usable ratio cannot express this point in
    // the target's units: it is excluded, never taken as 1:1 (#512).
    if (!owner.ratio_valid) flags.push(FLAGS.LIFECYCLE_BREAK);

    if (L.repeated_stale_max_repeats !== null && L.repeated_stale_max_repeats !== undefined) {
      repeats = prevValue !== null && spelling(cand.value_text) === prevValue ? repeats + 1 : 0;
      if (repeats > L.repeated_stale_max_repeats) flags.push(FLAGS.REPEATED_STALE);
    }
    prevValue = spelling(cand.value_text);
    if (L.thin_liquidity_min_volume != null && Number.isFinite(vol)) {
      flagUse[FLAGS.THIN_LIQUIDITY].checked++;
      if (vol < L.thin_liquidity_min_volume) flags.push(FLAGS.THIN_LIQUIDITY);
    } else if (L.thin_liquidity_min_volume != null && hasVolumeAny) {
      // The series holds volume but this print has none: it is not passed as liquid.
      flagUse[FLAGS.THIN_LIQUIDITY].unchecked++; unchecked.push(FLAGS.THIN_LIQUIDITY);
    }
    const volumeFlags = [];
    if (L.inflated_volume_max_turnover != null && vol >= 0 && Number.isFinite(vol) && Number.isFinite(depth) && depth > 0) {
      flagUse[FLAGS.INFLATED_VOLUME].checked++;
      if (above(vol / depth, L.inflated_volume_max_turnover)) volumeFlags.push(FLAGS.INFLATED_VOLUME);
    } else if (L.inflated_volume_max_turnover != null && hasVolumeAny && hasDepthAny) {
      flagUse[FLAGS.INFLATED_VOLUME].unchecked++; unchecked.push(FLAGS.INFLATED_VOLUME);
    }
    for (const f of volumeFlags) volumeFlagCounts[f] = (volumeFlagCounts[f] || 0) + 1;
    if (L.cross_source_max_deviation != null && L.cross_source_min_agreeing != null) {
      let compared = false;
      const others = latestPerSource(inSlot.filter((o) => o.source_id !== spec.primary_source && o.subject_id === owner.subject)).map((o) => num(o.value_text)).filter((x) => Number.isFinite(x) && x > 0);
      if (others.length >= L.cross_source_min_agreeing && others.length > 0) {
        const med = median(others);
        const agree = others.filter((x) => !above(Math.abs(x - med) / med, L.cross_source_max_deviation)).length;
        if (agree >= L.cross_source_min_agreeing) {
          compared = true;
          flagUse[FLAGS.CROSS_SOURCE_OUTLIER].checked++;
          if (above(Math.abs(raw - med) / med, L.cross_source_max_deviation)) flags.push(FLAGS.CROSS_SOURCE_OUTLIER);
        }
      }
      // Too few other sources, or they disagree: this print was not compared, and is not passed as agreeing.
      if (!compared && hasSecondary) { flagUse[FLAGS.CROSS_SOURCE_OUTLIER].unchecked++; unchecked.push(FLAGS.CROSS_SOURCE_OUTLIER); }
    }
    // The adjusted value too: a ratio can push a price out of the number range.
    if (!Number.isFinite(raw) || raw <= 0 || (owner.ratio_valid && !(Number.isFinite(value) && value > 0))) flags.push("unusable_value");
    // Two values for one time: neither is chosen by the order they arrived in.
    if (conflict) flags.push("conflicting_value");
    const state = flags.length ? "excluded" : ratio === 1 ? "used" : "adjusted";
    points.push({
      t: iso(t), state, flags, volume_flags: volumeFlags, ...(unchecked.length ? { unchecked } : {}),
      value: state === "excluded" ? null : value, stored_value_text: cand.value_text,
      observation_id: cand.observation_id ?? null, subject_id: cand.subject_id, observed_at: cand.observed_at,
      ...(ratio === 1 ? {} : { applied_ratio: owner.ratio_text, edge_ids: owner.edge_ids }),
      ...extra,
    });
  }

  // A print is checked for repetition against its neighbour, before or after it. One that stands alone between gaps was compared with nothing.
  if (L.repeated_stale_max_repeats != null) {
    points.forEach((p, i) => {
      if (p.state === "gap") return;
      const alone = [points[i - 1], points[i + 1]].every((x) => !x || x.state === "gap");
      flagUse[FLAGS.REPEATED_STALE][alone ? "unchecked" : "checked"]++;
      if (alone) p.unchecked = [FLAGS.REPEATED_STALE, ...(p.unchecked ?? [])];
    });
  }

  // Returns only between adjacent intervals that are both usable: a gap or an
  // excluded point is never bridged.
  const returns = [];
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if (usable(a) && usable(b)) returns.push({ from: a.t, to: b.t, log_return: logReturn(a.value, b.value) });
  }

  const counts = { expected: points.length, used: 0, adjusted: 0, excluded: 0, gap: 0 };
  const excludedReasons = {};
  for (const p of points) {
    counts[p.state]++;
    if (p.state === "excluded") for (const f of p.flags) excludedReasons[f] = (excludedReasons[f] || 0) + 1;
    for (const x of p.excluded_observations) excludedReasons[x.reason] = (excludedReasons[x.reason] || 0) + 1;
  }
  if (unplaced.length) excludedReasons.unreadable_time = unplaced.length;
  unplaced.sort((a, b) => (String(a.observation_id) < String(b.observation_id) ? -1 : 1));
  const usableCount = counts.used + counts.adjusted;

  const flagStates = {};
  const hasVolume = hasVolumeAny, hasDepth = hasDepthAny;
  const fs = (f, limitSet, inputHeld, inputName) => {
    if (!limitSet) flagStates[f] = { state: "not_evaluated", reason: "limit_unset" };
    else if (!inputHeld) flagStates[f] = { state: "not_evaluated", reason: `input_unavailable:${inputName}` };
    else if (!flagUse[f].checked) flagStates[f] = { state: "not_evaluated", reason: `no_point_checkable` };
    else if (flagUse[f].unchecked) flagStates[f] = { state: "partial", points_checked: flagUse[f].checked, points_unchecked: flagUse[f].unchecked };
    else flagStates[f] = { state: "evaluated", points_checked: flagUse[f].checked };
  };
  fs(FLAGS.REPEATED_STALE, L.repeated_stale_max_repeats != null, true, "price");
  fs(FLAGS.THIN_LIQUIDITY, L.thin_liquidity_min_volume != null, hasVolume, "volume");
  fs(FLAGS.INFLATED_VOLUME, L.inflated_volume_max_turnover != null, hasVolume && hasDepth, hasVolume ? "depth" : "volume");
  fs(FLAGS.CROSS_SOURCE_OUTLIER, L.cross_source_max_deviation != null && L.cross_source_min_agreeing != null,
    hasSecondary, "secondary_source");
  flagStates[FLAGS.VENUE_OUTAGE_GAP] = { state: "evaluated", points_checked: flagUse[FLAGS.VENUE_OUTAGE_GAP].checked };
  flagStates[FLAGS.LIFECYCLE_BREAK] = Array.isArray(edges)
    ? { state: "evaluated", points_checked: flagUse[FLAGS.LIFECYCLE_BREAK].checked, edges_applied: chain.slice(1).map((c) => c.edge_id) }
    : { state: "not_evaluated", reason: "input_unavailable:registry_edges" };

  const series = {
    version: RETURN_SERIES_VERSION, config_version: cfg.version,
    subject_id: spec.subject_id, expressed_in: target, primary_source: spec.primary_source,
    window_start: iso(start), window_end: iso(end), interval_seconds: spec.interval_seconds,
    state: L.min_points != null && usableCount >= L.min_points ? "sufficient" : "insufficient",
    ...(L.min_points == null ? { insufficient_reason: "min_points_unset" } : usableCount < L.min_points ? { insufficient_reason: `usable_${usableCount}_of_${L.min_points}` } : {}),
    counts: { ...counts, usable: usableCount }, excluded_reasons: excludedReasons, volume_flag_counts: volumeFlagCounts,
    gaps: gapRuns(points), flags: flagStates, points, returns, unplaced_observations: unplaced,
  };
  // Frozen: what the features read is what was built.
  deepFreeze(series);
  BUILT.add(series);
  return series;
}

function deepFreeze(x) {
  if (x && typeof x === "object" && !Object.isFrozen(x)) { Object.freeze(x); Object.values(x).forEach(deepFreeze); }
  return x;
}

// Every kind the registry knows (worker/lib/registry.js). A split or a merger changes what a price means,
// and the builder has no rule for it.
const OTHER_KINDS = Object.freeze(["issued_by", "underlying_of", "wraps", "bridged_from", "receipt_of", "custodied_by"]);
export const UNSUPPORTED_KINDS = Object.freeze(["merged_into", "split_into"]);
export const KNOWN_EDGE_KINDS = Object.freeze([...LIFECYCLE_KINDS, ...UNSUPPORTED_KINDS, ...OTHER_KINDS]);
const named = (v) => typeof v === "string" && v !== "";

/** Edges that cannot be read: another shape (a raw registry row), an unknown kind or state, or an edge to itself. Independent of their order. */
function lifecycleEdgeProblems(edges) {
  if (edges === undefined || edges === null) return [];
  if (!Array.isArray(edges)) return ["lifecycle_edges_unreadable"];
  const p = new Set();
  for (const e of edges) {
    const readable = e && KNOWN_EDGE_KINDS.includes(e.kind) && named(e.from) && named(e.to)
      && [undefined, null, "current", "closed", "disputed"].includes(e.state);
    if (!readable) p.add(`lifecycle_edge_unreadable:${e?.id ?? "?"}`);
    else if (e.from === e.to && !OTHER_KINDS.includes(e.kind)) p.add(`lifecycle_edge_to_itself:${e.id ?? "?"}`);
  }
  return [...p].sort();
}

function usable(p) { return p.state === "used" || p.state === "adjusted"; }

/** The latest print, and whether another print of the same time has a different value. Independent of input order. */
function latestPrint(obs) {
  if (!obs.length) return { cand: null, conflict: false };
  const last = obs.reduce((m, o) => Math.max(m, Date.parse(o.observed_at)), -Infinity);
  const tied = obs.filter((o) => Date.parse(o.observed_at) === last).sort((a, b) => (String(a.observation_id ?? "") < String(b.observation_id ?? "") ? -1 : 1));
  return { cand: tied[0], conflict: tied.some((o) => !Object.is(num(o.value_text), num(tied[0].value_text))) };
}

// A source that gives two values for its latest time agrees with nobody: it is left out.
function latestPerSource(obs) {
  const m = new Map();
  for (const o of obs) m.set(o.source_id, [...(m.get(o.source_id) ?? []), o]);
  return [...m.values()].map(latestPrint).filter((x) => !x.conflict).map((x) => x.cand);
}

function gapRuns(points) {
  const out = [];
  let run = null;
  for (const p of points) {
    if (p.state === "gap") { if (!run) run = { from: p.t, to: p.t, intervals: 0 }; run.to = p.t; run.intervals++; }
    else if (run) { out.push(run); run = null; }
  }
  if (run) out.push(run);
  return out;
}

// [{ subject, from_ms, edge_id, ratio_to_target, ratio_text, edge_ids }] from
// the requested subject forward through its successors. Each entry owns the
// intervals from its edge's effective time until the next edge's.
// A migration without a ratio keeps units (1:1). A redenomination must state its ratio.
const edgeRatio = (e) => e.ratio ?? (e.kind === "migrated_to" ? "1" : null);

function subjectChain(subject, edges) {
  const chain = [{ subject, from_ms: -Infinity, edge_id: null }];
  const seen = new Set([subject]);
  for (;;) {
    const cur = chain[chain.length - 1].subject;
    // Ordered by what the edges say, never by how they were listed.
    const out = edges.filter((e) => e.from === cur)
      .map((e) => ({ ...e, at: Date.parse(e.effective_at), units: edgeRatio(e) }))
      .sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0) || (Number.isNaN(a.at) ? -1 : Number.isNaN(b.at) ? 1 : a.at - b.at) || (String(a.units) < String(b.units) ? -1 : 1));
    const next = out[0];
    if (!next) break;
    if (seen.has(next.to)) { chain.cycle = true; break; }
    seen.add(next.to);
    const edge_ratio = next.units;
    // An edge with no readable date, one dated before the edge that leads to it, or a second edge that
    // disagrees cannot place the boundary: the points before it are excluded, like a missing ratio.
    // Two successors leave no boundary at all: nothing says which one owns the later intervals. Nor does a disputed edge.
    const from_ms = out.every((e) => e.to === next.to && e.state !== "disputed") ? next.at : NaN;
    const sound = Number.isFinite(from_ms) && from_ms >= chain[chain.length - 1].from_ms
      && out.every((e) => Object.is(num(e.units), num(next.units)) && e.at === from_ms);
    chain.push({ subject: next.to, from_ms, sound, edge_id: next.id ?? `${next.kind}:${next.from}->${next.to}`, edge_ratio });
  }
  // ratio_to_target: product of the ratios of every later edge.
  for (let i = 0; i < chain.length; i++) {
    const later = chain.slice(i + 1);
    chain[i].ratio_valid = later.every((c) => { const r = num(c.edge_ratio); return c.sound && Number.isFinite(r) && r > 0; });
    chain[i].ratio_to_target = chain[i].ratio_valid ? later.reduce((r, c) => r * num(c.edge_ratio), 1) : null;
    chain[i].ratio_text = later.map((c) => c.edge_ratio ?? "missing").join("×") || "1";
    chain[i].edge_ids = later.map((c) => c.edge_id);
  }
  return chain;
}

function ownerAt(chain, t) {
  let owner = chain[0];
  for (const c of chain) if (c.from_ms <= t) owner = c;
  return owner;
}

function requireSeries(series) {
  if (!BUILT.has(series)) throw new TypeError("market-quality: feature functions take only a series from buildReturnSeries()");
}

/** Lineage summary shared by every feature (#175): what was used, excluded and missing, and why. */
export function seriesLineage(series) {
  requireSeries(series);
  return {
    series_version: series.version, config_version: series.config_version,
    expected: series.counts.expected, used: series.counts.usable, adjusted: series.counts.adjusted,
    excluded: { count: series.counts.excluded, reasons: { ...series.excluded_reasons } },
    // Volume findings are counted apart from price exclusions: the prices stay used.
    volume_flags: { ...series.volume_flag_counts },
    gaps: { intervals: series.counts.gap, runs: series.gaps.length },
    coverage: series.counts.expected ? series.counts.usable / series.counts.expected : null,
    flags: Object.fromEntries(Object.entries(series.flags).map(([k, v]) => [k, v.state])),
    applied_edges: series.flags[FLAGS.LIFECYCLE_BREAK]?.edges_applied ?? [],
    input_observation_ids: series.points.filter(usable).map((p) => p.observation_id).filter(Boolean),
    excluded_observation_ids: series.points.flatMap((p) => [
      ...(p.state === "excluded" && p.observation_id ? [{ observation_id: p.observation_id, reasons: p.flags }] : []),
      ...p.excluded_observations.filter((x) => x.observation_id).map((x) => ({ observation_id: x.observation_id, reasons: [x.reason] })),
    ]).concat(series.unplaced_observations.filter((x) => x.observation_id).map((x) => ({ observation_id: x.observation_id, reasons: [x.reason] }))),
  };
}

/** Annualized realized volatility from the series' adjacent-interval returns only. */
export function seriesVolatility(series, { periods_per_year }) {
  requireSeries(series);
  const lineage = seriesLineage(series);
  const r = series.returns.map((x) => x.log_return);
  if (series.state !== "sufficient") return { state: "insufficient", reason: series.insufficient_reason, lineage };
  if (!Number.isFinite(periods_per_year) || periods_per_year <= 0) return { state: "insufficient", reason: "periods_per_year_invalid", lineage };
  if (r.length < 2) return { state: "insufficient", reason: "need_two_adjacent_returns", lineage };
  const mean = r.reduce((s, x) => s + x, 0) / r.length;
  const variance = r.reduce((s, x) => s + (x - mean) ** 2, 0) / (r.length - 1);
  return { state: "assessed", realized_volatility: Math.sqrt(variance) * Math.sqrt(periods_per_year), returns: r.length, lineage };
}

/** Maximum drawdown over usable points; a gap is reported, never filled with a carried value. */
export function seriesDrawdown(series) {
  requireSeries(series);
  const lineage = seriesLineage(series);
  const pts = series.points.filter(usable);
  if (series.state !== "sufficient") return { state: "insufficient", reason: series.insufficient_reason, lineage };
  if (pts.length < 2) return { state: "insufficient", reason: "need_two_usable_points", lineage };
  let peak = pts[0], best = { max_drawdown: 0, peak_at: pts[0].t, trough_at: pts[0].t };
  for (const p of pts) {
    if (p.value > peak.value) peak = p;
    const dd = (peak.value - p.value) / peak.value;
    if (dd > best.max_drawdown) best = { max_drawdown: dd, peak_at: peak.t, trough_at: p.t };
  }
  return { state: "assessed", ...best, spans_gap: series.gaps.some((g) => g.from > best.peak_at && g.to < best.trough_at), lineage };
}

export const SERIES_FEATURES = Object.freeze(["realized_volatility", "max_drawdown"]);

/**
 * The #175 feature record of one series feature, for lineage.recordFeature():
 *
 *   const r = seriesFeature("max_drawdown", series, { metric_key, computed_at });
 *   await recordFeature(db, r.feature, r.input_observation_ids, { predecessors: r.predecessors });
 *
 * `sampling` holds what the series used, excluded and missed, with the reasons,
 * the flag states and the excluded observation ids. `missingness` lists each
 * reason with its count, and each check that was not (fully) made, so an
 * unchecked flag is never read as passed. The status is `partial` when a point
 * was excluded or missing, and `insufficient` with no value when the series
 * gives none. Volatility needs `periods_per_year`.
 */
export function seriesFeature(feature_key, series, { metric_key, computed_at, periods_per_year }) {
  requireSeries(series);
  if (!SERIES_FEATURES.includes(feature_key)) throw new TypeError(`market-quality: unknown series feature ${feature_key}`);
  if (!metric_key || !Number.isFinite(Date.parse(computed_at))) throw new TypeError("market-quality: metric_key and computed_at are required");
  const r = feature_key === "max_drawdown" ? seriesDrawdown(series) : seriesVolatility(series, { periods_per_year });
  const { input_observation_ids, excluded_observation_ids, ...counts } = r.lineage;
  const pts = series.points.filter(usable);
  if (pts.some((p) => !p.observation_id)) throw new TypeError("market-quality: every used point needs its stored observation_id");
  const assessed = r.state === "assessed";
  const newest = pts.reduce((m, p) => Math.max(m, Date.parse(p.observed_at)), -Infinity);
  const at = series.expressed_in.indexOf(":");
  if (at < 1) throw new TypeError("market-quality: the series subject must be type:id");
  const missingness = [
    ...(assessed ? [] : [{ metric_key, status: "insufficient", reason: r.reason }]),
    ...Object.entries(counts.excluded.reasons).map(([reason, count]) => ({ metric_key, status: "excluded", reason, count })),
    ...(counts.gaps.intervals ? [{ metric_key, status: "unavailable", reason: FLAGS.VENUE_OUTAGE_GAP, count: counts.gaps.intervals }] : []),
    ...Object.entries(series.flags).filter(([, f]) => f.state !== "evaluated")
      .map(([flag, f]) => ({ metric_key, status: f.state, flag, ...(f.reason ? { reason: f.reason } : { count: f.points_unchecked }) })),
  ];
  return {
    feature: {
      subject_type: series.expressed_in.slice(0, at), subject_id: series.expressed_in.slice(at + 1),
      feature_key, definition_version: `${series.version}+${series.config_version}`,
      value_text: assessed ? decimalText(r[feature_key]) : null, unit: "ratio",
      status: !assessed ? "insufficient" : counts.excluded.count || counts.gaps.intervals || series.unplaced_observations.length ? "partial" : "observed",
      window_start: series.window_start, window_end: series.window_end,
      sampling: {
        interval_seconds: series.interval_seconds, expected: counts.expected, present: counts.used, gaps: series.gaps,
        series: { ...counts, primary_source: series.primary_source, requested_subject: series.subject_id, excluded_observation_ids,
          ...(feature_key === "max_drawdown" && assessed ? { peak_at: r.peak_at, trough_at: r.trough_at, spans_gap: r.spans_gap } : {}) },
      },
      computed_at, age_seconds: pts.length ? Math.max(0, Math.round((Date.parse(computed_at) - newest) / 1000)) : 0,
      missingness, disagreement: null,
    },
    input_observation_ids,
    // Subjects joined by an applied registry edge; an input may belong to one of them.
    predecessors: [...new Set(pts.map((p) => p.subject_id))].filter((s) => s !== series.expressed_in).sort(),
  };
}

// Twelve decimals, without exponent or trailing zeros: the lineage tables take decimal strings only.
function decimalText(v) { return v.toFixed(12).replace(/\.?0+$/, ""); }
