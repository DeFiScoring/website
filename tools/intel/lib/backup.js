/* INT-024 (#1092): backup, restoration and integrity verification for the
 * isolated internal Local AI Engineering Intelligence system.
 *
 * Contract: tools/intel/contracts/backup.v1.json. Runbook:
 * docs/intel/backup-restore.md.
 *
 * - D1 backup: each declared table is exported to canonical JSONL (one
 *   canonical JSON object per row, keys sorted, rows sorted by the declared
 *   primary key), with its row count, byte length and SHA-256, and its DDL.
 * - R2 snapshot: key, size and SHA-256 of every object, with the bytes kept
 *   in the bundle under r2/objects/<sha256>.
 * - Manifest: binds both, carries its own SHA-256 over its canonical JSON.
 * - Restore: only into an isolated, empty target (a node:sqlite DatabaseSync
 *   standing in for D1, and an R2-shaped store). Production identifiers are
 *   read from the root wrangler.jsonc at call time.
 * - Verify: counts, hashes, DDL, object digests, declared references and
 *   orphan objects, foreign keys; a structured report with codes.
 *
 * The table list is an argument: INT-019 (#1087) owns the schema and INT-020
 * (#1088) owns the R2 layout, and neither has landed. Nothing here touches
 * the network, the production worker or a live Cloudflare resource.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkMigrations, splitStatements, tokenizeSql } from "./infra.mjs";

export const MANIFEST_SCHEMA = "intel-backup-manifest/2";
export const REPORT_SCHEMA = "intel-backup-verification/1";
export const ISOLATION_MARKERS = Object.freeze(["intel", "rehearsal", "local"]);
export const PRODUCTION_TOKENS = Object.freeze(["prod", "production", "live"]);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const WRANGLER_PATH = path.join(ROOT, "wrangler.jsonc");
/** The live intelligence Workers. Their database and buckets are the source of a backup, never the target of a restore. */
export const INTEL_WRANGLER_PATHS = Object.freeze(["wrangler.jsonc", "wrangler.ingest.jsonc"].map((f) => path.join(ROOT, "tools/intel/infra", f)));

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEX64 = /^[0-9a-f]{64}$/;
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

/* ---------- primitives ---------- */

export const sha256 = (bytes) => createHash("sha256").update(typeof bytes === "string" ? enc.encode(bytes) : bytes).digest("hex");
const toBytes = (b) => (b instanceof Uint8Array ? b : typeof b === "string" ? enc.encode(b) : new Uint8Array(b));

export class BackupError extends Error {
  constructor(code, message, detail) { super(`${code}: ${message}`); this.code = code; this.detail = detail; }
}

/** Canonical JSON: object keys sorted by code point, no whitespace, finite numbers only. */
export function canonicalJson(v) {
  if (v === null) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new BackupError("value_unsupported", "non-finite number");
    return JSON.stringify(v);
  }
  if (typeof v === "string") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  if (typeof v === "object") {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort(cmpStr);
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(v[k])).join(",") + "}";
  }
  throw new BackupError("value_unsupported", `type ${typeof v}`);
}

// Code-point order (same as UTF-8 byte order), independent of locale.
function cmpStr(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/* ---------- SQLite value encoding ---------- */

// Row values: null, finite number, string, {"$int": "<decimal>"} for an
// integer outside the safe range, {"$b64": "<base64>"} for a BLOB.
function encodeValue(v, where) {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return Number.isSafeInteger(Number(v)) && BigInt(Number(v)) === v ? Number(v) : { $int: v.toString() };
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new BackupError("value_unsupported", `non-finite number at ${where}`);
    return v;
  }
  if (typeof v === "string") return v;
  if (v instanceof Uint8Array) return { $b64: Buffer.from(v).toString("base64") };
  throw new BackupError("value_unsupported", `unsupported value at ${where}`);
}
function decodeValue(v) {
  if (v && typeof v === "object") {
    if (typeof v.$int === "string" && /^-?\d+$/.test(v.$int)) return BigInt(v.$int);
    if (typeof v.$b64 === "string") return new Uint8Array(Buffer.from(v.$b64, "base64"));
    throw new BackupError("value_unsupported", "unknown encoded value");
  }
  return v;
}
// Sort order for primary-key values: null < number < text < blob.
function rank(v) { return v === null ? 0 : typeof v === "number" || (v && v.$int) ? 1 : typeof v === "string" ? 2 : 3; }
function cmpValue(a, b) {
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (ra === 0) return 0;
  if (ra === 1) {
    const big = (v) => (v && v.$int ? BigInt(v.$int) : Number.isInteger(v) ? BigInt(v) : null);
    const x = big(a), y = big(b);
    if (x !== null && y !== null) return x < y ? -1 : x > y ? 1 : 0;
    const na = x !== null ? Number(x) : a, nb = y !== null ? Number(y) : b;
    return na < nb ? -1 : na > nb ? 1 : 0;
  }
  if (ra === 2) return cmpStr(a, b);
  return Buffer.compare(Buffer.from(a.$b64, "base64"), Buffer.from(b.$b64, "base64"));
}

/* ---------- table specs ---------- */

/**
 * A table spec: { name, primary_key: [col, ...], references?: [ref, ...] }.
 * A ref is { column, kind: "r2_key" | "r2_digest", bucket_column?, digest_column?, size_column?, removed_in? }:
 *   r2_key     the column holds an object key; with bucket_column the object
 *              must be in the bucket that column names, with digest_column its
 *              bytes must hash to that column's digest, with size_column its
 *              byte length must equal that column;
 *   r2_digest  the column holds a SHA-256 (optionally prefixed sha256: or
 *              sha256/); some object (in bucket_column's bucket, if given)
 *              must have that digest.
 * removed_in names a table of digests whose objects retention removed on
 * purpose (column digest, as in the referring table): those may be absent.
 * Names are SQL identifiers; they are quoted, never interpolated raw.
 */
