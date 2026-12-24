// worker/lib/revocation-outbox.js
// ----------------------------------------------------------------------------
// Copies queued revocations to the R2 ledger (#751, #531). Contract:
// docs/architecture/recovery.md, "Revocation ledger in R2".
//
// Triggers (migration 0076) queue a revocation in the same write that revokes,
// so no handler can forget one, and a failed bucket never blocks someone from
// signing out or revoking a key. This job then writes each entry with
// appendRevocation() and removes the row only when the ledger holds exactly
// that entry. A crash between the two repeats the same content-addressed key.
//
// Off until the owner binds REVOCATION_LEDGER. Logs and results carry counts
// and codes, never a session id, an identity or an account.
// ----------------------------------------------------------------------------

import { appendRevocation, revocationId, APPEND_STATE } from "./revocation-ledger.js";

export const REVOCATION_JOB = "revocation-ledger";
export const BATCH = 100;

const REASON = Object.freeze({ session: "session_ended", api_key: "api_key_revoked", wallet_link: "wallet_unlinked", identity_link: "identity_unlinked" });

export async function flushRevocations(env, { now = Date.now(), limit = BATCH } = {}) {
  const bucket = env.REVOCATION_LEDGER, db = env.HEALTH_DB;
  if (!bucket) return { ok: true, skipped: true, reason: "ledger_not_bound" };
  if (!db) return { ok: false, reason: "no HEALTH_DB binding" };
  // From here on the triggers queue. What was revoked before is not in the ledger.
  await db.prepare("INSERT INTO revocation_ledger_state (id, enabled_at) VALUES (1, ?) ON CONFLICT (id) DO NOTHING").bind(now).run();

  const { results = [] } = await db.prepare("SELECT * FROM revocation_outbox ORDER BY attempts, seq LIMIT ?").bind(limit).all();
  const errors = {};
  let recorded = 0;
  for (const row of results) {
    const out = await appendRevocation(bucket, {
      kind: row.kind, id: await revocationId(row.kind, row.raw_id), user_id: row.user_id,
      revoked_at: new Date(row.revoked_at).toISOString(), reason_code: REASON[row.kind], actor_role: "unrecorded",
    }, { now }).catch(() => ({ state: APPEND_STATE.WRITE_FAILED }));
    if (out.state === APPEND_STATE.STORED || (out.state === APPEND_STATE.EXISTS && out.same_content)) {
      await db.prepare("DELETE FROM revocation_outbox WHERE seq = ?").bind(row.seq).run();
      recorded++;
      continue;
    }
    const code = out.state === APPEND_STATE.EXISTS ? "key_holds_other_content" : out.state === APPEND_STATE.REJECTED ? out.reasons[0].split(":")[0] : out.state;
    errors[code] = (errors[code] || 0) + 1;
    await db.prepare("UPDATE revocation_outbox SET attempts = attempts + 1, last_error = ? WHERE seq = ?").bind(code, row.seq).run();
  }
  const left = await db.prepare("SELECT COUNT(*) AS n, MIN(revoked_at) AS oldest FROM revocation_outbox").first();
  const failed = Object.keys(errors).length > 0;
  if (failed) console.error("[revocation-ledger] not recorded:", JSON.stringify({ errors, pending: left.n }));
  return { ok: !failed, processed: recorded, recorded, pending: left.n, oldest_pending_ms: left.oldest == null ? null : Math.max(0, now - left.oldest), ...(failed ? { reason: "ledger_write_failed", errors } : {}) };
}
