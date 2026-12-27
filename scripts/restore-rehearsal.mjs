// Restore rehearsal for operational data (#531).
//
//   node scripts/restore-rehearsal.mjs                      local rehearsal on the synthetic fixture
//   node scripts/restore-rehearsal.mjs --target production  refused
//   node scripts/restore-rehearsal.mjs --fixture f.json --export-manifest m.json --record docs/rehearsals/x.json
//   node scripts/restore-rehearsal.mjs --write-export-manifest      rewrite the committed export manifest
//   node scripts/restore-rehearsal.mjs --revocations r2     re-revoke from the R2 revocation ledger (in-memory fake)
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
import { appendRevocation, listRevocationsSince, reapplyAfterRestore, revocationId, ENTRY_FIELDS } from "../worker/lib/revocation-ledger.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// local-d1 runs the same checks on a dump that went through Wrangler's local
// D1 (seed, export, import into a fresh database): scripts/restore-rehearsal-d1.mjs.
// dump runs them on a `.sql` file from a D1 export (rehearseDump, same module).
export const TARGETS = Object.freeze(["local", "local-d1", "dump", "isolated", "production"]);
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
export const CONFIG_TABLES = Object.freeze(["alert_rules", "watchlists"]);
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
export function userTables(db) {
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

// The ten classes of docs/architecture/recovery.md. Class 10 (caches) is
// rebuilt, not restored.
export const DATA_CLASSES = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

// Recovery time by data class: each class's verification steps are timed on
// their own. The shared dump load is reported once, not charged to any class.
function classTimer(tLoaded, clock) {
  const classMs = {};
  let tc = tLoaded;
  const lap = (cls) => {
    const t = clock();
    for (const c of [].concat(cls)) classMs[c] = (classMs[c] ?? 0) + (t - tc) / [].concat(cls).length;
    tc = t;
  };
  return { classMs, lap, end: () => tc };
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
export function preflight({ fixture, exportManifest: exp, expect, target }) {
  if (!TARGETS.includes(target)) return { status: "refused", reason: "unknown_target", target };
  if (target === "production") return { status: "refused", reason: "production_target", target };
  if (target === "isolated" && !isolatedApproved()) return { status: "refused", reason: "isolated_environment_not_approved", target };
  if (!exp) return { status: "refused", reason: "export_manifest_missing", target };
  // An entry nobody can apply is an event the restore would lose without a word.
  const unknown = [...new Set((fixture.ledger_after_restore_point ?? []).map((e) => e?.kind ?? null).filter((k) => !LEDGER_KINDS.includes(k)))];
  if (unknown.length) return { status: "refused", reason: "ledger_kind_unknown", kinds: unknown, target };
  const v = verifyExport(fixture, exp, expect);
  if (!v.ok) return { status: "refused", reason: "export_manifest_mismatch", mismatches: v.mismatches, target };
  return null;
}

// Kinds of the fixture's corrective ledger that are revocations. In the R2
// form (rehearseWithRevocationLedger) these come from the R2 revocation
// ledger instead of the fixture; deletions and billing stay D1-side.
export const REVOCATION_LEDGER_KINDS = Object.freeze(["session_revoked", "api_key_revoked", "wallet_link_revoked", "identity_unlinked"]);

/** Every kind of corrective-ledger entry that applyCorrective knows how to re-apply. */
export const LEDGER_KINDS = Object.freeze(["account_deleted", "billing_processed", ...REVOCATION_LEDGER_KINDS,
  "config_deleted", "config_updated", "registry_event", "audit_outbox"]);

function applyCorrective(db, ledger) {
  for (const e of ledger) {
    if (e.kind === "account_deleted") {
      db.prepare("DELETE FROM sessions WHERE account_id = ?").run(e.id);
      db.prepare("DELETE FROM api_keys WHERE account_id = ?").run(e.id);
      db.prepare("DELETE FROM accounts WHERE id = ?").run(e.id);
    } else if (e.kind === "session_revoked") db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").run(e.at, e.id);
    else if (e.kind === "api_key_revoked") db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ?").run(e.at, e.id);
    // An event first received after the restore point has no row in the dump: its id is recorded as
    // processed, or the provider's next delivery would be taken as new.
    else if (e.kind === "billing_processed") db.prepare("INSERT INTO billing_events (event_id, processed_at) VALUES (?, ?) ON CONFLICT (event_id) DO UPDATE SET processed_at = excluded.processed_at WHERE processed_at IS NULL").run(e.id, e.at);
    else if (e.kind === "wallet_link_revoked") db.prepare("UPDATE wallet_links SET revoked_at = ? WHERE account_id = ? AND wallet = ? AND revoked_at IS NULL").run(e.at, e.account_id, e.wallet);
    else if (e.kind === "identity_unlinked") db.prepare("DELETE FROM account_identities WHERE provider = ? AND subject = ?").run(e.provider, e.subject);
    // Configuration (alert rules, watchlists): deletions and edits after the restore point.
    else if (e.kind === "config_deleted" && CONFIG_TABLES.includes(e.table)) db.prepare(`DELETE FROM ${e.table} WHERE id = ?`).run(e.id);
    else if (e.kind === "config_updated" && CONFIG_TABLES.includes(e.table) && /^[a-z_]+$/.test(e.column)) db.prepare(`UPDATE ${e.table} SET ${e.column} = ? WHERE id = ?`).run(e.value, e.id);
    // Registry lifecycle events are append-only: re-append the event, then project the status.
    else if (e.kind === "registry_event") {
      db.prepare("INSERT OR IGNORE INTO registry_events (event_id, asset_id, event, at) VALUES (?, ?, ?, ?)").run(e.id, e.asset, e.event, e.at);
      db.prepare("UPDATE registry SET status = ? WHERE id = ?").run(e.event, e.asset);
    }
    // Audit rows written after the restore point come back from the outbox, never invented.
    else if (e.kind === "audit_outbox") db.prepare("INSERT OR IGNORE INTO audit_log (seq, at, action) VALUES (?, ?, ?)").run(e.seq, e.at, e.action);
  }
}

// The post-restore checks. `fullLedger` is what happened after the restore
// point (the truth the checks hold the restored database to), whatever was
// actually re-applied.
function postRestoreChecks({ db, before, fixture, manifest, fullLedger, immutableBad, lap = () => {} }) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, ...(detail ? { detail } : {}) });

  // Measured on the restored dump, before the ledger runs: rows re-appended
  // from the outbox extend a table, they do not change what was restored.
  const bad = immutableBad ?? fixture.immutable_tables.filter((t) => tableHash(db, t) !== manifest[t]);
  add("immutable_hash_mismatch", bad.length === 0, bad.length ? { tables: bad } : null);
  lap([5, 7, 9]); // snapshots, audit_log, evidence_manifest
  // Append-only triggers still enforced, on every row: a trigger that guards only some rows is no guard.
  // Each attempt is rolled back, so a table with a broken trigger is still there for the checks below.
  const open = [];
  for (const { seq } of db.prepare("SELECT seq FROM audit_log").all()) {
    for (const [op, sql] of [["update", "UPDATE audit_log SET action = 'x' WHERE seq = ?"], ["delete", "DELETE FROM audit_log WHERE seq = ?"]]) {
      db.exec("SAVEPOINT probe");
      // Only the trigger's own refusal counts (SQLITE_CONSTRAINT_TRIGGER). Any other error is a broken trigger, not a guard.
      try { db.prepare(sql).run(seq); open.push({ seq, op }); } catch (e) { if (e.errcode !== 1811) open.push({ seq, op, broken: true }); }
      db.exec("ROLLBACK TO probe; RELEASE probe");
    }
  }
  add("append_only_not_enforced", open.length === 0, open.length ? { open } : null);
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
  const revokedIds = new Set(fullLedger.filter((e) => e.kind === "session_revoked" || e.kind === "api_key_revoked").map((e) => e.id));
  const active = [
    ...db.prepare("SELECT id FROM sessions WHERE revoked_at IS NULL").all(),
    ...db.prepare("SELECT id FROM api_keys WHERE revoked_at IS NULL").all(),
  ].map((r) => r.id).filter((id) => revokedIds.has(id));
  add("credential_rerevoked", active.length === 0, active.length ? { active } : null);
  const deleted = fullLedger.filter((e) => e.kind === "account_deleted").map((e) => e.id);
  const readable = deleted.filter((id) => db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(id));
  add("account_redeleted", readable.length === 0, readable.length ? { readable } : null);
  // Held to the ledger, not to the rows: an event with no row would be processed again too.
  const processed = new Set(db.prepare("SELECT event_id FROM billing_events WHERE processed_at IS NOT NULL").all().map((r) => r.event_id));
  const reapplied = fullLedger.filter((e) => e.kind === "billing_processed" && !processed.has(e.id)).map((e) => e.id);
  add("billing_not_reapplied", reapplied.length === 0, reapplied.length ? { reapplied } : null);

  // Coordinated classes (#531): only when the fixture carries them, so older fixtures keep their seven checks.
  const has = (t) => !!db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  if (CONFIG_TABLES.some(has)) {
    const problems = [];
    for (const e of fullLedger) {
      if (e.kind === "config_deleted" && db.prepare(`SELECT 1 FROM ${e.table} WHERE id = ?`).get(e.id)) problems.push(`${e.table}:${e.id} still present`);
      if (e.kind === "config_updated") { const r = db.prepare(`SELECT ${e.column} AS v FROM ${e.table} WHERE id = ?`).get(e.id); if (!r || r.v !== e.value) problems.push(`${e.table}:${e.id} not updated`); }
    }
    add("config_reapplied", problems.length === 0, problems.length ? { problems } : null);
  }
  if (has("registry") && has("registry_events")) {
    const evs = fullLedger.filter((e) => e.kind === "registry_event");
    const problems = [];
    for (const e of evs) if (!db.prepare("SELECT 1 FROM registry_events WHERE event_id = ?").get(e.id)) problems.push(`event ${e.id} missing`);
    const last = new Map();
    for (const r of db.prepare("SELECT asset_id, event FROM registry_events ORDER BY at, event_id").all()) last.set(r.asset_id, r.event);
    for (const [asset, ev] of last) { const row = db.prepare("SELECT status FROM registry WHERE id = ?").get(asset); if (!row || row.status !== ev) problems.push(`registry ${asset} status ${row?.status} ≠ last event ${ev}`); }
    add("registry_reconciled", problems.length === 0, problems.length ? { problems } : null);
  }
  if (fixture.restore_points) {
    // Every table of a coordinated group must come from the same restore point.
    const rc = JSON.parse(fs.readFileSync(path.join(root, "docs/architecture/recovery-classes.json"), "utf8"));
    const mixed = [];
    for (const [gid, g] of Object.entries(rc.groups)) {
      const tables = rc.classes.filter((c) => g.classes.includes(c.id)).flatMap((c) => c.tables).filter((t) => t in fixture.restore_points);
      const points = [...new Set(tables.map((t) => fixture.restore_points[t]))];
      if (points.length > 1) mixed.push({ group: gid, points: Object.fromEntries(tables.map((t) => [t, fixture.restore_points[t]])) });
    }
    add("coordinated_restore_point", mixed.length === 0, mixed.length ? { mixed } : null);
  }
  if (fullLedger.some((e) => e.kind === "audit_outbox")) {
    const missingSeq = fullLedger.filter((e) => e.kind === "audit_outbox").filter((e) => !db.prepare("SELECT 1 FROM audit_log WHERE seq = ? AND action = ?").get(e.seq, e.action)).map((e) => e.seq);
    add("audit_outbox_reappended", missingSeq.length === 0, missingSeq.length ? { missing: missingSeq } : null);
  }
  lap([1, 2]);
  // Identity relationships (#751): only when the dump has the link tables.
  // Coordinated fixtures that predate those tables keep their own checks.
  if (has("wallet_links") && has("account_identities")) {
    const orphaned = [...new Set(db.prepare("PRAGMA foreign_key_check").all().map((r) => r.table))].sort();
    add("relationship_orphaned", orphaned.length === 0, orphaned.length ? { tables: orphaned } : null);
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
  }
  // Audit rows stay attributable when the dump records an actor.
  if (db.prepare("SELECT 1 FROM pragma_table_info('audit_log') WHERE name = 'actor_account_id'").get()) {
    const unattributable = db.prepare("SELECT seq, actor_account_id AS a FROM audit_log WHERE actor_account_id IS NOT NULL").all()
      .filter((r) => !db.prepare("SELECT 1 FROM accounts WHERE id = ?").get(r.a) && !deleted.includes(r.a)).map((r) => r.seq);
    add("audit_actor_unattributable", unattributable.length === 0, unattributable.length ? { seqs: unattributable } : null);
  }
  lap(7);

  return checks;
}

