#!/usr/bin/env node
/* Offline isolated restoration rehearsal for INT-024 (#1092).
 *
 * SYNTHETIC DATA ONLY. Builds a synthetic intelligence D1 (node:sqlite, in
 * memory) and synthetic R2 buckets (in memory), takes a backup, checks the
 * bundle, restores it into a fresh isolated target, verifies counts, hashes
 * and references, and prints the report. Exits 1 when anything fails.
 *
 *   node scripts/intel-backup-rehearsal.mjs            report as JSON on stdout
 *   node scripts/intel-backup-rehearsal.mjs --out DIR  also write the bundle to DIR (must not exist)
 *   node scripts/intel-backup-rehearsal.mjs --from DIR [--pin SHA256]
 *       verify a bundle already on disk and restore it into a fresh in-memory
 *       isolated target (nothing is written anywhere); --pin compares the
 *       manifest hash with one recorded out of band
 *   --schema-dir DIR   apply the migrations from DIR (default: the
 *                      INTEL_D1_MIGRATIONS_DIR variable, else the canonical
 *                      tools/intel/infra/migrations/)
 *
 * The tables are the INT-019 (#1087) and INT-021 (#1089) ei_* tables and the
 * objects follow the INT-020 (#1088) layout: buckets quarantine, evidence and
 * releases, keys sha256/<hex>. A batch stored through INT-016 is at
 * quarantine/sha256/<hex> with its metadata, and its pipeline rows (migration
 * 0004) are in the backup too.
 * No network, no Cloudflare resource, no production identifier, no secret.
 */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryR2, createBackup, verifyBundle, restoreBackup, bundleFiles, readBundle, sha256 } from "../tools/intel/lib/backup.js";
