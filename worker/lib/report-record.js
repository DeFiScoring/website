// worker/lib/report-record.js
// ----------------------------------------------------------------------------
// Reproducible report records (#234). Contract: docs/data-contracts/report-record.md.
//
// A report record wraps a typed snapshot that already exists. For RWA reports
// that is #120's `rwa-report/1` (assets/js/rwa-report-snapshot.js, PR #272),
// used as-is. The record adds identity, the inputs needed to regenerate it and
// a content hash. Pure: no D1, KV, fetch or clock; randomness for ids is
// injected.
//
//   canonicalJson(value)                      sorted keys, no whitespace, finite numbers only
//   contentHash(record)                       "sha256:<hex>" over the hashed fields
//   buildReportRecord(input, { random })      → { ok, record } | { ok: false, error, http }
//   verifyStored(record)                      the stored copy still matches its hash
//   verifyRegeneration(record, regenerated)   → { matches, regenerated_hash, differences[] }
//   reportStatus(record, { retained, changes }) → current | superseded | corrected | inputs_not_retained
//   missingStoredInputs(record)               required inputs absent from a stored record ([] when complete)
//   publicVerify(lookup, id, hash)            → { known, created_at } and nothing else
// ----------------------------------------------------------------------------

import { sha256 } from "@noble/hashes/sha2.js";

export const RECORD_SCHEMA = "report-record/1";

// Inputs a type may also store: a look-through made from a stored run names that run, a comparison the time it is about.
const OPTIONAL_INPUTS = Object.freeze({ lookthrough: ["run_id"], comparison: ["as_of"] });

// Inputs that must be stored for each report type so that it can be
// regenerated. Each list names the identifiers, not the values.
export const REPORT_TYPES = Object.freeze({
  asset:              ["snapshot_ids", "model_versions", "registry_version"],
  comparison:         ["snapshot_ids", "model_versions", "registry_version"],
  portfolio_exposure: ["snapshot_ids", "model_versions", "registry_version"],
  lookthrough:        ["lookthrough_id", "registry_version", "price_snapshot_id"],
  scenario_run:       ["run_id", "template_id", "template_version", "parameters", "snapshot_ids", "registry_version"],
  incident:           ["incident_id", "snapshot_ids", "model_versions"],
});

const ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

/* ---------- canonical JSON ---------- */

/**
 * Deterministic JSON: object keys sorted by UTF-16 code units, no whitespace,
 * numbers in ECMAScript shortest form (as JSON.stringify writes them). NaN,
 * Infinity, undefined values inside arrays, functions and BigInt are refused
 * rather than silently written as null or dropped.
 */
export function canonicalJson(v) {
  if (v === null) return "null";
  switch (typeof v) {
    case "boolean": return v ? "true" : "false";
    case "string": return JSON.stringify(v);
    case "number":
      if (!Number.isFinite(v)) throw new TypeError("non-finite number in report content");
      return JSON.stringify(v);
    case "object":
      if (Array.isArray(v)) {
        return "[" + v.map((x) => {
          if (x === undefined) throw new TypeError("undefined in array in report content");
          return canonicalJson(x);
        }).join(",") + "]";
      }
      return "{" + Object.keys(v).filter((k) => v[k] !== undefined).sort()
        .map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
    default:
      throw new TypeError(`${typeof v} in report content`);
  }
}

function hashedContent(r) {
  // Identity (id), owner and storage metadata are not content. Two users who
  // generate the same report get the same hash, and the hash says nothing
  // about who asked for it.
  return { record_schema: r.record_schema, type: r.type, subject: r.subject, created_at: r.created_at,
    inputs: r.inputs, snapshot_schema: r.snapshot_schema, snapshot: r.snapshot };
}

export function contentHash(record) {
  return "sha256:" + hex(sha256(new TextEncoder().encode(canonicalJson(hashedContent(record)))));
}

/* ---------- build ---------- */

const fail = (error, http, extra = {}) => ({ ok: false, error, http, ...extra });

/**
 * input: { type, subject {type, id}, snapshot, inputs {…}, requested_by, created_at (ISO) }
 * options.random: () => Uint8Array(16)  (defaults to crypto.getRandomValues)
 */
