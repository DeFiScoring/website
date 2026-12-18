#!/usr/bin/env node
// Revocation-after-restore probe for #751 (evidence G8). Offline, synthetic.
// ----------------------------------------------------------------------------
// Builds a local SQLite database from every shipped migration, links a second
// wallet with a session, takes a backup, applies the unlink's own effect (the
// DELETE in worker/handlers/wallets.js plus its session trigger), then opens
// the backup as a restore would.
//
// #751 requires a revoked link to stay unusable after a restore until a
// current decision is proven. Exit 0 when that holds; exit 1, with the
// evidence, when the restored database brings the link or its session back.
//
//   node --no-warnings scripts/verification/revocation-restore-probe.mjs [--json]
// ----------------------------------------------------------------------------
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rev751-"));
const live = path.join(dir, "live.db"), backup = path.join(dir, "backup.db");
const files = fs.readdirSync(path.join(root, "migrations")).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();

const db = new DatabaseSync(live);
for (const f of files) db.exec(fs.readFileSync(path.join(root, "migrations", f), "utf8"));

const A = "0x00000000000000000000000000000000000000a1", B = "0x00000000000000000000000000000000000000b2", T0 = 1765000000000;
db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u1', ?, ?, ?)").run(A, T0, T0);
for (const [w, primary] of [[A, 1], [B, 0]]) {
  db.prepare(`INSERT INTO wallet_connections (user_id, wallet_address, signature, message_hash, is_primary, connected_at, last_seen_at)
    VALUES ('u1', ?, 'sig', 'mh', ?, ?, ?)`).run(w, primary, T0, T0);
}
db.prepare(`INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at)
  VALUES ('s_b', 'u1', ?, ?, ?, ?)`).run(B, T0, T0 + 86_400_000, T0);
db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`); // the backup predates the unlink

// The unlink's effect on main: the row is deleted; the trigger deletes the wallet's sessions.
db.prepare("DELETE FROM wallet_connections WHERE user_id = 'u1' AND wallet_address = ? COLLATE NOCASE AND is_primary = 0").run(B);

const state = (d) => ({
  link_present: !!d.prepare("SELECT 1 FROM wallet_connections WHERE wallet_address = ? COLLATE NOCASE").get(B),
  session_present: !!d.prepare("SELECT 1 FROM sessions WHERE id = 's_b'").get(),
  revocation_records: d.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'
    AND (name LIKE '%revoc%' OR name LIKE '%unlink%' OR name LIKE '%tombstone%' OR name LIKE '%restriction%')`).all().map((r) => r.name),
});
const afterUnlink = state(db);
db.close();
const restored = new DatabaseSync(backup);
const afterRestore = state(restored);
restored.close();
fs.rmSync(dir, { recursive: true, force: true });

const holds = !afterRestore.link_present && !afterRestore.session_present;
const out = { migrations: files.length, after_unlink: afterUnlink, after_restore: afterRestore, holds,
  finding: holds ? "a revoked link stays revoked after restore"
    : "restoring a pre-unlink backup brings back the revoked link and its session; no revocation record exists outside the deleted rows" };
if (process.argv.includes("--json")) console.log(JSON.stringify(out, null, 2));
else {
  console.log(`migrations applied: ${out.migrations}`);
  console.log(`after unlink:  link ${afterUnlink.link_present ? "present" : "absent"}, session ${afterUnlink.session_present ? "present" : "absent"}`);
  console.log(`after restore: link ${afterRestore.link_present ? "present" : "absent"}, session ${afterRestore.session_present ? "present" : "absent"}`);
  console.log(`revocation records: ${afterRestore.revocation_records.join(", ") || "none"}`);
  console.log((holds ? "HOLDS  " : "GAP    ") + out.finding);
}
process.exit(holds ? 0 : 1);
