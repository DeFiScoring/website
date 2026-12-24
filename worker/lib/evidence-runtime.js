// Runtime adapters for the evidence store (#196).
//
// worker/lib/evidence-store.js (#369) is written against two injected
// interfaces, { bucket, manifest }, and tested with in-memory fakes. This
// module supplies the production implementations:
//
//   createD1EvidenceManifest(db)  get / insertIfAbsent / tombstone over the
//                                 evidence_objects table (migration 0032)
//   createR2EvidenceBucket(r2)    head / get / put / delete over an R2 binding,
//                                 with put made create-only
//
// The store checks head() before put(); between the two another invocation
// can write the same key. Content addressing makes that write identical, but
// "identical" is still an overwrite, and R2 would reset the object's upload
// time and metadata. The adapter closes the race: put() sends the
// conditional header If-None-Match: * (onlyIf accepts a Headers object), R2
// refuses the write when the key exists (put() returns null), and the
// adapter reports created: false. The store then hashes the bytes that are
// there before it records them (#755): a key is a name, not a proof.
// The header form is the one Cloudflare documents as create-only
// (r2/api/s3/conditional-operations); the Workers API reference does not
// document "*" as a value of R2Conditional.etagDoesNotMatch. workerd treats
// both the same (test/workerd-evidence.mjs).
//
// No binding is added by this module. Until the R2 bucket exists (#80, owner
// step), evidenceStoreFromEnv() returns null and callers publish observations
// as unavailable through publishWithEvidence's failure rule.

const MANIFEST_COLUMNS = [
  "ref", "key", "cls", "size", "state", "request_identity", "response_status",
  "evidence_type", "sub_kind", "source_id", "licence_id", "licence_class",
  "observed_at", "ingested_at", "tombstone_rule", "tombstone_reason",
];

export function createD1EvidenceManifest(db) {
  if (!db || typeof db.prepare !== "function") throw new TypeError("createD1EvidenceManifest: D1 binding required");
  const placeholders = MANIFEST_COLUMNS.map(() => "?").join(", ");
  return {
    async get(ref) {
      return (await db.prepare("SELECT * FROM evidence_objects WHERE ref = ?").bind(ref).first()) || null;
    },
    // INSERT ... ON CONFLICT(ref) DO NOTHING: true when this call created the row.
    async insertIfAbsent(row) {
      const values = MANIFEST_COLUMNS.map((c) => (row[c] === undefined ? null : row[c]));
      const r = await db.prepare(
        `INSERT INTO evidence_objects (${MANIFEST_COLUMNS.join(", ")}) VALUES (${placeholders}) ON CONFLICT(ref) DO NOTHING`
      ).bind(...values).run();
      return Number(r?.meta?.changes || 0) === 1;
    },
    // The one permitted state change. The WHERE clause makes it a no-op on an
    // already-expired row; migration 0032's trigger refuses anything else.
    async tombstone(ref, { rule, reason, at }) {
      const r = await db.prepare(
        "UPDATE evidence_objects SET state = 'expired', tombstone_rule = ?, tombstone_reason = ?, expired_at = ? WHERE ref = ? AND state = 'stored'"
      ).bind(rule, reason, at, ref).run();
      if (Number(r?.meta?.changes || 0) !== 1) throw new Error("tombstone: no stored row for " + ref);
    },
  };
}

export function createR2EvidenceBucket(r2) {
  if (!r2 || typeof r2.put !== "function") throw new TypeError("createR2EvidenceBucket: R2 binding required");
  return {
    head: (key) => r2.head(key),
    get: (key) => r2.get(key),
    async put(key, bytes, meta = {}) {
      const res = await r2.put(key, bytes, {
        onlyIf: new Headers({ "If-None-Match": "*" }),
        customMetadata: meta,
        httpMetadata: { contentType: "application/octet-stream" },
      });
      // R2 returns null when the precondition fails: the key already exists.
      return res ? { key, created: true } : { key, created: false };
    },
    delete: (key) => r2.delete(key),
  };
}

// The binding name is fixed here so a later wrangler change has one place to
// match. Both bindings must exist; a half-configured store is no store.
export const EVIDENCE_BUCKET_BINDING = "EVIDENCE_BUCKET";

export function evidenceStoreFromEnv(env) {
  const r2 = env?.[EVIDENCE_BUCKET_BINDING];
  const db = env?.HEALTH_DB;
  if (!r2 || !db) return null;
  return { bucket: createR2EvidenceBucket(r2), manifest: createD1EvidenceManifest(db) };
}
