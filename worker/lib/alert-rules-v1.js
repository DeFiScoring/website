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
import * as D from "./decimal.js";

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
  // The source fraction is shifted to percent in decimal, not rounded, so a
  // threshold test sees the source quantity (#227): 0.7999996 → 79.99996.
  return { status: "observed", value: percent(v) };
}

/**
 * Portfolio metrics read one stored run (portfolio-alert-source.js). A holding
 * that could not be read could change either figure, so the run is a gap: not a
 * low share, and not a reason to say the rule cleared.
 */
function portfolioObs(share) {
  return (s) => {
    if (!s) return { status: "unavailable", value: null, reason: "portfolio_series_not_recorded" };
    if (s.unavailable > 0) return { status: "unavailable", value: null, reason: "holdings_not_read" };
    if (s.stale) return { status: "stale", value: null, reason: "stale_prices" };
    const v = share(s);
    return v === null ? { status: "insufficient", value: null, reason: "nothing_to_measure" } : { status: "observed", value: Number(v) };
  };
}
const share = (part, whole) => (D.isZero(whole) ? null : D.div(D.mul(part, "100"), whole, 12));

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
    // Offered once a dated series is stored (portfolio-alert-source.js). The
    // caller says so through availability; until then a rule sees no change.
    { key: "portfolio.unpriced_share", label: "Unpriced share of positions", unit: "%", direction: "higher_is_more_risk", comparators: ["above"],
      min: 0, max: 100, default_trigger: 20, default_clear: 15, requires: "portfolio_series", source: "stored look-through run: positions with no price or no known asset / all positions",
      observe: portfolioObs((s) => share(String(s.unpriced), String(s.positions))) },
    { key: "portfolio.top_concentration", label: "Largest single exposure", unit: "%", direction: "higher_is_more_risk", comparators: ["above"],
      min: 0, max: 100, default_trigger: 40, default_clear: 35, requires: "portfolio_series", source: "stored look-through run: largest underlying asset / priced value",
      observe: portfolioObs((s) => (s.top === null ? null : share(s.top, s.valued))) },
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
  // A rule may be saved without a verified channel (#227 state "no verified
  // channel"); it then carries a warning that nothing will be delivered.
  // A channel id the user does not own is refused.
  const chans = Array.isArray(b.channels) ? [...new Set(b.channels)] : [];
  if (b.channels != null && !Array.isArray(b.channels)) fields.channels = "invalid";
  else if (chans.length > MAX_CHANNELS) fields.channels = "too_many";
  else if (chans.some((id) => !channels.some((c) => c.id === id))) fields.channels = "unknown_channel";
  const status = b.status == null ? "active" : b.status;
  if (!["active", "paused"].includes(status)) fields.status = "invalid";
  if (Object.keys(fields).length) return { ok: false, status: 422, error: "invalid_rule", fields };
  return {
    ok: true,
    rule: {
      subject_type: b.subject_type, subject_id: b.subject_id, metric: offered.key, metric_label: offered.label, unit: offered.unit,
      comparator, trigger, clear, dwell, channels: chans, notify_coverage_loss: b.notify_coverage_loss !== false, status,
    },
    warnings: chans.some((id) => channels.some((c) => c.id === id && c.verified)) ? [] : ["no_verified_channel"],
  };
}

/* ---------- notification content ---------- */

/**
 * What an asset-rule notification says (#227): the event, the value with its
 * unit, the published item's as-of, model version and permalink, and whether
 * the change coincides with a model version change (attribution kind
 * `model_change`, or a different model_version than the previous item).
 */
export function notificationContent(rule, event, item, previousItem = null) {
  const attr = item?.attribution || null;
  const modelChanged = (attr && attr.kind === "model_change") ||
    (previousItem && item && previousItem.model_version && item.model_version && previousItem.model_version !== item.model_version) || false;
  return {
    rule_id: rule.id ?? null, subject_type: rule.subject_type, subject_id: rule.subject_id,
    metric: rule.metric, metric_label: rule.metric_label, unit: rule.unit, comparator: rule.comparator,
    trigger: rule.trigger, clear: rule.clear, event: event.type, occurred_at: event.at, value: event.value ?? null,
    as_of: item?.as_of ?? null, snapshot_id: item?.snapshot_id ?? null, model_version: item?.model_version ?? null,
    permalink: item?.url ?? null,
    coincides_with_model_change: !!modelChanged,
    ...(modelChanged ? { model_change: { cause: attr?.cause ?? null, previous_version: attr?.previous_version_id ?? previousItem?.model_version ?? null } } : {}),
  };
}

