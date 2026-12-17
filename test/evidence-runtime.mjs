/* Evidence store runtime (#196): the #369 store run against the production
 * adapters — the D1 manifest over migration 0032 (node:sqlite shim) and the
 * create-only R2 bucket (a conditional-put R2 shim defined below).
 * Same behaviours the fakes prove, now through the real SQL and the real
 * R2 condition. Offline; synthetic data.
 */
import fs from "node:fs";
import { D1 } from "./d1.mjs";
import {
  OBJECT_STATE, OBJECT_CLASSES, READ_STATE, REFERENCE_AVAILABILITY,
  putObject, readObject, publicReference, expire, publishWithEvidence,
} from "../worker/lib/evidence-store.js";
import {
  createD1EvidenceManifest, createR2EvidenceBucket, evidenceStoreFromEnv, EVIDENCE_BUCKET_BINDING,
} from "../worker/lib/evidence-runtime.js";

// Minimal R2 shim with the semantics the adapter relies on: put overwrites
// unless the put is create-only (an If-None-Match: * header, or the
// equivalent onlyIf.etagDoesNotMatch === "*") and the key exists, in which case it
// returns null, as R2 does. (test/lib/replay.mjs on main has a fuller one;
// this suite stays standalone so it runs on #369's branch.)
class R2Bucket {
  constructor() { this.objects = new Map(); this.ops = { put: 0 }; }
  async put(key, value, opts = {}) {
    this.ops.put++;
    this.lastOnlyIf = opts.onlyIf;
    const createOnly = opts.onlyIf instanceof Headers ? opts.onlyIf.get("if-none-match") === "*" : opts.onlyIf?.etagDoesNotMatch === "*";
    if (createOnly && this.objects.has(key)) return null;
    const bytes = value instanceof Uint8Array ? value.slice() : new TextEncoder().encode(String(value));
    this.objects.set(key, { bytes, customMetadata: { ...(opts.customMetadata || {}) } });
    return { key, size: bytes.byteLength };
  }
  async head(key) { const o = this.objects.get(key); return o ? { key, size: o.bytes.byteLength, customMetadata: { ...o.customMetadata } } : null; }
  async get(key) {
    const o = this.objects.get(key);
    if (!o) return null;
    const copy = o.bytes.slice();
    return { key, size: copy.byteLength, async arrayBuffer() { return copy.buffer; } };
  }
  async delete(key) { this.objects.delete(key); }
}

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
async function throws(fn) { try { await fn(); return null; } catch (e) { return e; } }

const NOW = "2026-11-30T12:00:00Z";
const ENV = {
  taxonomy_version: "1", evidence_type: "market_feed", sub_kind: "spot_price", source_id: "synthetic_feed",
  licence_id: "synthetic-v1", licence_class: "synthetic", observed_at: "2026-11-30T11:59:00Z", ingested_at: NOW,
  unit: "USD", value: "1.0002", status: "observed", raw_ref: null,
  locator: { method: "GET", host: "feed.synthetic.invalid", path: "/v1/price", query: [["asset", "synthetic-usd"]] },
};
const BODY = '{"asset":"synthetic-usd","price_usd":"1.0002","observed_at":"2026-11-30T11:59:00Z"}';
const REQ = { url: "https://feed.synthetic.invalid/v1/price?asset=synthetic-usd", method: "GET" };

function mk() {
  const db = new D1("./migrations");
  const r2 = new R2Bucket();
  return { db, r2, store: { bucket: createR2EvidenceBucket(r2), manifest: createD1EvidenceManifest(db) } };
}

