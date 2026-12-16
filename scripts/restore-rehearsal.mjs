// Restore rehearsal for operational data (#531).
//
//   node scripts/restore-rehearsal.mjs                      local rehearsal on the synthetic fixture
//   node scripts/restore-rehearsal.mjs --target production  refused
//   node scripts/restore-rehearsal.mjs --fixture f.json --export-manifest m.json --record docs/rehearsals/x.json
//   node scripts/restore-rehearsal.mjs --write-export-manifest      rewrite the committed export manifest
//
// Offline: verifies the dump against its versioned, checksummed export
// manifest (refused on any mismatch, before anything is restored), restores
// it into an in-memory SQLite database, re-applies the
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
  "relationship_orphaned", "link_rerevoked", "audit_actor_unattributable",
]);

// Export manifest (#531): what a dump used for restore must carry. Versioned
// (format), tied to a schema version and the migration ledger head read from
// the dump itself, with a row count and hash per table and a checksum of the
// whole dump. Diagnostics name kinds, tables and version strings only, never
// row values.
export const EXPORT_FORMAT = "restore-export/1";
export const LEDGER_TABLE = "d1_migrations";
const DEFAULT_EXPORT_MANIFEST = "test/fixtures/restore-rehearsal/export-manifest.json";

const sha = (s) => createHash("sha256").update(s).digest("hex");
export function tableHash(db, table) {
  // Ordered by every column, so the hash does not depend on insert order.
  const n = db.prepare(`SELECT COUNT(*) AS n FROM pragma_table_info('${table}')`).get().n;
  const rows = db.prepare(`SELECT * FROM ${table} ORDER BY ${Array.from({ length: n }, (_, i) => i + 1).join(", ")}`).all();
  return sha(JSON.stringify(rows.map((r) => Object.values(r))));
}

/** Hashes of the immutable tables as the fixture states them (the manifest). */
export function manifestOf(fixture) {
  const db = load(fixture);
  return Object.fromEntries(fixture.immutable_tables.map((t) => [t, tableHash(db, t)]));
}

// A dump is imported with foreign keys off (as a SQL dump import does);
// they are switched on afterwards, so cascades apply to the corrective
// ledger and foreign_key_check reports what the dump itself broke.
function load(fixture) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = OFF");
  for (const s of fixture.schema) db.exec(s);
  for (const [t, rows] of Object.entries(fixture.rows)) {
    for (const r of rows) db.prepare(`INSERT INTO ${t} VALUES (${r.map(() => "?").join(", ")})`).run(...r);
  }
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

const canon = (v) => JSON.stringify(v, (k, x) => (x && typeof x === "object" && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((key) => [key, x[key]])) : x));
/** Checksum of the dump as exported: schema statements and every row. */
export function dumpChecksum(fixture) {
  return sha(canon({ schema: fixture.schema, rows: fixture.rows }));
}
function ledgerHead(db) {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(LEDGER_TABLE);
  if (!has) return null;
  return db.prepare(`SELECT name FROM ${LEDGER_TABLE} ORDER BY id DESC LIMIT 1`).get()?.name ?? null;
}
function userTables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
}

/** The manifest written beside an export, from the dump as exported. */
export function exportManifest(fixture) {
  const db = load(fixture);
  const tables = Object.fromEntries(userTables(db).map((t) => [t, {
    rows: db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n, sha256: tableHash(db, t),
  }]));
  return {
    format: EXPORT_FORMAT, schema_version: fixture.schema_version ?? null, ledger_head: ledgerHead(db),
    restore_point: fixture.restore_point, dump_sha256: dumpChecksum(fixture), tables,
  };
}

/**
 * Check a dump against its export manifest, and the manifest against what
 * the restoring code expects ({ schema_version, ledger_head }). Returns
 * { ok, mismatches: [{ kind, table?, expected?, actual? }] }; versions are
 * named, row values never are.
 */
export function verifyExport(fixture, manifest, expect = {}) {
  const m = [];
  if (!manifest || manifest.format !== EXPORT_FORMAT) {
    return { ok: false, mismatches: [{ kind: "format_unsupported", expected: EXPORT_FORMAT, actual: manifest?.format ?? null }] };
  }
  const actual = exportManifest(fixture);
  if (manifest.dump_sha256 !== actual.dump_sha256) m.push({ kind: "dump_checksum_mismatch" });
  if (manifest.schema_version !== actual.schema_version) m.push({ kind: "schema_version_mismatch", expected: manifest.schema_version, actual: actual.schema_version });
  if (actual.ledger_head === null) m.push({ kind: "ledger_missing" });
  else if (manifest.ledger_head !== actual.ledger_head) m.push({ kind: "ledger_head_mismatch", expected: manifest.ledger_head, actual: actual.ledger_head });
  if (manifest.restore_point !== actual.restore_point) m.push({ kind: "restore_point_mismatch", expected: manifest.restore_point, actual: actual.restore_point });
  for (const t of Object.keys(manifest.tables || {})) {
    if (!actual.tables[t]) m.push({ kind: "table_missing", table: t });
    else if (actual.tables[t].rows !== manifest.tables[t].rows) m.push({ kind: "table_row_count_mismatch", table: t, expected: manifest.tables[t].rows, actual: actual.tables[t].rows });
    else if (actual.tables[t].sha256 !== manifest.tables[t].sha256) m.push({ kind: "table_hash_mismatch", table: t });
  }
  for (const t of Object.keys(actual.tables)) if (!(manifest.tables || {})[t]) m.push({ kind: "table_unlisted", table: t });
  if (expect.schema_version !== undefined && manifest.schema_version !== expect.schema_version) m.push({ kind: "schema_version_unexpected", expected: expect.schema_version, actual: manifest.schema_version });
  if (expect.ledger_head !== undefined && manifest.ledger_head !== expect.ledger_head) m.push({ kind: "ledger_head_unexpected", expected: expect.ledger_head, actual: manifest.ledger_head });
  return { ok: m.length === 0, mismatches: m };
}