/* ---------- service (CRUD over an injected repository) ---------- */

/**
 * deps: {
 *   repo: { list(user_id), get(user_id, id), insert(rule), update(user_id, id, expected_version, patch) → bool, remove(user_id, id) → bool,
 *           countForUser(user_id) },
 *   legacyRules(user_id) → rows of alert_rules (0007), channels(user_id) → [{ id, kind, verified }],
 *   ownsSubject(user_id, subject_type, subject_id) → bool (optional; false refuses the rule),
 *   availability() → availabilityFrom(...), history(subject_type, subject_id) → [{ at, state }],
 *   newId() → string, now() → ms
 * }
 * Every method takes the session user ({ id }) and the tier's rule limit,
 * already resolved by the handler. Returns { status, body }.
 */
export function alertRulesService(deps) {
  const catalogueFor = async (t) => metricCatalogue(t, await deps.availability());
  const quota = async (user, limit) => {
    const used = (await deps.repo.countForUser(user.id)) + (await deps.legacyRules(user.id)).length;
    return { key: "alerts.rules", used, limit };
  };
  const view = (r) => ({ ...r });
  // Another user's list answers exactly like one that does not exist.
  const owns = async (user, rule) => !deps.ownsSubject || deps.ownsSubject(user.id, rule.subject_type, rule.subject_id);
  const unknownSubject = () => ({ status: 422, body: { ok: false, status: 422, error: "invalid_rule", fields: { subject_id: "unknown_subject" } } });
  return {
    async metrics(user, subjectType) {
      const c = await catalogueFor(subjectType);
      return c.error ? { status: 400, body: c } : { status: 200, body: c };
    },
    async list(user, limit) {
      const [rules, legacy, channels] = await Promise.all([deps.repo.list(user.id), deps.legacyRules(user.id), deps.channels(user.id)]);
      return { status: 200, body: { rules: [...rules.map(view), ...legacy.map(legacyRuleView)], channels, quota: await quota(user, limit) } };
    },
    async create(user, limit, body) {
      const q = await quota(user, limit);
      if (q.used >= q.limit) return { status: 402, body: { error: "quota_reached", quota: q } };
      const v = validateRule(body, { catalogue: await catalogueFor(body?.subject_type), channels: await deps.channels(user.id) });
      if (!v.ok) return { status: v.status, body: v };
      if (!(await owns(user, v.rule))) return unknownSubject();
      const now = deps.now();
      const rule = { id: deps.newId(), user_id: user.id, ...v.rule, version: 1, state: "armed", coverage: "ok", state_since: null,
        last_value: null, last_observed_at: null, last_tick_at: null, gap_since: null, last_reason: null, created_at: now, updated_at: now };
      await deps.repo.insert(rule);
      return { status: 201, body: { rule: view(rule), warnings: v.warnings } };
    },
    async update(user, id, body, ifMatch) {
      const cur = await deps.repo.get(user.id, id);
      if (!cur) return { status: 404, body: { error: "not_found" } };
      if (ifMatch != null && Number(ifMatch) !== cur.version) return { status: 409, body: { error: "stale_version", current_version: cur.version } };
      // The subject is fixed for a rule's life; every other field revalidates.
      const merged = { ...cur, ...body, subject_type: cur.subject_type, subject_id: cur.subject_id };
      const channels = await deps.channels(user.id);
      // A channel the rule already named and that has since been removed is dropped, or the rule could not even be paused.
      if (Array.isArray(merged.channels)) merged.channels = merged.channels.filter((c) => channels.some((x) => x.id === c) || !(cur.channels || []).includes(c));
      const v = validateRule(merged, { catalogue: await catalogueFor(cur.subject_type), channels });
      if (!v.ok) return { status: v.status, body: v };
      const patch = { ...v.rule, version: cur.version + 1, updated_at: deps.now() };
      // A changed condition re-arms: the evaluator memory belongs to the old levels.
      const condChanged = ["metric", "comparator", "trigger", "clear"].some((k) => v.rule[k] !== cur[k]);
      if (condChanged) Object.assign(patch, { state: "armed", state_since: null });
      if (!(await deps.repo.update(user.id, id, cur.version, patch))) {
        const now = await deps.repo.get(user.id, id);
        return { status: 409, body: { error: "stale_version", current_version: now?.version ?? null } };
      }
      return { status: 200, body: { rule: view({ ...cur, ...patch }), warnings: v.warnings, rearmed: condChanged } };
    },
    async remove(user, id) {
      return (await deps.repo.remove(user.id, id)) ? { status: 204, body: null } : { status: 404, body: { error: "not_found" } };
    },
    async dryRun(user, body) {
      const v = validateRule(body, { catalogue: await catalogueFor(body?.subject_type), channels: await deps.channels(user.id) });
      if (!v.ok) return { status: v.status, body: v };
      if (!(await owns(user, v.rule))) return unknownSubject();
      return { status: 200, body: dryRun(v.rule, await deps.history(v.rule.subject_type, v.rule.subject_id, user)) };
    },
  };
}

