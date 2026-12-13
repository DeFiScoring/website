// Minimal R2 bucket shim (#196, #199): head/get/put/delete over bytes.
// Like real R2, put() overwrites; tests count puts per key to prove the
// evidence store never does. Hooks: failPuts(n), failDeletes(n), tamper(key, fn).
export function createFakeR2() {
  const objects = new Map();
  const putCount = new Map();
  let failing = 0;
  let failingDeletes = 0;
  return {
    async head(key) {
      const o = objects.get(key);
      return o ? { key, size: o.bytes.byteLength, customMetadata: { ...o.meta } } : null;
    },
    async get(key) {
      const o = objects.get(key);
      if (!o) return null;
      const copy = o.bytes.slice();
      return { key, size: copy.byteLength, async arrayBuffer() { return copy.buffer; }, async text() { return new TextDecoder().decode(copy); } };
    },
    async put(key, value, opts = {}) {
      if (failing > 0) { failing--; throw new Error("injected R2 write failure"); }
      const bytes = value instanceof Uint8Array ? value.slice() : new TextEncoder().encode(String(value));
      objects.set(key, { bytes, meta: opts.customMetadata || {} });
      putCount.set(key, (putCount.get(key) || 0) + 1);
      return { key, size: bytes.byteLength };
    },
    async delete(key) {
      if (failingDeletes > 0) { failingDeletes--; throw new Error("injected R2 delete failure"); }
      objects.delete(key);
    },
    // test hooks
    failPuts(n = 1) { failing = n; },
    failDeletes(n = 1) { failingDeletes = n; },
    tamper(key, fn) { const o = objects.get(key); if (o) o.bytes = fn(o.bytes.slice()); },
    keys() { return [...objects.keys()].sort(); },
    putCount,
    rawText(key) { const o = objects.get(key); return o ? new TextDecoder().decode(o.bytes) : null; },
  };
}