/* ---------- store, duplicate, read ---------- */
{
  const { db, r2, store } = mk();
  const a = await putObject(store, { body: BODY, request: REQ, response_status: 200, envelope: ENV }, { now: NOW });
  const b = await putObject(store, { body: BODY, request: REQ, response_status: 200, envelope: ENV }, { now: NOW });
  check("first write is stored through D1 + R2", a.state === OBJECT_STATE.STORED && /^sha256:[0-9a-f]{64}$/.test(a.ref), a);
  check("same bytes again is a duplicate, with one R2 put and one row",
    b.state === OBJECT_STATE.DUPLICATE && b.ref === a.ref && r2.ops.put === 1 &&
    (await db.prepare("SELECT COUNT(*) AS n FROM evidence_objects").first()).n === 1, { b, puts: r2.ops.put });
  const row = await db.prepare("SELECT * FROM evidence_objects WHERE ref = ?").bind(a.ref).first();
  check("manifest row holds the #369 fields, credential-free identity and envelope provenance",
    row.key === a.key && row.cls === "evidence" && row.state === "stored" && row.source_id === "synthetic_feed" &&
    row.licence_class === "synthetic" && row.observed_at === ENV.observed_at && row.ingested_at === NOW &&
    row.response_status === 200 && typeof row.request_identity === "string" && !/apikey|token=/i.test(row.request_identity), row);
  const r = await readObject(store, a.ref);
  check("read returns the bytes verified against the hash", r.state === READ_STATE.OK && new TextDecoder().decode(r.bytes) === BODY, r.state);
  const pub = await publicReference(store, a.ref);
  check("public reference from the D1 row carries no bytes", pub && pub.availability === REFERENCE_AVAILABILITY.AVAILABLE && !("bytes" in pub) && !("key" in pub), pub);
}

/* ---------- tamper ---------- */
{
  const { r2, store } = mk();
  const a = await putObject(store, { body: BODY, envelope: ENV }, { now: NOW });
  const rec = r2.objects.get(a.key);
  rec.bytes = new TextEncoder().encode(BODY.replace("1.0002", "9.9999"));
  const r = await readObject(store, a.ref);
  check("tampered R2 bytes are reported, never returned", r.state === READ_STATE.TAMPERED && !r.bytes, r.state);
}

/* ---------- create-only under a race ---------- */
{
  const { r2, store } = mk();
  // Another invocation writes the key between the store's head() and put().
  const realHead = store.bucket.head;
  let raced = false;
  store.bucket.head = async (key) => {
    const h = await realHead(key);
    if (!raced) { raced = true; await r2.put(key, new TextEncoder().encode(BODY), { customMetadata: { writer: "other" } }); }
    return h;
  };
  const a = await putObject(store, { body: BODY, envelope: ENV }, { now: NOW });
  const obj = await r2.head(a.key);
  check("a racing writer's object is not overwritten (conditional put refused, store still records the row)",
    a.state === OBJECT_STATE.STORED && obj.customMetadata.writer === "other", { a, meta: obj.customMetadata });
  const direct = await createR2EvidenceBucket(r2).put(a.key, new TextEncoder().encode("different"), {});
  check("adapter put on an existing key reports created:false and leaves the bytes", direct.created === false &&
    new TextDecoder().decode(new Uint8Array(await (await r2.get(a.key)).arrayBuffer())) === BODY);
  check("adapter uses the documented create-only condition: an If-None-Match: * header",
    r2.lastOnlyIf instanceof Headers && r2.lastOnlyIf.get("if-none-match") === "*", r2.lastOnlyIf);
}

/* ---------- expiry: tombstone, no re-creation ---------- */
{
  const { db, r2, store } = mk();
  const a = await putObject(store, { body: BODY, envelope: ENV }, { now: NOW });
  const e = await expire(store, a.ref, { rule: "evidence_raw_ttl", reason: "retention elapsed", now: "2027-11-30T00:00:00Z" });
  const row = await db.prepare("SELECT * FROM evidence_objects WHERE ref = ?").bind(a.ref).first();
  check("expire removes the bytes and keeps a tombstone row with rule, reason and time",
    e.ok && !(await r2.head(a.key)) && row.state === "expired" && row.tombstone_rule === "evidence_raw_ttl" &&
    row.tombstone_reason === "retention elapsed" && row.expired_at === "2027-11-30T00:00:00Z", row);
  const again = await putObject(store, { body: BODY, envelope: ENV }, { now: NOW });
  check("an expired hash is not silently re-created", again.state === OBJECT_STATE.REJECTED && again.reason === "expired_hash_not_rewritten" && !(await r2.head(a.key)), again);
  check("expiring twice is refused by the store", (await expire(store, a.ref, { rule: "x", reason: "y", now: NOW })).ok === false);
  const err = await throws(() => store.manifest.tombstone(a.ref, { rule: "x", reason: "y", at: NOW }));
  check("adapter tombstone on an already-expired row throws rather than rewriting it", err && /no stored row/.test(err.message));
}