/** In-memory repository with the same contract as the D1 one; tests and fixtures. */
export class MemoryRuleRepo {
  constructor() { this.rows = new Map(); }
  async list(userId) { return [...this.rows.values()].filter((r) => r.user_id === userId).sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1)).map((r) => structuredClone(r)); }
  async get(userId, id) { const r = this.rows.get(id); return r && r.user_id === userId ? structuredClone(r) : null; }
  async insert(rule) { if (this.rows.has(rule.id)) throw new Error("duplicate id"); this.rows.set(rule.id, structuredClone(rule)); }
  async update(userId, id, expected, patch) {
    const r = this.rows.get(id);
    if (!r || r.user_id !== userId || r.version !== expected) return false;
    this.rows.set(id, { ...r, ...structuredClone(patch) });
    return true;
  }
  async remove(userId, id) { const r = this.rows.get(id); if (!r || r.user_id !== userId) return false; this.rows.delete(id); return true; }
  async countForUser(userId) { return [...this.rows.values()].filter((r) => r.user_id === userId).length; }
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

/**
 * What the evaluator sees for one published subject state (item, or items for a
 * watchlist). `ids` names the watchlist members in the same order, so that the
 * evaluator can tell which member lost its data.
 */
export function observe(rule, subjectState, at, ids = null) {
  const m = findMetric(rule.subject_type, rule.metric);
  if (!m) throw new TypeError("unknown metric " + rule.metric);
  const o = m.observe(subjectState);
  return { at, status: o.status, value: o.value, ...(o.reason ? { reason: o.reason } : {}), ...(rule.subject_type === "asset_watchlist" && ids ? members(rule, subjectState, ids) : {}) };
}

function members(rule, items, ids) {
  const one = findMetric("asset", rule.metric).observe;
  const beyond = [], missing = [];
  ids.forEach((id, i) => {
    const o = one(items[i] ?? null);
    if (o.status !== "observed") missing.push(id);
    else if (Number.isFinite(o.value) && (rule.comparator === "below" ? o.value < rule.clear : o.value > rule.clear)) beyond.push(id);
  });
  return { beyond, missing };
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
  const obs = rows.map((h) => observe(rule, h.state, h.ms, h.ids));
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
function percent(v) {
  const s = String(v);
  if (/e/i.test(s)) return v * 100;
  const neg = s.startsWith("-"), [i, f = ""] = (neg ? s.slice(1) : s).split(".");
  const g = f.padEnd(2, "0");
  return (neg ? -1 : 1) * Number(`${i}${g.slice(0, 2)}.${g.slice(2) || "0"}`);
}
function safeJson(s) { try { return s ? JSON.parse(s) : null; } catch { return null; } }
