/* Financial methodology versioning (INT-048, DeFiScoring/website#1116).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 * Nothing here serves, registers, promotes or changes a scoring model. The
 * production registry (worker/lib/model-registry.js) and change control
 * (#185, worker/lib/model-change.js) stay the only path to a served model;
 * this module records WHAT a methodology version is, so a validation report
 * (validation-report.js) can name it by content hash.
 *
 * A MethodologyVersion is content addressed:
 *   id = "sha256:" + SHA-256(canonicalJson(record without "id"))
 * canonicalJson is a by-name mirror of model-registry canonicalJson (sorted
 * keys, no whitespace, refuses non-finite numbers and undefined), so
 * parameters_hash = "sha256:" + model-registry paramsHash(parameters).
 * test/intel-model-validation.mjs fails when the two drift.
 *
 * Inputs are snapshotted once (plainSnapshot): only plain objects, arrays,
 * strings, finite numbers, booleans and null; no getters, no prototype keys
 * (__proto__, constructor, prototype), bounded depth and size. Validation and
 * hashing use only the frozen snapshot, so later mutation of the caller's
 * object cannot change a recorded hash; a record mutated after hashing fails
 * verifyMethodology with content_hash_mismatch.
 *
 * Timestamps are checked by round trip (isIsoTime): an impossible time such
 * as 24:00:01, month 13 or 30 February is refused, never rolled over.
 * Every record has a field allowlist (FIELDS); an unknown field is a problem,
 * so no free text reaches a report without being linted.
 *
 * Pure functions plus memoryMethodologyStore(). Uses node:crypto only.
 * Contract: tools/intel/contracts/model-validation.v1.json.
 */
import { createHash } from "node:crypto";

export const METHODOLOGY_SCHEMA = "intel.methodology-version/1";
export const MODEL_VALIDATION_CONTRACT_VERSION = "1";

export const DATASET_ROLES = Object.freeze(["train", "calibration", "validation", "holdout", "retrieval"]);
/* Roles whose data is used to fit, tune or answer: must never contain evaluation data. */
export const SOURCE_ROLES = Object.freeze(["train", "calibration", "retrieval"]);
/* Roles whose data is used to evaluate. */
export const EVAL_ROLES = Object.freeze(["validation", "holdout"]);
/* Rights qualification of a dataset. Only "cleared" passes the gate. */
export const RIGHTS_STATUS = Object.freeze(["cleared", "pending", "restricted", "refused"]);
export const CALIBRATION_STATUS = Object.freeze(["executed", "proposed", "not_applicable"]);

export const LIMITS = Object.freeze({
  MAX_DEPTH: 16,
  MAX_NODES: 200000,
  MAX_STRING: 8192,
  MAX_DATASETS: 64,
  MAX_LIMITATIONS: 64,
});

export const FORBIDDEN_KEYS = Object.freeze(["__proto__", "constructor", "prototype"]);

