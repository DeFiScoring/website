/* Evidence store (#196) on real workerd bindings.
 *
 * test/evidence-store.mjs proves #369's rules with fakes, and
 * test/evidence-runtime.mjs proves #377's adapters with a node:sqlite D1 and
 * an R2 shim. This suite runs the same production modules
 * (worker/lib/evidence-store.js + worker/lib/evidence-runtime.js) against
 * workerd's own D1 and R2 (Miniflare, persisted to a temp dir), so the
 * conditional put, the 0032 triggers and persistence are the runtime's:
 *
 *   1. R2 create succeeds, then the D1 manifest write fails: published as
 *      unavailable; the retry completes the row without a second object write.
 *   2. Different bytes already at a content key (checksum mismatch) are never
 *      replaced: real R2 refuses the conditional put, and the read reports
 *      tampered instead of serving them.
 *   3. Cold restart: every class keeps its retention class, state, tombstone
 *      and bytes after the runtime is disposed and started again from disk.
 *   4. Replay after an out-of-order provider response: same refs, no new
 *      objects or rows, provenance from the first write kept.
 *
 * Offline: no outbound network, no production binding; synthetic data only.
 *   node test/workerd-evidence.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as H from "../scripts/workerd-harness.mjs";
import {
  OBJECT_STATE, OBJECT_CLASSES, READ_STATE, putObject, readObject, expire, publishWithEvidence, objectKey,
} from "../worker/lib/evidence-store.js";
import { createD1EvidenceManifest, createR2EvidenceBucket, EVIDENCE_BUCKET_BINDING } from "../worker/lib/evidence-runtime.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "workerd-evidence-"));
async function boot() {
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: "evidence",
    modules: true,
    script: "export default { fetch() { return new Response('evidence test worker'); } };",
    compatibilityDate: H.readProdConfig().compatibility_date,
    d1Databases: { HEALTH_DB: "local-health-db" },
    r2Buckets: [EVIDENCE_BUCKET_BINDING],
    // Miniflare 5 persists under one root; the v4 d1Persist/r2Persist
    // options are accepted by convertV4MiniflareOptions but ignored.
    resourcePersistencePath: STATE,
    outboundService: () => new Response("outbound disabled", { status: 503 }),
  }));
  await mf.ready;
  const db = await mf.getD1Database("HEALTH_DB");
  const r2 = await mf.getR2Bucket(EVIDENCE_BUCKET_BINDING);
  return { mf, db, r2 };
}

// Counts the adapter's object writes without changing what they do.
function counted(bucket) {
  const ops = { put: 0, created: 0 };
  return { ops, bucket: { ...bucket, async put(...a) { ops.put++; const r = await bucket.put(...a); if (r.created) ops.created++; return r; } } };
}

const NOW = Date.UTC(2026, 11, 1);
const env = (n, extra = {}) => ({
  evidence_type: "market_price", sub_kind: "spot", source_id: "fixture-source", licence_id: "synthetic",
  licence_class: "synthetic", observed_at: NOW - n * 60_000, ...extra,
});

let rt = await boot();
const mig = await H.applyMigrations(rt.db, H.migrationFiles());
check("migrations through 0032 apply in workerd D1", !mig.failedAt && mig.applied.includes("0032_evidence_objects.sql"), mig);

/* ---------- 1. R2 create succeeds, manifest write fails, retry ---------- */
{
  const real = createD1EvidenceManifest(rt.db);
  let failOnce = true;
  const manifest = { ...real, async insertIfAbsent(row) { if (failOnce) { failOnce = false; throw new Error("fixture: D1 unavailable"); } return real.insertIfAbsent(row); } };
  const c = counted(createR2EvidenceBucket(rt.r2));
  const store = { bucket: c.bucket, manifest };
  const body = JSON.stringify({ price: "1.0001", asset: "SYN" });
  const first = await publishWithEvidence(store, env(1), { cls: "evidence", body }, { now: NOW });
  const key = first.evidence.key || objectKey("evidence", first.evidence.ref.slice(7));
  const head1 = await rt.r2.head(key);
  check("manifest failure after the R2 create: published unavailable, value null, reason names the manifest",
    first.envelope.status === "unavailable" && first.envelope.value === null && first.envelope.raw_ref === null &&
    first.envelope.reason === "evidence_write_failed:manifest_write_failed" && !!head1 && c.ops.created === 1, { env: first.envelope, head: !!head1, ops: c.ops });
  check("…and no manifest row exists yet", (await real.get(first.evidence.ref)) === null);
  const retry = await publishWithEvidence(store, env(1), { cls: "evidence", body }, { now: NOW + 1000 });
  const head2 = await rt.r2.head(key);
  check("retry completes the row and publishes with raw_ref, without a second object write",
    retry.evidence.state === OBJECT_STATE.STORED && retry.envelope.raw_ref === first.evidence.ref && c.ops.put === 1 &&
    head2.uploaded.getTime() === head1.uploaded.getTime() && head2.etag === head1.etag, { retry: retry.evidence, ops: c.ops });
  const read = await readObject({ bucket: c.bucket, manifest: real }, retry.evidence.ref);
  check("…and the object reads back verified", read.state === READ_STATE.OK && new TextDecoder().decode(read.bytes) === body, read.state);
}

