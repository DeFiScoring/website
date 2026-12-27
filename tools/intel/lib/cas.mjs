// tools/intel/lib/cas.mjs: content-addressed artifact storage over R2
// (INT-020, #1088). Interface id `intel.cas-store`.
//
// Uses only Web APIs (crypto.subtle, TextEncoder), so it runs unchanged in a
// Worker and in node. `bucket` is anything R2-shaped: a Worker R2 binding,
// Miniflare's R2 bucket, or tools/intel/lib/r2-memory.mjs in tests.
//
// Invariants:
//   - Every object key is `sha256/<64 lowercase hex>`, derived from the bytes.
//     Callers never choose a key, so a caller cannot write bytes under
//     another digest.
//   - put() sends R2 the sha256 so R2 rejects a corrupted upload. It writes
//     with onlyIf { etagDoesNotMatch: "*" }, so an existing object is never
//     overwritten, even in a race. It then reads the object back and hashes
//     it again.
//   - Identical bytes deduplicate: a second put() writes nothing and returns
//     "deduplicated" after re-verifying the stored copy.
//   - get() re-hashes before returning. Corrupted bytes are never served.
//   - There is no delete and no overwrite. Admitted evidence therefore cannot
//     be replaced. reconcile() only reports, it never repairs or removes.
//   - The module has no public-URL or signed-URL method. The buckets are
//     private (docs/intel/r2-cas.md).

export const DIGEST_RE = /^[0-9a-f]{64}$/;
export const KEY_PREFIX = "sha256/";
export const BUCKETS = Object.freeze(["quarantine", "evidence", "releases"]);
export const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

export class CasError extends Error {
  constructor(code, message, detail) { super(`${code}: ${message}`); this.name = "CasError"; this.code = code; this.detail = detail; }
}

export function isDigest(d) { return typeof d === "string" && DIGEST_RE.test(d); }

export function keyFor(digest) {
  if (!isDigest(digest)) throw new CasError("invalid-digest", "a digest is 64 lowercase hex characters", { digest: String(digest).slice(0, 80) });
  return KEY_PREFIX + digest;
}

/** The digest named by a key, or null when the key is not a CAS key. */
export function parseKey(key) {
  if (typeof key !== "string" || !key.startsWith(KEY_PREFIX)) return null;
  const d = key.slice(KEY_PREFIX.length);
  return isDigest(d) ? d : null;
}

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input === "string") return new TextEncoder().encode(input);
  throw new CasError("invalid-bytes", "expected Uint8Array, ArrayBuffer, a typed array or a string");
}

