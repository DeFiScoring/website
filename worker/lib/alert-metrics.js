/**
 * worker/lib/alert-metrics.js — the server metric catalogue for
 * subject-typed threshold rules (#227), the validator the rule routes use,
 * the evaluator over the #221 state machine, notification content, and the
 * dry run (a replay of past snapshots, never a prediction).
 *
 * Pure: no D1, KV, fetch or clock reads. Not wired: the `/api/v1/alerts/*`
 * routes and the `alert_rules` rebuild are session 03's (#200), and the
 * snapshot-publish hook and the scan loop are session 07's (#293).
 * Contract: docs/data-contracts/alert-metrics.md.
 *
 * Rules (each pinned by test/alert-metrics.mjs):
 *   - The catalogue offers a metric only when its source is live: the caller
 *     passes `live_sources`, and a metric whose source is not in it is absent,
 *     not disabled. Creating a rule on any other metric is
 *     `400 unsupported_metric`.
 *   - Trigger and clear are required for level metrics and checked against
 *     the metric's direction (hysteresis: clear on the safe side or equal).
 *   - A value whose #119 data status is not usable (stale, unavailable,
 *     insufficient, withheld rating, demo …) is a gap: it never raises or
 *     clears a breach, and coverage-loss fires after the grace period.
 *   - Wallet rules (the legacy kinds) are not evaluated here; they keep
 *     worker/lib/alert-state.js and worker/lib/alerts.js unchanged.
 *     `protocol_event` is not offered: it has no live source (#709, #293).
 */

import { step, initialMemory, ruleConfig, ALERT_STATE_VERSION, EVENT, STATE, COVERAGE } from "./alert-state.js";
import { COMMON_DIMENSIONS } from "./common-dimensions.js";
import { BAND_KEYS } from "./asset-bands.js";

export const ALERT_METRICS_VERSION = "1.0.0";
export const SUBJECT_TYPES = Object.freeze(["wallet", "asset", "asset_watchlist", "portfolio"]);
export const DRY_RUN_LABEL = "Replay of past data, not a prediction";

/** Where each metric's value comes from. A metric is offered only when its source is live. */
export const SOURCES = Object.freeze({
  wallet_scan: "the scheduled wallet scan (worker/handlers/cron.js)",
  asset_rating: "the published asset rating snapshot (rating object of the index row)",
  asset_dimensions: "the published snapshot's dimension rows",
  cap_rank: "the published rank snapshot (#218)",
  peg: "the stablecoin class model's peg deviation (#112)",
  portfolio_analysis: "analyzePortfolio() on the stored portfolio (#229/#230 look-through)",
  scenario_run: "a saved stress-lab scenario run on the portfolio (#231)",
});

const ASSET_LIKE = ["asset", "asset_watchlist"];
const level = (o) => Object.freeze({ kind: "level", ...o, subjects: Object.freeze(o.subjects), comparators: Object.freeze(o.comparators) });

/**
 * The catalogue. Fields: id, label, unit, direction, comparators, min, max,
 * default_trigger, default_clear, subjects, source, kind ("level" |
 * "change" | "legacy"), classes (only for those asset classes), labels
 * (ordinal metrics), extract (where the value is read).
 */