import { createQuarantine, defaultQuarantinePolicy, r2Objects } from "../tools/intel/lib/quarantine.js";
import { d1Manifest } from "../tools/intel/lib/d1-stores.mjs";
import { saveLog } from "../tools/intel/lib/event-log.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SYNTHETIC_LABEL = "SYNTHETIC rehearsal data (#1092): not production, not customer data";
export const CREATED_AT = "2026-12-19T00:00:00Z";
export const BUCKETS = ["evidence", "quarantine", "releases"];
export const SOURCE = { environment: "intel-rehearsal-source", d1: "intel_rehearsal_source", r2: "intel-rehearsal-source" };
export const TARGET = { environment: "intel-rehearsal", d1: { name: "intel_rehearsal_restore" }, r2: { name: "intel-rehearsal-restore" } };

// The INT-019 and INT-021 tables with their primary keys and every column that names an
// R2 object. ei_artifacts rows must find their object at sha256/<digest> in
// their bucket, with matching bytes and size; the other digests must find an
// object in the bucket their row names. Foreign keys are checked by SQLite.
export const TABLES = [
  { name: "ei_schema_versions", primary_key: ["version"] },
  { name: "ei_artifacts", primary_key: ["bucket", "digest"], references: [
    { column: "object_key", kind: "r2_key", bucket_column: "bucket", digest_column: "digest", size_column: "size_bytes" },
    { column: "digest", kind: "r2_digest", bucket_column: "bucket" },
  ] },
  { name: "ei_provenance", primary_key: ["id"], references: [{ column: "artifact_digest", kind: "r2_digest", bucket_column: "bucket" }] },
  { name: "ei_evidence", primary_key: ["id"], references: [{ column: "artifact_digest", kind: "r2_digest", bucket_column: "bucket" }] },
  { name: "ei_candidates", primary_key: ["id"], references: [{ column: "content_digest", kind: "r2_digest", bucket_column: "content_bucket" }] },
  { name: "ei_candidate_evidence", primary_key: ["candidate_id", "evidence_id"] },
  { name: "ei_admission_decisions", primary_key: ["id"] },
  { name: "ei_releases", primary_key: ["id"], references: [{ column: "manifest_digest", kind: "r2_digest", bucket_column: "manifest_bucket" }] },
  { name: "ei_release_members", primary_key: ["release_id", "candidate_id"] },
  { name: "ei_register_snapshots", primary_key: ["seq"], references: [{ column: "manifest_digest", kind: "r2_digest", bucket_column: "manifest_bucket" }] },
  { name: "ei_register_snapshot_sheets", primary_key: ["snapshot_id", "sheet"], references: [{ column: "csv_digest", kind: "r2_digest", bucket_column: "csv_bucket" }] },
  { name: "ei_register_rows", primary_key: ["sheet", "row_id", "version"] },
  { name: "ei_register_snapshot_rows", primary_key: ["snapshot_id", "sheet", "row_id"] },
  { name: "ei_register_deviations", primary_key: ["snapshot_id", "seq"] },
  { name: "ei_quota_counters", primary_key: ["key"] },
  { name: "ei_quarantine_objects", primary_key: ["digest"], references: [
    { column: "object_key", kind: "r2_key", bucket_column: "bucket", digest_column: "digest", size_column: "size_bytes", removed_in: "ei_quarantine_removals" },
  ] },
  { name: "ei_quarantine_provenance", primary_key: ["provenance_id"], references: [{ column: "digest", kind: "r2_digest", removed_in: "ei_quarantine_removals" }] },
  { name: "ei_quarantine_parts", primary_key: ["provenance_id"], references: [{ column: "digest", kind: "r2_digest", removed_in: "ei_quarantine_removals" }] },
  { name: "ei_quarantine_removals", primary_key: ["digest"] },
  { name: "ei_retention_holds", primary_key: ["id"] },
  { name: "ei_upkeep", primary_key: ["name"] },
  { name: "ei_quarantine_incidents", primary_key: ["id"] },
  { name: "ei_queue_messages", primary_key: ["message_id"] },
  // No references: a dead letter may name a digest that was never stored.
  { name: "ei_queue_effects", primary_key: ["effect_key"] },
  { name: "ei_queue_replays", primary_key: ["id"] },
  { name: "ei_queue_attempts", primary_key: ["id"] },
  { name: "ei_queue_findings", primary_key: ["kind", "key"] },
  { name: "ei_queue_dead_letters", primary_key: ["dlq_id"] },
  { name: "ei_queue_audit", primary_key: ["id"] },
  { name: "ei_event_log", primary_key: ["stream", "seq"] },
];

/** The canonical D1 schema: the INT-019 migrations, with the INT-021 register tables (0003). */
export const MIGRATIONS_DIR = path.join(ROOT, "tools", "intel", "infra", "migrations");
const MIGRATION = /^\d{4}_[a-z0-9_]+\.sql$/;
/** Where the D1 schema comes from: an explicit directory, INTEL_D1_MIGRATIONS_DIR, else MIGRATIONS_DIR. */
export function resolveSchema({ dir } = {}) {
  for (const [d, via] of [[dir, "--schema-dir"], [process.env.INTEL_D1_MIGRATIONS_DIR, "INTEL_D1_MIGRATIONS_DIR"], [MIGRATIONS_DIR, "canonical"]]) {
    if (!d) continue;
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) { throw new Error(`${via}: ${d} is not a directory`); }
    const files = fs.readdirSync(d).filter((f) => MIGRATION.test(f)).sort();
    if (!files.length) { throw new Error(`${via}: ${d} has no NNNN_name.sql migration`); }
    return { source: "int-019-migrations", via, dir: d, files: files.map((f) => ({ file: f, sha256: sha256(fs.readFileSync(path.join(d, f))) })),
      apply: (db) => { for (const f of files) db.exec(fs.readFileSync(path.join(d, f), "utf8")); } };
  }
}

const enc = new TextEncoder();
const T0 = 1797638400000; // 2026-12-19T00:00:00Z in unix ms

