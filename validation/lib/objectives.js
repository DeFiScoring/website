// #254 objectives register: attainment against an objective, and validation
// of the register file (docs/data-contracts/objectives.json). Contract:
// docs/data-contracts/health-baseline.md §Objectives register.
//
// Pure functions, no I/O. Vocabulary follows calibration-worksheet.js and
// ops-metrics.js: an objective nobody has chosen is "not_yet_set" (the
// worksheet's objective: null), and a measurement gap is never read as good.
//
// attainment(series, objective) -> { state, observed, missing_intervals, ... }
//   state "not_yet_set" objective is null, its status is not "set", or its
//                       value is not a number. Never "met".
//         "unknown"     too many intervals are missing (below).
//         "met"/"missed" the observed mean compared with objective.value in
//                       objective.direction ("at_least" | "at_most").
//
// Missing intervals: an interval is missing when its value is null, undefined
// or not a finite number. An objective may carry max_missing_share (0..1);
// a missing share ABOVE it gives "unknown". When an objective carries no
// max_missing_share the stricter rule applies: ANY missing interval gives
// "unknown" (max_missing_share 0). An empty series is all missing.

export const ATTAINMENT_STATES = Object.freeze(["met", "missed", "unknown", "not_yet_set"]);
export const OBJECTIVE_STATUSES = Object.freeze(["not_yet_set", "set"]);
export const DIRECTIONS = Object.freeze(["at_least", "at_most"]);
const BASELINE_REF = /^bl_/;

const valueOf = (x) => (x !== null && typeof x === "object" ? x.value : x);
const present = (v) => typeof v === "number" && Number.isFinite(v);
const round6 = (x) => Math.round(x * 1e6) / 1e6;

/** True when the objective carries a usable number. */
export function isSet(objective) {
  return !!objective && objective.status === "set" && present(objective.value) && DIRECTIONS.includes(objective.direction);
}

/**
 * series     array of interval values: numbers, null for a missing interval,
 *            or { value } objects (value null = missing)
 * objective  a register entry: { status, value, direction, max_missing_share? }
 */
export function attainment(series, objective) {
  const values = (Array.isArray(series) ? series : []).map(valueOf);
  const missing = values.filter((v) => !present(v)).length;
  const total = values.length;
  const got = values.filter(present);
  const observed = got.length ? round6(got.reduce((a, b) => a + b, 0) / got.length) : null;
  const base = { observed, missing_intervals: missing, intervals: total };
  if (!isSet(objective)) return { state: "not_yet_set", ...base };
  const limit = objective.max_missing_share == null ? 0 : objective.max_missing_share;
  if (!(typeof limit === "number" && limit >= 0 && limit <= 1)) return { state: "unknown", ...base, reason: "bad_max_missing_share" };
  const missingShare = total === 0 ? 1 : missing / total;
  if (got.length === 0 || missingShare > limit) return { state: "unknown", ...base, reason: "missing_intervals" };
  const ok = objective.direction === "at_least" ? observed >= objective.value : observed <= objective.value;
  return { state: ok ? "met" : "missed", ...base };
}

/**
 * Validate the register. Returns { ok, errors: [{ id, reason }] }.
 * Rules:
 *   - schema "objectives/1", integer version >= 1, changelog an array;
 *   - every version from 2 to the current one has a changelog entry;
 *   - every entry names a status, unit and owner_issue;
 *   - not_yet_set entries carry value null;
 *   - a numeric value needs status "set", a direction, a baseline_ref
 *     matching /^bl_/, a `version` (the register version in which it was set,
 *     at most the current one) and a changelog entry for that version that
 *     lists the entry id in `objectives`.
 */