export const METRICS = Object.freeze([
  // Wallet: the legacy kinds, evaluated by alert-state.js / alerts.js as today.
  ...[["health_factor", "Health factor", "below", 1.5], ["liquidation_risk", "Liquidation risk (health factor)", "below", 1.1],
    ["price", "Price", "below", null], ["score_change", "Wallet score change", "either", 50], ["approval_change", "New token approval", null, null]]
    .map(([id, label, dir, trig]) => Object.freeze({ id, label, kind: "legacy", unit: id === "price" ? "USD" : id === "score_change" ? "points" : id === "approval_change" ? null : "ratio",
      direction: dir, comparators: Object.freeze(dir === "either" ? ["changes_by"] : dir ? (id === "price" ? ["below", "above"] : [dir]) : []),
      default_trigger: trig, default_clear: null, subjects: Object.freeze(["wallet"]), source: "wallet_scan" })),
  level({ id: "rating.value", label: "Overall risk severity", unit: "/100", direction: "higher_is_more_risk", comparators: ["above"], min: 0, max: 100,
    default_trigger: 60, default_clear: 55, subjects: ASSET_LIKE, source: "asset_rating", description: "The asset's published severity, 0 to 100." }),
  level({ id: "rating.band", label: "Risk band", unit: "band", direction: "higher_is_more_risk", comparators: ["above"], min: 0, max: BAND_KEYS.length - 1,
    labels: BAND_KEYS, default_trigger: 2, default_clear: 2, subjects: ASSET_LIKE, source: "asset_rating",
    description: "The band as its position low=0 … severe=4. Trigger 2 alerts when the band is worse than elevated." }),
  ...COMMON_DIMENSIONS.map((d) => level({ id: `dimension.${d}`, label: `${d.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase())} severity`, unit: "/100",
    direction: "higher_is_more_risk", comparators: ["above"], min: 0, max: 100, default_trigger: 70, default_clear: 65, subjects: ASSET_LIKE,
    source: "asset_dimensions", dimension: d, description: `The ${d.replace(/_/g, " ")} dimension (#177) of the published rating.` })),
  level({ id: "confidence", label: "Model confidence", unit: "level", direction: "lower_is_more_risk", comparators: ["below"], min: 0, max: 2,
    labels: ["low", "medium", "high"], default_trigger: 1, default_clear: 1, subjects: ASSET_LIKE, source: "asset_rating",
    description: "Confidence as low=0, medium=1, high=2. Trigger 1 alerts when it falls below medium." }),
  level({ id: "coverage", label: "Evidence coverage", unit: "%", direction: "lower_is_more_risk", comparators: ["below"], min: 0, max: 100,
    default_trigger: 80, default_clear: 85, subjects: ASSET_LIKE, source: "asset_rating", description: "Share of the model's inputs with usable evidence." }),
  level({ id: "peg.deviation", label: "Peg deviation", unit: "bps", direction: "higher_is_more_risk", comparators: ["above"], min: 0, max: 10000,
    default_trigger: 100, default_clear: 50, subjects: ["asset"], classes: ["stablecoin"], source: "peg",
    description: "Absolute deviation from the reference value, in basis points." }),
  Object.freeze({ id: "cap_rank.change", label: "Cap rank change", kind: "change", unit: "places", direction: "either", comparators: Object.freeze(["changes_by"]),
    min: 1, max: 1000, default_trigger: 5, default_clear: null, subjects: Object.freeze(["asset"]), source: "cap_rank",
    description: "Moves of at least this many places since the last published rank." }),
  level({ id: "portfolio.issuer_share_max", label: "Largest issuer share", unit: "%", direction: "higher_is_more_risk", comparators: ["above"], min: 0, max: 100,
    default_trigger: 40, default_clear: 35, subjects: ["portfolio"], source: "portfolio_analysis", concentration: "issuer",
    description: "The largest issuer's share of valued exposure after look-through; opaque and unknown value is not an issuer." }),
  level({ id: "portfolio.bridge_share_max", label: "Largest bridge share", unit: "%", direction: "higher_is_more_risk", comparators: ["above"], min: 0, max: 100,
    default_trigger: 25, default_clear: 20, subjects: ["portfolio"], source: "portfolio_analysis", concentration: "bridge",
    description: "The largest single bridge's share of valued exposure after look-through." }),
  level({ id: "portfolio.opaque_share", label: "Opaque share", unit: "%", direction: "higher_is_more_risk", comparators: ["above"], min: 0, max: 100,
    default_trigger: 10, default_clear: 8, subjects: ["portfolio"], source: "portfolio_analysis",
    description: "Valued exposure the look-through could not attribute (opaque), as a share of valued exposure." }),
  level({ id: "portfolio.unvalued_positions_share", label: "Unpriced or unknown positions", unit: "%", direction: "higher_is_more_risk", comparators: ["above"],
    min: 0, max: 100, default_trigger: 10, default_clear: 5, subjects: ["portfolio"], source: "portfolio_analysis",
    description: "Positions that are unpriced, unknown or could not be read, as a share of all positions." }),
  level({ id: "portfolio.scenario_loss", label: "Scenario loss", unit: "%", direction: "higher_is_more_risk", comparators: ["above"], min: 0, max: 100,
    default_trigger: 20, default_clear: 15, subjects: ["portfolio"], source: "scenario_run", needs: ["scenario_id"],
    description: "Loss from a saved scenario (#231), as a share of the portfolio's valued exposure before the shock." }),
]);