/* ---------- release-checklist orphan query (docs/smoke-checklist.md §D) ---------- */
// The query text is read from the checklist between its markers, so the doc
// and this check cannot drift. It proves the query against the real
// migrations (0020 observations, 0032 evidence_objects), not production
// coverage: no publisher writes observations.raw_hash yet.
{
  const doc = fs.readFileSync(new URL("../docs/smoke-checklist.md", import.meta.url), "utf8");
  const m = doc.match(/<!-- evidence-orphan-query:start -->\s*```sql\n([\s\S]*?)```\s*<!-- evidence-orphan-query:end -->/);
  const query = m ? m[1].trim() : null;
  check("smoke checklist carries the orphan query between its markers, read-only", !!query && /^SELECT\b/i.test(query) && !/\b(INSERT|UPDATE|DELETE|REPLACE|DROP|ALTER|CREATE)\b/i.test(query), query);
  if (query) {
    const { db, store } = mk();
    const a = await putObject(store, { body: BODY, request: REQ, response_status: 200, envelope: ENV }, { now: NOW });
    const e = await putObject(store, { body: BODY + " ", envelope: ENV }, { now: NOW });
    await expire(store, e.ref, { rule: "evidence_raw_ttl", reason: "retention elapsed", now: "2027-11-30T00:00:00Z" });
    let n = 0;
    const obs = (raw_hash, state = "current") => {
      n++;
      return db.prepare(`INSERT INTO observations (observation_id, obs_key, series_key, revision, content_hash, state, late, envelope_json,
        subject_id, metric_key, evidence_type, value_text, unit, status, source_id, observed_at, ingested_at, raw_hash, job_run_id)
        VALUES (?, ?, 's', 1, 'h', ?, 0, '{}', 'synthetic-usd', 'price_usd', 'market_feed', '1.0002', 'USD', 'observed', 'synthetic_feed', ?, ?, ?, 'run')`)
        .bind(String(n).padStart(64, "0"), `k${n}`, state, ENV.observed_at, NOW, raw_hash).run();
    };
    const missing = "sha256:" + "f".repeat(64);
    await obs(a.ref);              // published, manifest row stored
    await obs(e.ref);              // published, manifest row is a tombstone: still present
    await obs(null);               // no reference: not counted
    await obs(missing, "orphaned"); // not published: not counted
    await obs(missing, "superseded");
    const count = async () => (await db.prepare(query).first()).orphan_references;
    const c0 = await count();
    check("orphan query: 0 on a consistent fixture (stored, tombstoned, unreferenced and unpublished rows)", c0 === 0, c0);
    await obs(missing);
    const c1 = await count();
    check("orphan query: 1 after one published observation references a hash with no manifest row", c1 === 1, c1);
  }
}