function outcome(checks, target, fixture, t0, tLoaded, tc, classMs, extra = {}) {
  const failed = checks.filter((c) => !c.ok).map((c) => c.name);
  const r3 = (x) => Math.round(x * 1000) / 1000;
  const by_class = Object.keys(classMs).map(Number).sort((a, b) => a - b).map((c) => ({ class: c, verify_ms: r3(classMs[c]) }));
  return {
    status: failed.length ? "failed" : "passed", failed, target, restore_point: fixture.restore_point, checks, ...extra,
    duration_ms: r3(tc - t0),
    load_ms: r3(tLoaded - t0),
    by_class,
    // Classes this fixture does not exercise are named, never reported as 0 ms.
    unmeasured_classes: DATA_CLASSES.filter((c) => !(c in classMs)),
  };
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
  const refused = preflight({ fixture, exportManifest: exp, expect, target });
  if (refused) return refused;
  // The in-memory form never stands in for the Wrangler round trip.
  if (target === "local-d1") return { status: "refused", reason: "local_d1_needs_runner", target };
  if (target === "dump") return { status: "refused", reason: "dump_needs_file", target };
  // Nor for the isolated environment: approving its register row must not turn this into a pass that never contacted it.
  if (target === "isolated") return { status: "refused", reason: "isolated_needs_dump", target };
  const t0 = clock();
  const db = load(fixture);
  const before = load(fixture); // the dump as restored, before the corrective ledger
  const tLoaded = clock();
  return rehearseRestored({ db, before, fixture, manifest, target, skipLedger, clock, t0, tLoaded });
}