export function buildReportRecord(input, { random = defaultRandom } = {}) {
  const required = REPORT_TYPES[input?.type];
  if (!required) return fail("unknown_report_type", 400, { type: input?.type ?? null });
  if (!input.subject?.type || !input.subject?.id) return fail("invalid_request", 400, { field: "subject" });
  if (typeof input.created_at !== "string" || !Number.isFinite(Date.parse(input.created_at))) {
    return fail("invalid_request", 400, { field: "created_at" });
  }
  const snap = input.snapshot;
  if (!snap || typeof snap !== "object" || typeof snap.schema_version !== "string") {
    return fail("invalid_request", 400, { field: "snapshot.schema_version" });
  }
  // Demo and fixture exports are watermarked and never recorded as real reports.
  if (snap.status === "demo" || snap.subject?.kind === "demo" || snap.watermark) {
    return fail("demo_not_recorded", 422);
  }
  const inputs = input.inputs || {};
  const missing = required.filter((k) => inputs[k] == null || (Array.isArray(inputs[k]) && !inputs[k].length));
  if (missing.length) return fail("inputs_incomplete", 422, { missing });
  const unknown = Object.keys(inputs).filter((k) => !required.includes(k) && !OPTIONAL_INPUTS[input.type]?.includes(k));
  if (unknown.length) return fail("invalid_request", 400, { field: `inputs.${unknown[0]}` });

  const normInputs = { ...inputs };
  if (Array.isArray(normInputs.snapshot_ids)) normInputs.snapshot_ids = [...new Set(normInputs.snapshot_ids)].sort();

  // Store the canonical form, a copy: later changes to the caller's object
  // cannot alter what was hashed, and what is stored is exactly what was hashed.
  let stored;
  try { stored = JSON.parse(canonicalJson(snap)); } catch (e) { return fail("invalid_snapshot", 400, { detail: e.message }); }

  const record = {
    id: newReportId(random),
    record_schema: RECORD_SCHEMA,
    type: input.type,
    subject: { type: input.subject.type, id: input.subject.id },
    requested_by: input.requested_by ?? null,
    created_at: input.created_at,
    inputs: normInputs,
    snapshot_schema: snap.schema_version,
    snapshot: stored,
    content_hash: null,
  };
  record.content_hash = contentHash(record);
  return { ok: true, record };
}

/** 128 random bits, Crockford base32; ids say nothing about each other or the content. */
export function newReportId(random = defaultRandom) {
  const b = random();
  if (!(b instanceof Uint8Array) || b.length !== 16) throw new TypeError("report id needs 16 random bytes");
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  let s = "";
  for (let i = 0; i < 26; i++) { s = ID_ALPHABET[Number(n & 31n)] + s; n >>= 5n; }
  return "rpt_" + s;
}

/* ---------- verification ---------- */

/** The stored record's content still hashes to its stored hash. */
export function verifyStored(record) {
  const h = contentHash(record);
  return { matches: h === record.content_hash, stored_hash: record.content_hash, computed_hash: h };
}

/**
 * Compare a snapshot rebuilt from the stored identifiers with the stored one.
 * `regenerated` is the snapshot object the renderer pipeline produced. The
 * record's identity, inputs and created_at are reused, so only the content can
 * differ. differences[] are JSON-pointer paths with both values.
 */
export function verifyRegeneration(record, regenerated) {
  const candidate = { ...record, snapshot: regenerated, snapshot_schema: regenerated?.schema_version ?? null };
  const regeneratedHash = contentHash(candidate);
  const differences = [];
  diff(record.snapshot, regenerated, "", differences);
  if (record.snapshot_schema !== candidate.snapshot_schema) {
    differences.unshift({ path: "/snapshot_schema", stored: record.snapshot_schema, regenerated: candidate.snapshot_schema });
  }
  const storedOk = verifyStored(record).matches;
  if (!storedOk) differences.unshift({ path: "", stored: "content does not match content_hash", regenerated: null });
  return {
    matches: storedOk && regeneratedHash === record.content_hash && differences.length === 0,
    stored_hash: record.content_hash,
    regenerated_hash: regeneratedHash,
    differences: differences.slice(0, 100),
    truncated: differences.length > 100,
  };
}

