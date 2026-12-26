// tools/intel/lib/ci-envelope.js — INT-007 records in the INT-014 envelope
// (INT-011, #1079; closes the gap reported on #1082)
// ----------------------------------------------------------------------------
// Internal engineering-intelligence pipeline only; not customer-facing.
//
// INT-007 records name themselves with `schema` ("ci-intel/<kind>/1") and
// `id`; INT-014 routes on `record_type`, `schema_version` and `record_id`, and
// has no null: an absent optional field is how "not known" is said. This module
// is the one place that maps between them. It changes neither contract:
//
//   toEnvelope(record)               INT-007 record → INT-014 record
//   fromEnvelope(record, contract)   back again, equal to the original
//   registerCiRecords(reg, contract) registers every INT-007 kind with INT-014
//   CI_ALLOW                         classification waivers for path-like fields
//
// `contract` is tools/intel/contracts/ci-records.v1.json, passed in, so this
// file has no import and runs in the ingest Worker as well as in Node. A
// contract feature it does not know throws: a field is never let through
// unchecked because its type was not understood.
//
// What INT-014 checks here is shape: types, enums, patterns, ranges and unknown
// fields, one record at a time. Derived ids, references between records and
// exact string lengths are INT-007's validateArtifact(), which the collector
// runs before sending and the processor must run again after fromEnvelope().
// ----------------------------------------------------------------------------

const SCHEMA = /^ci-intel\/([a-z]+)\/([1-9]\d{0,3})$/;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function dropNulls(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) if (v !== null) out[k] = isObject(v) ? dropNulls(v) : v;
  return out;
}

/** One validated INT-007 record as an INT-014 record. */
export function toEnvelope(record) {
  const m = SCHEMA.exec(record?.schema ?? "");
  if (!m) throw new TypeError("not an INT-007 record");
  const { schema, id, ...fields } = record;
  return { record_type: m[1], schema_version: Number(m[2]), record_id: id, ...dropNulls(fields) };
}

function restoreNulls(fields, o) {
  // In the contract's field order, so equal records give equal bytes (and one
  // digest) however the sender ordered its keys.
  const out = {};
  for (const [k, f] of Object.entries(fields)) {
    if (!Object.hasOwn(o, k)) { if (f.nullable) out[k] = null; continue; }
    out[k] = f.type === "object" && isObject(o[k]) ? restoreNulls(f.fields, o[k]) : o[k];
  }
  const others = Object.keys(o).filter((k) => !Object.hasOwn(fields, k)).sort();
  return { ...Object.fromEntries(others.map((k) => [k, o[k]])), ...out };
}

/** The INT-007 record an envelope came from. Omitted nullable fields are null again. */
export function fromEnvelope(envelope, contract) {
  const { record_type, schema_version, record_id, ...fields } = envelope;
  const schema = `ci-intel/${record_type}/${schema_version}`;
  const kind = Object.hasOwn(contract.kinds, record_type) ? contract.kinds[record_type] : null;
  if (!kind || !kind.schema.includes(schema)) throw new TypeError("not an INT-007 kind");
  return { schema, id: record_id, ...restoreNulls(kind.fields, fields) };
}

// The two formats INT-007's contract states in words.
const FORMATS = {
  "RFC 3339 UTC (Z)": { type: "string", format: "datetime" },
  "repository-relative POSIX path, no '.', '..' or empty segments": {
    type: "string", maxBytes: 300, pattern: /^(?!\/)(?!.*(?:^|\/)\.{0,2}(?:\/|$))[A-Za-z0-9_.\/@+-]+$/,
  },
};

function descriptor(f, contract, where) {
  const opt = f.nullable ? { optional: true } : {};
  if (f.type === "object") return { type: "object", fields: Object.fromEntries(Object.entries(f.fields).map(([k, x]) => [k, descriptor(x, contract, `${where}.${k}`)])), ...opt };
  if (f.type === "integer" || f.type === "number") return { type: f.type, ...(f.min !== undefined ? { min: f.min } : {}), ...(f.max !== undefined ? { max: f.max } : {}), ...opt };
  if (f.type === "string") {
    if (f.ref) return { type: "string", pattern: new RegExp(`^${contract.kinds[f.ref].id_prefix}_[0-9a-f]{24}$`), ...opt };
    if (f.enum) return { type: "string", enum: [...f.enum], ...opt };
    if (f.format) {
      if (!FORMATS[f.format]) throw new Error(`${where}: unknown format`);
      return { ...FORMATS[f.format], ...opt };
    }
    // INT-007 counts UTF-16 units, INT-014 UTF-8 bytes: at most 3 per unit.
    if (Number.isSafeInteger(f.max_length)) return { type: "string", maxBytes: 3 * f.max_length, pattern: f.pattern ? new RegExp(f.pattern) : /[\s\S]/, ...opt };
  }
  throw new Error(`${where}: unsupported field type`);
}

/** Registers every kind and version of the INT-007 contract; returns the registry. */
export function registerCiRecords(registry, contract) {
  if (contract?.family !== "ci-intel") throw new TypeError("registerCiRecords needs the INT-007 contract");
  for (const [kind, k] of Object.entries(contract.kinds)) {
    for (const name of k.schema) {
      const m = SCHEMA.exec(name);
      if (!m || m[1] !== kind) throw new Error(`${kind}: unexpected schema name`);
      const version = Number(m[2]);
      registry.register(kind, version, {
        type: "object",
        fields: {
          record_type: { type: "string", enum: [kind] },
          schema_version: { type: "integer", min: version, max: version },
          record_id: { type: "string", format: "id", pattern: new RegExp(`^${k.id_prefix}_[0-9a-f]{24}$`) },
          ...(kind === "provenance" ? {} : { provenance: { type: "string", pattern: new RegExp(`^${contract.kinds.provenance.id_prefix}_[0-9a-f]{24}$`) } }),
          ...Object.fromEntries(Object.entries(k.fields).map(([f, d]) => [f, descriptor(d, contract, `${kind}.${f}`)])),
        },
      });
    }
  }
  return registry;
}

// INT-015 holds any long mixed token as an uncertain credential. Long file
// paths and suite names look like one, and these fields are held to a path
// pattern. Only the entropy guess is waived; known credential formats never are.
export const CI_ALLOW = Object.freeze(["source_path", "suite", "path", "repository", "coverage_scope"].map((path) => Object.freeze({
  detector: "high_entropy", path, reason: "repository path or name, restricted by the INT-007 pattern",
})).concat(Object.freeze({
  detector: "ipv4_public", path: "v8_version", reason: "four-part V8 version (12.4.254.21-node.57) of the runner's own process, not an address",
})));