export function getMetric(id) { return METRICS.find((m) => m.id === id) ?? null; }

const publicMetric = (m) => {
  const o = { id: m.id, key: m.id, label: m.label, unit: m.unit, direction: m.direction, comparators: [...m.comparators], kind: m.kind,
    min: m.min ?? null, max: m.max ?? null, default_trigger: m.default_trigger, default_clear: m.default_clear, source: m.source, live: true };
  if (m.labels) o.labels = [...m.labels];
  if (m.classes) o.classes = [...m.classes];
  if (m.needs) o.needs = [...m.needs];
  if (m.description) o.description = m.description;
  o.data_status = m.kind === "legacy" ? "evaluated by the wallet scan (unchanged)"
    : "stale, unavailable, insufficient or withheld values are a gap: no breach and no clear; coverage-loss after the grace period";
  return o;
};

/**
 * GET /api/v1/alerts/metrics?subject_type=. Only metrics whose source is live.
 * subject: optional { classes } narrows class-specific metrics (peg).
 */
export function catalogue({ subject_type, live_sources = [], subject = null } = {}) {
  if (!SUBJECT_TYPES.includes(subject_type)) return { ok: false, http: 400, error: "invalid_request", field: "subject_type" };
  const live = new Set(live_sources);
  const metrics = METRICS.filter((m) => m.subjects.includes(subject_type) && live.has(m.source) &&
    (!m.classes || !subject?.classes || m.classes.some((c) => subject.classes.includes(c)))).map(publicMetric);
  return { ok: true, version: ALERT_METRICS_VERSION, subject_type, metrics };
}

/* ---------- validation ---------- */

const bad = (field, message) => ({ ok: false, http: 400, error: "invalid_request", field, message });

/**
 * input: { subject_type, subject_id, metric, comparator, trigger, clear, dwell, channels, notify_coverage_loss, params }
 * ctx:   { live_sources, canAccess(subject_type, subject_id) → bool, subject?: { classes } }
 * Returns { ok, rule } or { ok:false, http, error, field }.
 */