export function normaliseTables(tables) {
  if (!Array.isArray(tables) || tables.length === 0) throw new BackupError("tables_invalid", "a non-empty table list is required");
  const seen = new Set();
  return tables.map((t) => {
    const name = t && t.name;
    if (!IDENT.test(String(name)) || /^sqlite_/i.test(name)) throw new BackupError("identifier_invalid", `table name ${JSON.stringify(name)}`);
    if (seen.has(name.toLowerCase())) throw new BackupError("tables_invalid", `table ${name} listed twice`);
    seen.add(name.toLowerCase());
    const pk = t.primary_key;
    if (!Array.isArray(pk) || pk.length === 0 || !pk.every((c) => IDENT.test(String(c)))) throw new BackupError("identifier_invalid", `primary key of ${name}`);
    const references = (t.references || []).map((r) => {
      if (!IDENT.test(String(r && r.column))) throw new BackupError("identifier_invalid", `reference column of ${name}`);
      if (!["r2_key", "r2_digest"].includes(r.kind)) throw new BackupError("tables_invalid", `reference kind ${JSON.stringify(r.kind)} on ${name}.${r.column}`);
      const out = { column: r.column, kind: r.kind };
      for (const k of ["bucket_column", "digest_column", "size_column"]) {
        if (r[k] == null) continue;
        if (!IDENT.test(String(r[k]))) throw new BackupError("identifier_invalid", `${k} of ${name}.${r.column}`);
        if (k !== "bucket_column" && r.kind !== "r2_key") throw new BackupError("tables_invalid", `${k} applies to r2_key references only (${name}.${r.column})`);
        out[k] = r[k];
      }
      if (r.removed_in != null) {
        if (!IDENT.test(String(r.removed_in))) throw new BackupError("identifier_invalid", `removed_in of ${name}.${r.column}`);
        out.removed_in = r.removed_in;
      }
      return out;
    }).sort((a, b) => cmpStr(a.column + "\u0000" + a.kind, b.column + "\u0000" + b.kind));
    return { name, primary_key: [...pk], references };
  }).sort((a, b) => cmpStr(a.name, b.name));
}
const q = (id) => `"${id}"`;

/* ---------- D1 (sqlite-like) access ---------- */

// Works with node:sqlite DatabaseSync (rows as an array) and with a D1-style
// binding (.all() resolving to { results }).
async function selectAll(db, sql, params = []) {
  const st = db.prepare(sql);
  let r;
  if (typeof st.setReadBigInts === "function") { st.setReadBigInts(true); r = st.all(...params); } // node:sqlite
  else r = await (typeof st.bind === "function" ? st.bind(...params) : st).all(); // D1-style binding
  return Array.isArray(r) ? r : r.results;
}
async function userTables(db) {
  const rows = await selectAll(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name");
  return rows.map((r) => r.name);
}
async function tableDdl(db, name) {
  const rows = await selectAll(db, "SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 3 END, name", [name]);
  return rows.map((r) => ({ type: r.type, name: r.name, sql: r.sql }));
}
async function sequenceOf(db, name) {
  const has = await selectAll(db, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'");
  if (!has.length) return null;
  const rows = await selectAll(db, "SELECT seq FROM sqlite_sequence WHERE name = ?", [name]);
  return rows.length ? encodeValue(rows[0].seq, `sqlite_sequence.${name}`) : null;
}

/** Export one table to canonical JSONL. Returns { bytes, row_count, sha256, findings }. */
export async function exportTable(db, spec) {
  const cols = new Set((await selectAll(db, "SELECT name FROM pragma_table_info(?)", [spec.name])).map((r) => r.name));
  for (const c of spec.primary_key) if (!cols.has(c)) throw new BackupError("primary_key_unknown", `${spec.name} has no column ${c}`);
  const rows = await selectAll(db, `SELECT * FROM ${q(spec.name)}`);
  const findings = [];
  const encoded = rows.map((r, i) => {
    const o = {};
    for (const k of Object.keys(r)) o[k] = encodeValue(r[k], `${spec.name}[${i}].${k}`);
    return o;
  });
  const keyOf = (o) => spec.primary_key.map((c) => o[c]);
  encoded.sort((a, b) => {
    const ka = keyOf(a), kb = keyOf(b);
    for (let i = 0; i < ka.length; i++) { const d = cmpValue(ka[i], kb[i]); if (d) return d; }
    return cmpStr(canonicalJson(a), canonicalJson(b));
  });
  for (let i = 1; i < encoded.length; i++) {
    if (canonicalJson(keyOf(encoded[i - 1])) === canonicalJson(keyOf(encoded[i]))) {
      findings.push(finding("primary_key_not_unique", "error", `d1:${spec.name}`, { key: keyOf(encoded[i]) }));
    }
  }
  const text = encoded.map((o) => canonicalJson(o) + "\n").join("");
  const bytes = enc.encode(text);
  return { bytes, row_count: encoded.length, sha256: sha256(bytes), findings };
}

/* ---------- R2-shaped store ---------- */

/**
 * An object's metadata as stored in the manifest: R2's customMetadata, and the
 * httpMetadata fields that are set (cacheExpiry as an ISO string). Quarantine
 * reads verify customMetadata.digest, so an object restored without it is lost.
 */
const metadataOf = (o) => ({
  custom: { ...(o.customMetadata || {}) },
  http: Object.fromEntries(Object.entries(o.httpMetadata || {}).filter(([, v]) => v != null).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v])),
});
const httpMetadataFrom = (http) => (http.cacheExpiry ? { ...http, cacheExpiry: new Date(http.cacheExpiry) } : { ...http });
const isStringMap = (m) => m !== null && typeof m === "object" && !Array.isArray(m) && Object.values(m).every((v) => typeof v === "string");