/* ---------- 2. checksum mismatch never replaces an existing object ---------- */
{
  const store = { bucket: createR2EvidenceBucket(rt.r2), manifest: createD1EvidenceManifest(rt.db) };
  const genuine = JSON.stringify({ price: "2.5", asset: "SYN2" });
  const hex = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(genuine)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const key = objectKey("evidence", hex);
  // Different bytes already sit at the genuine content's key.
  await rt.r2.put(key, "not the genuine bytes");
  const etag = (await rt.r2.head(key)).etag;
  const direct = await store.bucket.put(key, new TextEncoder().encode(genuine), { sha256: hex });
  check("real R2: the adapter's conditional put on an existing key is refused (created:false), bytes untouched",
    direct.created === false && (await rt.r2.head(key)).etag === etag && (await (await rt.r2.get(key)).text()) === "not the genuine bytes", direct);
  // The adapter sends If-None-Match: * (documented as create-only). The
  // undocumented wildcard etagDoesNotMatch: "*" behaves the same in workerd.
  const wild = await rt.r2.put(key, "wildcard overwrite attempt", { onlyIf: { etagDoesNotMatch: "*" } });
  check("workerd: etagDoesNotMatch \"*\" is also refused on an existing key (equivalent locally; undocumented in production)",
    wild === null && (await rt.r2.head(key)).etag === etag, wild);
  const w = await putObject(store, { cls: "evidence", body: genuine, envelope: env(2) }, { now: NOW });
  const r = await readObject(store, w.ref);
  check("writing the genuine bytes does not replace the mismatched object, and the read reports tampered (never served)",
    (await rt.r2.head(key)).etag === etag && r.state === READ_STATE.TAMPERED && !("bytes" in r), { w, read: r.state });
  // Recorded, not fixed here: putObject trusts head() and records the row as
  // 'stored' over the mismatched bytes; only reads detect it (see the PR).
  check("observed: the manifest row is recorded as stored over the mismatched object (write path does not verify)",
    w.state === OBJECT_STATE.STORED && (await store.manifest.get(w.ref)).state === "stored", w);
}

/* ---------- 3. retention class, state and bytes survive a cold restart ---------- */
const kept = {};
{
  const store = { bucket: createR2EvidenceBucket(rt.r2), manifest: createD1EvidenceManifest(rt.db) };
  for (const cls of Object.keys(OBJECT_CLASSES)) {
    kept[cls] = await putObject(store, { cls, body: `synthetic ${cls} payload`, envelope: env(3, { evidence_type: `fixture_${cls}` }) }, { now: NOW });
  }
  kept.expired = await putObject(store, { cls: "evidence", body: "synthetic payload to expire", envelope: env(4) }, { now: NOW });
  const ex = await expire(store, kept.expired.ref, { rule: "evidence_raw:90d", reason: "fixture retention", now: NOW + 5 });
  check("setup: one object per class stored, one expired with rule and reason",
    Object.keys(OBJECT_CLASSES).every((c) => kept[c].state === OBJECT_STATE.STORED) && ex.ok && ex.bytes_deleted, { kept, ex });
}
await rt.mf.dispose();
const onDisk = fs.readdirSync(STATE, { recursive: true }).map(String);
check("state is on disk between runs (D1 and R2 under the persistence root)",
  onDisk.some((f) => /d1/i.test(f) && /sqlite$/.test(f)) && onDisk.some((f) => /r2/i.test(f)), onDisk.slice(0, 20));