/** Synthetic objects: deterministic bytes in their logical bucket, keyed sha256/<hex> as in INT-020. */
export function syntheticObjects() {
  const raw = {
    ci: { media_type: "application/json", body: JSON.stringify({ synthetic: true, kind: "ci-run", run: 1 }) },
    lint: { media_type: "text/plain", body: `${SYNTHETIC_LABEL}\nlint summary: 0 findings\n` },
    cand1: { media_type: "text/markdown", body: "# Synthetic candidate 1\n\nUnicode: \u00e9\u4e2d\ud83d\ude00\n" },
    cand2: { media_type: "application/octet-stream", body: "\u0000\u0001\u0002 synthetic candidate 2 \u00ff" },
    rel: { media_type: "application/json", body: JSON.stringify({ synthetic: true, release: 1, members: ["cnd_0001", "cnd_0002"] }) },
  };
  const placed = [["quarantine", "ci"], ["evidence", "ci"], ["evidence", "lint"], ["evidence", "cand1"], ["evidence", "cand2"], ["releases", "rel"]];
  return placed.map(([bucket, name]) => {
    const bytes = enc.encode(raw[name].body); const digest = sha256(bytes);
    return { name, bucket, media_type: raw[name].media_type, bytes, digest, key: `sha256/${digest}` };
  });
}

const SYNTHETIC_BATCH = `{"record_type":"batch","synthetic":true}\n`;
/** node:sqlite as the D1 binding d1-stores.mjs expects. */
const d1Over = (db) => ({
  prepare: (sql) => { let a = []; const st = db.prepare(sql); return {
    bind(...v) { a = v; return this; },
    async first() { return st.get(...a) ?? null; },
    async all() { return { results: st.all(...a) }; },
    async run() { return { meta: { changes: Number(st.run(...a).changes) } }; },
  }; },
  async batch(list) { db.exec("BEGIN"); try { for (const s of list) await s.run(); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; } },
});
/**
 * The part of the quarantine bucket a backup covers: the stored batches. Used
 * request ids, quota entries and receipts of batches not yet processed are
 * left out; such a batch is collected again after a restore.
 */
export const quarantineObjects = (bucket) => ({
  get: (key) => bucket.get(key), head: (key) => bucket.head(key),
  list: (o = {}) => bucket.list({ ...o, prefix: "quarantine/" }),
});
/** The INT-016 quarantine over a rehearsal database and its buckets: what a restored system would read with. */
export const quarantineFor = ({ db, r2 }) => createQuarantine({
  objects: r2Objects(r2.quarantine), manifest: d1Manifest(d1Over(db)), authorize: defaultQuarantinePolicy, now: () => CREATED_AT,
});
/** Reads every quarantined artifact back through the library, metadata check included. */
export async function quarantineReadable(target) {
  const digests = target.db.prepare("SELECT digest FROM ei_quarantine_objects WHERE digest NOT IN (SELECT digest FROM ei_quarantine_removals)").all();
  const read = await Promise.all(digests.map((d) => quarantineFor(target).read({ identity: { role: "processor", id: "processor-synthetic-1" }, digest: `sha256:${d.digest}` })));
  return { objects: read.length, ok: read.length > 0 && read.every((r) => r.ok), reasons: read.filter((r) => !r.ok).map((r) => r.reason) };
}

/**
 * Build the synthetic source. order "reverse" inserts each table's rows in
 * the opposite order where the schema's triggers allow it (canonical export
 * must not care). The history is append-only: cnd_0002 is admitted, released,
 * then revoked, so a restore that recreated insert triggers before loading
 * rows would refuse a legitimate backup.
 */
