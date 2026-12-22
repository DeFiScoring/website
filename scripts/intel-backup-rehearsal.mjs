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
 *   --schema-dir DIR   apply the INT-019 migrations from DIR (default: the
 *                      INTEL_D1_MIGRATIONS_DIR variable, else the built-in
 *                      stand-in schema below). The canonical schema is
 *                      tools/intel/infra/migrations/; it is not the default
 *                      because the backup table list does not yet cover the
 *                      INT-021 register tables (an INT-024 follow-up).
 *
 * The tables are the INT-019 (#1087, PR #1143) ei_* tables and the objects
 * follow the INT-020 (#1088) layout: buckets quarantine, evidence and
 * releases, keys sha256/<hex>. When the #1143 migration files are found they
 * are applied as they are; otherwise a stand-in schema with the same tables,
 * columns, keys and a subset of the triggers is used, and the report says so.
 * No network, no Cloudflare resource, no production identifier, no secret.
 */
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MemoryR2, createBackup, verifyBundle, restoreBackup, bundleFiles, readBundle, sha256 } from "../tools/intel/lib/backup.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const SYNTHETIC_LABEL = "SYNTHETIC rehearsal data (#1092): not production, not customer data";
export const CREATED_AT = "2026-12-19T00:00:00Z";
export const BUCKETS = ["evidence", "quarantine", "releases"];
export const SOURCE = { environment: "intel-rehearsal-source", d1: "intel_rehearsal_source", r2: "intel-rehearsal-source" };
export const TARGET = { environment: "intel-rehearsal", d1: { name: "intel_rehearsal_restore" }, r2: { name: "intel-rehearsal-restore" } };

// The INT-019 tables with their primary keys and every column that names an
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
];

/* Stand-in for the INT-019 schema, used only when its migration files are not
 * available. Same tables, columns, keys and foreign keys as PR #1143, with a
 * subset of its checks and triggers. It is NOT the migration: #1143 owns that. */
export const FIXTURE_DDL = `
CREATE TABLE ei_schema_versions (version INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, applied_note TEXT NOT NULL);
CREATE TABLE ei_artifacts (
  digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
  bucket TEXT NOT NULL CHECK (bucket IN ('quarantine', 'evidence', 'releases')),
  object_key TEXT NOT NULL CHECK (object_key = 'sha256/' || digest),
  size_bytes INTEGER NOT NULL, media_type TEXT NOT NULL, schema_id TEXT, stored_at INTEGER NOT NULL,
  PRIMARY KEY (bucket, digest)
);
CREATE INDEX idx_ei_artifacts_digest ON ei_artifacts (digest);
CREATE TRIGGER trg_ei_artifacts_no_update BEFORE UPDATE ON ei_artifacts BEGIN SELECT RAISE(ABORT, 'ei_artifacts is immutable (stand-in)'); END;
CREATE TRIGGER trg_ei_artifacts_no_delete BEFORE DELETE ON ei_artifacts BEGIN SELECT RAISE(ABORT, 'ei_artifacts rows are never deleted (stand-in)'); END;
CREATE TABLE ei_provenance (
  id INTEGER PRIMARY KEY AUTOINCREMENT, bucket TEXT NOT NULL, artifact_digest TEXT NOT NULL, repository TEXT NOT NULL,
  commit_sha TEXT NOT NULL, workflow_run_id INTEGER NOT NULL, run_attempt INTEGER NOT NULL, artifact_name TEXT NOT NULL,
  collector_identity TEXT NOT NULL, received_at INTEGER NOT NULL,
  FOREIGN KEY (bucket, artifact_digest) REFERENCES ei_artifacts (bucket, digest),
  UNIQUE (repository, workflow_run_id, run_attempt, artifact_name)
);
CREATE TRIGGER trg_ei_provenance_no_update BEFORE UPDATE ON ei_provenance BEGIN SELECT RAISE(ABORT, 'ei_provenance is append-only (stand-in)'); END;
CREATE TRIGGER trg_ei_provenance_no_delete BEFORE DELETE ON ei_provenance BEGIN SELECT RAISE(ABORT, 'ei_provenance is append-only (stand-in)'); END;
CREATE TABLE ei_evidence (
  id TEXT PRIMARY KEY, bucket TEXT NOT NULL DEFAULT 'evidence' CHECK (bucket = 'evidence'), artifact_digest TEXT NOT NULL,
  provenance_id INTEGER NOT NULL REFERENCES ei_provenance (id), kind TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'staged' CHECK (state IN ('staged', 'admitted', 'rejected')), staged_at INTEGER NOT NULL, decided_at INTEGER,
  FOREIGN KEY (bucket, artifact_digest) REFERENCES ei_artifacts (bucket, digest), UNIQUE (artifact_digest, kind)
);
CREATE TABLE ei_candidates (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, content_bucket TEXT NOT NULL DEFAULT 'evidence' CHECK (content_bucket = 'evidence'),
  content_digest TEXT NOT NULL, proposer_role TEXT NOT NULL, proposer_id TEXT NOT NULL, proposed_at INTEGER NOT NULL,
  FOREIGN KEY (content_bucket, content_digest) REFERENCES ei_artifacts (bucket, digest), UNIQUE (kind, content_digest)
);
CREATE TABLE ei_candidate_evidence (
  candidate_id TEXT NOT NULL REFERENCES ei_candidates (id), evidence_id TEXT NOT NULL REFERENCES ei_evidence (id),
  PRIMARY KEY (candidate_id, evidence_id)
);
CREATE TABLE ei_admission_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT, candidate_id TEXT NOT NULL REFERENCES ei_candidates (id), seq INTEGER NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('admitted', 'rejected', 'revoked')), reviewer_role TEXT NOT NULL,
  reviewer_id TEXT NOT NULL, reason TEXT NOT NULL, decided_at INTEGER NOT NULL, UNIQUE (candidate_id, seq)
);
CREATE TRIGGER trg_ei_decisions_no_update BEFORE UPDATE ON ei_admission_decisions BEGIN SELECT RAISE(ABORT, 'ei_admission_decisions is append-only (stand-in)'); END;
CREATE TRIGGER trg_ei_decisions_no_delete BEFORE DELETE ON ei_admission_decisions BEGIN SELECT RAISE(ABORT, 'ei_admission_decisions is append-only (stand-in)'); END;
CREATE TABLE ei_releases (
  id TEXT PRIMARY KEY, version INTEGER NOT NULL UNIQUE, manifest_bucket TEXT NOT NULL DEFAULT 'releases' CHECK (manifest_bucket = 'releases'),
  manifest_digest TEXT NOT NULL UNIQUE, signer_role TEXT NOT NULL, signer_key_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  FOREIGN KEY (manifest_bucket, manifest_digest) REFERENCES ei_artifacts (bucket, digest)
);
CREATE TABLE ei_release_members (
  release_id TEXT NOT NULL REFERENCES ei_releases (id), candidate_id TEXT NOT NULL REFERENCES ei_candidates (id),
  decision_id INTEGER NOT NULL REFERENCES ei_admission_decisions (id), PRIMARY KEY (release_id, candidate_id)
);
CREATE TRIGGER trg_ei_release_members_no_delete BEFORE DELETE ON ei_release_members BEGIN SELECT RAISE(ABORT, 'ei_release_members is immutable (stand-in)'); END;
INSERT INTO ei_schema_versions (version, name, applied_note) VALUES (1, 'fixture_stand_in', 'INT-024 stand-in for the INT-019 schema (#1143)');
`;

const MIGRATION = /^\d{4}_[a-z0-9_]+\.sql$/;
/**
 * Where the D1 schema comes from: an explicit directory, INTEL_D1_MIGRATIONS_DIR,
 * else the stand-in. (The retired tools/intel/migrations/ held a synthetic
 * intel_ schema, not INT-019's; picking it up crashed the rehearsal.)
 */
export function resolveSchema({ dir } = {}) {
  const tried = [];
  for (const [d, via] of [[dir, "--schema-dir"], [process.env.INTEL_D1_MIGRATIONS_DIR, "INTEL_D1_MIGRATIONS_DIR"]]) {
    if (!d) continue;
    tried.push(d);
    if (!fs.existsSync(d) || !fs.statSync(d).isDirectory()) { throw new Error(`${via}: ${d} is not a directory`); }
    const files = fs.readdirSync(d).filter((f) => MIGRATION.test(f)).sort();
    if (!files.length) { throw new Error(`${via}: ${d} has no NNNN_name.sql migration`); }
    return { source: "int-019-migrations", via, dir: d, files: files.map((f) => ({ file: f, sha256: sha256(fs.readFileSync(path.join(d, f))) })),
      apply: (db) => { for (const f of files) db.exec(fs.readFileSync(path.join(d, f), "utf8")); } };
  }
  return { source: "fixture-stand-in", via: "built-in", dir: null, files: [], apply: (db) => db.exec(FIXTURE_DDL) };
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
  return {
    label: SYNTHETIC_LABEL,
    schema: { source: src.schema.source, via: src.schema.via, dir: src.schema.dir, files: src.schema.files },
    manifest_sha256: backup.manifest.manifest_sha256,
    backup_findings: backup.findings,
    bundle: bundleReport,
    restore: restoreReport,
    ok: bundleReport.ok && restoreReport.ok && restoreReport.summary.restored === true,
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