rt = await boot();
{
  const store = { bucket: createR2EvidenceBucket(rt.r2), manifest: createD1EvidenceManifest(rt.db) };
  const rows = {};
  for (const k of Object.keys(kept)) rows[k] = await store.manifest.get(kept[k].ref);
  check("after a cold restart every class keeps its row, class and prefix-derived retention class",
    Object.keys(OBJECT_CLASSES).every((c) => rows[c]?.cls === c && rows[c].state === "stored" && rows[c].key.startsWith(OBJECT_CLASSES[c].prefix)),
    Object.fromEntries(Object.entries(rows).map(([k, r]) => [k, r && { cls: r.cls, state: r.state, key: r.key }])));
  const reads = {};
  for (const c of Object.keys(OBJECT_CLASSES)) reads[c] = (await readObject(store, kept[c].ref)).state;
  check("…the bytes are still there and verify", Object.values(reads).every((s) => s === READ_STATE.OK), reads);
  check("…the tombstone kept its rule, reason and time, and no bytes came back",
    rows.expired.state === "expired" && rows.expired.tombstone_rule === "evidence_raw:90d" && rows.expired.tombstone_reason === "fixture retention" &&
    Number(rows.expired.expired_at) === NOW + 5 && (await rt.r2.head(rows.expired.key)) === null && (await readObject(store, kept.expired.ref)).state === READ_STATE.EXPIRED, rows.expired);
  const again = await putObject(store, { cls: "evidence", body: "synthetic payload to expire", envelope: env(4) }, { now: NOW + 10 });
  check("…and the expired hash is still not re-created after the restart", again.state === OBJECT_STATE.REJECTED && again.reason === "expired_hash_not_rewritten", again);
  let trig = null;
  try { await rt.db.prepare("UPDATE evidence_objects SET state = 'stored' WHERE ref = ?").bind(kept.expired.ref).run(); } catch (e) { trig = String(e.message); }
  check("…and 0032's trigger still refuses to revive it in workerd D1", !!trig, trig);
}

/* ---------- 4. idempotent replay after an out-of-order provider response ---------- */
{
  const c = counted(createR2EvidenceBucket(rt.r2));
  const store = { bucket: c.bucket, manifest: createD1EvidenceManifest(rt.db) };
  const pages = [1, 2, 3].map((n) => ({ body: JSON.stringify({ page: n, price: `${n}.00` }), envelope: env(10 - n, { sub_kind: `page_${n}` }) }));
  // The provider answers page 3 before pages 1 and 2.
  const firstPass = [];
  for (const p of [pages[2], pages[0], pages[1]]) firstPass.push(await putObject(store, { cls: "evidence", body: p.body, envelope: p.envelope }, { now: NOW + 100 }));
  const count = async () => (await rt.db.prepare("SELECT COUNT(*) AS n FROM evidence_objects").first()).n;
  const rowsBefore = await count();
  const objsBefore = (await rt.r2.list()).objects.length;
  // Replay in order, later, with the same bytes.
  const replay = [];
  for (const p of pages) replay.push(await putObject(store, { cls: "evidence", body: p.body, envelope: p.envelope }, { now: NOW + 999_000 }));
  const byBody = (arr, order) => Object.fromEntries(order.map((p, i) => [p.body, arr[i].ref]));
  const a = byBody(firstPass, [pages[2], pages[0], pages[1]]), b = byBody(replay, pages);
  check("replay in order gives the same ref per response as the out-of-order first pass",
    pages.every((p) => a[p.body] === b[p.body]) && firstPass.every((x) => x.state === OBJECT_STATE.STORED) && replay.every((x) => x.state === OBJECT_STATE.DUPLICATE), { firstPass, replay });
  check("…and writes nothing: no new rows, objects or object puts", (await count()) === rowsBefore && (await rt.r2.list()).objects.length === objsBefore && c.ops.put === 3, { ops: c.ops });
  const row = await store.manifest.get(firstPass[0].ref);
  check("…and the first write's provenance is kept (ingested_at, observed_at not rewritten)",
    Number(row.ingested_at) === NOW + 100 && Number(row.observed_at) === pages[2].envelope.observed_at, row);
}

await rt.mf.dispose();
fs.rmSync(STATE, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\nworkerd-evidence: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