export function validateRule(input, ctx = {}) {
  const r = input || {};
  if (!SUBJECT_TYPES.includes(r.subject_type)) return bad("subject_type", "unknown subject type");
  if (typeof r.subject_id !== "string" || !r.subject_id) return bad("subject_id", "subject id required");
  const m = getMetric(r.metric);
  const offered = catalogue({ subject_type: r.subject_type, live_sources: ctx.live_sources, subject: ctx.subject }).metrics || [];
  if (!m || !offered.some((x) => x.id === m.id)) return { ok: false, http: 400, error: "unsupported_metric", metric: r.metric ?? null };
  if (typeof ctx.canAccess === "function" && !ctx.canAccess(r.subject_type, r.subject_id)) return { ok: false, http: 403, error: "subject_not_accessible" };
  if (m.comparators.length && !m.comparators.includes(r.comparator)) return bad("comparator", `choose ${m.comparators.join(" or ")}`);
  const num = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
  const rule = { subject_type: r.subject_type, subject_id: r.subject_id, metric: m.id, comparator: r.comparator ?? null, unit: m.unit,
    trigger: null, clear: null, dwell: null, notify_coverage_loss: r.notify_coverage_loss !== false,
    channels: Array.isArray(r.channels) ? r.channels.filter((c) => typeof c === "string") : [], params: {} };
  for (const need of m.needs || []) {
    if (typeof r.params?.[need] !== "string" || !r.params[need]) return bad(`params.${need}`, `${need} required`);
    rule.params[need] = r.params[need];
  }
  if (m.kind === "legacy") {
    rule.engine = "legacy";
    if (m.id === "approval_change") return { ok: true, rule };
    const t = num(r.trigger);
    if (!Number.isFinite(t)) return bad("trigger", "trigger required");
    rule.trigger = t;
    try { ruleConfig({ kind: m.id, params: m.id === "score_change" ? { delta: t } : { trigger: t, direction: r.comparator } }); }
    catch (e) { return bad("trigger", e.message); }
    return { ok: true, rule };
  }
  const t = num(r.trigger);
  if (!Number.isFinite(t)) return bad("trigger", "trigger level required");
  if (t < m.min || t > m.max) return bad("trigger", `trigger from ${m.min} to ${m.max} ${m.unit}`);
  rule.trigger = t;
  if (m.kind === "change") {
    if (r.clear != null && r.clear !== "") return bad("clear", "a change metric has no clear level");
  } else {
    const c = num(r.clear);
    if (!Number.isFinite(c)) return bad("clear", "clear level required");
    if (c < m.min || c > m.max) return bad("clear", `clear from ${m.min} to ${m.max} ${m.unit}`);
    if (r.comparator === "above" ? c > t : c < t) return bad("clear", `for "${r.comparator}" the clear level must be on the safe side of the trigger or equal to it`);
    rule.clear = c;
  }
  if (r.dwell != null && r.dwell !== "") {
    const d = num(r.dwell);
    if (!Number.isInteger(d) || d < 0 || d > 10) return bad("dwell", "dwell is 0 to 10 snapshots");
    rule.dwell = d;
  }
  return { ok: true, rule };
}

/* ---------- observations ---------- */

const RATING_STATUS = { rated: "observed", partially_assessed: "partial", withheld: "insufficient", pending_review: "insufficient", not_applicable: "insufficient" };
const pct = (x) => (x == null || x === "" || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 1e8) / 1e6);   // fraction → %
const gap = (status, reason, extra = {}) => ({ status, value: null, reason, ...extra });

/**
 * One observation of `metric` from a subject snapshot. Returns
 * { status, value, reason?, as_of, snapshot_id, model_version }.
 * Asset snapshot: { asset_id, snapshot_id, as_of, model_version, rating, dimensions[], rank, rank_status, peg?, data_status? }.
 * Portfolio snapshot: an analyzePortfolio() result's `analysis` (+ `scenario_runs` keyed by scenario id).
 */