/**
 * The corrective ledger and the post-restore checks on a database that has
 * already been restored (`db`), with `before` a second copy of the same
 * restore that the ledger does not touch. Used by rehearse() on an
 * in-memory load and by the local-d1 target on the database Wrangler
 * restored. `extra` is merged into the outcome.
 */
export function rehearseRestored({ db, before, fixture, manifest, target, skipLedger = false, clock = () => performance.now(), t0, tLoaded, extra = {}, extraChecks = [] }) {
  const timer = classTimer(tLoaded, clock);
  const fullLedger = fixture.ledger_after_restore_point ?? [];
  // Immutable tables against the trusted manifest, before the ledger runs.
  const immutableBad = fixture.immutable_tables.filter((t) => tableHash(db, t) !== manifest[t]);
  // Corrective ledger: what happened after the restore point, re-applied.
  applyCorrective(db, skipLedger ? [] : fullLedger);
  timer.lap([1, 2]);
  const checks = [...extraChecks, ...postRestoreChecks({ db, before, fixture, manifest, fullLedger, immutableBad, lap: timer.lap })];
  return outcome(checks, target, fixture, t0, tLoaded, timer.end(), timer.classMs, extra);
}

// ---- the R2 revocation ledger (#531, #751; owner decision 2026-12-16) ----