/**
 * In-memory R2 double: list({ prefix, cursor, limit }), get(key), put(key, bytes, { sha256, customMetadata, httpMetadata }), head(key), delete(key).
 * get() returns { key, size, checksums: { sha256 }, customMetadata, httpMetadata, arrayBuffer() } or null, like an R2 binding.
 */
export class MemoryR2 {
  constructor(name = "memory") { this.name = name; this.map = new Map(); }
  async put(key, bytes, opts = {}) {
    const b = new Uint8Array(toBytes(bytes));
    const digest = sha256(b);
    if (opts.sha256 && String(opts.sha256).toLowerCase() !== digest) throw new BackupError("object_digest_mismatch", `put ${key}: checksum does not match the bytes`);
    this.map.set(key, { bytes: b, sha256: opts.sha256 ? digest : null, customMetadata: { ...(opts.customMetadata || {}) }, httpMetadata: { ...(opts.httpMetadata || {}) } });
    return { key, size: b.length };
  }
  async head(key) { const o = this.map.get(key); return o ? { key, size: o.bytes.length, checksums: o.sha256 ? { sha256: o.sha256 } : {} } : null; }
  async get(key) {
    const o = this.map.get(key);
    if (!o) return null;
    const copy = new Uint8Array(o.bytes);
    return { key, size: copy.length, checksums: o.sha256 ? { sha256: o.sha256 } : {}, customMetadata: { ...o.customMetadata }, httpMetadata: { ...o.httpMetadata }, arrayBuffer: async () => copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength) };
  }
  async delete(key) { this.map.delete(key); }
  async list({ prefix = "", cursor, limit = 1000 } = {}) {
    const keys = [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort(cmpStr);
    const start = cursor ? Number(cursor) : 0;
    const page = keys.slice(start, start + limit);
    const truncated = start + limit < keys.length;
    return { objects: page.map((k) => ({ key: k, size: this.map.get(k).bytes.length })), truncated, cursor: truncated ? String(start + limit) : undefined };
  }
  /** Test hook: replace stored bytes without updating the recorded checksum (simulates silent corruption). */
  corrupt(key, bytes) { const o = this.map.get(key); if (o) o.bytes = new Uint8Array(toBytes(bytes)); }
}

async function listAll(store) {
  const out = [];
  let cursor;
  for (let guard = 0; guard < 1e6; guard++) {
    const page = await store.list({ cursor, limit: 1000 });
    out.push(...page.objects.map((o) => o.key));
    if (!page.truncated) break;
    if (!page.cursor || page.cursor === cursor) throw new BackupError("r2_list_incomplete", "the bucket reported a truncated listing without a new cursor", { listed: out.length });
    cursor = page.cursor;
  }
  return out.sort(cmpStr);
}
const checksumHex = (c) => (c == null ? null : typeof c === "string" ? c.toLowerCase() : Buffer.from(c instanceof ArrayBuffer ? new Uint8Array(c) : c).toString("hex"));

const BUCKET = /^[a-z0-9][a-z0-9_-]{0,62}$/;
/**
 * The object stores as [[logical bucket name, store], ...], sorted by name.
 * r2 is either one R2-shaped store (bucket "default") or a plain object
 * mapping logical bucket names (e.g. quarantine, evidence, releases) to stores.
 */
export function bucketsOf(r2) {
  if (!r2 || typeof r2 !== "object") throw new BackupError("r2_invalid", "an R2-shaped store or a map of bucket name to store is required");
  const entries = typeof r2.list === "function" ? [["default", r2]] : Object.entries(r2);
  for (const [name, store] of entries) {
    if (!BUCKET.test(name)) throw new BackupError("identifier_invalid", `bucket name ${JSON.stringify(name)}`);
    if (!store || typeof store.list !== "function" || typeof store.get !== "function") throw new BackupError("r2_invalid", `bucket ${name} is not an R2-shaped store`);
  }
  return entries.sort((a, b) => cmpStr(a[0], b[0]));
}
const objSubject = (bucket, key) => `r2:${bucket}/${key}`;

/** Snapshot every object of one bucket: { objects: [{ bucket, key, size, sha256, metadata }], blobs: Map<sha256, bytes>, findings }. */
export async function snapshotR2(store, bucket = "default") {
  const objects = [], blobs = new Map(), findings = [];
  for (const key of await listAll(store)) {
    const o = await store.get(key);
    if (!o) { findings.push(finding("object_missing", "error", objSubject(bucket, key), { during: "snapshot" })); continue; }
    const bytes = new Uint8Array(await o.arrayBuffer());
    const digest = sha256(bytes);
    const stored = checksumHex(o.checksums && o.checksums.sha256);
    if (stored && stored !== digest) findings.push(finding("object_checksum_mismatch", "error", objSubject(bucket, key), { stored, recomputed: digest }));
    if (typeof o.size === "number" && o.size !== bytes.length) findings.push(finding("object_size_mismatch", "error", objSubject(bucket, key), { listed: o.size, read: bytes.length }));
    objects.push({ bucket, key, size: bytes.length, sha256: digest, metadata: metadataOf(o) });
    blobs.set(digest, bytes);
  }
  return { objects, blobs, findings };
}

/* ---------- manifest ---------- */

export const manifestHash = (m) => { const { manifest_sha256, ...body } = m; return sha256(canonicalJson(body)); };

/**
 * Take a backup. Returns { manifest, manifestBytes, files: Map<path, bytes>, findings }.
 * Fails (BackupError backup_incomplete) when a source finding is an error: a
 * backup of a corrupt source is not a backup.
 * @param {{ db, r2, tables, createdAt: string, source: { environment: string, d1?: string, r2?: string }, orphans?: "error"|"warn"|"ignore" }} args
 *   r2 is one store or { bucket: store, ... } (see bucketsOf).
 */
