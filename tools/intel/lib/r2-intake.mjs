// tools/intel/lib/r2-intake.mjs: what the ingest Worker writes to the
// quarantine bucket (T17, #1070; INT-013 #1081, INT-018 #1086, INT-006 #1074).
//
// The ingest Worker has no database. Everything it must remember is an object
// in the quarantine bucket, written create-only, so two instances cannot both
// win (R2 is strongly consistent):
//
//   quarantine/sha256/<hex>       the batch (quarantine.js)
//   inbox/<hex>                   its receipt: where it came from and the
//                                 signed request headers, for the processor
//   nonce/<hex>                   a used request id
//   quota/<window key>/<entry>    one admitted request; the name holds its size
//   incident/<uuid>               a refused or damaged object, for the record
//
// The processor treats all of it as input: it verifies the collector's
// signature again before anything is recorded (pipeline.mjs), copies receipts
// and incidents into D1, and deletes what has expired (upkeep.mjs).
import { keyFor, sha256Hex } from "./quarantine.js";

export const PREFIX = Object.freeze({ inbox: "inbox/", nonce: "nonce/", quota: "quota/", incident: "incident/", smoke: "smoke/", objects: "quarantine/sha256/" });
export const RECEIPT_VERSION = 1;
/** Receipts and incidents are small. A larger object under those names is not read. */
export const MAX_NOTE_BYTES = 64 * 1024;
const CREATE_ONLY = Object.freeze({ onlyIf: Object.freeze({ etagDoesNotMatch: "*" }) });
const hexOf = (digest) => digest.replace(/^sha256:/, "");
export const receiptKey = (digest) => PREFIX.inbox + hexOf(digest);

/** INT-018 nonce store. A used id is refused until upkeep deletes it, long after any request with it has expired. */
export function r2NonceStore(bucket) {
  return {
    async reserve(id) {
      const key = PREFIX.nonce + await sha256Hex(new TextEncoder().encode(id));
      return (await bucket.put(key, "", CREATE_ONLY)) !== null;
    },
  };
}

/**
 * INT-006 counter store for one request. R2 limits writes to a single key, so
 * nothing is incremented: each request adds its own entry and then counts all
 * of them. Of any set of admitted requests, the one that counted last saw all
 * the others, so together they are within the limit. At most `max_entries`
 * are read; beyond that the count is refused, never guessed.
 */
export function r2CounterStore(bucket, { max_entries = 21000 } = {}) {
  const mine = new Map();
  const total = async (key) => {
    const prefix = `${PREFIX.quota}${key}/`;
    let requests = 0, bytes = 0, cursor;
    for (;;) {
      const page = await bucket.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
      for (const o of page.objects) {
        const n = Number(/^(\d{1,12})-/.exec(o.key.slice(prefix.length))?.[1] ?? NaN);
        if (!Number.isSafeInteger(n)) throw new Error("not a quota entry");
        requests++; bytes += n;
      }
      if (!page.truncated) return { requests, bytes };
      if (requests >= max_entries) throw new Error("too many quota entries");
      cursor = page.cursor;
    }
  };
  return {
    get: total,
    async add(key, d) {
      const entry = `${PREFIX.quota}${key}/${d.bytes}-${crypto.randomUUID()}`;
      await bucket.put(entry, "");
      mine.set(key, entry);
      return total(key);
    },
    async sub(key) { if (mine.has(key)) await bucket.delete(mine.get(key)); mine.delete(key); },
  };
}

/**
 * INT-016 manifest over the bucket, for one request. The object row is the
 * object itself; the provenance row is the receipt. `signed` is what the
 * processor needs to verify the signature again, or null when credentials were
 * removed and the stored bytes are therefore not the signed ones.
 */
export function r2Receipts(bucket, signed = null) {
  return {
    async getObjectRow(digest) {
      const key = keyFor(hexOf(digest)), h = await bucket.head(key);
      return h ? { digest, key, size: h.size } : null;
    },
    async putObjectRow() { throw new Error("the object is its own row"); },
    async listProvenance(digest) {
      const r = await bucket.get(receiptKey(digest));
      return r ? [JSON.parse(await r.text()).row] : [];
    },
    async insertProvenance(row) {
      const put = await bucket.put(receiptKey(row.digest), JSON.stringify({ v: RECEIPT_VERSION, row, signed }), CREATE_ONLY);
      if (put === null) throw new Error("a receipt exists");
    },
    async recordIncident(i) { await bucket.put(PREFIX.incident + crypto.randomUUID(), JSON.stringify(i)); },
  };
}