/** Where each revocation kind lives in the rehearsal fixture's schema. */
export const FIXTURE_TABLES = Object.freeze({
  session: { table: "sessions", user: "account_id", key: ["id"], mode: "mark", column: "revoked_at", time: "iso" },
  api_key: { table: "api_keys", user: "account_id", key: ["id"], mode: "mark", column: "revoked_at", time: "iso" },
  wallet_link: { table: "wallet_links", user: "account_id", key: ["wallet"], mode: "mark", column: "revoked_at", time: "iso" },
  identity_link: { table: "account_identities", user: "account_id", key: ["provider", "subject"], mode: "delete" },
});

/**
 * The fixture's revocations as R2 ledger entries: session ids and identity
 * subjects as digests, user ids looked up in the dump.
 */
export async function revocationEntriesFromFixture(fixture) {
  const owner = (table, match) => fixture.rows[table].find(match)?.[table === "account_identities" ? 2 : 1] ?? null;
  const out = [];
  for (const e of fixture.ledger_after_restore_point ?? []) {
    const base = { revoked_at: e.at, actor_role: "user" };
    if (e.kind === "session_revoked") out.push({ kind: "session", id: await revocationId("session", e.id), user_id: owner("sessions", (r) => r[0] === e.id), ...base, reason_code: "session_revoked" });
    else if (e.kind === "api_key_revoked") out.push({ kind: "api_key", id: e.id, user_id: owner("api_keys", (r) => r[0] === e.id), ...base, reason_code: "api_key_revoked" });
    else if (e.kind === "wallet_link_revoked") out.push({ kind: "wallet_link", id: e.wallet, user_id: e.account_id, ...base, reason_code: "wallet_unlinked" });
    else if (e.kind === "identity_unlinked") out.push({ kind: "identity_link", id: await revocationId("identity_link", `${e.provider}:${e.subject}`), user_id: owner("account_identities", (r) => r[0] === e.provider && r[1] === e.subject), ...base, reason_code: "identity_unlinked" });
  }
  // Canonical field order, as appendRevocation stores it.
  return out.map((x) => Object.fromEntries(ENTRY_FIELDS.map((f) => [f, x[f]])));
}

/** Append the fixture's revocations to a bucket; returns each append result. */
export async function seedRevocationBucket(bucket, fixture, { now = Date.parse(fixture.restore_point) + 30 * 86400000 } = {}) {
  const res = [];
  for (const e of await revocationEntriesFromFixture(fixture)) res.push(await appendRevocation(bucket, e, { now }));
  return res;
}