function isolatedApproved() {
  const reg = JSON.parse(fs.readFileSync(path.join(root, "docs/architecture/prerequisites.json"), "utf8"));
  const row = (reg.rows || []).find((r) => r && r.id === "isolated-environment");
  return row?.status === "approved";
}

/**
 * rehearse({ fixture, manifest, exportManifest, expect, target, clock }) → { status, target, checks, duration_ms, ... }
 * `manifest` is the trusted hash list of the immutable tables (from before
 * any tampering); the dump in `fixture` is what is restored, and
 * `exportManifest` is the versioned, checksummed manifest written with it.
 * A missing or mismatching export manifest refuses the restore before
 * anything is loaded. `skipLedger` is a naive restore without the corrective
 * ledger; tests use it to show the checks are not vacuous.
 */
export function rehearse({ fixture, manifest, exportManifest: exp, expect = {}, target = "local", skipLedger = false, clock = () => performance.now() }) {
  if (!TARGETS.includes(target)) return { status: "refused", reason: "unknown_target", target };
  if (target === "production") return { status: "refused", reason: "production_target", target };
  if (target === "isolated" && !isolatedApproved()) return { status: "refused", reason: "isolated_environment_not_approved", target };
  if (!exp) return { status: "refused", reason: "export_manifest_missing", target };
  const v = verifyExport(fixture, exp, expect);
  if (!v.ok) return { status: "refused", reason: "export_manifest_mismatch", mismatches: v.mismatches, target };
  const t0 = clock();
  const db = load(fixture);
  const before = load(fixture); // the dump as restored, before the corrective ledger
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, ...(detail ? { detail } : {}) });

  // Corrective ledger: what happened after the restore point, re-applied.
  const ledger = skipLedger ? [] : (fixture.ledger_after_restore_point ?? []);
  const fullLedger = fixture.ledger_after_restore_point ?? [];
  for (const e of ledger) {
    if (e.kind === "account_deleted") {
      db.prepare("DELETE FROM sessions WHERE account_id = ?").run(e.id);
      db.prepare("DELETE FROM api_keys WHERE account_id = ?").run(e.id);
      db.prepare("DELETE FROM accounts WHERE id = ?").run(e.id);
    } else if (e.kind === "session_revoked") db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").run(e.at, e.id);
    else if (e.kind === "api_key_revoked") db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ?").run(e.at, e.id);
    else if (e.kind === "billing_processed") db.prepare("UPDATE billing_events SET processed_at = ? WHERE event_id = ? AND processed_at IS NULL").run(e.at, e.id);
    else if (e.kind === "wallet_link_revoked") db.prepare("UPDATE wallet_links SET revoked_at = ? WHERE account_id = ? AND wallet = ? AND revoked_at IS NULL").run(e.at, e.account_id, e.wallet);
    else if (e.kind === "identity_unlinked") db.prepare("DELETE FROM account_identities WHERE provider = ? AND subject = ?").run(e.provider, e.subject);
  }

  // Immutable tables against the trusted manifest.
  const bad = fixture.immutable_tables.filter((t) => tableHash(db, t) !== manifest[t]);
  add("immutable_hash_mismatch", bad.length === 0, bad.length ? { tables: bad } : null);
  // Append-only triggers still enforced.
  let enforced = true;
  try { db.prepare("UPDATE audit_log SET action = 'x' WHERE seq = 1").run(); enforced = false; } catch { /* refused, as it must be */ }
  try { db.prepare("DELETE FROM audit_log WHERE seq = 1").run(); enforced = false; } catch { /* refused */ }
  add("append_only_not_enforced", enforced);
  // Snapshots reconstruct: every evidence reference resolves.
  const known = new Set(db.prepare("SELECT digest FROM evidence_manifest").all().map((r) => r.digest));
  const missing = db.prepare("SELECT id, evidence_refs FROM snapshots").all()
    .filter((s) => JSON.parse(s.evidence_refs).some((d) => !known.has(d))).map((s) => s.id);
  add("snapshot_evidence_missing", missing.length === 0, missing.length ? { snapshots: missing } : null);
  // Audit continuous.
  const seqs = db.prepare("SELECT seq FROM audit_log ORDER BY seq").all().map((r) => r.seq);
  add("audit_gap", seqs.every((s, i) => s === i + 1));
  // No revoked credential active; no deleted account readable; no billing re-applied.
  const revokedIds = new Set(fullLedger.filter((e) => e.kind === "session_revoked" || e.kind === "api_key_revoked").map((e) => e.id));
  const active = [
    ...db.prepare("SELECT id FROM sessions WHERE revoked_at IS NULL").all(),
    ...db.prepare("SELECT id FROM api_keys WHERE revoked_at IS NULL").all(),
  ].map((r) => r.id).filter((id) => revokedIds.has(id));
  add("credential_rerevoked", active.length === 0, active.length ? { active } : null);
  const deleted = fullLedger.filter((e) => e.kind === "account_deleted").map((e) => e.id);
  const readable = deleted.filter((id) => db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(id));
  add("account_redeleted", readable.length === 0, readable.length ? { readable } : null);
  const replay = db.prepare("SELECT event_id FROM billing_events WHERE processed_at IS NULL").all().map((r) => r.event_id);
  const reapplied = replay.filter((id) => fullLedger.some((e) => e.kind === "billing_processed" && e.id === id));
  add("billing_not_reapplied", reapplied.length === 0, reapplied.length ? { reapplied } : null);
  // Identity relationships (#751): accounts ↔ sessions, keys, wallet links,
  // identities. No row points at an account that is not there.
  const orphaned = [...new Set(db.prepare("PRAGMA foreign_key_check").all().map((r) => r.table))].sort();
  add("relationship_orphaned", orphaned.length === 0, orphaned.length ? { tables: orphaned } : null);
  // Links revoked before the restore point stay revoked; links revoked or
  // identities unlinked after it are revoked or unlinked again.
  const linkKey = (a, w) => `${a}/${w}`;
  const activeLinks = new Set(db.prepare("SELECT account_id, wallet FROM wallet_links WHERE revoked_at IS NULL").all().map((r) => linkKey(r.account_id, r.wallet)));
  const mustBeRevoked = [
    ...before.prepare("SELECT account_id, wallet FROM wallet_links WHERE revoked_at IS NOT NULL").all().map((r) => linkKey(r.account_id, r.wallet)),
    ...fullLedger.filter((e) => e.kind === "wallet_link_revoked").map((e) => linkKey(e.account_id, e.wallet)),
  ].filter((k) => activeLinks.has(k));
  const relinked = fullLedger.filter((e) => e.kind === "identity_unlinked")
    .filter((e) => db.prepare("SELECT 1 FROM account_identities WHERE provider = ? AND subject = ?").get(e.provider, e.subject))
    .map((e) => `${e.provider}/${e.subject}`);
  add("link_rerevoked", mustBeRevoked.length === 0 && relinked.length === 0,
    mustBeRevoked.length || relinked.length ? { wallet_links_active: mustBeRevoked, identities_linked: relinked } : null);
  // Audit rows stay attributable: every actor is a live account or one the
  // ledger deleted (the audit row outlives the account; it is never dropped).
  const unattributable = db.prepare("SELECT seq, actor_account_id AS a FROM audit_log WHERE actor_account_id IS NOT NULL").all()
    .filter((r) => !db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(r.a) && !deleted.includes(r.a)).map((r) => r.seq);
  add("audit_actor_unattributable", unattributable.length === 0, unattributable.length ? { seqs: unattributable } : null);

  const failed = checks.filter((c) => !c.ok).map((c) => c.name);
  return { status: failed.length ? "failed" : "passed", failed, target, restore_point: fixture.restore_point, checks, duration_ms: Math.round((clock() - t0) * 1000) / 1000 };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opt = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const fxPath = opt("--fixture", path.join(root, "test/fixtures/restore-rehearsal/fixture.json"));
  const fixture = JSON.parse(fs.readFileSync(fxPath, "utf8"));
  const expPath = opt("--export-manifest", path.join(root, DEFAULT_EXPORT_MANIFEST));
  if (process.argv.includes("--write-export-manifest")) {
    fs.writeFileSync(expPath, JSON.stringify(exportManifest(fixture), null, 2) + "\n");
    console.log(`wrote ${path.relative(root, expPath)}`);
    process.exit(0);
  }
  const exp = fs.existsSync(expPath) ? JSON.parse(fs.readFileSync(expPath, "utf8")) : null;
  // The trusted immutable-table hashes come from the committed export
  // manifest, not from the dump being restored.
  const manifest = exp ? Object.fromEntries(fixture.immutable_tables.map((t) => [t, exp.tables?.[t]?.sha256])) : {};
  const out = rehearse({ fixture, manifest, exportManifest: exp, target: opt("--target", "local") });
  const record = opt("--record", null);
  if (record) fs.writeFileSync(record, JSON.stringify({ rehearsed_on: new Date().toISOString().slice(0, 10), fixture: path.relative(root, fxPath), ...out }, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.status === "passed" ? 0 : 1);
}