export function observe(metric, snap, params = {}) {
  const m = typeof metric === "string" ? getMetric(metric) : metric;
  if (!m || m.kind === "legacy") throw new TypeError("not a catalogue metric: " + JSON.stringify(metric));
  const meta = { as_of: snap?.as_of ?? snap?.rating?.as_of ?? snap?.inputs?.as_of ?? null, snapshot_id: snap?.snapshot_id ?? snap?.rating?.snapshot_id ?? snap?.analysis_id ?? null,
    model_version: snap?.model_version ?? snap?.rating?.model_version ?? null };
  if (!snap) return { ...gap("unavailable", "no_snapshot"), ...meta };
  if (snap.data_status && !["observed", "observed_zero", "partial"].includes(snap.data_status)) return { ...gap(snap.data_status, snap.data_status), ...meta };
  let o;
  switch (m.source) {
    case "asset_rating": {
      const g = snap.rating;
      const st = g ? RATING_STATUS[g.status] ?? "insufficient" : "unavailable";
      if (!g || g.value == null && m.id !== "coverage" || !["observed", "partial"].includes(st)) { o = gap(["observed", "partial"].includes(st) ? "insufficient" : st, g?.withheld_reason || (g ? `rating_${g.status}` : "no_rating")); break; }
      if (m.id === "rating.value") o = { status: st, value: g.value };
      else if (m.id === "rating.band") { const i = BAND_KEYS.indexOf(g.band); o = i < 0 ? gap("insufficient", "no_band") : { status: st, value: i }; }
      else if (m.id === "confidence") { const i = m.labels.indexOf(g.confidence); o = i < 0 ? gap("insufficient", "no_confidence") : { status: st, value: i }; }
      else if (m.id === "coverage") { const v = pct(g.coverage); o = v == null ? gap("insufficient", "no_coverage") : { status: st, value: v }; }
      break;
    }
    case "asset_dimensions": {
      const d = (snap.dimensions || []).find((x) => x.key === m.dimension);
      if (!d) o = gap("insufficient", "dimension_not_published");
      else if (!["observed", "partial", "observed_zero"].includes(d.status) || !Number.isFinite(d.severity)) o = gap(["stale", "insufficient", "conflicting", "unavailable"].includes(d.status) ? d.status : "insufficient", `dimension_${d.status}`);
      else o = { status: d.status, value: d.severity };
      break;
    }
    case "cap_rank":
      o = snap.rank_status === "ranked" || snap.rank_status === "tied" ? { status: "observed", value: snap.rank } : gap("insufficient", snap.rank_reason || "unranked");
      break;
    case "peg": {
      const p = snap.peg;
      o = p && p.status === "observed" && Number.isFinite(Number(p.deviation_bps)) ? { status: "observed", value: Math.abs(Number(p.deviation_bps)) } : gap(p?.status || "unavailable", p?.reason || "no_peg_reading");
      break;
    }
    case "portfolio_analysis": {
      const a = snap, valued = a.totals?.valued;
      if (valued == null || Number(valued) === 0) { o = gap("unavailable", a.totals?.valued_reason ? "nothing_read" : "nothing_valued"); break; }
      if (m.concentration) {
        const rows = (a.concentration?.[m.concentration]?.rows || []).filter((r) => !["opaque", "unknown", "not_bridged"].includes(r.key) && r.share_of_valued != null);
        if (!a.concentration?.[m.concentration]) { o = gap("insufficient", `no_${m.concentration}_concentration`); break; }
        const top = rows.reduce((b, r) => (b == null || Number(r.share_of_valued) > Number(b.share_of_valued) ? r : b), null);
        o = { status: "observed", value: top ? pct(top.share_of_valued) : 0, detail: top ? { key: top.key, label: top.label } : null };
      } else if (m.id === "portfolio.opaque_share") o = { status: "observed", value: pct(Number(a.totals.opaque || 0) / Number(valued)) };
      else {
        const n = a.inputs?.position_count;
        if (!n) { o = gap("insufficient", "no_positions"); break; }
        const unv = (a.totals.unpriced_count || 0) + (a.totals.unknown_count || 0) + (a.totals.unavailable_count || 0);
        o = { status: "observed", value: Math.round(Math.min(1, unv / n) * 1e8) / 1e6 };
      }
      break;
    }
    case "scenario_run": {
      const run = snap.scenario_runs?.[params.scenario_id];
      const res = run?.results?.find((x) => x.metric === "value_change");
      const before = Number(snap.totals?.valued);
      if (!run || !res || res.value == null || !Number.isFinite(before) || before === 0) { o = gap("insufficient", !run ? "scenario_not_run" : "scenario_result_not_defined"); break; }
      o = { status: "observed", value: Math.max(0, pct(-Number(res.value) / before)), detail: { scenario_id: params.scenario_id, run_id: run.run_id ?? null } };
      break;
    }
    default: o = gap("unavailable", "unknown_source");
  }
  return { ...meta, ...o };
}

/* ---------- evaluation over the #221 state machine ---------- */