// node:sqlite behind the D1 binding API that reapplyAfterRestore uses.
function d1Of(db) {
  return {
    prepare(sql) {
      const st = db.prepare(sql);
      const bound = (args) => ({
        async all() { return { results: st.all(...args) }; },
        async run() { return { meta: { changes: Number(st.run(...args).changes) } }; },
      });
      return { bind: (...args) => bound(args), ...bound([]) };
    },
  };
}

/**
 * The R2 form: as rehearse(), but sessions, API keys, wallet links and
 * identities are re-revoked from the R2 revocation ledger in `bucket`
 * (worker/lib/revocation-ledger.js: listRevocationsSince, then
 * reapplyAfterRestore), not from the fixture. Deletions and billing are
 * still re-applied from the fixture's ledger. The checks hold the database
 * to the fixture's full ledger, so a missing, partial or tampered R2 ledger
 * fails them. Adds the check revocation_ledger_verified (no object missing,
 * unreadable, altered or invalid). Async.
 */
export async function rehearseWithRevocationLedger({ fixture, manifest, exportManifest: exp, expect = {}, target = "local", bucket, clock = () => performance.now() }) {
  const refused = preflight({ fixture, exportManifest: exp, expect, target });
  if (refused) return refused;
  if (target !== "local") return { status: "refused", reason: "revocation_form_is_local_only", target };
  if (!bucket) return { status: "refused", reason: "revocation_ledger_missing", target };
  const t0 = clock();
  const db = load(fixture);
  const before = load(fixture);
  const tLoaded = clock();
  const timer = classTimer(tLoaded, clock);
  const fullLedger = fixture.ledger_after_restore_point ?? [];
  const immutableBad = fixture.immutable_tables.filter((t) => tableHash(db, t) !== manifest[t]);
  applyCorrective(db, fullLedger.filter((e) => !REVOCATION_LEDGER_KINDS.includes(e.kind)));
  const read = await listRevocationsSince(bucket, Date.parse(fixture.restore_point));
  const counts = await reapplyAfterRestore(d1Of(db), read.entries, { tables: FIXTURE_TABLES });
  timer.lap([1, 2]);
  const checks = postRestoreChecks({ db, before, fixture, manifest, fullLedger, immutableBad, lap: timer.lap });
  checks.push({ name: "revocation_ledger_verified", ok: read.ok, ...(read.ok ? {} : { detail: { problems: read.problems } }) });
  return outcome(checks, target, fixture, t0, tLoaded, timer.end(), timer.classMs, { revocations: { entries: read.entries.length, problems: read.problems.length, ...counts } });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // "--target=production" is refused, not read as no target at all.
  const equals = process.argv.slice(2).filter((a) => /^--[a-z-]+=/.test(a)).map((a) => a.split("=")[0]);
  if (equals.length) { console.log(JSON.stringify({ status: "refused", reason: "option_needs_a_space", options: equals }, null, 2)); process.exit(1); }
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
  const target = opt("--target", "local");
  let out;
  if (target === "local-d1" || target === "dump" || process.argv.includes("--dump")) {
    // Seed, export and import through Wrangler's local D1, or check a D1 export file: its own entry
    // point (it imports this module), run as a child with the same arguments.
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(process.execPath, [path.join(root, "scripts/restore-rehearsal-d1.mjs"), ...process.argv.slice(2)], { stdio: "inherit" });
    process.exit(r.status ?? 1);
  } else if (opt("--revocations", null) === "r2") {
    // The R2 form, offline: the fixture's revocations are appended to an
    // in-memory R2 fake (the replay suite's bucket, which honours the
    // create-only condition), then read back, verified and re-applied.
    const { R2Bucket } = await import("../test/lib/replay.mjs");
    const bucket = new R2Bucket();
    const seeded = await seedRevocationBucket(bucket, fixture);
    const bad = seeded.filter((r) => r.state !== "stored");
    if (bad.length) { console.log(JSON.stringify({ status: "refused", reason: "revocation_ledger_seed_failed", results: bad }, null, 2)); process.exit(1); }
    out = await rehearseWithRevocationLedger({ fixture, manifest, exportManifest: exp, target, bucket });
  } else out = rehearse({ fixture, manifest, exportManifest: exp, target });
  const record = opt("--record", null);
  if (record) fs.writeFileSync(record, JSON.stringify({ rehearsed_on: new Date().toISOString().slice(0, 10), fixture: path.relative(root, fxPath), ...out }, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.status === "passed" ? 0 : 1);
}
