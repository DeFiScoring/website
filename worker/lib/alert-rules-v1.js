/* DeFiScoring – subject alert rules (#227): metric catalogue, validation,
 * replay-labelled dry run, legacy wallet-rule view.
 *
 * Contract: docs/data-contracts/alert-rules-v1.md. Pure: no D1, KV, fetch or
 * clock reads. The handler (worker/handlers/alerts-v1.js) supplies what the
 * catalogue needs to know about the real data sources (`availability`) and
 * the dated published items a dry run replays.
 *
 * A metric is offered only when its source can produce an observation series
 * now. Anything else is listed under `unavailable` with a reason, so the UI can
 * say why, and a rule on it is refused (`unsupported_metric`) rather than
 * accepted into a state where it can never fire.
 *
 * Every rule is evaluated by the #221 evaluator (worker/lib/alert-state.js) as
 * kind `metric`: hysteresis, dwell, gap-safe memory and coverage events are the
 * same as for wallet rules. Legacy wallet rules (/api/alerts/rules) are not
 * changed; v1 lists them read-only through legacyRuleView().
 */

import { COMMON_DIMENSIONS } from "./common-dimensions.js";
import { replay, ruleConfig, EVENT } from "./alert-state.js";

export const ALERT_RULES_V1_VERSION = "1.0.0";
export const SUBJECT_TYPES = Object.freeze(["asset", "asset_watchlist", "portfolio"]);
export const COMPARATORS = Object.freeze({ above: "above", below: "below" });
export const MAX_DWELL_TICKS = 96;
export const MAX_DWELL_SECS = 30 * 86400;
export const MAX_CHANNELS = 3;

/* ---------- observations from published items ---------- */

// Published dimension states (asset-bands DIMENSION_STATES) → #221 gap words.
const DIM_GAP = { stale: "stale", insufficient: "insufficient", conflicting: "conflicting" };

/** Rating severity of a published item → one #221 observation. */
function ratingObs(item) {
  if (!item) return { status: "unavailable", value: null, reason: "item_missing" };
  if (item.state === "rated" && Number.isFinite(item.overall?.severity)) return { status: "observed", value: item.overall.severity };
  // withheld / partially assessed / pending: no value, and not "no position".
  return { status: "insufficient", value: null, reason: (item.reasons && item.reasons[0]) || item.state || "not_rated" };
}
function dimensionObs(key) {
  return (item) => {
    if (!item) return { status: "unavailable", value: null, reason: "item_missing" };
    const d = (item.dimensions || []).find((x) => x.key === key);
    if (!d) return { status: "unavailable", value: null, reason: "dimension_missing" };
    if (d.state === "assessed" && Number.isFinite(d.severity)) return { status: "observed", value: d.severity };
    if (d.state === "not_applicable") return { status: "observed", value: null, reason: "not_applicable" };
    return { status: DIM_GAP[d.state] || "unavailable", value: null, reason: d.state || "unknown_state" };
  };
}
function coverageObs(item) {
  if (!item) return { status: "unavailable", value: null, reason: "item_missing" };
  const v = item.coverage?.value;
  if (!Number.isFinite(v)) return { status: "unavailable", value: null, reason: "coverage_not_evaluated" };
  return { status: "observed", value: round(v * 100, 4) };
}

/**
 * Worst member of a watchlist. Usable members give the value; if some members
 * are gaps the observation is `partial` (still usable, #221), and if none is
 * usable it is a gap with the members' first reason.
 */
function worstOf(one, comparator) {
  return (items) => {
    const list = Array.isArray(items) ? items : [];
    if (!list.length) return { status: "unavailable", value: null, reason: "watchlist_empty" };
    const obs = list.map(one);
    const usable = obs.filter((o) => o.status === "observed" && Number.isFinite(o.value));
    if (!usable.length) {
      const none = obs.every((o) => o.status === "observed" && o.value == null);
      return none ? { status: "observed", value: null, reason: "not_applicable" } : { status: "insufficient", value: null, reason: obs.find((o) => o.reason)?.reason || "no_usable_member" };
    }
    const vals = usable.map((o) => o.value);
    const value = comparator === "below" ? Math.min(...vals) : Math.max(...vals);
    return { status: usable.length === obs.length ? "observed" : "partial", value, members: { usable: usable.length, total: obs.length } };
  };
}