export function validateRegister(reg) {
  const errors = [];
  const err = (id, reason) => errors.push({ id, reason });
  if (!reg || typeof reg !== "object") return { ok: false, errors: [{ id: null, reason: "not_an_object" }] };
  if (reg.schema !== "objectives/1") err(null, "bad_schema");
  if (!Number.isInteger(reg.version) || reg.version < 1) err(null, "bad_version");
  if (!Array.isArray(reg.changelog)) err(null, "changelog_missing");
  const log = Array.isArray(reg.changelog) ? reg.changelog : [];
  const logFor = (v) => log.find((c) => c && c.version === v);
  for (let v = 2; Number.isInteger(reg.version) && v <= reg.version; v++) {
    if (!logFor(v)) err(null, `changelog_missing_version_${v}`);
  }
  const entries = reg.objectives && typeof reg.objectives === "object" ? Object.entries(reg.objectives) : [];
  if (!entries.length) err(null, "no_objectives");
  for (const [id, o] of entries) {
    if (!o || !OBJECTIVE_STATUSES.includes(o.status)) { err(id, "bad_status"); continue; }
    if (!o.unit) err(id, "unit_missing");
    if (!/^#\d+$/.test(o.owner_issue || "")) err(id, "owner_issue_missing");
    if (o.max_missing_share != null && !(typeof o.max_missing_share === "number" && o.max_missing_share >= 0 && o.max_missing_share <= 1)) err(id, "bad_max_missing_share");
    if (o.value == null) {
      if (o.status === "set") err(id, "set_without_value");
      continue;
    }
    if (!present(o.value)) { err(id, "value_not_a_number"); continue; }
    if (o.status !== "set") err(id, "value_while_not_yet_set");
    if (!DIRECTIONS.includes(o.direction)) err(id, "direction_missing");
    if (!BASELINE_REF.test(String(o.baseline_ref || ""))) err(id, "baseline_ref_missing");
    if (!Number.isInteger(o.version) || o.version > reg.version) { err(id, "value_version_missing"); continue; }
    const entry = logFor(o.version);
    if (!entry || !(Array.isArray(entry.objectives) && entry.objectives.includes(id))) err(id, "changelog_missing_for_value");
    if (o.on_miss != null && !CONSEQUENCES.includes(o.on_miss)) err(id, "bad_on_miss");
    for (const e of effectiveDateErrors(id, o, reg)) errors.push(e);
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Effective dates (#254: "Objectives are stored with effective dates; changing
// one creates a new version and a changelog entry").
//
// A set objective carries effective_from (YYYY-MM-DD). Earlier values live in
// `history`, each { version, value, direction, baseline_ref, effective_from,
// effective_to }; effective_to is the day the next value took effect, so the
// periods tile without overlap. Every version, current or historical, needs a
// changelog entry that lists the objective id.
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Problems with one objective's dated versions; [] when sound. */
export function effectiveDateErrors(id, o, reg) {
  const errs = [];
  if (!o || o.status !== "set") {
    if (o && Array.isArray(o.history) && o.history.length) errs.push({ id, reason: "history_while_not_yet_set" });
    return errs;
  }
  if (!DAY_RE.test(String(o.effective_from || ""))) errs.push({ id, reason: "effective_from_missing" });
  const log = Array.isArray(reg && reg.changelog) ? reg.changelog : [];
  const hist = Array.isArray(o.history) ? o.history : [];
  const periods = [...hist, { version: o.version, effective_from: o.effective_from, effective_to: null }];
  for (let i = 0; i < periods.length; i++) {
    const p = periods[i];
    if (!DAY_RE.test(String(p.effective_from || ""))) { errs.push({ id, reason: `history_${i}_effective_from_missing` }); continue; }
    if (i < periods.length - 1) {
      if (!DAY_RE.test(String(p.effective_to || ""))) errs.push({ id, reason: `history_${i}_effective_to_missing` });
      else if (p.effective_to !== periods[i + 1].effective_from) errs.push({ id, reason: `history_${i}_gap_or_overlap` });
      if (!(p.effective_from < p.effective_to)) errs.push({ id, reason: `history_${i}_empty_period` });
      if (!(Number.isInteger(p.version) && p.version < periods[i + 1].version)) errs.push({ id, reason: `history_${i}_version_order` });
    }
    const entry = log.find((c) => c && c.version === p.version);
    if (!entry || !(Array.isArray(entry.objectives) && entry.objectives.includes(id))) errs.push({ id, reason: `changelog_missing_for_version_${p.version}` });
  }
  return errs;
}

/** The objective value in effect on `date` (YYYY-MM-DD), or a not_yet_set stand-in. */
export function objectiveAt(o, date) {
  if (!isSet(o)) return { status: "not_yet_set", value: null };
  if (o.effective_from && date >= o.effective_from) return o;
  for (const h of o.history || []) {
    if (date >= h.effective_from && date < h.effective_to) return { ...o, ...h, status: "set", history: undefined };
  }
  return { status: "not_yet_set", value: null, reason: "before_first_effective_date" };
}

// ---------------------------------------------------------------------------
// Consequence of a miss (#254: "A missed objective triggers the documented
// consequence automatically ... and the public label changes accordingly").
//
// Documented consequences (docs/data-contracts/health-baseline.md):
//   label_stale  readers see the dataset as stale; values stay, dated
//   withhold     the current value is withheld; history stays readable
//   review       an operator review is opened; the public label still changes
// An objective names its own in `on_miss`; without one, label_stale applies.
// Labels describe a target and its attainment, never a guarantee.
export const CONSEQUENCES = Object.freeze(["label_stale", "withhold", "review"]);
export const PUBLIC_LABELS = Object.freeze({
  met: "Within its freshness target",
  missed: "Below its freshness target",
  unknown: "Target attainment unknown: measurements are missing",
  not_yet_set: "No target set yet",
});

export function consequence(result, objective, { since = null } = {}) {
  const state = result && ATTAINMENT_STATES.includes(result.state) ? result.state : "unknown";
  const on_miss = objective && CONSEQUENCES.includes(objective.on_miss) ? objective.on_miss : "label_stale";
  const label = PUBLIC_LABELS[state] + (state === "missed" && since ? ` since ${since}` : "");
  if (state !== "missed") return { state, action: "none", public_label: label, data_status: state === "unknown" ? "unknown" : null };
  return {
    state, action: on_miss, public_label: label,
    data_status: on_miss === "withhold" ? "unavailable" : "stale",
    withhold_current: on_miss === "withhold",
    open_review: on_miss === "review",
  };
}

// ---------------------------------------------------------------------------
// Growth under objectives (#254: "Cohort growth is refused ... when measured
// headroom is below the documented requirement; the refusal names the
// constraint").
//
// headroom     { constraint: { capacity, used, measured_at } } for queue,
//              database, storage, provider_quota (any subset that was measured)
// requirement  { min_free_share (0..1), constraints: [names that must be measured] }
// growth       { share }: the proposed cohort growth as a share of today's load;
//              used is assumed to scale with the cohort.
export function growthAllowed(headroom, requirement, growth) {
  if (!requirement || !(typeof requirement.min_free_share === "number" && requirement.min_free_share >= 0 && requirement.min_free_share < 1))
    return { allowed: false, refusals: [{ constraint: null, reason: "requirement_not_set" }] };
  const g = growth && typeof growth.share === "number" && growth.share >= 0 ? growth.share : null;
  if (g === null) return { allowed: false, refusals: [{ constraint: null, reason: "growth_not_stated" }] };
  const refusals = [], checked = [];
  for (const name of requirement.constraints || []) {
    const h = headroom && headroom[name];
    if (!h || !(h.capacity > 0) || !(typeof h.used === "number" && h.used >= 0)) { refusals.push({ constraint: name, reason: "headroom_unmeasured" }); continue; }
    const after = h.used * (1 + g);
    const free = round6(1 - after / h.capacity);
    checked.push({ constraint: name, free_share_after: free });
    if (free < requirement.min_free_share) refusals.push({ constraint: name, reason: "headroom_below_requirement", free_share_after: free, required: requirement.min_free_share });
  }
  return { allowed: refusals.length === 0, refusals, checked };
}

// ---------------------------------------------------------------------------
// Cost per asset after an expansion (#254: "Cost per asset for queue, database
// and storage is reported after each expansion"). Same price-sheet rules as
// ops-metrics.costPerThousand: prices need a source and a capture date, and a
// component without a price makes the report incomplete, never zero.
export const COST_COMPONENTS = Object.freeze(["queue", "database", "storage"]);

export function costPerAsset({ assets, usage }, prices) {
  if (!prices || !prices.source || !prices.captured_at) return { status: "refused", reason: "prices_without_source_or_date" };
  if (!(Number.isInteger(assets) && assets > 0)) return { status: "refused", reason: "no_assets" };
  const rows = COST_COMPONENTS.map((c) => {
    const qty = usage && usage[c];
    const p = prices.unit_prices && prices.unit_prices[c];
    if (typeof qty !== "number") return { component: c, status: "usage_missing" };
    if (!p) return { component: c, quantity: qty, status: "price_missing" };
    const cost = (qty * p.price_usd) / p.per;
    return { component: c, quantity: qty, cost_usd: round6(cost), per_asset_usd: round6(cost / assets), status: "priced" };
  });
  const complete = rows.every((r) => r.status === "priced");
  return { status: complete ? "complete" : "incomplete", assets, prices_source: prices.source, prices_captured_at: prices.captured_at, components: rows,
    per_asset_usd: complete ? round6(rows.reduce((a, r) => a + r.cost_usd, 0) / assets) : null };
}

/** Before/after report for one expansion: the cost per asset on both sides. */
export function expansionCostReport(before, after, prices) {
  const b = costPerAsset(before, prices), a = costPerAsset(after, prices);
  return { before: b, after: a, assets_added: (after.assets || 0) - (before.assets || 0),
    change_per_asset_usd: b.per_asset_usd != null && a.per_asset_usd != null ? round6(a.per_asset_usd - b.per_asset_usd) : null };
}