export async function buildSynthetic({ order = "forward", schemaDir } = {}) {
  const schema = resolveSchema({ dir: schemaDir });
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  schema.apply(db);
  const r2 = Object.fromEntries(BUCKETS.map((b) => [b, new MemoryR2(`intel-rehearsal-source-${b}`)]));
  const objs = syntheticObjects();
  const by = (bucket, name) => objs.find((o) => o.bucket === bucket && o.name === name);
  const seq = (xs) => (order === "reverse" ? [...xs].reverse() : xs);
  const run = (sql, rows) => { const st = db.prepare(sql); for (const r of seq(rows)) st.run(...r); };

  for (const o of seq(objs)) await r2[o.bucket].put(o.key, o.bytes, { sha256: o.digest });
  run("INSERT INTO ei_artifacts (digest, bucket, object_key, size_bytes, media_type, schema_id, stored_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    objs.map((o, i) => [o.digest, o.bucket, o.key, o.bytes.length, o.media_type, o.name === "ci" ? "ci-run/1" : null, T0 + i]));
  const commit = "0123456789abcdef0123456789abcdef01234567";
  run("INSERT INTO ei_provenance (id, bucket, artifact_digest, repository, commit_sha, workflow_run_id, run_attempt, artifact_name, collector_identity, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
    [1, "quarantine", by("quarantine", "ci").digest, "synthetic/repo", commit, 1001, 1, "ci-run.json", "collector-synthetic-1", T0 + 10],
    [2, "evidence", by("evidence", "ci").digest, "synthetic/repo", commit, 1001, 2, "ci-run.json", "collector-synthetic-1", T0 + 11],
    [3, "evidence", by("evidence", "lint").digest, "synthetic/repo", commit, 1002, 1, "lint.txt", "collector-synthetic-1", T0 + 12],
  ]);
  run("INSERT INTO ei_evidence (id, bucket, artifact_digest, provenance_id, kind, state, staged_at, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
    ["evd_0001", "evidence", by("evidence", "ci").digest, 2, "ci-run", "admitted", T0 + 20, T0 + 30],
    ["evd_0002", "evidence", by("evidence", "lint").digest, 3, "lint", "admitted", T0 + 21, T0 + 31],
    ["evd_0003", "evidence", by("evidence", "lint").digest, 3, "lint-detail", "staged", T0 + 22, null],
  ]);
  run("INSERT INTO ei_candidates (id, kind, content_bucket, content_digest, proposer_role, proposer_id, proposed_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
    ["cnd_0001", "pattern", "evidence", by("evidence", "cand1").digest, "processor", "processor-synthetic-1", T0 + 40],
    ["cnd_0002", "pattern", "evidence", by("evidence", "cand2").digest, "processor", "processor-synthetic-1", T0 + 41],
  ]);
  run("INSERT INTO ei_candidate_evidence (candidate_id, evidence_id) VALUES (?, ?)", [["cnd_0001", "evd_0001"], ["cnd_0001", "evd_0002"], ["cnd_0002", "evd_0002"]]);
  const decide = "INSERT INTO ei_admission_decisions (id, candidate_id, seq, decision, reviewer_role, reviewer_id, reason, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)";
  run(decide, [
    [1, "cnd_0001", 1, "admitted", "reviewer", "reviewer-synthetic-1", "synthetic: evidence sufficient", T0 + 50],
    [2, "cnd_0002", 1, "admitted", "reviewer", "reviewer-synthetic-1", "synthetic: evidence sufficient", T0 + 51],
  ]);
  run("INSERT INTO ei_releases (id, version, manifest_bucket, manifest_digest, signer_role, signer_key_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [["rel_0001", 1, "releases", by("releases", "rel").digest, "release", "release-key-synthetic-1", T0 + 60]]);
  run("INSERT INTO ei_release_members (release_id, candidate_id, decision_id) VALUES (?, ?, ?)", [["rel_0001", "cnd_0001", 1], ["rel_0001", "cnd_0002", 2]]);
  run(decide, [[3, "cnd_0002", 2, "revoked", "reviewer", "reviewer-synthetic-2", "synthetic: revoked after release", T0 + 70]]);
  // Two register snapshots (INT-021): row A-1 changes, so it has two versions. The
  // digests reuse objects above; only the links matter here.
  const [reg1, reg2] = ["rsn_" + "a".repeat(24), "rsn_" + "b".repeat(24)];
  const each = (sql, rows) => { const st = db.prepare(sql); for (const r of rows) st.run(...r); }; // versions must go in in order
  each("INSERT INTO ei_register_snapshots (id, manifest_digest, register_id, method, exported_at, imported_at, contract_version, sheet_count, row_count, deviation_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
    [reg1, by("evidence", "ci").digest, "synthetic-register", "offline-export", T0 + 80, T0 + 81, 1, 1, 2, 1],
    [reg2, by("evidence", "cand1").digest, "synthetic-register", "offline-export", T0 + 90, T0 + 91, 1, 1, 1, 0],
  ]);
  each("INSERT INTO ei_register_snapshot_sheets (snapshot_id, sheet, csv_digest, status, rows_declared, rows_parsed, rows_accepted, header_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
    [reg1, "Synthetic", by("evidence", "lint").digest, "imported", 2, 2, 2, '["ID","Note"]'],
    [reg2, "Synthetic", by("evidence", "lint").digest, "imported", 1, 1, 1, '["ID","Note"]'],
  ]);
  each("INSERT INTO ei_register_rows (sheet, row_id, version, content_digest, data_json, first_snapshot_id) VALUES (?, ?, ?, ?, ?, ?)",
    [["A-1", 1, '{"ID":"A-1","Note":"first"}', reg1], ["A-2", 1, '{"ID":"A-2","Note":"=1+1"}', reg1], ["A-1", 2, '{"ID":"A-1","Note":"second"}', reg2]]
      .map(([id, version, json, snapshot]) => ["Synthetic", id, version, sha256(json), json, snapshot]));
  each("INSERT INTO ei_register_snapshot_rows (snapshot_id, sheet, row_id, version) VALUES (?, ?, ?, ?)", [[reg1, "Synthetic", "A-1", 1], [reg1, "Synthetic", "A-2", 1], [reg2, "Synthetic", "A-1", 2]]);
  each("INSERT INTO ei_register_deviations (snapshot_id, seq, sheet, code, severity, column_name, row_id, line, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [[reg1, 1, "Synthetic", "formula-cell", "warning", "Note", "A-2", 3, "synthetic deviation"]]);
  // The ingest pipeline's state (0004): one batch stored through the real
  // quarantine library, processed, and a second effect that died and was replayed.
  const stored = await quarantineFor({ db, r2 }).put({ identity: { role: "collector", id: "collector-synthetic-1" }, bytes: enc.encode(SYNTHETIC_BATCH),
    provenance: { repository: "synthetic/repo", commit, workflow: ".github/workflows/ci.yml", run_id: 1003, run_attempt: 1, artifact: "intel-records", collector: "collector-synthetic-1" } });
  if (!stored.ok) throw new Error(`synthetic quarantine: ${stored.reason}`);
  const qd = stored.digest.slice(7), lost = "f".repeat(64), prov = (c) => "prov_" + c.repeat(32), msg = (n) => "01JF" + String(n).padStart(22, "0");
  const ek = `artifact.ingested:${stored.digest}:${stored.provenance_id}`, ek2 = `artifact.ingested:sha256:${lost}:${prov("b")}`;
  run("INSERT INTO ei_quota_counters (key, requests, bytes, expires_at) VALUES (?, ?, ?, ?)", [["q:reviewer:3600:499343", 1, 120, 499344 * 3600]]);
  run("INSERT INTO ei_quarantine_parts (provenance_id, digest, series, part, total) VALUES (?, ?, ?, ?, ?)", [[stored.provenance_id, qd, "synthetic", 1, 2]]);
  // A second batch whose bytes retention has removed: its rows stay, its object is gone.
  const old = "e".repeat(64);
  run("INSERT INTO ei_quarantine_objects (digest, object_key, size_bytes, contract_version, created_at) VALUES (?, ?, ?, ?, ?)", [[old, `quarantine/sha256/${old}`, 9, "1", T0 - 20 * 86400000]]);
  run("INSERT INTO ei_quarantine_removals (digest, reason, removed_at) VALUES (?, 'expired', ?)", [[old, T0 - 5 * 86400000]]);
  run("INSERT INTO ei_retention_holds (digest, reason, placed_by, placed_at) VALUES (?, 'synthetic', 'reviewer-synthetic-1', ?)", [[qd, T0 + 100]]);
  run("INSERT INTO ei_upkeep (name, last_run_at, after_key) VALUES (?, ?, ?)", [["bucket", T0 + 100, null]]);
  run("INSERT INTO ei_quarantine_incidents (kind, digest, object_key, detail, recorded_at) VALUES (?, ?, ?, ?, ?)", [["missing", lost, `quarantine/sha256/${lost}`, "synthetic", T0 + 100]]);
  run("INSERT INTO ei_queue_messages (message_id, effect_key, first_seen_at, last_seen_at, deliveries) VALUES (?, ?, ?, ?, ?)", [[msg(1), ek, T0 + 101, T0 + 101, 1], [msg(2), ek2, T0 + 102, T0 + 103, 2]]);
  run("INSERT INTO ei_queue_effects (effect_key, kind, digest, provenance_id, state, attempts, message_id, body_json, result_json, replays, first_seen_at, updated_at, done_at) VALUES (?, 'artifact.ingested', ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?)", [
    [ek, qd, stored.provenance_id, "done", 1, msg(1), '{"state":"staged"}', 0, T0 + 101, T0 + 102, T0 + 102],
    [ek2, lost, prov("b"), "received", 0, msg(3), null, 1, T0 + 102, T0 + 105, null],
  ]);
  run("INSERT INTO ei_queue_replays (effect_key, message_id, replay_count, parent_message_id, root_message_id, audit_id, prior_json, at) VALUES (?, ?, 1, ?, ?, 'aud_00000001', '{\"state\":\"dead\"}', ?)", [[ek2, msg(3), msg(2), msg(2), T0 + 105]]);
  run("INSERT INTO ei_queue_attempts (effect_key, message_id, outcome, at) VALUES (?, ?, ?, ?)", [[ek, msg(1), "completed", T0 + 102]]);
  run("INSERT INTO ei_queue_findings (kind, key, digest, first_seen_at) VALUES (?, ?, ?, ?)", [["synthetic", ek2, `sha256:${lost}`, T0 + 104]]);
  run("INSERT INTO ei_queue_dead_letters (dlq_id, message_id, effect_key, poison, reason, attempts, first_seen_at, last_seen_at, dead_at, state, replayed_by, replayed_at, replay_message_id) VALUES (?, ?, ?, 0, 'artifact_missing', 1, ?, ?, ?, 'replayed', 'reviewer-synthetic-1', ?, ?)",
    [[msg(2), msg(2), ek2, T0 + 102, T0 + 103, T0 + 103, T0 + 105, msg(3)]]);
  run("INSERT INTO ei_queue_audit (action, actor_role, actor_id, at, reason, message_id, effect_key, replay_count, new_message_id) VALUES ('replay', 'reviewer', 'reviewer-synthetic-1', ?, 'synthetic', ?, ?, 1, ?)", [[T0 + 105, msg(2), ek2, msg(3)]]);
  // One knowledge event log (0005), written through its own adapter.
  const events = await saveLog(d1Over(db), "crosswalk", { seq: 0, hash: "0".repeat(64) }, [{ type: "synthetic", n: 1 }, { type: "synthetic", n: 2 }], { now: () => T0 + 110 });
  if (events?.seq !== 2) throw new Error("synthetic event log");
  // AUTOINCREMENT counters above the highest ids, as after rolled-back inserts.
  db.prepare("UPDATE sqlite_sequence SET seq = 10 WHERE name = 'ei_provenance'").run();
  return { db, r2, objects: objs, schema };
}

