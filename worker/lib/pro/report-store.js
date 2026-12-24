// worker/lib/pro/report-store.js
// ----------------------------------------------------------------------------
// The private R2 bucket as the report code uses it (#780, #781).
//
//   reportStore(bucket) → { put(key, bytes, { sha256 }), head(key) → { sha256 } | null,
//                           get(key) → { bytes } | null, delete(key) } | null
//
// R2 returns a body stream and a checksum buffer, not `bytes` and a hex string.
// `put` passes the SHA-256 so that R2 refuses bytes that do not match it, and
// `head` reports the checksum R2 recorded, never one the caller claimed.
// ----------------------------------------------------------------------------

const hex = (buffer) => Array.from(new Uint8Array(buffer), (x) => x.toString(16).padStart(2, "0")).join("");

export function reportStore(bucket) {
  if (!bucket || typeof bucket.get !== "function") return null;
  return {
    put: (key, bytes, { sha256 }) => bucket.put(key, bytes, { sha256 }),
    async head(key) {
      const o = await bucket.head(key);
      if (!o) return null;
      return { sha256: o.sha256 ?? (o.checksums?.sha256 ? hex(o.checksums.sha256) : null) };
    },
    async get(key) {
      const o = await bucket.get(key);
      if (!o) return null;
      // On an R2 object `bytes` is a method; the in-memory buckets of the tests hold the bytes there.
      return { bytes: o.bytes instanceof Uint8Array ? o.bytes : new Uint8Array(await o.arrayBuffer()) };
    },
    delete: (key) => bucket.delete(key),
  };
}