/* ---------- catalogue ---------- */

const SEVERITY = { unit: "/100", direction: "higher_is_more_risk", comparators: ["above"], min: 0, max: 100 };

const ASSET_METRICS = [
  { key: "rating.value", label: "Overall risk severity", ...SEVERITY, default_trigger: 60, default_clear: 55,
    description: "The asset's published severity, 0 to 100.", requires: "class_model_ready", source: "published item overall.severity", observe: ratingObs },
  ...COMMON_DIMENSIONS.map((k) => ({
    key: "dimension." + k, label: dimLabel(k) + " severity", ...SEVERITY, default_trigger: 70, default_clear: 65,
    description: "The " + dimLabel(k).toLowerCase() + " dimension of the published rating.", requires: "class_model_ready",
    source: `published item dimensions[key=${k}].severity`, observe: dimensionObs(k),
  })),
  { key: "coverage", label: "Evidence coverage", unit: "%", direction: "lower_is_more_risk", comparators: ["below"], min: 0, max: 100,
    default_trigger: 80, default_clear: 85, description: "Share of the model's inputs with usable evidence.",
    requires: "published_snapshots", source: "published item coverage.value × 100", observe: coverageObs },
];

const CATALOGUE = Object.freeze({
  asset: ASSET_METRICS,
  asset_watchlist: ASSET_METRICS.map((m) => ({
    ...m, label: m.label + " (worst asset on the list)", requires: m.requires, source: "worst of: " + m.source,
    observe: worstOf(m.observe, m.comparators[0]), aggregate: "worst_member",
  })),
  portfolio: [
    // Computed by worker/lib/portfolio-analysis.js on request, but no dated
    // series is recorded yet (#224/S13), so a rule could never see a change.
    { key: "portfolio.unpriced_share", label: "Unpriced share of positions", unit: "%", direction: "higher_is_more_risk", comparators: ["above"],
      min: 0, max: 100, default_trigger: 20, default_clear: 15, requires: "portfolio_series", source: "portfolio-analysis totals (unpriced / all positions)" },
    { key: "portfolio.top_concentration", label: "Largest single exposure", unit: "%", direction: "higher_is_more_risk", comparators: ["above"],
      min: 0, max: 100, default_trigger: 40, default_clear: 35, requires: "portfolio_series", source: "portfolio-analysis concentration (largest key)" },
  ],
});

const UNAVAILABLE_REASON = {
  class_model_ready: "class_model_not_ready",
  published_snapshots: "no_published_snapshot",
  portfolio_series: "portfolio_series_not_recorded",
};
export const UNAVAILABLE_TEXT = Object.freeze({
  class_model_not_ready: "No asset class has a gate-passed model yet, so no published severity can change.",
  no_published_snapshot: "No published snapshot exists yet to observe.",
  portfolio_series_not_recorded: "Portfolio figures are computed on request but not yet recorded over time, so a rule could not see a change.",
});

/**
 * availability: { class_model_ready: bool, published_snapshots: bool, portfolio_series: bool }
 * Use availabilityFrom() to derive it from the class gate rows and the
 * published snapshot count.
 */
export function metricCatalogue(subjectType, availability = {}) {
  if (!SUBJECT_TYPES.includes(subjectType)) return { error: "invalid_subject_type", subject_types: SUBJECT_TYPES };
  const metrics = [], unavailable = [];
  for (const m of CATALOGUE[subjectType]) {
    const live = !!availability[m.requires];
    // A severity metric also needs snapshots to exist at all.
    const snaps = m.requires === "class_model_ready" ? !!availability.published_snapshots : true;
    if (live && snaps) metrics.push(publicMetric(m));
    else {
      const reason = !snaps ? UNAVAILABLE_REASON.published_snapshots : UNAVAILABLE_REASON[m.requires];
      unavailable.push({ key: m.key, label: m.label, reason, text: UNAVAILABLE_TEXT[reason] });
    }
  }
  return { subject_type: subjectType, version: ALERT_RULES_V1_VERSION, metrics, unavailable };
}

