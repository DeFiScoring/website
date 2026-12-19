// tools/intel/lib/validate.js — strict JSONL validation (INT-014, #1082)
// ----------------------------------------------------------------------------
// Internal engineering-intelligence ingestion only; not customer-facing and
// not imported by the production Worker (worker/).
//
// validateBatch(bytes, { registry, limits }) checks a whole JSONL batch BEFORE
// anything else touches it, and fails closed: one bad line rejects the batch.
//
//   1. size: batch bytes, then (after strict UTF-8 decoding) line bytes and
//      record count, all from LIMITS;
//   2. framing: LF-separated lines, one optional trailing LF, no CR, no BOM,
//      no blank line;
//   3. syntax: a strict JSON parser (below) that enforces nesting depth, key
//      count, array length and string length WHILE parsing, and refuses
//      duplicate keys and the keys __proto__ / constructor / prototype that
//      JSON.parse would accept silently;
//   4. schema: line 1 is the batch header; every later line is a record whose
//      (record_type, schema_version) must be registered, with every field
//      typed and unknown fields refused. The header's record_count must equal
//      the records that follow, and record ids are unique within the batch.
//
// Errors carry a code, a 1-based line, and a field path, never a value from
// the payload: a rejected batch may be a leaked secret, so nothing from it is
// echoed. A key name the schema does not know appears in a path only when it
// is a field name a registered schema declares; anything else is "<key>".
// ----------------------------------------------------------------------------

export const CONTRACT_VERSION = "intel-ingest-validation/1";

// Defaults are deliberately small; the endpoint may lower them, never raise
// them above HARD_LIMITS.
export const LIMITS = Object.freeze({
  maxBatchBytes: 1024 * 1024,
  maxLineBytes: 64 * 1024,
  maxRecords: 2000,
  maxDepth: 8,
  maxKeys: 64,
  maxArrayItems: 512,
  maxStringBytes: 8 * 1024,
});
// maxBatchBytes' ceiling is the collector's per-request cap in INT-006's
// limits contract (tools/intel/contracts/limits.v1.json, max_object_bytes).
export const HARD_LIMITS = Object.freeze({
  maxBatchBytes: 25 * 1024 * 1024,
  maxLineBytes: 256 * 1024,
  maxRecords: 20000,
  maxDepth: 16,
  maxKeys: 256,
  maxArrayItems: 4096,
  maxStringBytes: 64 * 1024,
});

// Every rejection code validateBatch can return. Pinned by
// tools/intel/contracts/payload-validation.v1.json.
export const ERROR_CODES = Object.freeze([
  "not_bytes", "empty_batch", "batch_too_large", "bom_not_allowed", "invalid_utf8", "cr_not_allowed", "nul_not_allowed",
  "too_many_records", "blank_line", "line_too_large", "json_syntax", "number_invalid", "string_too_long", "invalid_unicode",
  "too_deep", "forbidden_key", "duplicate_key", "too_many_keys", "array_too_long", "not_object", "header_missing",
  "unsupported_schema", "second_header", "duplicate_record_id", "record_count_mismatch", "unknown_field", "missing_field",
  "wrong_type", "value_not_allowed", "format_mismatch", "pattern_mismatch", "out_of_range",
]);