/** The alert-state config for a catalogue rule (threshold or delta), with the metric id as its kind. */
export function stateConfig(rule) {
  const m = getMetric(rule.metric);
  if (!m || m.kind === "legacy") throw new TypeError("wallet rules stay on alert-state.js kinds: " + JSON.stringify(rule.metric));
  const dwell = rule.dwell ? { trigger_ticks: rule.dwell, clear_ticks: rule.dwell } : undefined;
  // Snapshot-driven: each tick is a publication, not a poll, so a withheld or
  // missing value loses coverage at once (grace 0) unless the rule says otherwise.
  const grace = rule.coverage_grace_secs ?? 0;
  const base = m.kind === "change"
    ? ruleConfig({ id: rule.id, kind: "score_change", params: { delta: rule.trigger, direction: "either", coverage_grace_secs: grace } })
    : ruleConfig({ id: rule.id, kind: "price", params: { trigger: rule.trigger, clear: rule.clear, direction: rule.comparator, dwell, coverage_grace_secs: grace } });
  return { ...base, kind: m.kind === "change" ? "score_change" : "price", metric: m.id };
}

export function initialRuleMemory() { return { v: ALERT_STATE_VERSION, core: initialMemory(), last_model_version: null, last_snapshot_id: null }; }

/**
 * Advance a catalogue rule by one subject snapshot.
 * rule: a validated rule plus { id, subject_name? }. memory: initialRuleMemory() or a stored one.
 * Returns { memory, events, outcome, observation }. Events are #221 events with
 * the notification fields added (see notificationContent).
 */
export function evaluateMetricRule(rule, memory, snap, { at } = {}) {
  const m = getMetric(rule.metric);
  const cfg = stateConfig(rule);
  const mem = memory || initialRuleMemory();
  const obs = observe(m, snap, rule.params || {});
  const when = at ?? obs.as_of;
  const r = step(cfg, mem.core, { at: when, status: obs.status, value: obs.value, reason: obs.reason });
  const events = r.events
    .filter((e) => rule.notify_coverage_loss !== false || ![EVENT.COVERAGE_LOST, EVENT.COVERAGE_RESTORED].includes(e.type))
    .map((e) => ({ ...e, kind: m.id, ...notificationContent(rule, e, obs, mem) }));
  const next = { v: ALERT_STATE_VERSION, core: r.memory,
    last_model_version: r.outcome === "evaluated" ? obs.model_version : mem.last_model_version,
    last_snapshot_id: r.outcome === "evaluated" ? obs.snapshot_id : mem.last_snapshot_id };
  return { memory: next, events, outcome: r.outcome, observation: obs };
}

/**
 * A watchlist rule is evaluated per member asset, each with its own memory
 * (hysteresis per asset). snaps: { [asset_id]: snapshot }. memories: { [asset_id]: memory }.
 */
export function evaluateWatchlistRule(rule, memories, snaps, { at } = {}) {
  const out = { memories: {}, events: [] };
  for (const assetId of Object.keys(snaps).sort()) {
    const r = evaluateMetricRule({ ...rule, id: `${rule.id}:${assetId}`, member_asset_id: assetId }, memories?.[assetId], snaps[assetId], { at });
    out.memories[assetId] = r.memory;
    out.events.push(...r.events.map((e) => ({ ...e, rule_id: rule.id, member_asset_id: assetId })));
  }
  return out;
}