/** gateRows: class-gate readiness rows ({ ready }) per class; snapshots: count of published snapshots. */
export function availabilityFrom({ gateRows = [], publishedSnapshots = 0, portfolioSeries = false } = {}) {
  return {
    class_model_ready: gateRows.some((r) => r && r.ready === true),
    published_snapshots: publishedSnapshots > 0,
    portfolio_series: !!portfolioSeries,
  };
}

function publicMetric(m) {
  const { observe, requires, aggregate, ...rest } = m;
  return { ...rest, live: true, ...(aggregate ? { aggregate } : {}) };
}
function findMetric(subjectType, key) { return (CATALOGUE[subjectType] || []).find((m) => m.key === key) || null; }

/* ---------- validation ---------- */

/**
 * body: { subject_type, subject_id, metric, comparator, trigger, clear, dwell?,
 *         channels?, notify_coverage_loss?, status? }
 * catalogue: metricCatalogue(subject_type, availability)
 * channels:  the user's channels [{ id, verified }]
 * Returns { ok: true, rule } or { ok: false, status, error, fields? }.
 */
export function validateRule(body, { catalogue, channels = [] } = {}) {
  const b = body && typeof body === "object" ? body : {};
  const fields = {};
  if (!SUBJECT_TYPES.includes(b.subject_type)) return { ok: false, status: 400, error: "invalid_subject_type" };
  if (typeof b.subject_id !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(b.subject_id)) fields.subject_id = "required";
  const offered = (catalogue?.metrics || []).find((m) => m.key === b.metric);
  if (!offered) {
    const why = (catalogue?.unavailable || []).find((u) => u.key === b.metric);
    return { ok: false, status: 400, error: "unsupported_metric", reason: why ? why.reason : "unknown_metric" };
  }
  const comparator = b.comparator ?? offered.comparators[0];
  if (!offered.comparators.includes(comparator)) fields.comparator = "unsupported";
  const num = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
  const trigger = num(b.trigger), clear = b.clear == null || b.clear === "" ? trigger : num(b.clear);
  const inRange = (v) => Number.isFinite(v) && (offered.min == null || v >= offered.min) && (offered.max == null || v <= offered.max);
  if (!inRange(trigger)) fields.trigger = "out_of_range";
  if (!inRange(clear)) fields.clear = "out_of_range";
  else if (Number.isFinite(trigger) && (comparator === "above" ? clear > trigger : clear < trigger)) fields.clear = "unsafe_side";
  const dwell = normDwell(b.dwell, fields);
  const chans = Array.isArray(b.channels) ? [...new Set(b.channels)] : [];
  if (chans.length > MAX_CHANNELS) fields.channels = "too_many";
  else if (chans.some((id) => !channels.some((c) => c.id === id && c.verified))) fields.channels = "unverified_or_unknown";
  const status = b.status == null ? "active" : b.status;
  if (!["active", "paused"].includes(status)) fields.status = "invalid";
  if (Object.keys(fields).length) return { ok: false, status: 422, error: "invalid_rule", fields };
  return {
    ok: true,
    rule: {
      subject_type: b.subject_type, subject_id: b.subject_id, metric: offered.key, metric_label: offered.label, unit: offered.unit,
      comparator, trigger, clear, dwell, channels: chans, notify_coverage_loss: b.notify_coverage_loss !== false, status,
    },
  };
}

function normDwell(d, fields) {
  if (d == null) return null;
  if (typeof d !== "object") { fields.dwell = "invalid"; return null; }
  const out = {};
  for (const [k, max] of [["trigger_ticks", MAX_DWELL_TICKS], ["trigger_secs", MAX_DWELL_SECS], ["clear_ticks", MAX_DWELL_TICKS], ["clear_secs", MAX_DWELL_SECS]]) {
    if (d[k] == null) continue;
    if (!Number.isInteger(d[k]) || d[k] < 0 || d[k] > max) { fields.dwell = "invalid"; return null; }
    out[k] = d[k];
  }
  return Object.keys(out).length ? out : null;
}

