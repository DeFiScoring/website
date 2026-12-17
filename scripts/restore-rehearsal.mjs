// Restore rehearsal for operational data (#531).
//
//   node scripts/restore-rehearsal.mjs                      local rehearsal on the synthetic fixture
//   node scripts/restore-rehearsal.mjs --target production  refused
//   node scripts/restore-rehearsal.mjs --fixture f.json --record docs/rehearsals/x.json
//
// Offline: restores a dump into an in-memory SQLite database, re-applies the
// corrective ledger of what happened after the restore point, and runs the
// post-restore checks of docs/architecture/recovery.md. Never contacts a
// deployed database. Production is refused; the isolated target is refused
// until its register row is approved.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const TARGETS = Object.freeze(["local", "isolated", "production"]);
export const CHECKS = Object.freeze([
  "immutable_hash_mismatch", "append_only_not_enforced", "snapshot_evidence_missing", "audit_gap",
  "credential_rerevoked", "account_redeleted", "billing_not_reapplied",
]);

const sha = (s) => createHash("sha256").update(s).digest("hex");
export function tableHash(db, table) {
  const rows = db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all();
  return sha(JSON.stringify(rows.map((r) => Object.values(r))));
}

/** Hashes of the immutable tables as the fixture states them (the manifest). */
export function manifestOf(fixture) {
  const db = load(fixture);
  return Object.fromEntries(fixture.immutable_tables.map((t) => [t, tableHash(db, t)]));
}

function load(fixture) {
  const db = new DatabaseSync(":memory:");
  for (const s of fixture.schema) db.exec(s);
  for (const [t, rows] of Object.entries(fixture.rows)) {
    for (const r of rows) db.prepare(`INSERT INTO ${t} VALUES (${r.map(() => "?").join(", ")})`).run(...r);
  }
  return db;
}

function isolatedApproved() {
  const reg = JSON.parse(fs.readFileSync(path.join(root, "docs/architecture/prerequisites.json"), "utf8"));
  const row = (reg.rows || []).find((r) => r && r.id === "isolated-environment");
  return row?.status === "approved";
}

/**
 * rehearse({ fixture, manifest, target, clock }) → { status, target, checks, duration_ms, ... }
 * `manifest` is the trusted hash list (from before any tampering); the dump
 * in `fixture` is what is restored.
 */
// The ten classes of docs/architecture/recovery.md. Class 10 (caches) is
// rebuilt, not restored.
export const DATA_CLASSES = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

