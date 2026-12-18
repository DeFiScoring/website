// worker/lib/pro/distribution.js
// ----------------------------------------------------------------------------
// Expiring recipient access, history and corrections for issued copies (#781).
// Files are served only through the Worker (never a public R2 URL) with
// no-store headers; permission is rechecked on every retrieval, conditional
// requests included. Nothing is ever sent to an external destination.
//
//   createGrant(db, { artifact_id, recipient_ref, expires_at, now, random })  → { token } (token shown once)
//   revokeGrant(db, { grant_id, now })
//   retrieve(db, r2, { artifact_id, format, token, if_none_match, now })      → HTTP-shaped { status, headers, body }
//   correct(db, { artifact_id, replacement_id, kind, reason, now })           links old digest → replacement; notices
//   history(db, { artifact_id, token, now })                                  authorized historical view
//   reconcileAfterRestore(db, revocationLog)                                  re-apply revocations newer than the backup
// ----------------------------------------------------------------------------

import { sha256Hex } from "../../../assets/js/pro/canon.js";
import { instant, stillValid } from "./instant.js";

export const DOWNLOADED_COPY_LIMITATION =
  "Copies that were already downloaded cannot be recalled or deleted by DeFi Scoring. This notice marks them as superseded.";
const NO_STORE = { "cache-control": "no-store, private", "pragma": "no-cache", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const MIME = { pdf: "application/pdf", csv: "text/csv; charset=utf-8", json: "application/json; charset=utf-8" };

const grantIdOf = (token) => "gr_" + sha256Hex("grant:" + token).slice(0, 32);
// A denied, expired, revoked or withdrawn reader gets one indistinguishable answer.
const DENIED = { status: 404, headers: { ...NO_STORE }, body: null };

export async function createGrant(db, { artifact_id, book_id, recipient_ref, expires_at, now, random }) {
  const exp = instant(expires_at);
  if (!exp) return { ok: false, reason: "invalid_expiry" };
  if (!stillValid(exp, now)) return { ok: false, reason: "expiry_not_in_future" };
  const tok = random();
  const grant_id = grantIdOf(tok);
  await db.prepare(`INSERT INTO pro_access_grants (grant_id, artifact_id, book_id, recipient_ref, expires_at, created_at) VALUES (?,?,?,?,?,?)`)
    .bind(grant_id, artifact_id, book_id, recipient_ref, exp, now).run();
  // The link carries only the random token: no book, client, address or name.
  return { ok: true, grant_id, token: tok, link_path: `/r/${tok}`, expires_at: exp };
}

export async function revokeGrant(db, { grant_id, now }) {
  await db.batch([
    db.prepare(`UPDATE pro_access_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL`).bind(now, grant_id),
    db.prepare(`INSERT INTO pro_revocation_log (kind, ref_id, at) VALUES ('grant', ?, ?)`).bind(grant_id, now),
  ]);
}

async function checkGrant(db, token, now) {
  if (!token || typeof token !== "string") return null;
  const g = await db.prepare(
    `SELECT g.*, i.status AS artifact_status, i.object_key, i.sha256, i.format, i.issued_at, i.replaced_by, i.revision_digest
       FROM pro_access_grants g JOIN pro_issued i ON i.artifact_id = g.artifact_id WHERE g.grant_id = ?`).bind(grantIdOf(token)).first();
  if (!g || g.revoked_at || !stillValid(g.expires_at, now) || g.artifact_status === "withdrawn") return null;
  return g;
}

export async function retrieve(db, r2, { token, format, if_none_match, now }) {
  const g = await checkGrant(db, token, now);
  if (!g) {
    if (token) await receipt(db, grantIdOf(token), now, "denied");
    return DENIED;
  }
  if (format && format !== g.format) return DENIED;
  const etag = `"${g.sha256}"`;
  if (if_none_match && if_none_match === etag) {
    await receipt(db, g.grant_id, now, "not_modified");
    return { status: 304, headers: { ...NO_STORE, etag }, body: null };
  }
  if (!g.object_key) return { status: 410, headers: { ...NO_STORE }, body: { error: "not_archived" } };
  const obj = await r2.get(g.object_key);
  if (!obj) return { status: 503, headers: { ...NO_STORE }, body: { error: "object_unavailable" } };
  if (sha256Hex(obj.bytes) !== g.sha256) return { status: 503, headers: { ...NO_STORE }, body: { error: "checksum_mismatch" } };
  await receipt(db, g.grant_id, now, "served");
  const headers = { ...NO_STORE, etag, "content-type": MIME[g.format], "content-disposition": `attachment; filename="defiscoring-issued-${g.sha256.slice(0, 12)}.${g.format}"` };
  if (g.artifact_status === "superseded") headers["x-report-status"] = "superseded";
  return { status: 200, headers, body: obj.bytes };
}

async function receipt(db, grant_id, at, outcome) {
  await db.prepare(`INSERT INTO pro_access_receipts (grant_id, at, outcome) VALUES (?,?,?)`).bind(grant_id, at, outcome).run();
}

export async function correct(db, { correction_id, artifact_id, replacement_id = null, kind, reason, now }) {
  if (!["correction", "withdrawal"].includes(kind)) return { ok: false, reason: "invalid_kind" };
  if (kind === "correction" && !replacement_id) return { ok: false, reason: "replacement_required" };
  const orig = await db.prepare(`SELECT book_id, status FROM pro_issued WHERE artifact_id = ?`).bind(artifact_id).first();
  if (!orig) return { ok: false, reason: "not_found" };
  if (kind === "correction") {
    // A correction links to a real, live copy of the same book, never to itself.
    const rep = await db.prepare(`SELECT book_id, status FROM pro_issued WHERE artifact_id = ?`).bind(replacement_id).first();
    if (!rep || replacement_id === artifact_id) return { ok: false, reason: "replacement_not_found" };
    if (rep.book_id !== orig.book_id) return { ok: false, reason: "replacement_other_book" };
    if (rep.status === "withdrawn") return { ok: false, reason: "replacement_withdrawn" };
  }
  const grants = (await db.prepare(`SELECT grant_id FROM pro_access_grants WHERE artifact_id = ? AND revoked_at IS NULL`).bind(artifact_id).all()).results;
  const stmts = [
    db.prepare(`INSERT INTO pro_corrections (correction_id, artifact_id, replacement_id, kind, reason, at) VALUES (?,?,?,?,?,?)`).bind(correction_id, artifact_id, replacement_id, kind, reason, now),
    db.prepare(`UPDATE pro_issued SET status = ?, replaced_by = ? WHERE artifact_id = ?`).bind(kind === "withdrawal" ? "withdrawn" : "superseded", replacement_id, artifact_id),
    ...grants.map((g) => db.prepare(`INSERT OR IGNORE INTO pro_notices (notice_id, correction_id, grant_id, state) VALUES (?,?,?, 'pending')`).bind(`nt_${correction_id}_${g.grant_id}`, correction_id, g.grant_id)),
  ];
  if (kind === "withdrawal") stmts.push(db.prepare(`INSERT INTO pro_revocation_log (kind, ref_id, at) VALUES ('artifact', ?, ?)`).bind(artifact_id, now));
  // A correction is logged too, so restoring an older backup cannot serve the corrected copy as current.
  else stmts.push(db.prepare(`INSERT INTO pro_revocation_log (kind, ref_id, at, detail) VALUES ('correction', ?, ?, ?)`).bind(artifact_id, now, JSON.stringify({ correction_id, replacement_id, reason })));
  await db.batch(stmts);
  return { ok: true, notices: grants.length, limitation: DOWNLOADED_COPY_LIMITATION };
}

/** The authorized reader's view: original timestamp, superseded status and the replacement. */
export async function history(db, { token, now }) {
  const g = await checkGrant(db, token, now);
  if (!g) return DENIED;
  const corr = (await db.prepare(`SELECT kind, reason, replacement_id, at FROM pro_corrections WHERE artifact_id = ? ORDER BY at`).bind(g.artifact_id).all()).results;
  const notices = (await db.prepare(`SELECT n.notice_id, n.state FROM pro_notices n WHERE n.grant_id = ?`).bind(g.grant_id).all()).results;
  // A corrected copy names every version it superseded (the other direction of replaced_by).
  const supersedes = (await db.prepare(
    `SELECT c.artifact_id, i.revision_digest, i.issued_at, c.reason, c.at FROM pro_corrections c JOIN pro_issued i ON i.artifact_id = c.artifact_id
      WHERE c.replacement_id = ? AND c.kind = 'correction' AND i.book_id = ? ORDER BY c.at`).bind(g.artifact_id, g.book_id).all()).results;
  return {
    status: 200, headers: { ...NO_STORE },
    body: {
      issued_at: g.issued_at, status: g.artifact_status, revision_digest: g.revision_digest, sha256: g.sha256,
      replaced_by: g.replaced_by, supersedes, corrections: corr, pending_notices: notices.filter((n) => n.state === "pending").length,
      limitation: corr.length ? DOWNLOADED_COPY_LIMITATION : null, expires_at: g.expires_at,
    },
  };
}

/**
 * After a D1 restore from a backup, re-apply every revocation recorded after
 * the backup point (the log is replicated out of band). A restore must never
 * re-open access that was removed.
 */
export async function reconcileAfterRestore(db, revocations) {
  let applied = 0;
  for (const r of revocations) {
    let res;
    if (r.kind === "grant") res = await db.prepare(`UPDATE pro_access_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL`).bind(r.at, r.ref_id).run();
    else if (r.kind === "artifact") res = await db.prepare(`UPDATE pro_issued SET status = 'withdrawn' WHERE artifact_id = ? AND status <> 'withdrawn'`).bind(r.ref_id).run();
    else if (r.kind === "mandate") res = await db.prepare(`UPDATE pro_mandates SET revoked_at = ? WHERE mandate_id = ? AND revoked_at IS NULL`).bind(r.at, r.ref_id).run();
    else if (r.kind === "correction") {
      let d; try { d = JSON.parse(r.detail || "null"); } catch { d = null; }
      if (!d?.replacement_id || !d.correction_id) continue;
      const rep = await db.prepare(`SELECT 1 FROM pro_issued WHERE artifact_id = ?`).bind(d.replacement_id).first();
      // Status only moves forward: a withdrawn copy is never brought back as superseded.
      res = await db.prepare(`UPDATE pro_issued SET status = 'superseded', replaced_by = ? WHERE artifact_id = ? AND status = 'issued'`).bind(rep ? d.replacement_id : null, r.ref_id).run();
      if (rep) await db.prepare(`INSERT OR IGNORE INTO pro_corrections (correction_id, artifact_id, replacement_id, kind, reason, at) VALUES (?,?,?, 'correction', ?, ?)`).bind(d.correction_id, r.ref_id, d.replacement_id, String(d.reason ?? ""), r.at).run();
    }
    applied += res?.meta.changes || 0;
  }
  return { applied };
}