/** A pattern for text only: `/x/.test(["x"])` is true, because the list is turned into text first. */
class TextPattern extends RegExp { test(x) { return typeof x === "string" && super.test(x); } }
export const HASH = new TextPattern(/^sha256:[0-9a-f]{64}$/);
export const SEMVER = new TextPattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
export const ROLE = new TextPattern(/^[a-z][a-z0-9_]{0,47}$/);
export const SLUG = new TextPattern(/^[a-z0-9][a-z0-9-]{0,63}$/);
export const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
/* Fields each record may carry. Anything else is unknown_field (fail closed; no unlinted free text). */
export const FIELDS = Object.freeze({
  methodology: Object.freeze(["schema", "id", "methodology_id", "semver", "parent", "document_hash", "parameters_hash", "datasets", "calibration", "limitations", "created_at", "author_role", "validation_inputs"]),
  dataset: Object.freeze(["name", "content_hash", "role", "as_of", "provenance", "rights"]),
  as_of: Object.freeze(["start", "end"]),
  provenance: Object.freeze(["source", "collected_by_role", "collected_at"]),
  rights: Object.freeze(["status", "ref"]),
  calibration: Object.freeze(["status", "method", "dataset_hash", "measured", "executed_at", "reason"]),
  validation_inputs: Object.freeze(["embargo_seconds", "answer_keys", "corpora", "drift_indicators", "drift_min_samples"]),
});
export const NONE = "none";
const INDICATOR = new TextPattern(/^(score|feature:[A-Za-z0-9_.-]{1,64})$/);
const CONTACT = [/[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/, /\bhttps?:\/\//i];

export class MethodologyError extends Error {
  constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.code = code; }
}

/**
 * A strict UTC timestamp: matches ISO and survives a round trip through Date
 * (so 24:00:01, month 13 and Feb 30 are refused, never silently rolled over).
 */
export function isIsoTime(s) {
  if (typeof s !== "string" || !ISO.test(s)) return false;
  const t = Date.parse(s);
  if (!Number.isFinite(t)) return false;
  const dot = s.indexOf(".");
  const norm = dot < 0 ? s.slice(0, -1) + ".000Z" : s.slice(0, dot + 1) + s.slice(dot + 1, -1).padEnd(3, "0") + "Z";
  return new Date(t).toISOString() === norm;
}

/* Keys of a plain object outside an allowlist, as "<at>_unknown_field:<key>". */
export function unknownFields(o, allowed, at) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return [];
  return Object.keys(o).filter((k) => !allowed.includes(k)).sort().map((k) => `${at}_unknown_field:${k}`);
}

/* ---------- canonical JSON and hashing (mirror of model-registry) ---------- */

export function canonicalJson(value) {
  const enc = (v) => {
    if (v === null) return "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "number") {
      if (!Number.isFinite(v)) throw new MethodologyError("non_finite_number");
      return JSON.stringify(v);
    }
    if (typeof v === "string") return JSON.stringify(v);
    if (Array.isArray(v)) return "[" + v.map(enc).join(",") + "]";
    if (typeof v === "object") {
      return "{" + Object.keys(v).sort().map((k) => {
        if (v[k] === undefined) throw new MethodologyError("undefined_value", k);
        return JSON.stringify(k) + ":" + enc(v[k]);
      }).join(",") + "}";
    }
    throw new MethodologyError("unsupported_type", typeof v);
  };
  return enc(value);
}

export const sha256Hex = (s) => createHash("sha256").update(s, "utf8").digest("hex");
/* "sha256:<hex>" of a string (hashed as UTF-8) or of the canonical JSON of a value. */
export const digest = (v) => "sha256:" + sha256Hex(typeof v === "string" ? v : canonicalJson(v));

/* ---------- input snapshot ---------- */

/**
 * Deep, frozen copy of plain JSON data. Throws MethodologyError on anything
 * else: getters/accessors, class instances, functions, symbols, non-finite
 * numbers, forbidden keys, sparse arrays, too deep or too many nodes.
 */
export function plainSnapshot(value, { maxDepth = LIMITS.MAX_DEPTH, maxNodes = LIMITS.MAX_NODES } = {}) {
  let nodes = 0;
  const walk = (v, depth, at) => {
    if (++nodes > maxNodes) throw new MethodologyError("input_too_large", `more than ${maxNodes} nodes`);
    if (depth > maxDepth) throw new MethodologyError("input_too_deep", at);
    if (v === null || typeof v === "boolean") return v;
    if (typeof v === "number") { if (!Number.isFinite(v)) throw new MethodologyError("non_finite_number", at); return v; }
    if (typeof v === "string") { if (v.length > LIMITS.MAX_STRING) throw new MethodologyError("string_too_long", at); return v; }
    if (typeof v !== "object") throw new MethodologyError("unsupported_type", `${typeof v} at ${at}`);
    if (Array.isArray(v)) {
      if (Object.getPrototypeOf(v) !== Array.prototype) throw new MethodologyError("not_plain", at);
      const out = [];
      for (let i = 0; i < v.length; i++) {
        const d = Object.getOwnPropertyDescriptor(v, i);
        if (!d) throw new MethodologyError("sparse_array", `${at}[${i}]`);
        if (!("value" in d)) throw new MethodologyError("accessor_property", `${at}[${i}]`);
        out.push(walk(d.value, depth + 1, `${at}[${i}]`));
      }
      return Object.freeze(out);
    }
    const proto = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new MethodologyError("not_plain", at);
    if (Object.getOwnPropertySymbols(v).length) throw new MethodologyError("symbol_key", at);
    const out = Object.create(null);
    for (const k of Object.getOwnPropertyNames(v)) {
      if (FORBIDDEN_KEYS.includes(k)) throw new MethodologyError("forbidden_key", `${at}.${k}`);
      const d = Object.getOwnPropertyDescriptor(v, k);
      if (!("value" in d)) throw new MethodologyError("accessor_property", `${at}.${k}`);
      if (!d.enumerable) throw new MethodologyError("non_enumerable_property", `${at}.${k}`);
      if (d.value === undefined) continue;
      out[k] = walk(d.value, depth + 1, `${at}.${k}`);
    }
    return Object.freeze(out);
  };
  return walk(value, 0, "$");
}