/* ---------- migration 0032 guards ---------- */
{
  const { db, store } = mk();
  const a = await putObject(store, { body: BODY, envelope: ENV }, { now: NOW });
  const upd = await throws(() => db.prepare("UPDATE evidence_objects SET source_id = 'other' WHERE ref = ?").bind(a.ref).run());
  check("trigger: provenance cannot be rewritten in place", upd && /only permitted change/.test(upd.message), upd?.message);
  const del = await throws(() => db.prepare("DELETE FROM evidence_objects WHERE ref = ?").bind(a.ref).run());
  check("trigger: rows are never deleted", del && /never deleted/.test(del.message), del?.message);
  const half = await throws(() => db.prepare("UPDATE evidence_objects SET state = 'expired' WHERE ref = ?").bind(a.ref).run());
  check("check: an expiry without rule, reason and time is refused", !!half, half?.message);
  const badRef = await throws(() => db.prepare(
    "INSERT INTO evidence_objects (ref, key, cls, size, ingested_at) VALUES ('md5:abc', 'k', 'evidence', 1, ?)"
  ).bind(NOW).run());
  check("check: ref must be sha256:<64 hex>", !!badRef);
  const badCls = await throws(() => db.prepare(
    "INSERT INTO evidence_objects (ref, key, cls, size, ingested_at) VALUES (?, 'k2', 'wallets', 1, ?)"
  ).bind("sha256:" + "a".repeat(64), NOW).run());
  check("check: class must be one of evidence, artifacts, replay", !!badCls);
  const reverse = await throws(async () => {
    await store.manifest.tombstone(a.ref, { rule: "r", reason: "x", at: NOW });
    await db.prepare("UPDATE evidence_objects SET state = 'stored' WHERE ref = ?").bind(a.ref).run();
  });
  check("trigger: an expired row cannot be revived", reverse && /only permitted change/.test(reverse.message), reverse?.message);
}

/* ---------- failure paths: no evidence, no publication ---------- */
{
  const { store } = mk();
  store.bucket.put = async () => { throw new Error("injected R2 outage"); };
  const p = await publishWithEvidence(store, ENV, { body: BODY }, { now: NOW });
  check("R2 outage: the observation is published unavailable with value null",
    p.envelope.status === "unavailable" && p.envelope.value === null && p.envelope.raw_ref === null && /bucket_write_failed/.test(p.envelope.reason), p.envelope);
}
{
  const { db, store } = mk();
  const realPrepare = db.prepare.bind(db);
  db.prepare = (sql) => { if (/^INSERT INTO evidence_objects/.test(sql)) throw new Error("injected D1 failure"); return realPrepare(sql); };
  const p = await publishWithEvidence(store, ENV, { body: BODY }, { now: NOW });
  check("D1 outage: unavailable, and the retry after recovery completes the row",
    p.envelope.status === "unavailable" && /manifest_write_failed/.test(p.envelope.reason), p.envelope);
  db.prepare = realPrepare;
  const retry = await publishWithEvidence(store, ENV, { body: BODY }, { now: NOW });
  check("…retry publishes with raw_ref", retry.envelope.raw_ref && retry.evidence.state === OBJECT_STATE.STORED, retry.evidence);
}

/* ---------- wiring ---------- */
check("no bucket binding → no store (callers publish unavailable)",
  evidenceStoreFromEnv({ HEALTH_DB: new D1("./migrations") }) === null && evidenceStoreFromEnv({ [EVIDENCE_BUCKET_BINDING]: new R2Bucket() }) === null);
check("both bindings → a store with the adapters", !!evidenceStoreFromEnv({ HEALTH_DB: new D1("./migrations"), [EVIDENCE_BUCKET_BINDING]: new R2Bucket() })?.manifest);
{
  const fs = await import("node:fs");
  const w = fs.readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
  check("this slice adds no R2 binding to wrangler.jsonc (owner step, #80)", !w.includes(EVIDENCE_BUCKET_BINDING));
}

/* ---------- one source of truth: migration CHECK lists vs the store's exports ---------- */
{
  const sql = fs.readFileSync(new URL("../migrations/0032_evidence_objects.sql", import.meta.url), "utf8");
  const listOf = (col) => {
    const m = sql.match(new RegExp(`CHECK \\(${col} IN \\(([^)]*)\\)\\)`));
    return m ? m[1].split(",").map((x) => x.trim().replace(/^'|'$/g, "")).sort() : null;
  };
  const cls = listOf("cls"), state = listOf("state");
  check("migration 0032 cls CHECK lists exactly #369's OBJECT_CLASSES",
    JSON.stringify(cls) === JSON.stringify(Object.keys(OBJECT_CLASSES).sort()), { sql: cls, store: Object.keys(OBJECT_CLASSES) });
  check("migration 0032 state CHECK lists exactly the persisted OBJECT_STATE values (stored, expired)",
    JSON.stringify(state) === JSON.stringify([OBJECT_STATE.EXPIRED, OBJECT_STATE.STORED].sort()), { sql: state });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