function diff(a, b, path, out) {
  if (a === b) return;
  const ta = kind(a), tb = kind(b);
  if (ta !== tb || (ta !== "object" && ta !== "array")) {
    if (canonicalSafe(a) !== canonicalSafe(b)) out.push({ path: path || "/", stored: a ?? null, regenerated: b ?? null });
    return;
  }
  const keys = ta === "array"
    ? [...Array(Math.max(a.length, b.length)).keys()]
    : [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const k of keys) diff(a[k], b[k], `${path}/${String(k).replace(/~/g, "~0").replace(/\//g, "~1")}`, out);
}
function kind(v) { return v === null || v === undefined ? "null" : Array.isArray(v) ? "array" : typeof v; }
function canonicalSafe(v) { try { return canonicalJson(v ?? null); } catch { return String(v); } }

/* ---------- stored inputs ---------- */

/**
 * The required inputs a stored record lacks, by name. A record written by
 * buildReportRecord is complete; one damaged in storage, or written by an
 * older or foreign writer, may not be. Regeneration from it must be refused
 * by name rather than attempted from a partial set.
 */
export function missingStoredInputs(record) {
  const required = REPORT_TYPES[record?.type];
  if (!required) return ["type"];
  const inputs = record.inputs && typeof record.inputs === "object" ? record.inputs : {};
  return required.filter((k) => inputs[k] == null || inputs[k] === "" || (Array.isArray(inputs[k]) && !inputs[k].length));
}

// Every stored snapshot identifier a regeneration reads, not only snapshot_ids:
// a lookthrough report reads its price snapshot.
function inputSnapshotIds(record) {
  const ids = new Set(record.inputs?.snapshot_ids || []);
  if (record.inputs?.price_snapshot_id) ids.add(record.inputs.price_snapshot_id);
  return ids;
}

/* ---------- status ---------- */

/**
 * retained(snapshot_id) → bool : whether an input snapshot is still stored.
 * changes: [{ snapshot_id, kind: "superseded"|"corrected", at, changelog_url,
 *            replacement_snapshot_id?, case_id?, decision_ref? }]
 * Corrections outrank supersessions. A record whose inputs are gone can still
 * be downloaded from its stored copy, but it cannot be regenerated.
 */
export function reportStatus(record, { retained = () => true, changes = [] } = {}) {
  const ids = inputSnapshotIds(record);
  const later = changes.filter((c) => ids.has(c.snapshot_id) && Date.parse(c.at) > Date.parse(record.created_at))
    .sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
  const corrected = later.filter((c) => c.kind === "corrected");
  const superseded = later.filter((c) => c.kind === "superseded");
  // The banner links the report to what changed it: the challenged input
  // version and, for a correction, the case and decision that replaced it.
  const first = corrected[0] || superseded[0];
  const banner = first ? {
    kind: corrected.length ? "corrected" : "superseded",
    at: first.at,
    changelog_url: first.changelog_url ?? null,
    challenged_snapshot_id: first.snapshot_id,
    replacement_snapshot_id: first.replacement_snapshot_id ?? null,
    case_id: first.case_id ?? null,
    decision_ref: first.decision_ref ?? null,
  } : null;
  const notRetained = [...ids].filter((id) => !retained(id)).sort();
  const status = notRetained.length ? "inputs_not_retained"
    : corrected.length ? "corrected" : superseded.length ? "superseded" : "current";
  return {
    status, banner,
    can_regenerate: notRetained.length === 0,
    regenerate_disabled_reason: notRetained.length ? `inputs not retained: ${notRetained.join(", ")}` : null,
  };
}

/* ---------- public verification ---------- */

/**
 * lookup(id) → { content_hash, created_at } | null. Both id and hash are
 * required. The answer has the same shape whether the id is unknown or the hash
 * is wrong, so it doesn't say which one was wrong and returns no report content.
 */
export function publicVerify(lookup, id, hash) {
  if (typeof id !== "string" || typeof hash !== "string" || !/^rpt_[0-9a-hjkmnp-tv-z]{26}$/.test(id) ||
      !/^sha256:[0-9a-f]{64}$/.test(hash)) {
    return { ok: false, error: "invalid_request", http: 400 };
  }
  const r = lookup(id);
  const known = !!r && constantTimeEqual(r.content_hash, hash);
  return { ok: true, known, created_at: known ? r.created_at : null };
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

function defaultRandom() { const b = new Uint8Array(16); crypto.getRandomValues(b); return b; }
function hex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""); }