export function freshTarget() {
  return { db: new DatabaseSync(":memory:"), r2: Object.fromEntries(BUCKETS.map((b) => [b, new MemoryR2(`intel-rehearsal-restore-${b}`)])) };
}

export async function rehearse({ out, schemaDir } = {}) {
  const src = await buildSynthetic({ schemaDir });
  const backup = await createBackup({ db: src.db, r2: src.r2, tables: TABLES, createdAt: CREATED_AT, source: SOURCE, orphans: "error" });
  const files = bundleFiles(backup);
  if (out) {
    if (fs.existsSync(out)) throw new Error(`--out ${out} already exists; choose a new directory`);
    for (const [p, b] of files) { const f = path.join(out, p); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, b); }
  }
  const bundle = readBundle(files);
  const bundleReport = verifyBundle(bundle, { expectedManifestSha256: backup.manifest.manifest_sha256 });
  const tgt = freshTarget();
  const restoreReport = await restoreBackup(bundle, { db: tgt.db, r2: tgt.r2, target: TARGET, expectedManifestSha256: backup.manifest.manifest_sha256 });
  const quarantine = await quarantineReadable(tgt);
  return {
    label: SYNTHETIC_LABEL,
    schema: { source: src.schema.source, via: src.schema.via, dir: src.schema.dir, files: src.schema.files },
    manifest_sha256: backup.manifest.manifest_sha256,
    backup_findings: backup.findings,
    bundle: bundleReport,
    restore: restoreReport,
    quarantine_read_back: quarantine,
    ok: bundleReport.ok && restoreReport.ok && restoreReport.summary.restored === true && quarantine.ok,
  };
}