/* Snapshot without throwing: { ok, value } or { ok: false, problem }. */
export function trySnapshot(value, opts) {
  try { return { ok: true, value: plainSnapshot(value, opts) }; } catch (e) {
    if (e instanceof MethodologyError) return { ok: false, problem: e.code };
    if (e instanceof RangeError) return { ok: false, problem: "input_too_deep" };
    return { ok: false, problem: "input_unreadable" }; // a Proxy trap threw
  }
}

/* ---------- semver ---------- */

export function parseSemver(s) {
  const m = SEMVER.exec(String(s ?? ""));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), String(s).includes("-")] : null;
}
export function compareSemver(a, b) {
  const x = parseSemver(a), y = parseSemver(b);
  if (!x || !y) throw new MethodologyError("bad_semver", `${a} ${b}`);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  if (x[3] !== y[3]) return x[3] ? -1 : 1; // a pre-release sorts before its release
  if (a === b || !x[3]) return 0;
  // SemVer 2.0 §11: identifier by identifier; numbers as numbers and before text; a longer list wins a tie.
  const [p, q] = [a, b].map((v) => String(v).slice(String(v).indexOf("-") + 1).split("."));
  for (let i = 0; i < Math.min(p.length, q.length); i++) {
    if (p[i] === q[i]) continue;
    const [m, n] = [p[i], q[i]].map((v) => /^\d+$/.test(v));
    if (m && n && BigInt(p[i]) === BigInt(q[i])) continue;
    return (m && n ? BigInt(p[i]) < BigInt(q[i]) : m !== n ? m : p[i] < q[i]) ? -1 : 1;
  }
  return Math.sign(p.length - q.length);
}

/* ---------- records ---------- */

const textProblems = (s, field) => {
  const p = [];
  if (typeof s !== "string" || !s.trim()) return [`${field}_missing`];
  if (CONTACT.some((re) => re.test(s))) p.push(`${field}_contains_contact`);
  return p;
};

/** Problems with one DatasetVersion (empty = well-formed). */
export function datasetProblems(d, at = "dataset") {
  if (!d || typeof d !== "object" || Array.isArray(d)) return [`${at}_missing`];
  const p = [];
  p.push(...unknownFields(d, FIELDS.dataset, at), ...unknownFields(d.as_of, FIELDS.as_of, `${at}_as_of`), ...unknownFields(d.provenance, FIELDS.provenance, `${at}_provenance`), ...unknownFields(d.rights, FIELDS.rights, `${at}_rights`));
  if (!SLUG.test(d.name ?? "")) p.push(`${at}_name_invalid`);
  if (!HASH.test(d.content_hash ?? "")) p.push(`${at}_content_hash_invalid`);
  if (!DATASET_ROLES.includes(d.role)) p.push(`${at}_role_unknown`);
  const w = d.as_of;
  if (!w || !isIsoTime(w.start) || !isIsoTime(w.end)) p.push(`${at}_as_of_invalid`);
  else if (Date.parse(w.start) > Date.parse(w.end)) p.push(`${at}_as_of_reversed`);
  const pv = d.provenance;
  if (!pv || typeof pv !== "object") p.push(`${at}_provenance_missing`);
  else {
    p.push(...textProblems(pv.source, `${at}_provenance_source`));
    if (!ROLE.test(pv.collected_by_role ?? "")) p.push(`${at}_provenance_role_invalid`);
    if (!isIsoTime(pv.collected_at ?? "")) p.push(`${at}_provenance_collected_at_invalid`);
  }
  const r = d.rights;
  if (!r || !RIGHTS_STATUS.includes(r.status)) p.push(`${at}_rights_status_unknown`);
  else if (r.status === "cleared" && !r.ref) p.push(`${at}_rights_ref_missing`);
  return p;
}