export async function createBackup({ db, r2, tables, createdAt, source, orphans = "warn" }) {
  if (typeof createdAt !== "string" || Number.isNaN(Date.parse(createdAt))) throw new BackupError("manifest_malformed", "createdAt must be an ISO-8601 string (passed in, never read from the clock)");
  if (!source || typeof source.environment !== "string" || !source.environment) throw new BackupError("manifest_malformed", "source.environment is required");
  if (!["error", "warn", "ignore"].includes(orphans)) throw new BackupError("manifest_malformed", "orphans must be error, warn or ignore");
  const specs = normaliseTables(tables);
  const files = new Map();
  const findings = [];
  const present = await userTables(db);
  const tableEntries = [];
  for (const spec of specs) {
    // Exact case: SQLite would read the rows either way, but the DDL lookup would find nothing to restore.
    if (!present.includes(spec.name)) { findings.push(finding("table_missing", "error", `d1:${spec.name}`, { during: "backup" })); continue; }
    const ex = await exportTable(db, spec);
    findings.push(...ex.findings);
    const ddl = await tableDdl(db, spec.name);
    const ddlText = ddl.map((d) => d.sql + ";\n").join("");
    const file = `d1/${spec.name}.jsonl`;
    files.set(file, ex.bytes);
    tableEntries.push({
      name: spec.name, primary_key: spec.primary_key, references: spec.references,
      file, row_count: ex.row_count, bytes: ex.bytes.length, sha256: ex.sha256,
      ddl, ddl_sha256: sha256(ddlText), sequence: await sequenceOf(db, spec.name),
    });
  }
  const uncovered = present.filter((n) => !specs.some((s) => s.name.toLowerCase() === n.toLowerCase()));
  for (const n of uncovered.sort(cmpStr)) findings.push(finding("table_not_in_spec", "warning", `d1:${n}`, { note: "present in the source but not in the table list; not backed up" }));

  const buckets = bucketsOf(r2);
  const snap = { objects: [], findings: [] };
  for (const [name, store] of buckets) {
    const one = await snapshotR2(store, name);
    snap.objects.push(...one.objects); findings.push(...one.findings);
    for (const [digest, bytes] of one.blobs) files.set(`r2/objects/${digest}`, bytes);
  }

  const body = {
    schema: MANIFEST_SCHEMA,
    created_at: createdAt,
    source: { environment: source.environment, d1: source.d1 ?? null, r2: source.r2 ?? null },
    policy: { orphans },
    d1: { tables: tableEntries },
    r2: { buckets: buckets.map(([n]) => n), object_count: snap.objects.length, bytes: snap.objects.reduce((n, o) => n + o.size, 0), objects: snap.objects },
  };
  const manifest = { ...body, manifest_sha256: sha256(canonicalJson(body)) };
  const manifestBytes = enc.encode(canonicalJson(manifest) + "\n");
  findings.push(...await foreignKeyFindings(db));
  // The tables are read one after another. A write in between would leave them from different moments, so each must still read the same.
  for (const t of tableEntries) {
    if ((await exportTable(db, t)).sha256 !== t.sha256) findings.push(finding("source_changed", "error", `d1:${t.name}`, { note: "written to during the backup; stop the Workers and take it again" }));
  }
  // References and orphans are checked on the source too, so a backup of a
  // source with dangling references reports it before anyone relies on it.
  findings.push(...await referenceFindings(db, tableEntries, snap.objects, orphans, "source"));
  const errors = findings.filter((f) => f.severity === "error");
  if (errors.length) throw new BackupError("backup_incomplete", `${errors.length} error finding(s) in the source`, findings);
  return { manifest, manifestBytes, files, findings };
}

/* ---------- report ---------- */

function finding(code, severity, subject, detail = {}) { return { code, severity, subject, ...detail }; }
function report(manifest, findings, extra = {}) {
  const sorted = [...findings].sort((a, b) => cmpStr(a.code + "\u0000" + a.subject, b.code + "\u0000" + b.subject) || cmpStr(canonicalJson(a), canonicalJson(b)));
  const errors = sorted.filter((f) => f.severity === "error").length;
  return {
    schema: REPORT_SCHEMA,
    ok: errors === 0,
    manifest_sha256: manifest && typeof manifest.manifest_sha256 === "string" ? manifest.manifest_sha256 : null,
    summary: { errors, warnings: sorted.filter((f) => f.severity === "warning").length, ...extra },
    findings: sorted,
  };
}

/* ---------- bundle (archive) verification ---------- */