/** Notification fields: subject, metric, value with unit, threshold, as-of, model version, permalink, model-change flag. */
export function notificationContent(rule, ev, obs, prevMemory) {
  const m = getMetric(rule.metric);
  const assetId = rule.subject_type === "asset" ? rule.subject_id : rule.subject_type === "asset_watchlist" ? (rule.member_asset_id ?? null) : null;
  const changed = prevMemory?.last_model_version != null && obs.model_version != null && prevMemory.last_model_version !== obs.model_version;
  const fmt = (v) => (v == null ? null : m.labels ? m.labels[v] ?? String(v) : `${v}${m.unit === "%" ? "%" : " " + m.unit}`);
  const content = {
    subject: { type: rule.subject_type, id: rule.subject_id, name: rule.subject_name ?? null, ...(assetId && rule.subject_type === "asset_watchlist" ? { asset_id: assetId } : {}) },
    metric: { id: m.id, label: m.label, unit: m.unit },
    value: ev.value ?? obs.value ?? null, value_text: fmt(ev.value ?? obs.value ?? null),
    threshold: { comparator: rule.comparator, trigger: rule.trigger, clear: rule.clear, trigger_text: fmt(rule.trigger), clear_text: fmt(rule.clear) },
    as_of: obs.as_of, snapshot_id: obs.snapshot_id, model_version: obs.model_version,
    previous_model_version: prevMemory?.last_model_version ?? null,
    model_version_changed: changed,
    permalink: assetId && obs.snapshot_id ? `/research/rating/?id=${encodeURIComponent(assetId)}&snapshot=${encodeURIComponent(obs.snapshot_id)}` : null,
  };
  const what = { [EVENT.BREACHED]: `went ${rule.comparator} ${content.threshold.trigger_text}`, [EVENT.CLEARED]: `is back past ${content.threshold.clear_text}`,
    [EVENT.CHANGED]: `moved by at least ${content.threshold.trigger_text}`, [EVENT.COVERAGE_LOST]: "has no usable data (coverage lost)",
    [EVENT.COVERAGE_RESTORED]: "has usable data again" }[ev.type] || ev.type;
  content.text = `${m.label} of ${rule.subject_name || rule.subject_id} ${what}` +
    (content.value_text != null && ev.type !== EVENT.COVERAGE_LOST ? ` (now ${content.value_text})` : "") +
    (content.as_of ? `, as of ${content.as_of}` : "") + (content.model_version ? `, model ${content.model_version}` : "") +
    (changed ? `. This coincides with a model version change (${content.previous_model_version} → ${content.model_version}).` : ".");
  return content;
}

/* ---------- dry run ---------- */

/**
 * POST /api/v1/alerts/rules/dry-run: replay a rule over past snapshots
 * (oldest first) and say how often it would have changed state. Labelled as a
 * replay; never extrapolated. Fewer than 2 usable snapshots → available:false.
 */
export function dryRun(rule, history = []) {
  const m = getMetric(rule.metric);
  if (!m || m.kind === "legacy") return { replay: true, label: DRY_RUN_LABEL, available: false, reason: "metric_not_replayable" };
  const snaps = [...history].sort((a, b) => Date.parse(asOf(a)) - Date.parse(asOf(b)));
  const usable = snaps.filter((s) => ["observed", "partial", "observed_zero"].includes(observe(m, s, rule.params || {}).status));
  const base = { replay: true, label: DRY_RUN_LABEL, from: snaps.length ? asOf(snaps[0]) : null, to: snaps.length ? asOf(snaps.at(-1)) : null, snapshots: snaps.length };
  if (usable.length < 2) return { ...base, available: false, reason: "insufficient_history", usable_snapshots: usable.length };
  let mem = initialRuleMemory();
  const events = [];
  for (const s of snaps) {
    const r = evaluateMetricRule({ ...rule, id: rule.id ?? "dry_run" }, mem, s);
    mem = r.memory;
    for (const e of r.events) events.push({ at: new Date(e.at).toISOString(), type: e.type, value: e.value ?? null, model_version_changed: e.model_version_changed });
  }
  const changes = events.filter((e) => [EVENT.BREACHED, EVENT.CLEARED, EVENT.CHANGED].includes(e.type)).length;
  return { ...base, available: true, usable_snapshots: usable.length, changes, events, final_state: mem.core.state, final_coverage: mem.core.coverage };
}
const asOf = (s) => s?.as_of ?? s?.rating?.as_of ?? s?.inputs?.as_of;

export { STATE, COVERAGE, EVENT };
