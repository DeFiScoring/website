// Fixture-only glue between a restore rehearsal (scripts/node-manifest-check.mjs,
// rehearseRestore) and the credential reference table (#210, migration 0033).
//
// Nothing here is product code. It shows the order a non-production restore
// has to follow so a revocation made after the backup survives it:
//
//   1. snapshotTables(db, tables)        the backup: rows as they were before revocation
//   2. restoreInto(fresh, snap)          a point-in-time restore: a freshly migrated
//                                        database holding exactly the backup's rows
//                                        (a restore replaces the database; the
//                                        table's update/delete triggers never fire)
//   3. applyRehearsalStates(db, r, t)    the rehearsal's credential states, applied
//                                        through the table's own lifecycle edges,
//                                        downgrade-only
//
// Step 3 is the guard. Without it, step 2 brings a revoked reference back to
// `active`, and because the secret value still exists in the secret store the
// fingerprint matches and the reference resolves again.

export const RESTORE_TABLES = Object.freeze(["chains", "providers", "provider_endpoints", "chain_credentials"]);

export async function snapshotTables(db, tables = RESTORE_TABLES) {
  const snap = {};
  for (const t of tables) snap[t] = ((await db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()).results || []).map((r) => ({ ...r }));
  return snap;
}

/**
 * Load a snapshot into a freshly migrated database (parents first). The same
 * migrations seed the same registry rows, so parent rows already present are
 * kept; credential rows must load exactly (the fresh table is empty).
 */
export async function restoreInto(fresh, snap) {
  for (const [t, rows] of Object.entries(snap)) {
    const verb = t === "chain_credentials" ? "INSERT" : "INSERT OR IGNORE";
    for (const r of rows) {
      const cols = Object.keys(r);
      await fresh.prepare(`${verb} INTO ${t} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`)
        .bind(...cols.map((c) => r[c])).run();
    }
  }
  return fresh;
}

// The table's lifecycle edges (trg_chain_credentials_transition): how to reach
// a lower state from a live one. Retired is reached through retiring; a
// pending reference cannot retire, so it is revoked instead (stricter).
const PATH = {
  retired: { active: ["retiring", "retired"], retiring: ["retired"], pending_verification: ["revoked"] },
  revoked: { active: ["revoked"], retiring: ["revoked"], pending_verification: ["revoked"] },
};

/**
 * Apply the rehearsal's credential states to the restored table. Only ever
 * lowers a reference; a reference the rehearsal calls active keeps the
 * restored row's state, and a retired or revoked row is left as it is (the
 * table refuses to raise it anyway). Returns the changes for the ledger.
 */
export async function applyRehearsalStates(db, rehearsal, now) {
  if (!rehearsal || !rehearsal.ok) throw new Error("no_rehearsal");
  const changed = [];
  for (const c of rehearsal.restored.credential_refs || []) {
    if (c.state === "active") continue;
    const row = await db.prepare("SELECT state FROM chain_credentials WHERE ref = ?").bind(c.ref).first();
    const steps = row && PATH[c.state] && PATH[c.state][row.state];
    if (!steps) continue;
    for (const s of steps) {
      const col = s === "revoked" ? "revoked_at" : s === "retired" ? "retired_at" : null;
      await db.prepare(`UPDATE chain_credentials SET state = ?${col ? `, ${col} = ?` : ""} WHERE ref = ?`)
        .bind(...(col ? [s, now, c.ref] : [s, c.ref])).run();
    }
    changed.push({ ref: c.ref, from: row.state, to: steps[steps.length - 1] });
  }
  return changed;
}

/**
 * Owner decision 2026-12-10 (2a): revoking a reference also deletes its secret
 * value from the secret store. Deleting is safe only when no other live
 * reference names the same secret (the schema does not make secret_name
 * unique). Returns the live refs that would lose their value; [] = safe.
 */
export async function secretSharedByLive(db, ref) {
  const row = await db.prepare("SELECT secret_name FROM chain_credentials WHERE ref = ?").bind(ref).first();
  if (!row) return [];
  return ((await db.prepare("SELECT ref FROM chain_credentials WHERE secret_name = ? AND ref <> ? AND state IN ('pending_verification','active','retiring') ORDER BY ref")
    .bind(row.secret_name, ref).all()).results || []).map((r) => r.ref);
}

/** Fixture stand-in for `wrangler secret delete`: the value leaves the secret store. */
export function deleteSecret(secrets, name) {
  const had = Object.prototype.hasOwnProperty.call(secrets, name);
  delete secrets[name];
  return had;
}