function manifestFindings(manifest, { expectedManifestSha256 } = {}) {
  const out = [];
  if (!manifest || typeof manifest !== "object") return [finding("manifest_malformed", "error", "manifest", { reason: "not an object" })];
  if (manifest.schema !== MANIFEST_SCHEMA) out.push(finding("manifest_schema_unsupported", "error", "manifest", { expected: MANIFEST_SCHEMA, actual: manifest.schema ?? null }));
  let recomputed = null;
  try { recomputed = manifestHash(manifest); } catch (e) { out.push(finding("manifest_malformed", "error", "manifest", { reason: e.message })); }
  if (recomputed && manifest.manifest_sha256 !== recomputed) out.push(finding("manifest_hash_mismatch", "error", "manifest", { recorded: manifest.manifest_sha256 ?? null, recomputed }));
  if (expectedManifestSha256 && manifest.manifest_sha256 !== expectedManifestSha256) out.push(finding("manifest_pin_mismatch", "error", "manifest", { pinned: expectedManifestSha256, recorded: manifest.manifest_sha256 ?? null }));
  const tables = manifest.d1 && manifest.d1.tables, objects = manifest.r2 && manifest.r2.objects;
  if (!Array.isArray(tables) || !Array.isArray(objects)) out.push(finding("manifest_malformed", "error", "manifest", { reason: "d1.tables and r2.objects must be arrays" }));
  else {
    for (const t of tables) {
      if (!IDENT.test(String(t && t.name)) || /^sqlite_/i.test(t.name) || !Array.isArray(t.primary_key) || !t.primary_key.every((c) => IDENT.test(String(c))) || !Array.isArray(t.ddl) || !HEX64.test(String(t.sha256))) {
        out.push(finding("identifier_invalid", "error", `d1:${t && t.name}`, { reason: "table entry has an invalid name, primary key, ddl or digest" }));
      }
    }
    const buckets = manifest.r2.buckets;
    if (!Array.isArray(buckets) || !buckets.every((b) => BUCKET.test(String(b)))) out.push(finding("manifest_malformed", "error", "manifest", { reason: "r2.buckets must list valid bucket names" }));
    for (const o of objects) {
      if (typeof (o && o.key) !== "string" || !HEX64.test(String(o.sha256)) || !Number.isInteger(o.size) || !(Array.isArray(buckets) && buckets.includes(o.bucket))
        || !o.metadata || !isStringMap(o.metadata.custom) || !isStringMap(o.metadata.http)) {
        out.push(finding("manifest_malformed", "error", objSubject(o && o.bucket, o && o.key), { reason: "object entry needs a listed bucket, key, integer size, sha256 and metadata" }));
      }
    }
  }
  return out;
}

/**
 * Verify a backup bundle (manifest + files) before any restore: manifest hash
 * and schema, every table file's count and digest, every object's bytes, and
 * no file the manifest does not name.
 */
export function verifyBundle({ manifest, files }, opts = {}) {
  const findings = manifestFindings(manifest, opts);
  if (findings.some((f) => f.code === "manifest_malformed" || f.code === "identifier_invalid")) return report(manifest, findings);
  findings.push(...ddlFindings(manifest.d1.tables));
  const named = new Set();
  let rows = 0;
  for (const t of manifest.d1.tables) {
    named.add(t.file);
    const bytes = files.get(t.file);
    if (!bytes) { findings.push(finding("table_missing", "error", `d1:${t.name}`, { file: t.file })); continue; }
    const digest = sha256(bytes);
    let count = 0;
    try { count = parseJsonl(bytes).length; } catch (e) { findings.push(finding("table_malformed", "error", `d1:${t.name}`, { reason: e.message })); }
    rows += count;
    if (count !== t.row_count) findings.push(finding("table_row_count_mismatch", "error", `d1:${t.name}`, { expected: t.row_count, actual: count }));
    if (digest !== t.sha256) findings.push(finding("table_hash_mismatch", "error", `d1:${t.name}`, { expected: t.sha256, actual: digest }));
    const ddlText = t.ddl.map((d) => d.sql + ";\n").join("");
    if (sha256(ddlText) !== t.ddl_sha256) findings.push(finding("table_ddl_mismatch", "error", `d1:${t.name}`, { expected: t.ddl_sha256, actual: sha256(ddlText) }));
  }
  for (const o of manifest.r2.objects) {
    const p = `r2/objects/${o.sha256}`;
    named.add(p);
    const bytes = files.get(p);
    if (!bytes) { findings.push(finding("object_missing", "error", objSubject(o.bucket, o.key), { file: p })); continue; }
    const digest = sha256(bytes);
    if (digest !== o.sha256) findings.push(finding("object_digest_mismatch", "error", objSubject(o.bucket, o.key), { expected: o.sha256, actual: digest }));
    if (bytes.length !== o.size) findings.push(finding("object_size_mismatch", "error", objSubject(o.bucket, o.key), { expected: o.size, actual: bytes.length }));
  }
  for (const p of [...files.keys()].sort(cmpStr)) {
    if (p === "manifest.json" || named.has(p)) continue;
    if (p.startsWith("d1/")) findings.push(finding("table_unexpected", "error", `d1:${p.slice(3).replace(/\.jsonl$/, "")}`, { file: p }));
    else findings.push(finding("object_unexpected", "error", `bundle:${p}`, { file: p }));
  }
  return report(manifest, findings, { tables: manifest.d1.tables.length, rows, objects: manifest.r2.objects.length });
}

function parseJsonl(bytes) {
  const text = dec.decode(bytes);
  if (text === "") return [];
  if (!text.endsWith("\n")) throw new Error("JSONL must end with a newline (truncated?)");
  return text.slice(0, -1).split("\n").map((line, i) => {
    const o = JSON.parse(line);
    if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error(`line ${i + 1} is not an object`);
    if (canonicalJson(o) !== line) throw new Error(`line ${i + 1} is not canonical JSON`);
    return o;
  });
}

/* ---------- isolation rules ---------- */