export function resolveLimits(over = {}) {
  const out = {};
  for (const k of Object.keys(LIMITS)) {
    const v = over[k] === undefined ? LIMITS[k] : over[k];
    if (!Number.isSafeInteger(v) || v < 1 || v > HARD_LIMITS[k]) throw new RangeError(`limit ${k} must be an integer in 1..${HARD_LIMITS[k]}`);
    out[k] = v;
  }
  for (const k of Object.keys(over)) if (!(k in LIMITS)) throw new RangeError(`unknown limit ${k}`);
  return Object.freeze(out);
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
// Only field names some schema declares are ever shown; any other key came
// from the payload and is shown as "<key>" (it may itself be a secret).
let KNOWN_KEYS = new Set();
const shownKey = (k) => (KNOWN_KEYS.has(k) ? k : "<key>");
function fieldNames(schema, out) {
  if (schema && schema.type === "object") for (const [k, f] of Object.entries(schema.fields)) { out.add(k); fieldNames(f, out); }
  if (schema && schema.type === "array") fieldNames(schema.items, out);
  return out;
}

class Reject extends Error {
  constructor(code, path) { super(code); this.code = code; this.path = path || ""; }
}

// --------------------------------------------------------------- JSON parser
// RFC 8259 grammar, no extensions. Builds null-prototype objects so a key can
// never reach Object.prototype. Numbers must be finite; integers outside the
// safe range are refused (they would silently lose precision).
const utf8 = new TextEncoder();
function parseStrict(text, L) {
  let i = 0;
  const n = text.length;
  const ws = () => { while (i < n) { const c = text.charCodeAt(i); if (c === 0x20 || c === 0x09) i++; else break; } };
  const fail = (code, path) => { throw new Reject(code, path); };

  function value(depth, path) {
    ws();
    if (i >= n) fail("json_syntax", path);
    const c = text[i];
    if (c === "{") return object(depth + 1, path);
    if (c === "[") return array(depth + 1, path);
    if (c === '"') return string(path);
    if (c === "t") return literal("true", true, path);
    if (c === "f") return literal("false", false, path);
    if (c === "n") return literal("null", null, path);
    return number(path);
  }
  function literal(word, v, path) {
    if (text.startsWith(word, i)) { i += word.length; return v; }
    fail("json_syntax", path);
  }
  function number(path) {
    const m = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(text.slice(i, i + 64));
    if (!m) fail("json_syntax", path);
    i += m[0].length;
    const v = Number(m[0]);
    if (!Number.isFinite(v)) fail("number_invalid", path);
    if (/^-?[0-9]+$/.test(m[0]) && !Number.isSafeInteger(v)) fail("number_invalid", path);
    return v;
  }
  function string(path) {
    i++; // opening quote
    let out = "";
    for (;;) {
      if (i >= n) fail("json_syntax", path);
      const c = text.charCodeAt(i);
      if (c === 0x22) { i++; break; }
      if (c < 0x20) fail("json_syntax", path);
      if (c === 0x5c) {
        const e = text[i + 1];
        const map = { '"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
        if (e in map) { out += map[e]; i += 2; }
        else if (e === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, i + 6))) { out += String.fromCharCode(parseInt(text.slice(i + 2, i + 6), 16)); i += 6; }
        else fail("json_syntax", path);
      } else { out += text[i]; i++; }
      if (out.length > L.maxStringBytes) fail("string_too_long", path);
    }
    // A lone surrogate from \uD800 escapes is not valid Unicode text.
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out)) fail("invalid_unicode", path);
    if (utf8.encode(out).length > L.maxStringBytes) fail("string_too_long", path);
    return out;
  }
  function object(depth, path) {
    if (depth > L.maxDepth) fail("too_deep", path);
    i++;
    const o = Object.create(null);
    let keys = 0;
    ws();
    if (text[i] === "}") { i++; return o; }
    for (;;) {
      ws();
      if (text[i] !== '"') fail("json_syntax", path);
      const k = string(path);
      const kp = path ? `${path}.${shownKey(k)}` : shownKey(k);
      if (FORBIDDEN_KEYS.has(k)) fail("forbidden_key", kp);
      if (Object.prototype.hasOwnProperty.call(o, k)) fail("duplicate_key", kp);
      if (++keys > L.maxKeys) fail("too_many_keys", path);
      ws();
      if (text[i] !== ":") fail("json_syntax", kp);
      i++;
      o[k] = value(depth, kp);
      ws();
      if (text[i] === ",") { i++; continue; }
      if (text[i] === "}") { i++; return o; }
      fail("json_syntax", path);
    }
  }
  function array(depth, path) {
    if (depth > L.maxDepth) fail("too_deep", path);
    i++;
    const a = [];
    ws();
    if (text[i] === "]") { i++; return a; }
    for (;;) {
      if (a.length >= L.maxArrayItems) fail("array_too_long", path);
      a.push(value(depth, `${path}[${a.length}]`));
      ws();
      if (text[i] === ",") { i++; continue; }
      if (text[i] === "]") { i++; return a; }
      fail("json_syntax", path);
    }
  }

  const v = value(0, "");
  ws();
  if (i !== n) fail("json_syntax", "");
  return v;
}

// ------------------------------------------------------------ schema checks
// A schema is a plain descriptor:
//   { type: "object", fields: { name: { ...descriptor, optional?: true } } }
//   { type: "string", maxBytes?, pattern?, enum?, format?: "sha256"|"sha1"|"datetime"|"id" }
//   { type: "integer", min?, max? }   { type: "number", min?, max? }
//   { type: "boolean" }               { type: "array", items, maxItems? }
// Objects never accept fields they do not list. null is never a value; an
// absent optional field is how "not known" is said.
const FORMATS = {
  sha256: /^[0-9a-f]{64}$/,
  sha1: /^[0-9a-f]{40}$/,
  id: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/,
  datetime: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/,
};