// A measurement names at least one finite number, at any depth.
const hasNumber = (m) => !!m && typeof m === "object" && !Array.isArray(m) && Object.values(m).some((x) => Number.isFinite(x) || hasNumber(x));

/** Problems with a calibration record. */
export function calibrationProblems(c, datasets = []) {
  if (!c || typeof c !== "object") return ["calibration_missing"];
  const p = [];
  p.push(...unknownFields(c, FIELDS.calibration, "calibration"));
  if (!CALIBRATION_STATUS.includes(c.status)) return [...p, "calibration_status_unknown"];
  if (c.status === "not_applicable") { if (!c.reason) p.push("calibration_reason_missing"); return p; }
  if (!c.method) p.push("calibration_method_missing");
  const cal = datasets.filter((d) => d?.role === "calibration").map((d) => d.content_hash);
  if (!cal.includes(c.dataset_hash)) p.push("calibration_dataset_not_declared");
  if (c.status === "executed") {
    if (!hasNumber(c.measured)) p.push("calibration_executed_without_measurement");
    if (!isIsoTime(c.executed_at)) p.push("calibration_executed_at_invalid");
  }
  if (c.status === "proposed" && c.measured != null) p.push("calibration_proposed_with_results");
  return p;
}

/**
 * What the validation scans must cover, declared with the methodology so a
 * report cannot substitute a narrower scan (validation-report.js binds them):
 *   embargo_seconds   minimum embargo the leakage scan must use;
 *   answer_keys       leakage.answerKeysHash(answer keys) or "none";
 *   corpora           leakage.corporaHash(corpora) or "none";
 *   drift_indicators  indicators the drift scan must contain ("score", "feature:<key>");
 *   drift_min_samples minimum min_samples the drift scan must use.
 */
export function validationInputsProblems(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return ["validation_inputs_missing"];
  const p = [...unknownFields(v, FIELDS.validation_inputs, "validation_inputs")];
  if (!Number.isSafeInteger(v.embargo_seconds) || v.embargo_seconds < 0) p.push("validation_inputs_embargo_invalid");
  for (const f of ["answer_keys", "corpora"]) if (v[f] !== NONE && !HASH.test(v[f] ?? "")) p.push(`validation_inputs_${f}_invalid`);
  if (!Array.isArray(v.drift_indicators) || v.drift_indicators.some((i) => !INDICATOR.test(i ?? "")) || new Set(v.drift_indicators).size !== v.drift_indicators.length) p.push("validation_inputs_drift_indicators_invalid");
  if (!Number.isSafeInteger(v.drift_min_samples) || v.drift_min_samples < 1) p.push("validation_inputs_drift_min_samples_invalid");
  return p;
}