export function rehearse({ fixture, manifest, target = "local", clock = () => performance.now() }) {
  if (!TARGETS.includes(target)) return { status: "refused", reason: "unknown_target", target };
  if (target === "production") return { status: "refused", reason: "production_target", target };
  if (target === "isolated" && !isolatedApproved()) return { status: "refused", reason: "isolated_environment_not_approved", target };
  const t0 = clock();
  const db = load(fixture);
  const tLoaded = clock();
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, ...(detail ? { detail } : {}) });
  // Recovery time by data class (docs/architecture/recovery.md table): each
  // class's verification steps are timed on their own; the shared dump load
  // is reported once, not charged to any class.
  const classMs = {};
  let tc = tLoaded;
  const lap = (cls) => { const t = clock(); for (const c of [].concat(cls)) classMs[c] = (classMs[c] ?? 0) + (t - tc) / [].concat(cls).length; tc = t; };

  // Corrective ledger: what happened after the restore point, re-applied.
  const ledger = fixture.ledger_after_restore_point ?? [];
  for (const e of ledger) {
    if (e.kind === "account_deleted") {
      db.prepare("DELETE FROM sessions WHERE account_id = ?").run(e.id);
      db.prepare("DELETE FROM api_keys WHERE account_id = ?").run(e.id);
      db.prepare("DELETE FROM accounts WHERE id = ?").run(e.id);
    } else if (e.kind === "session_revoked") db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").run(e.at, e.id);
    else if (e.kind === "api_key_revoked") db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ?").run(e.at, e.id);
    else if (e.kind === "billing_processed") db.prepare("UPDATE billing_events SET processed_at = ? WHERE event_id = ? AND processed_at IS NULL").run(e.at, e.id);
  }
  lap([1, 2]);

  // Immutable tables against the trusted manifest.
  const bad = fixture.immutable_tables.filter((t) => tableHash(db, t) !== manifest[t]);
  add("immutable_hash_mismatch", bad.length === 0, bad.length ? { tables: bad } : null);
  lap([5, 7, 9]); // snapshots, audit_log, evidence_manifest
  // Append-only triggers still enforced.
  let enforced = true;
  try { db.prepare("UPDATE audit_log SET action = 'x' WHERE seq = 1").run(); enforced = false; } catch { /* refused, as it must be */ }
  try { db.prepare("DELETE FROM audit_log WHERE seq = 1").run(); enforced = false; } catch { /* refused */ }
  add("append_only_not_enforced", enforced);
  lap(7);
  // Snapshots reconstruct: every evidence reference resolves.
  const known = new Set(db.prepare("SELECT digest FROM evidence_manifest").all().map((r) => r.digest));
  const missing = db.prepare("SELECT id, evidence_refs FROM snapshots").all()
    .filter((s) => JSON.parse(s.evidence_refs).some((d) => !known.has(d))).map((s) => s.id);
  add("snapshot_evidence_missing", missing.length === 0, missing.length ? { snapshots: missing } : null);
  lap([5, 9]);
  // Audit continuous.
  const seqs = db.prepare("SELECT seq FROM audit_log ORDER BY seq").all().map((r) => r.seq);
  add("audit_gap", seqs.every((s, i) => s === i + 1));
  lap(7);
  // No revoked credential active; no deleted account readable; no billing re-applied.
  const revokedIds = new Set(ledger.filter((e) => /_revoked$/.test(e.kind)).map((e) => e.id));
  const active = [
    ...db.prepare("SELECT id FROM sessions WHERE revoked_at IS NULL").all(),
    ...db.prepare("SELECT id FROM api_keys WHERE revoked_at IS NULL").all(),
  ].map((r) => r.id).filter((id) => revokedIds.has(id));
  add("credential_rerevoked", active.length === 0, active.length ? { active } : null);
  const deleted = ledger.filter((e) => e.kind === "account_deleted").map((e) => e.id);
  const readable = deleted.filter((id) => db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(id));
  add("account_redeleted", readable.length === 0, readable.length ? { readable } : null);
  const replay = db.prepare("SELECT event_id FROM billing_events WHERE processed_at IS NULL").all().map((r) => r.event_id);
  const reapplied = replay.filter((id) => ledger.some((e) => e.kind === "billing_processed" && e.id === id));
  add("billing_not_reapplied", reapplied.length === 0, reapplied.length ? { reapplied } : null);

  lap([1, 2]);
  const failed = checks.filter((c) => !c.ok).map((c) => c.name);
  const r3 = (x) => Math.round(x * 1000) / 1000;
  const by_class = Object.keys(classMs).map(Number).sort((a, b) => a - b).map((c) => ({ class: c, verify_ms: r3(classMs[c]) }));
  return {
    status: failed.length ? "failed" : "passed", failed, target, restore_point: fixture.restore_point, checks,
    duration_ms: r3(tc - t0),
    load_ms: r3(tLoaded - t0),
    by_class,
    // Classes this fixture does not exercise are named, never reported as 0 ms.
    unmeasured_classes: DATA_CLASSES.filter((c) => !(c in classMs)),
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opt = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const fxPath = opt("--fixture", path.join(root, "test/fixtures/restore-rehearsal/fixture.json"));
  const fixture = JSON.parse(fs.readFileSync(fxPath, "utf8"));
  const out = rehearse({ fixture, manifest: manifestOf(fixture), target: opt("--target", "local") });
  const record = opt("--record", null);
  if (record) fs.writeFileSync(record, JSON.stringify({ rehearsed_on: new Date().toISOString().slice(0, 10), fixture: path.relative(root, fxPath), ...out }, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.status === "passed" ? 0 : 1);
}