function check(v, s, path) {
  switch (s.type) {
    case "object": {
      if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Reject("wrong_type", path);
      for (const k of Object.keys(v)) if (!Object.prototype.hasOwnProperty.call(s.fields, k)) throw new Reject("unknown_field", path ? `${path}.${shownKey(k)}` : shownKey(k));
      for (const [k, fs] of Object.entries(s.fields)) {
        const p = path ? `${path}.${k}` : k;
        if (!(k in v)) { if (fs.optional) continue; throw new Reject("missing_field", p); }
        check(v[k], fs, p);
      }
      return;
    }
    case "array":
      if (!Array.isArray(v)) throw new Reject("wrong_type", path);
      if (s.maxItems !== undefined && v.length > s.maxItems) throw new Reject("array_too_long", path);
      v.forEach((x, j) => check(x, s.items, `${path}[${j}]`));
      return;
    case "string":
      if (typeof v !== "string") throw new Reject("wrong_type", path);
      if (s.maxBytes !== undefined && utf8.encode(v).length > s.maxBytes) throw new Reject("string_too_long", path);
      if (s.enum && !s.enum.includes(v)) throw new Reject("value_not_allowed", path);
      if (s.format && !FORMATS[s.format].test(v)) throw new Reject("format_mismatch", path);
      if (s.format === "datetime" && !Number.isFinite(Date.parse(v))) throw new Reject("format_mismatch", path);
      if (s.pattern && !s.pattern.test(v)) throw new Reject("pattern_mismatch", path);
      return;
    case "integer":
      if (!Number.isSafeInteger(v)) throw new Reject("wrong_type", path);
      if ((s.min !== undefined && v < s.min) || (s.max !== undefined && v > s.max)) throw new Reject("out_of_range", path);
      return;
    case "number":
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Reject("wrong_type", path);
      if ((s.min !== undefined && v < s.min) || (s.max !== undefined && v > s.max)) throw new Reject("out_of_range", path);
      return;
    case "boolean":
      if (typeof v !== "boolean") throw new Reject("wrong_type", path);
      return;
    default:
      throw new Error(`schema descriptor with unknown type ${s.type}`);
  }
}

// ------------------------------------------------------------------ registry
// The batch header is part of this contract. Record schemas (run, attempt,
// job, test, assertion, coverage, failure, provenance) belong to INT-007
// (#1075) and are registered by type and integer version. A type or version
// that is not registered is refused as unsupported_schema.
export const BATCH_HEADER_V1 = Object.freeze({
  type: "object",
  fields: {
    record_type: { type: "string", enum: ["batch"] },
    schema_version: { type: "integer", min: 1, max: 1 },
    batch_id: { type: "string", format: "id" },
    producer: { type: "string", format: "id" },
    created_at: { type: "string", format: "datetime" },
    record_count: { type: "integer", min: 0 },
    source_repository: { type: "string", pattern: /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/ },
    source_commit: { type: "string", format: "sha1" },
    source_run_id: { type: "integer", min: 1, optional: true },
    source_run_attempt: { type: "integer", min: 1, max: 1000, optional: true },
    // Provenance for quarantine (INT-016, tools/intel/lib/quarantine.js
    // PATTERNS): the workflow and the artifact the batch was collected from.
    // Optional here; the ingestion Worker (INT-013) requires them together
    // with the run id and attempt.
    source_workflow: { type: "string", maxBytes: 200, pattern: /^[A-Za-z0-9_.\/()-](?:[A-Za-z0-9 _.\/()-]{0,198}[A-Za-z0-9_.\/()-])?$/, optional: true },
    source_artifact: { type: "string", maxBytes: 128, pattern: /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/, optional: true },
  },
});

// Every record schema must declare these three fields exactly like this, so
// routing on them is safe before the rest is checked.
const ENVELOPE_FIELDS = ["record_type", "schema_version", "record_id"];
const TYPE_NAME = /^[a-z][a-z0-9_]{0,31}$/;

