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
  }
  return { ok: errors.length === 0, errors };
}
