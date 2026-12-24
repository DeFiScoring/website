// tools/intel/lib/r2-memory.mjs: an in-memory, R2-shaped bucket for offline
// tests (INT-020, #1088). It covers the subset cas.mjs uses: head, get, put
// with `sha256` and `onlyIf: { etagDoesNotMatch: "*" }` or `{ etagMatches }`
// (channel-store.mjs), list with
// prefix/limit/cursor, and delete. test/intel-r2-cas.mjs runs the same
// scenarios against Miniflare's R2 to keep this double honest.
//
// Test hooks, which do not exist on real R2:
//   tamper(key, bytes)  replaces the stored bytes and keeps the recorded
//                       checksums, simulating corruption at rest.
//   failNextPut(err)    makes the next put throw.

const hexOf = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

export class MemoryR2 {
  constructor() { this.objects = new Map(); this.puts = 0; this.deletes = 0; this._fail = null; }

  _obj(key, rec, withBody) {
    const bytes = rec.bytes;
    const o = {
      key, size: bytes.byteLength, etag: rec.etag, httpEtag: `"${rec.etag}"`, uploaded: new Date(rec.uploaded),
      httpMetadata: { ...rec.httpMetadata }, customMetadata: { ...rec.customMetadata },
      checksums: { sha256: rec.sha256 ? hexToBuf(rec.sha256) : undefined, toJSON() { return { sha256: rec.sha256 }; } },
    };
    if (withBody) {
      o.arrayBuffer = async () => bytes.slice().buffer;
      o.text = async () => new TextDecoder().decode(bytes);
    }
    return o;
  }

  async head(key) { const r = this.objects.get(key); return r ? this._obj(key, r, false) : null; }
  async get(key) { const r = this.objects.get(key); return r ? this._obj(key, r, true) : null; }

  async put(key, value, opts = {}) {
    if (this._fail) { const e = this._fail; this._fail = null; throw e; }
    if (typeof key !== "string" || key.length === 0 || key.length > 1024) throw new Error("put: invalid key");
    const bytes = value instanceof Uint8Array ? value.slice() : typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value).slice();
    const actual = hexOf(await crypto.subtle.digest("SHA-256", bytes));
    if (opts.sha256 && opts.sha256 !== actual) throw new Error("put: The SHA-256 checksum you specified did not match what we received.");
    // R2 evaluates the condition atomically with the write: check it after
    // the last await, so the check and the set below cannot interleave.
    if (opts.onlyIf?.etagDoesNotMatch === "*" && this.objects.has(key)) return null;
    if (opts.onlyIf?.etagMatches !== undefined && this.objects.get(key)?.etag !== opts.onlyIf.etagMatches) return null;
    this.puts++;
    const rec = { bytes, etag: actual.slice(0, 32), uploaded: Date.now(), httpMetadata: opts.httpMetadata || {}, customMetadata: opts.customMetadata || {}, sha256: opts.sha256 || null };
    this.objects.set(key, rec);
    return this._obj(key, rec, false);
  }

  async list({ prefix = "", limit = 1000, cursor } = {}) {
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const page = keys.slice(start, start + limit);
    const truncated = start + limit < keys.length;
    return { objects: page.map((k) => this._obj(k, this.objects.get(k), false)), truncated, cursor: truncated ? String(start + limit) : undefined, delimitedPrefixes: [] };
  }

  async delete(keys) { for (const k of [].concat(keys)) if (this.objects.delete(k)) this.deletes++; }

  tamper(key, bytes) { const r = this.objects.get(key); if (!r) throw new Error("tamper: no such key"); r.bytes = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes; }
  failNextPut(err = new Error("put: injected failure")) { this._fail = err; }
}

function hexToBuf(hex) { const u = new Uint8Array(hex.length / 2); for (let i = 0; i < u.length; i++) u[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16); return u.buffer; }