export function createRegistry() {
  const map = new Map();
  let frozen = false;
  return {
    register(recordType, version, schema) {
      if (frozen) throw new Error("registry is frozen");
      if (!TYPE_NAME.test(recordType) || recordType === "batch") throw new Error(`invalid record type ${recordType}`);
      if (!Number.isSafeInteger(version) || version < 1) throw new Error("schema version must be a positive integer");
      if (!schema || schema.type !== "object") throw new Error("a record schema is an object descriptor");
      const f = schema.fields || {};
      const ok = f.record_type && f.record_type.type === "string" && f.record_type.enum && f.record_type.enum.length === 1 && f.record_type.enum[0] === recordType &&
        f.schema_version && f.schema_version.type === "integer" && f.schema_version.min === version && f.schema_version.max === version &&
        f.record_id && f.record_id.type === "string" && f.record_id.format === "id" &&
        ENVELOPE_FIELDS.every((k) => !f[k].optional);
      if (!ok) throw new Error(`schema ${recordType}/${version} must declare record_type, schema_version and record_id as the envelope`);
      const key = `${recordType}/${version}`;
      if (map.has(key)) throw new Error(`schema ${key} is already registered`);
      map.set(key, schema);
      return this;
    },
    get(recordType, version) { return map.get(`${recordType}/${version}`) || null; },
    fieldNames() { const out = fieldNames(BATCH_HEADER_V1, new Set()); for (const s of map.values()) fieldNames(s, out); return out; },
    list() { return [...map.keys()].sort(); },
    freeze() { frozen = true; return this; },
  };
}

// ------------------------------------------------------------------- batch
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function validateBatch(input, { registry, limits } = {}) {
  if (!registry || typeof registry.get !== "function") throw new TypeError("validateBatch needs a schema registry");
  const L = limits || LIMITS;
  KNOWN_KEYS = typeof registry.fieldNames === "function" ? registry.fieldNames() : fieldNames(BATCH_HEADER_V1, new Set());
  const fail = (code, line, path) => ({ ok: false, error: { code, line: line || 0, path: path || "" }, contract: CONTRACT_VERSION });
  let bytes;
  if (input instanceof Uint8Array) bytes = input;
  else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
  else return fail("not_bytes");

  if (bytes.length === 0) return fail("empty_batch");
  if (bytes.length > L.maxBatchBytes) return fail("batch_too_large");
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return fail("bom_not_allowed", 1);
  let text;
  try { text = decoder.decode(bytes); } catch { return fail("invalid_utf8"); }
  if (text.includes("\r")) return fail("cr_not_allowed", 1 + (text.slice(0, text.indexOf("\r")).match(/\n/g) || []).length);
  if (text.includes("\u0000")) return fail("nul_not_allowed");

  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  const lines = body.split("\n");
  if (lines.length - 1 > L.maxRecords) return fail("too_many_records", L.maxRecords + 2);

  let header = null;
  const records = [];
  const seen = new Set();
  for (let ln = 0; ln < lines.length; ln++) {
    const line = lines[ln];
    const no = ln + 1;
    if (line.length === 0) return fail("blank_line", no);
    if (utf8.encode(line).length > L.maxLineBytes) return fail("line_too_large", no);
    let v;
    try { v = parseStrict(line, L); } catch (e) { if (e instanceof Reject) return fail(e.code, no, e.path); throw e; }
    if (v === null || typeof v !== "object" || Array.isArray(v)) return fail("not_object", no);
    try {
      if (ln === 0) {
        if (v.record_type !== "batch") return fail("header_missing", no, "record_type");
        if (v.schema_version !== 1) return fail("unsupported_schema", no, "schema_version");
        check(v, BATCH_HEADER_V1, "");
        header = v;
        continue;
      }
      if (typeof v.record_type !== "string" || !Number.isSafeInteger(v.schema_version)) return fail("unsupported_schema", no, "record_type");
      const schema = v.record_type === "batch" ? null : registry.get(v.record_type, v.schema_version);
      if (!schema) return fail(v.record_type === "batch" ? "second_header" : "unsupported_schema", no, "record_type");
      check(v, schema, "");
      if (seen.has(v.record_id)) return fail("duplicate_record_id", no, "record_id");
      seen.add(v.record_id);
      records.push(v);
    } catch (e) {
      if (e instanceof Reject) return fail(e.code, no, e.path);
      throw e;
    }
  }
  if (header.record_count !== records.length) return fail("record_count_mismatch", 1, "record_count");
  return { ok: true, header, records, bytes: bytes.length, contract: CONTRACT_VERSION };
}