export async function sha256Hex(input) {
  const buf = await crypto.subtle.digest("SHA-256", toBytes(input));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

function checkMediaType(mt) {
  if (typeof mt !== "string" || mt.length < 1 || mt.length > 128 || /[\r\n]/.test(mt)) {
    throw new CasError("invalid-media-type", "media type is 1-128 characters on one line");
  }
}

/**
 * @param {object} o
 * @param {object} o.bucket       R2-shaped bucket (head/get/put/list)
 * @param {string} o.bucketName   one of BUCKETS (as recorded in ei_artifacts.bucket)
 * @param {number} [o.maxBytes]
 */
export function createCas({ bucket, bucketName, maxBytes = DEFAULT_MAX_BYTES } = {}) {
  if (!bucket || typeof bucket.put !== "function" || typeof bucket.get !== "function" || typeof bucket.head !== "function") {
    throw new CasError("invalid-bucket", "an R2-shaped bucket is required");
  }
  if (!BUCKETS.includes(bucketName)) throw new CasError("invalid-bucket", `bucketName must be one of ${BUCKETS.join(", ")}`);

  // Read an object and prove its bytes hash to its key. Returns null if absent.
  async function readVerified(digest) {
    const key = keyFor(digest);
    const obj = await bucket.get(key);
    if (!obj) return null;
    const bytes = new Uint8Array(await obj.arrayBuffer());
    const actual = await sha256Hex(bytes);
    if (actual !== digest) {
      throw new CasError("corrupt-object", "stored bytes do not hash to their key; not served", { key, actual, size: bytes.byteLength });
    }
    const stored = obj.checksums?.sha256;
    const storedHex = stored == null ? null : typeof stored === "string" ? stored : Array.from(new Uint8Array(stored), (b) => b.toString(16).padStart(2, "0")).join("");
    if (storedHex && storedHex !== digest) {
      throw new CasError("checksum-mismatch", "R2's recorded sha256 differs from the key", { key, stored: storedHex });
    }
    if (typeof obj.size === "number" && obj.size !== bytes.byteLength) {
      throw new CasError("size-mismatch", "object size differs from the bytes read", { key, size: obj.size, read: bytes.byteLength });
    }
    return { digest, key, bytes, size: bytes.byteLength, mediaType: obj.httpMetadata?.contentType ?? null };
  }

  return {
    bucketName,

    /** Store bytes. Returns { status: "stored" | "deduplicated", digest, key, size }. */
    async put(input, { mediaType = "application/octet-stream" } = {}) {
      const bytes = toBytes(input);
      if (bytes.byteLength > maxBytes) throw new CasError("too-large", `artifact exceeds ${maxBytes} bytes`, { size: bytes.byteLength });
      checkMediaType(mediaType);
      const digest = await sha256Hex(bytes);
      const key = keyFor(digest);
      const existing = await bucket.head(key);
      let status = "deduplicated";
      if (!existing) {
        const written = await bucket.put(key, bytes, {
          sha256: digest,                       // R2 rejects an upload that does not match
          onlyIf: { etagDoesNotMatch: "*" },    // never overwrite, even when racing another writer
          httpMetadata: { contentType: mediaType },
          customMetadata: { digest },
        });
        status = written ? "stored" : "deduplicated"; // null: another writer stored it first
      }
      // Read back whatever is now under the key. For a dedup this proves the
      // existing copy is intact; if it is not, we refuse rather than overwrite.
      const back = await readVerified(digest).catch((e) => {
        if (!(e instanceof CasError)) throw e;
        if (status === "stored") throw new CasError("readback-mismatch", "the object read back does not match what was written", e.detail);
        throw new CasError("existing-corrupt", "an existing object under this digest is corrupt; it is reported, not overwritten", e.detail);
      });
      if (!back) throw new CasError("readback-missing", "the object was not found after writing", { key });
      return { status, digest, key, size: bytes.byteLength };
    },

    /** Verified bytes, or null when absent. Throws CasError on corruption. */
    async get(digest) { return readVerified(digest); },

    async has(digest) { return !!(await bucket.head(keyFor(digest))); },

    /** { ok: true } or { ok: false, code } without throwing. */
    async verify(digest) {
      try { const r = await readVerified(digest); return r ? { ok: true, size: r.size } : { ok: false, code: "missing" }; }
      catch (e) { if (e instanceof CasError) return { ok: false, code: e.code, detail: e.detail }; throw e; }
    },
  };
}

/**
 * Record an artifact row (ei_artifacts, #1087) after its bytes are stored.
 * Idempotent: an identical row is a no-op; a row that disagrees on size or
 * media type is a conflict, never an update (the table is immutable).
 */
export async function recordArtifact(db, { bucketName, digest, size, mediaType, schemaId = null, storedAt }) {
  const key = keyFor(digest);
  const r = await db.prepare(`INSERT INTO ei_artifacts (digest, bucket, object_key, size_bytes, media_type, schema_id, stored_at)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (bucket, digest) DO NOTHING`)
    .bind(digest, bucketName, key, size, mediaType, schemaId, storedAt).run();
  if (r.meta.changes === 1) return { status: "recorded" };
  const row = await db.prepare("SELECT size_bytes, media_type, schema_id FROM ei_artifacts WHERE bucket = ? AND digest = ?").bind(bucketName, digest).first();
  if (!row || row.size_bytes !== size || row.media_type !== mediaType || (row.schema_id ?? null) !== (schemaId ?? null)) {
    throw new CasError("metadata-conflict", "an ei_artifacts row for this digest disagrees; rows are immutable", { row, size, mediaType, schemaId });
  }
  return { status: "existing" };
}

/** Bytes to R2 first, then the D1 row, so D1 never names an object R2 lacks. */
export async function storeArtifact({ cas, db, bytes, mediaType, schemaId = null, now = () => Date.now() }) {
  const put = await cas.put(bytes, { mediaType });
  const rec = await recordArtifact(db, { bucketName: cas.bucketName, digest: put.digest, size: put.size, mediaType, schemaId, storedAt: now() });
  return { ...put, row: rec.status };
}

async function listAll(bucket, pageSize) {
  const out = [];
  let cursor;
  for (;;) {
    const page = await bucket.list({ limit: pageSize, cursor, include: ["httpMetadata"] });
    out.push(...page.objects);
    if (!page.truncated) break;
    // A partial listing would report every unlisted object as missing.
    if (!page.cursor || page.cursor === cursor) throw new CasError("list-incomplete", "R2 reported a truncated listing without a new cursor", { listed: out.length });
    cursor = page.cursor;
  }
  return out;
}

async function protectedDigests(db, bucketName) {
  if (bucketName === "evidence") {
    const { results } = await db.prepare("SELECT artifact_digest AS d FROM ei_evidence WHERE state = 'admitted'").all();
    return new Set(results.map((r) => r.d));
  }
  if (bucketName === "releases") {
    const { results } = await db.prepare("SELECT manifest_digest AS d FROM ei_releases").all();
    return new Set(results.map((r) => r.d));
  }
  return new Set();
}

/**
 * Report-only reconciliation of one bucket against ei_artifacts. Writes
 * nothing to R2 or D1. Findings are sorted, so two runs over the same state
 * produce the same report.
 *
 * Codes: orphan-object (in R2, no row), missing-object (row, no object),
 * invalid-key (not sha256/<hex>), size-mismatch, content-mismatch (bytes do
 * not hash to the key), checksum-mismatch (R2's recorded sha256 differs).
 * Severity is "critical" for admitted evidence or release manifests, else "warning".
 */
export async function reconcile({ bucket, bucketName, db, verifyContent = true, pageSize = 1000, now = () => Date.now() }) {
  if (!BUCKETS.includes(bucketName)) throw new CasError("invalid-bucket", "unknown bucketName");
  const cas = createCas({ bucket, bucketName, maxBytes: Number.MAX_SAFE_INTEGER });
  const objects = await listAll(bucket, pageSize);
  const rows = new Map();
  let after = "";
  for (;;) { // keyset pagination: no unbounded result set
    const { results } = await db.prepare("SELECT digest, size_bytes FROM ei_artifacts WHERE bucket = ? AND digest > ? ORDER BY digest LIMIT 500")
      .bind(bucketName, after).all();
    for (const r of results) rows.set(r.digest, r.size_bytes);
    if (results.length < 500) break;
    after = results[results.length - 1].digest;
  }
  const guarded = await protectedDigests(db, bucketName);
  const findings = [];
  const sev = (d) => (d && guarded.has(d) ? "critical" : "warning");
  const seen = new Set();
  for (const o of objects) {
    const d = parseKey(o.key);
    if (!d) { findings.push({ code: "invalid-key", key: o.key, severity: "warning" }); continue; }
    seen.add(d);
    if (!rows.has(d)) findings.push({ code: "orphan-object", key: o.key, digest: d, severity: "warning", size: o.size });
    else if (rows.get(d) !== o.size) findings.push({ code: "size-mismatch", key: o.key, digest: d, severity: sev(d), recorded: rows.get(d), stored: o.size });
    if (verifyContent) {
      const v = await cas.verify(d);
      if (!v.ok && v.code !== "missing") {
        findings.push({ code: v.code === "corrupt-object" ? "content-mismatch" : v.code, key: o.key, digest: d, severity: sev(d) });
      }
    }
  }
  // The listing came first, so an artifact stored since then is asked for by name before it is called missing.
  for (const d of rows.keys()) if (!seen.has(d) && !(await bucket.head(KEY_PREFIX + d))) findings.push({ code: "missing-object", key: KEY_PREFIX + d, digest: d, severity: sev(d) });
  findings.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const counts = { objects: objects.length, rows: rows.size };
  for (const f of findings) counts[f.code] = (counts[f.code] || 0) + 1;
  return {
    schema: "intel.cas-reconciliation",
    version: 1,
    bucket: bucketName,
    generated_at: now(),
    content_verified: verifyContent,
    ok: findings.length === 0,
    critical: findings.filter((f) => f.severity === "critical").length,
    counts,
    findings,
  };
}