/** A validated v1 rule → the #221 evaluator's rule (kind `metric`). Throws on a config alert-state refuses. */
export function toEvaluatorRule(rule, id = rule.id ?? null) {
  const r = { id, kind: "metric", params: { trigger: rule.trigger, clear: rule.clear, direction: rule.comparator, dwell: rule.dwell || {} } };
  ruleConfig(r);
  return r;
}

/** What the evaluator sees for one published subject state (item, or items for a watchlist). */
export function observe(rule, subjectState, at) {
  const m = findMetric(rule.subject_type, rule.metric);
  if (!m) throw new TypeError("unknown metric " + rule.metric);
  const o = m.observe(subjectState);
  return { at, status: o.status, value: o.value, ...(o.reason ? { reason: o.reason } : {}) };
}

/* ---------- dry run ---------- */

/**
 * A replay of past published snapshots through the rule as it is now. No
 * notification is sent and nothing is stored. `history`:
 * [{ at (ISO or ms), snapshot_id, state }] where `state` is the published item
 * (asset) or the list of items (watchlist), oldest first.
 */
export function dryRun(rule, history = []) {
  const label = "Replay of past published data with this rule. No alert was or will be sent from it.";
  const rows = (history || []).filter((h) => h && h.at != null).map((h) => ({ ...h, ms: typeof h.at === "number" ? h.at : Date.parse(h.at) }))
    .filter((h) => Number.isFinite(h.ms)).sort((a, b) => a.ms - b.ms);
  if (!rows.length) return { replay: true, available: false, reason: "no_history", label, snapshots: 0, events: [] };
  const evalRule = toEvaluatorRule(rule, "dry_run");
  const obs = rows.map((h) => observe(rule, h.state, h.ms));
  const r = replay(evalRule, obs.map(({ reason, ...o }) => o));
  let changes = 0, prev;
  for (const o of obs) { if (o.status === "observed" || o.status === "partial") { if (prev !== undefined && o.value !== prev) changes++; prev = o.value; } }
  const iso = (ms) => new Date(ms).toISOString();
  return {
    replay: true, available: true, label,
    from: iso(rows[0].ms), to: iso(rows[rows.length - 1].ms), snapshots: rows.length, changes,
    gaps: obs.filter((o) => o.status !== "observed" && o.status !== "partial").map((o) => ({ at: iso(o.at), status: o.status, reason: o.reason || null })),
    events: r.events.filter((e) => rule.notify_coverage_loss !== false || (e.type !== EVENT.COVERAGE_LOST && e.type !== EVENT.COVERAGE_RESTORED))
      .map((e) => ({ at: iso(e.at), type: e.type, value: e.value ?? null })),
    final_state: r.memory.state, final_coverage: r.memory.coverage,
    coverage_events_included: rule.notify_coverage_loss !== false,
  };
}

/* ---------- legacy wallet rules ---------- */

/** A pre-#227 wallet rule row (migrations/0007) in the v1 list shape, read-only. */
export function legacyRuleView(row) {
  const p = safeJson(row.params_json) || {};
  return {
    id: row.id, legacy: true, read_only_reason: "Wallet rules are managed on the wallet alerts page.",
    subject_type: "wallet", subject_id: row.wallet_address, metric: "wallet." + row.kind, metric_label: row.kind,
    comparator: p.direction ?? null, trigger: p.trigger ?? p.threshold ?? null, clear: p.clear ?? null, dwell: p.dwell ?? null,
    channels: safeJson(row.channels_json) || [], status: row.is_active === 0 ? "paused" : "active",
  };
}

export const DRY_RUN_EVENT_TYPES = Object.freeze([EVENT.BREACHED, EVENT.CLEARED, EVENT.COVERAGE_LOST, EVENT.COVERAGE_RESTORED]);

function dimLabel(k) { const s = k.replace(/_/g, " "); return s[0].toUpperCase() + s.slice(1); }
function round(v, dp) { const f = 10 ** dp; return Math.round(v * f) / f; }
function safeJson(s) { try { return s ? JSON.parse(s) : null; } catch { return null; } }