/** Restore an on-disk bundle into a fresh in-memory isolated target and verify it. */
export async function rehearseFrom(dir, { pin } = {}) {
  const files = new Map();
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else files.set(path.relative(dir, f).split(path.sep).join("/"), new Uint8Array(fs.readFileSync(f))); } };
  walk(dir);
  const bundle = readBundle(files);
  const bundleReport = verifyBundle(bundle, { expectedManifestSha256: pin });
  const tgt = freshTarget();
  const restoreReport = await restoreBackup(bundle, { db: tgt.db, r2: tgt.r2, target: TARGET, expectedManifestSha256: pin });
  return { manifest_sha256: bundle.manifest.manifest_sha256, bundle: bundleReport, restore: restoreReport, ok: bundleReport.ok && restoreReport.ok && restoreReport.summary.restored === true };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (name) => { const k = process.argv.indexOf(name); return k > 0 ? process.argv[k + 1] ?? "" : undefined; };
  const from = arg("--from");
  if (from !== undefined) {
    if (!from) { console.error("--from needs a directory"); process.exit(2); }
    rehearseFrom(from, { pin: arg("--pin") || undefined }).then((r) => {
      console.log(JSON.stringify(r, null, 2));
      console.error(r.ok ? `bundle OK: restored into an in-memory isolated target and verified (manifest ${r.manifest_sha256})` : "bundle FAILED: see findings above");
      process.exit(r.ok ? 0 : 1);
    }, (e) => { console.error("bundle FAILED:", e.message); process.exit(1); });
  } else {
    const out = arg("--out");
    if (out === "") { console.error("--out needs a directory"); process.exit(2); }
    rehearse({ out, schemaDir: arg("--schema-dir") || undefined }).then((r) => {
      console.log(JSON.stringify(r, null, 2));
      console.error(r.ok ? `rehearsal OK: ${r.restore.summary.tables} tables, ${r.restore.summary.rows} rows, ${r.restore.summary.objects} objects restored and verified on the ${r.schema.source} schema (manifest ${r.manifest_sha256})` : "rehearsal FAILED: see findings above");
      process.exit(r.ok ? 0 : 1);
    }, (e) => { console.error("rehearsal FAILED:", e.message, e.detail ? JSON.stringify(e.detail) : ""); process.exit(1); });
  }
}