/** Minimal JSONC reader: strips // and block comments outside strings, and trailing commas. */
export function parseJsonc(text) {
  let out = "", i = 0, inStr = false;
  while (i < text.length) {
    const c = text[i], n = text[i + 1];
    if (inStr) { out += c; if (c === "\\") { out += n; i += 2; continue; } if (c === '"') inStr = false; i++; continue; }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { i = text.indexOf("*/", i + 2); if (i < 0) break; i += 2; continue; }
    out += c; i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/**
 * Production identifiers from the root wrangler.jsonc (its top level is the
 * production deployment), read at call time:
 *   kind "id"     D1 database ids, KV namespace ids (matched as substrings)
 *   kind "name"   D1 database names, R2 bucket names, queue names (matched as a token run)
 *   kind "worker" the worker name (matched exactly)
 */
export function productionIdentifiers(wranglerPath = WRANGLER_PATH) {
  const w = parseJsonc(readFileSync(wranglerPath, "utf8"));
  const out = [];
  const add = (value, kind, source) => { if (typeof value === "string" && value.trim()) out.push({ value: value.trim().toLowerCase(), kind, source }); };
  add(w.name, "worker", "name");
  for (const d of w.d1_databases || []) { add(d.database_id, "id", `d1_databases.${d.binding}.database_id`); add(d.preview_database_id, "id", `d1_databases.${d.binding}.preview_database_id`); add(d.database_name, "name", `d1_databases.${d.binding}.database_name`); }
  for (const k of w.kv_namespaces || []) { add(k.id, "id", `kv_namespaces.${k.binding}.id`); add(k.preview_id, "id", `kv_namespaces.${k.binding}.preview_id`); }
  for (const b of w.r2_buckets || []) { add(b.bucket_name, "name", `r2_buckets.${b.binding}.bucket_name`); add(b.preview_bucket_name, "name", `r2_buckets.${b.binding}.preview_bucket_name`); }
  for (const qp of (w.queues && w.queues.producers) || []) add(qp.queue, "name", `queues.producers.${qp.binding}`);
  return out;
}

const tokens = (s) => String(s).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/**
 * The isolation rule (docs/intel/backup-restore.md section 3). A target is
 * { environment, d1: { name, id? }, r2: { name, buckets?: { logical: physical name } } }. It is refused when:
 *   1. any of its names or ids equals a production identifier from the root
 *      wrangler.jsonc, contains a production D1/KV id (dashes ignored), or
 *      contains a production D1/R2/queue name as a run of tokens;
 *   2. any of its names carries a production token (prod, production, live);
 *   3. any of its names lacks an isolation marker token (intel, rehearsal, local);
 *   4. any of its names or ids equals one of the live intelligence system;
 *   5. it is not described at all.
 */
export function checkIsolatedTarget(target, { wranglerPath = WRANGLER_PATH } = {}) {
  const findings = [];
  if (!target || typeof target.environment !== "string" || !target.d1 || !target.d1.name || !target.r2 || !target.r2.name) {
    return [finding("target_unidentified", "error", "target", { reason: "environment, d1.name and r2.name are required" })];
  }
  const prod = productionIdentifiers(wranglerPath);
  const values = [["environment", target.environment], ["d1.name", target.d1.name], ["d1.id", target.d1.id], ["r2.name", target.r2.name],
    ...Object.entries(target.r2.buckets || {}).map(([k, v]) => [`r2.buckets.${k}`, v])].filter(([, v]) => v != null);
  for (const [field, v] of values) {
    const lv = String(v).toLowerCase(), lt = tokens(lv).join(" ");
    for (const p of prod) {
      const hit = lv === p.value
        || (p.kind === "id" && lv.replace(/-/g, "").includes(p.value.replace(/-/g, "")))
        || (p.kind === "name" && (" " + lt + " ").includes(" " + tokens(p.value).join(" ") + " "));
      if (hit) findings.push(finding("target_production_refused", "error", `target.${field}`, { value: v, matches: p.source }));
    }
  }
  const live = INTEL_WRANGLER_PATHS.flatMap((p) => productionIdentifiers(p));
  const bare = (v) => String(v).toLowerCase().replace(/[^a-z0-9]/g, "");
  for (const [field, v] of values) for (const p of live) {
    if (bare(v) === bare(p.value)) findings.push(finding("target_production_refused", "error", `target.${field}`, { value: v, matches: `intel ${p.source}` }));
  }
  for (const [field, v] of values.filter(([f]) => f !== "d1.id")) {
    const t = tokens(v);
    const bad = t.filter((x) => PRODUCTION_TOKENS.includes(x));
    if (bad.length) findings.push(finding("target_production_refused", "error", `target.${field}`, { value: v, production_tokens: bad }));
    if (!t.some((x) => ISOLATION_MARKERS.includes(x))) findings.push(finding("target_production_refused", "error", `target.${field}`, { value: v, reason: `no isolation marker (${ISOLATION_MARKERS.join(", ")})` }));
  }
  return findings;
}

async function emptinessFindings(db, r2) {
  const out = [];
  const tables = await userTables(db);
  if (tables.length) out.push(finding("target_not_empty", "error", "target.d1", { tables }));
  for (const [name, store] of bucketsOf(r2)) {
    const page = await store.list({ limit: 1 });
    if (page.objects.length) out.push(finding("target_not_empty", "error", `target.r2.${name}`, { first_key: page.objects[0].key }));
  }
  return out;
}

/* ---------- restore ---------- */

/**
 * The bundle's SQL is run as it is written, so each statement must be one that
 * an intel migration may hold, alone, and create the object it is filed under.
 */
function ddlFindings(tables) {
  const out = [];
  for (const t of tables) for (const d of t.ddl) {
    const sql = String(d && d.sql), head = /^\s*CREATE\s+(TABLE|(?:UNIQUE\s+)?INDEX|TRIGGER)\s/i.exec(sql);
    let alone = false;
    try { alone = splitStatements(tokenizeSql(sql)).length === 1; } catch { /* unreadable: refused */ }
    const type = head && head[1].toLowerCase().split(/\s+/).at(-1);
    const names = head && new RegExp(type === "table" ? `^\\s*CREATE\\s+TABLE\\s+["'\`]?${t.name}["'\`]?\\s*\\(` : `\\sON\\s+["'\`]?${t.name}["'\`]?[\\s(]`, "i").test(sql);
    const checked = checkMigrations([{ name: "0001_ddl.sql", sql }]);
    if (!alone || type !== d.type || !names || !checked.ok) out.push(finding("ddl_not_allowed", "error", `d1:${t.name}`, { type: d?.type ?? null, name: d?.name ?? null, rules: checked.errors.map((e) => e.rule) }));
  }
  return out;
}

/**
 * Restore a verified bundle into an isolated, empty target, then verify it.
 * Returns the verification report; refusals come back as a report with ok:
 * false and nothing written. db must be a node:sqlite DatabaseSync (or
 * offer exec() and prepare().run()).
 */
export async function restoreBackup({ manifest, files }, { db, r2, target, wranglerPath, expectedManifestSha256 } = {}) {
  const refusals = checkIsolatedTarget(target, { wranglerPath });
  if (refusals.length) return report(manifest, refusals, { restored: false });
  const empty = await emptinessFindings(db, r2);
  if (empty.length) return report(manifest, empty, { restored: false });
  const pre = verifyBundle({ manifest, files }, { expectedManifestSha256 });
  if (!pre.ok) return { ...pre, summary: { ...pre.summary, restored: false } };
  const stores = new Map(bucketsOf(r2));
  const noStore = manifest.r2.buckets.filter((b) => !stores.has(b));
  if (noStore.length) return report(manifest, noStore.map((b) => finding("bucket_missing", "error", `target.r2.${b}`, { phase: "restore" })), { restored: false });

  const tables = manifest.d1.tables;
  let subject = "target.d1", objects_written = 0;
  db.exec("PRAGMA foreign_keys = OFF");
  db.exec("BEGIN");
  try {
    for (const t of tables) for (const d of t.ddl) if (d.type === "table") db.exec(d.sql);
    for (const t of tables) {
      for (const row of parseJsonl(files.get(t.file))) {
        const cols = Object.keys(row);
        if (!cols.every((c) => IDENT.test(c))) throw new BackupError("identifier_invalid", `column name in ${t.name}`);
        db.prepare(`INSERT INTO ${q(t.name)} (${cols.map(q).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...cols.map((c) => decodeValue(row[c])));
      }
    }
    for (const t of tables) {
      if (t.sequence == null) continue;
      db.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run(t.name);
      db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)").run(t.name, decodeValue(t.sequence));
    }
    for (const t of tables) for (const d of t.ddl) if (d.type !== "table") db.exec(d.sql);
    // The objects go in before the commit, so a bucket that fails leaves no database that looks restored.
    subject = "target.r2";
    for (const o of manifest.r2.objects) {
      await stores.get(o.bucket).put(o.key, files.get(`r2/objects/${o.sha256}`), {
        sha256: o.sha256, customMetadata: { ...o.metadata.custom }, httpMetadata: httpMetadataFrom(o.metadata.http),
      });
      objects_written++;
    }
    subject = "target.d1";
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    return report(manifest, [finding("restore_failed", "error", subject, { reason: e.message, objects_written, ...(objects_written ? { next: "the target buckets are no longer empty: use a new target" } : {}) })], { restored: false });
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
  const rep = await verifyRestore(manifest, { db, r2, expectedManifestSha256 });
  const { errors, warnings, ...counted } = rep.summary;
  const unpinned = expectedManifestSha256 ? [] : [finding("manifest_not_pinned", "warning", "manifest", { reason: "no out-of-band manifest_sha256 was given, so the bundle was checked only against itself" })];
  return report(manifest, [...rep.findings, ...unpinned], { ...counted, restored: true });
}

/* ---------- post-restore verification ---------- */

async function foreignKeyFindings(db) {
  try {
    return (await selectAll(db, "PRAGMA foreign_key_check")).map((v) => finding("fk_violation", "error", `d1:${v.table}`, { rowid: v.rowid == null ? null : String(v.rowid), parent: v.parent }));
  } catch (e) { return [finding("fk_check_unavailable", "warning", "d1", { reason: e.message })]; }
}

async function referenceFindings(db, tables, objects, orphans, phase) {
  const out = [];
  const referenced = new Set();
  const mark = (o) => referenced.add(o.bucket + "\u0000" + o.key);
  let checked = 0;
  for (const t of tables) {
    for (const ref of t.references || []) {
      const subject = `d1:${t.name}.${ref.column}`;
      const extra = ["bucket_column", "digest_column", "size_column"].filter((k) => ref[k]).map((k) => `, ${q(ref[k])} AS ${k}`).join("")
        + (ref.removed_in ? `, EXISTS (SELECT 1 FROM ${q(ref.removed_in)} WHERE ${q(ref.removed_in)}."digest" = ${q(t.name)}."digest") AS removed` : "");
      let rows;
      try { rows = await selectAll(db, `SELECT ${q(ref.column)} AS v${extra} FROM ${q(t.name)} WHERE ${q(ref.column)} IS NOT NULL`); }
      catch (e) { out.push(finding("reference_column_unknown", "error", subject, { reason: e.message, phase })); continue; }
      for (const r of rows) {
        checked++;
        const v = String(r.v);
        const bucket = ref.bucket_column ? (r.bucket_column == null ? null : String(r.bucket_column)) : undefined;
        const inBucket = (o) => bucket === undefined || o.bucket === bucket;
        const where = { value: v, kind: ref.kind, ...(bucket !== undefined ? { bucket } : {}), phase };
        if (ref.kind === "r2_key") {
          const hits = objects.filter((o) => o.key === v && inBucket(o));
          if (!hits.length) { if (!r.removed) out.push(finding("reference_unresolved", "error", subject, where)); continue; }
          hits.forEach(mark);
          if (ref.digest_column) {
            const want = String(r.digest_column ?? "").toLowerCase().replace(/^sha256[:/]/, "");
            for (const o of hits) if (o.sha256 !== want) out.push(finding("reference_digest_mismatch", "error", subject, { ...where, expected: want, actual: o.sha256 }));
          }
          if (ref.size_column) {
            for (const o of hits) if (r.size_column == null || Number(r.size_column) !== o.size) out.push(finding("reference_size_mismatch", "error", subject, { ...where, expected: r.size_column == null ? null : Number(r.size_column), actual: o.size }));
          }
        } else {
          const d = v.toLowerCase().replace(/^sha256[:/]/, "");
          const hits = HEX64.test(d) ? objects.filter((o) => o.sha256 === d && inBucket(o)) : [];
          if (!hits.length && !r.removed) out.push(finding("reference_unresolved", "error", subject, where));
          hits.forEach(mark);
        }
      }
    }
  }
  if (orphans !== "ignore") {
    for (const o of objects) if (!referenced.has(o.bucket + "\u0000" + o.key)) out.push(finding("object_orphan", orphans === "error" ? "error" : "warning", objSubject(o.bucket, o.key), { phase }));
  }
  out.push({ code: "references_checked", severity: "info", subject: "references", count: checked, phase });
  return out;
}

/**
 * Re-derive everything from the restored target and compare it to the
 * manifest. Read-only: running it twice gives the same report.
 */
export async function verifyRestore(manifest, { db, r2, expectedManifestSha256 } = {}) {
  const findings = manifestFindings(manifest, { expectedManifestSha256 });
  if (findings.some((f) => f.code === "manifest_malformed" || f.code === "identifier_invalid")) return report(manifest, findings);
  const tables = manifest.d1.tables;
  const present = await userTables(db);
  const declared = new Set(tables.map((t) => t.name.toLowerCase()));
  for (const n of present) if (!declared.has(n.toLowerCase())) findings.push(finding("table_unexpected", "error", `d1:${n}`, { phase: "restored" }));
  let rows = 0;
  for (const t of tables) {
    if (!present.some((n) => n.toLowerCase() === t.name.toLowerCase())) { findings.push(finding("table_missing", "error", `d1:${t.name}`, { phase: "restored" })); continue; }
    const ex = await exportTable(db, { name: t.name, primary_key: t.primary_key });
    rows += ex.row_count;
    findings.push(...ex.findings);
    if (ex.row_count !== t.row_count) findings.push(finding("table_row_count_mismatch", "error", `d1:${t.name}`, { expected: t.row_count, actual: ex.row_count }));
    if (ex.sha256 !== t.sha256) findings.push(finding("table_hash_mismatch", "error", `d1:${t.name}`, { expected: t.sha256, actual: ex.sha256 }));
    const ddl = await tableDdl(db, t.name);
    const ddlSha = sha256(ddl.map((d) => d.sql + ";\n").join(""));
    if (ddlSha !== t.ddl_sha256) findings.push(finding("table_ddl_mismatch", "error", `d1:${t.name}`, { expected: t.ddl_sha256, actual: ddlSha }));
    const seq = await sequenceOf(db, t.name);
    if (canonicalJson(seq ?? null) !== canonicalJson(t.sequence ?? null)) findings.push(finding("table_sequence_mismatch", "error", `d1:${t.name}`, { expected: t.sequence ?? null, actual: seq ?? null }));
  }
  findings.push(...await foreignKeyFindings(db));

  const stores = bucketsOf(r2);
  const want = new Map(manifest.r2.objects.map((o) => [o.bucket + "\u0000" + o.key, o]));
  const seen = [];
  let objectCount = 0;
  for (const b of manifest.r2.buckets) if (!stores.some(([n]) => n === b)) findings.push(finding("bucket_missing", "error", `r2:${b}`, { phase: "restored" }));
  const have = new Set();
  for (const [bucket, store] of stores) {
    for (const key of await listAll(store)) {
      objectCount++;
      have.add(bucket + "\u0000" + key);
      const w = want.get(bucket + "\u0000" + key);
      if (!w) { findings.push(finding("object_unexpected", "error", objSubject(bucket, key), { phase: "restored" })); continue; }
      const o = await store.get(key);
      if (!o) { findings.push(finding("object_missing", "error", objSubject(bucket, key), { phase: "restored" })); continue; }
      const bytes = new Uint8Array(await o.arrayBuffer());
      const digest = sha256(bytes);
      if (digest !== w.sha256) findings.push(finding("object_digest_mismatch", "error", objSubject(bucket, key), { expected: w.sha256, actual: digest }));
      if (bytes.length !== w.size) findings.push(finding("object_size_mismatch", "error", objSubject(bucket, key), { expected: w.size, actual: bytes.length }));
      if (canonicalJson(metadataOf(o)) !== canonicalJson(w.metadata)) findings.push(finding("object_metadata_mismatch", "error", objSubject(bucket, key), { phase: "restored" }));
      seen.push({ bucket, key, sha256: digest, size: bytes.length });
    }
  }
  for (const o of manifest.r2.objects) if (!have.has(o.bucket + "\u0000" + o.key) && stores.some(([n]) => n === o.bucket)) findings.push(finding("object_missing", "error", objSubject(o.bucket, o.key), { phase: "restored" }));
  const live = seen.filter((o) => want.has(o.bucket + "\u0000" + o.key));
  findings.push(...await referenceFindings(db, tables.filter((t) => present.some((n) => n.toLowerCase() === t.name.toLowerCase())), live, (manifest.policy && manifest.policy.orphans) || "warn", "restored"));
  return report(manifest, findings, { tables: tables.length, rows, objects: objectCount });
}

/* ---------- bundle <-> files ---------- */

/** All bundle files as path -> bytes, including manifest.json (for writing to an offline directory). */
export function bundleFiles({ manifestBytes, files }) {
  return new Map([["manifest.json", manifestBytes], ...[...files.entries()].sort((a, b) => cmpStr(a[0], b[0]))]);
}
/** Inverse of bundleFiles: parse manifest.json and keep the other files. */
export function readBundle(fileMap) {
  const raw = fileMap.get("manifest.json");
  if (!raw) throw new BackupError("manifest_malformed", "manifest.json is missing from the bundle");
  const manifest = JSON.parse(dec.decode(toBytes(raw)));
  const files = new Map([...fileMap.entries()].filter(([p]) => p !== "manifest.json").map(([p, b]) => [p, toBytes(b)]));
  return { manifest, files };
}