/** Problems with a MethodologyVersion body (with or without id). Empty = well-formed. */
export function methodologyProblems(rec) {
  const s = trySnapshot(rec);
  if (!s.ok) return [s.problem];
  const m = s.value;
  if (!m || typeof m !== "object" || Array.isArray(m)) return ["methodology_missing"];
  const p = [...unknownFields(m, FIELDS.methodology, "methodology")];
  if (m.schema !== METHODOLOGY_SCHEMA) p.push("schema_unknown");
  if (!SLUG.test(m.methodology_id ?? "")) p.push("methodology_id_invalid");
  if (!SEMVER.test(m.semver ?? "")) p.push("semver_invalid");
  if (m.parent != null && !HASH.test(m.parent)) p.push("parent_invalid");
  if (!HASH.test(m.document_hash ?? "")) p.push("document_hash_invalid");
  if (!HASH.test(m.parameters_hash ?? "")) p.push("parameters_hash_invalid");
  if (!ROLE.test(m.author_role ?? "")) p.push("author_role_invalid");
  if (!isIsoTime(m.created_at ?? "")) p.push("created_at_invalid");
  const ds = Array.isArray(m.datasets) ? m.datasets : null;
  if (!ds || !ds.length) p.push("datasets_missing");
  else {
    if (ds.length > LIMITS.MAX_DATASETS) p.push("datasets_too_many");
    ds.forEach((d, i) => p.push(...datasetProblems(d, `datasets[${i}]`)));
    const names = ds.map((d) => d?.name);
    if (new Set(names).size !== names.length) p.push("dataset_name_duplicated");
    if (!ds.some((d) => EVAL_ROLES.includes(d?.role))) p.push("evaluation_dataset_missing");
  }
  p.push(...calibrationProblems(m.calibration, ds || []));
  const lim = Array.isArray(m.limitations) ? m.limitations : null;
  if (!lim || !lim.length) p.push("limitations_missing");
  else {
    if (lim.length > LIMITS.MAX_LIMITATIONS) p.push("limitations_too_many");
    lim.forEach((l, i) => p.push(...textProblems(l, `limitations[${i}]`)));
  }
  p.push(...validationInputsProblems(m.validation_inputs));
  if (m.id != null && !HASH.test(m.id)) p.push("id_invalid");
  return [...new Set(p)];
}

/** Content hash of a record: everything except "id". */
export function methodologyId(rec) {
  const s = plainSnapshot(rec);
  const body = { ...s };
  delete body.id;
  return digest(body);
}

/** Frozen, content-addressed MethodologyVersion. Throws MethodologyError(methodology_invalid) on problems. */
export function createMethodologyVersion(input) {
  const s = plainSnapshot(input);
  const body = { schema: METHODOLOGY_SCHEMA, parent: null, ...s };
  delete body.id;
  const problems = methodologyProblems(body);
  if (problems.length) throw new MethodologyError("methodology_invalid", problems.join(", "));
  const datasets = [...body.datasets].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const rec = plainSnapshot({ ...body, datasets });
  return Object.freeze({ ...rec, id: digest(rec) });
}

/** Recomputes the id; returns problems (empty = intact and well-formed). */
export function verifyMethodology(rec) {
  const p = methodologyProblems(rec);
  if (p.length) return p;
  if (!HASH.test(rec.id ?? "")) return ["id_missing"];
  return methodologyId(rec) === rec.id ? [] : ["content_hash_mismatch"];
}

export const versionLabel = (m) => `${m.methodology_id}@${m.semver}`;

/* ---------- diff and lineage ---------- */

const byName = (ds) => new Map((ds || []).map((d) => [d.name, d]));

/** What changed from a to b. Both must be well-formed records. */
export function diffMethodology(a, b) {
  const changes = [];
  for (const f of ["methodology_id", "semver", "parent", "document_hash", "parameters_hash", "author_role"]) {
    if (a[f] !== b[f]) changes.push({ field: f, from: a[f] ?? null, to: b[f] ?? null });
  }
  if (canonicalJson(a.calibration) !== canonicalJson(b.calibration)) changes.push({ field: "calibration", from: digest(a.calibration), to: digest(b.calibration) });
  if (canonicalJson(a.validation_inputs ?? null) !== canonicalJson(b.validation_inputs ?? null)) changes.push({ field: "validation_inputs", from: digest(a.validation_inputs ?? null), to: digest(b.validation_inputs ?? null) });
  const A = byName(a.datasets), B = byName(b.datasets);
  const datasets = { added: [], removed: [], changed: [] };
  for (const [n, d] of B) if (!A.has(n)) datasets.added.push(n);
  for (const [n, d] of A) {
    if (!B.has(n)) datasets.removed.push(n);
    else if (canonicalJson(d) !== canonicalJson(B.get(n))) {
      const e = B.get(n);
      datasets.changed.push({ name: n, fields: Object.keys({ ...d, ...e }).filter((k) => canonicalJson(d[k] ?? null) !== canonicalJson(e[k] ?? null)).sort() });
    }
  }
  const nameOf = (x) => String(x.name ?? x); // code-unit order, so the machine's locale cannot reorder a diff
  for (const k of Object.keys(datasets)) datasets[k].sort((x, y) => (nameOf(x) < nameOf(y) ? -1 : nameOf(x) > nameOf(y) ? 1 : 0));
  const la = new Set(a.limitations || []), lb = new Set(b.limitations || []);
  const limitations = { added: [...lb].filter((x) => !la.has(x)).sort(), removed: [...la].filter((x) => !lb.has(x)).sort() };
  let bump = "none";
  const x = parseSemver(a.semver), y = parseSemver(b.semver);
  if (x && y) bump = y[0] !== x[0] ? "major" : y[1] !== x[1] ? "minor" : y[2] !== x[2] ? "patch" : (a.semver !== b.semver ? "prerelease" : "none");
  const parameters_changed = a.parameters_hash !== b.parameters_hash;
  const problems = [];
  if (b.parent === a.id && compareSemver(b.semver, a.semver) <= 0) problems.push("semver_not_increased");
  if (b.parent === a.id && parameters_changed && bump === "patch") problems.push("parameters_changed_in_patch");
  return { from: a.id, to: b.id, bump, parameters_changed, changes, datasets, limitations, problems };
}

/** Parent chain from id back to the root: [id, parent, …]. Problems: parent_missing, lineage_cycle, lineage_semver, lineage_family. */
export function lineage(store, id, { maxLength = 1000 } = {}) {
  const chain = [];
  const seen = new Set();
  const problems = [];
  let cur = store.get(id);
  if (!cur) return { chain, problems: ["not_found"] };
  while (cur) {
    if (seen.has(cur.id)) { problems.push("lineage_cycle"); break; }
    seen.add(cur.id);
    chain.push(cur.id);
    if (chain.length > maxLength) { problems.push("lineage_too_long"); break; }
    if (cur.parent == null) break;
    const parent = store.get(cur.parent);
    if (!parent) { problems.push(`parent_missing:${cur.parent}`); break; }
    if (parent.methodology_id !== cur.methodology_id) problems.push(`lineage_family:${cur.id}`);
    if (compareSemver(cur.semver, parent.semver) <= 0) problems.push(`lineage_semver:${cur.id}`);
    cur = parent;
  }
  return { chain, problems };
}

/* ---------- store ---------- */

export const STORE_REASONS = Object.freeze({
  INVALID: "invalid",
  CONTENT_HASH_MISMATCH: "content_hash_mismatch",
  IMMUTABLE_CONFLICT: "immutable_conflict",
  PARENT_MISSING: "parent_missing",
});

/**
 * In-memory, create-only store. put(record):
 *   - a malformed record, or one whose id is not its content hash, is refused;
 *   - the same id, or the same methodology_id@semver, with different content
 *     is immutable_conflict (re-putting identical content is a no-op);
 *   - a parent must already be stored.
 * Never throws; returns { ok: true, id, created } or { ok: false, reason, detail }.
 */
export function memoryMethodologyStore() {
  const byId = new Map();
  const byLabel = new Map();
  return {
    put(rec) {
      const s = trySnapshot(rec);
      if (!s.ok) return { ok: false, reason: STORE_REASONS.INVALID, detail: [s.problem] };
      const v = verifyMethodology(s.value);
      if (v.includes("content_hash_mismatch")) return { ok: false, reason: STORE_REASONS.CONTENT_HASH_MISMATCH };
      if (v.length) return { ok: false, reason: STORE_REASONS.INVALID, detail: v };
      const r = s.value;
      const label = versionLabel(r);
      if (byId.has(r.id)) return { ok: true, id: r.id, created: false };
      if (byLabel.has(label)) return { ok: false, reason: STORE_REASONS.IMMUTABLE_CONFLICT, detail: [label, byLabel.get(label)] };
      if (r.parent != null && !byId.has(r.parent)) return { ok: false, reason: STORE_REASONS.PARENT_MISSING, detail: [r.parent] };
      byId.set(r.id, r);
      byLabel.set(label, r.id);
      return { ok: true, id: r.id, created: true };
    },
    get: (id) => byId.get(id) ?? null,
    byLabel: (label) => (byLabel.has(label) ? byId.get(byLabel.get(label)) : null),
    list: () => [...byId.keys()].sort(),
  };
}
