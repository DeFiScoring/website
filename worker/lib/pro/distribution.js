// worker/lib/pro/distribution.js
// ----------------------------------------------------------------------------
// Expiring recipient access, history and corrections for issued copies (#781).
// Files are served only through the Worker (never a public R2 URL) with
// no-store headers; permission is rechecked on every retrieval, conditional
// requests included. Nothing is ever sent to an external destination.
//
//   createGrant(db, { artifact_id, recipient_ref, expires_at, now, random })  → { token } (token shown once)
//   revokeGrant(db, { grant_id, now })
//   retrieve(db, r2, { format, token, if_none_match, now, keyring })          → HTTP-shaped { status, headers, body }
//   correct(db, { artifact_id, replacement_id, kind, reason, now })           links old digest → replacement; notices
//   history(db, { token, now, keyring })                                      authorized historical view
//   reconcileAfterRestore(db, revocationLog, { attested })                    re-apply revocations newer than the backup;
//                                                                             ok only when the log is proven complete (#751)
//   revocationLogDigest(entries)                                              head digest kept outside the restored D1
//   restoreReport(db, revocationLog, { attested, now, clock })                offline reconciliation record (#751)
//
// A grant is readable only while (#751, #779): it is unrevoked and unexpired,
// its copy is not withdrawn, it names the copy's own book, and the book's
// owner still holds an unrevoked `client_share` consent for that book.
// Reading also needs, at that moment, the owner's paid plan, the approval of
// that exact revision and a reviewer who is still authorized (readRefusal).
// `now` may be a function: it is then read again after the file is loaded.
// ----------------------------------------------------------------------------

import { sha256Hex } from "../../../assets/js/pro/canon.js";
import { instant, stillValid } from "./instant.js";
import { accountFor, planRefusal } from "./account.js";
import { approvalRefusal, recordRefusal, UNKNOWN_REASONS } from "./release-gate.js";

export const DOWNLOADED_COPY_LIMITATION =
  "Copies that were already downloaded cannot be recalled or deleted by DeFi Scoring. This notice marks them as superseded.";
const NO_STORE = { "cache-control": "no-store, private", "pragma": "no-cache", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const MIME = { pdf: "application/pdf", csv: "text/csv; charset=utf-8", json: "application/json; charset=utf-8" };

const grantIdOf = (token) => "gr_" + sha256Hex("grant:" + token).slice(0, 32);
// A denied, expired, revoked or withdrawn reader gets one indistinguishable answer.
const DENIED = { status: 404, headers: { ...NO_STORE }, body: null };
// Not a refusal: the reader's link may be good, and the answer could not be worked out.
const unavailable = (error) => ({ status: 503, headers: { ...NO_STORE }, body: { error } });
const timeOf = (now) => (typeof now === "function" ? now() : now);

/**
 * Why a copy may not be read now, or null. Used for a recipient's link, for a new
 * link and for a client viewer's list. c: a pro_issued row with its job's review_id
 * and the book's owner.
 */
export async function readRefusal(db, c, now) {
  if (c.status === "withdrawn") return "artifact_withdrawn";
  const plan = planRefusal(await accountFor({ HEALTH_DB: db }, { id: c.book_owner }, Date.parse(now)));
  if (plan) return plan;
  return approvalRefusal(db, { review_id: c.review_id, book_id: c.book_id, revision_digest: c.revision_digest, now, superseded: c.status === "superseded" });
}

export async function createGrant(db, { artifact_id, book_id, recipient_ref, expires_at, now, random }) {
  const exp = instant(expires_at);
  if (!exp) return { ok: false, reason: "invalid_expiry" };
  if (!stillValid(exp, now)) return { ok: false, reason: "expiry_not_in_future" };
  // A link is only issued for a copy of the named book whose owner consents to sharing it.
  const bound = await db.prepare(
    `SELECT i.book_id, i.status, i.revision_digest, b.owner_user_id, b.owner_user_id AS book_owner, (SELECT j.review_id FROM pro_issue_jobs j WHERE j.job_id = i.job_id) AS review_id,
            (SELECT COUNT(*) FROM pro_consent_receipts c WHERE c.user_id = b.owner_user_id AND c.scope = 'client_share' AND c.book_id = i.book_id AND c.revoked_at IS NULL) AS share_consents
       FROM pro_issued i LEFT JOIN pro_books b ON b.book_id = i.book_id WHERE i.artifact_id = ?`).bind(artifact_id).first();
  if (!bound || bound.book_id !== book_id || !bound.owner_user_id) return { ok: false, reason: "artifact_not_in_book" };
  if (!(Number(bound.share_consents) > 0)) return { ok: false, reason: "share_consent_required" };
  const closed = await readRefusal(db, bound, now);
  if (closed) return { ok: false, reason: closed };
  const tok = random();
  const grant_id = grantIdOf(tok);
  await db.prepare(`INSERT INTO pro_access_grants (grant_id, artifact_id, book_id, recipient_ref, expires_at, created_at) VALUES (?,?,?,?,?,?)`)
    .bind(grant_id, artifact_id, book_id, recipient_ref, exp, now).run();
  // The link carries only the random token: no book, client, address or name. The token follows "#",
  // which a browser never sends, so it reaches no server log, proxy or referrer.
  return { ok: true, grant_id, token: tok, link_path: `/trust/shared-report/#${tok}`, expires_at: exp };
}

export async function revokeGrant(db, { grant_id, now }) {
  await db.batch([
    db.prepare(`UPDATE pro_access_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL`).bind(now, grant_id),
    db.prepare(`INSERT INTO pro_revocation_log (kind, ref_id, at) VALUES ('grant', ?, ?)`).bind(grant_id, now),
  ]);
}

// One query decides every condition, so a stale row in one table cannot
// re-open access that another table has closed.
const GRANT_SQL = `SELECT g.*, i.status AS artifact_status, i.object_key, i.sha256, i.manifest_json, i.signature, i.format, i.issued_at, i.replaced_by, i.revision_digest,
         i.book_id AS artifact_book_id, i.job_id, i.key_id, j.review_id, b.owner_user_id AS book_owner,
         (SELECT COUNT(*) FROM pro_consent_receipts c
           WHERE c.user_id = b.owner_user_id AND c.scope = 'client_share' AND c.book_id = g.book_id AND c.revoked_at IS NULL) AS share_consents
    FROM pro_access_grants g
    JOIN pro_issued i ON i.artifact_id = g.artifact_id
    LEFT JOIN pro_issue_jobs j ON j.job_id = i.job_id
    LEFT JOIN pro_books b ON b.book_id = g.book_id
   WHERE g.grant_id = ?`;

/** Why a grant row is not readable, or null when it is. Never returned to the reader. */
export function grantRefusal(g, now) {
  if (!g) return "unknown_grant";
  if (g.revoked_at) return "grant_revoked";
  if (!stillValid(g.expires_at, now)) return "grant_expired";
  if (g.artifact_status === "withdrawn") return "artifact_withdrawn";
  if (g.book_id !== g.artifact_book_id) return "book_mismatch";
  if (!g.book_owner) return "book_unknown";
  if (!(Number(g.share_consents) > 0)) return "share_consent_absent";
  return null;
}

async function grantRow(db, grant_id) {
  return db.prepare(GRANT_SQL).bind(grant_id).first();
}

/** → { row } | { refused } | { unknown }. Everything is read again on each call. */
async function checkGrant(db, token, now, keyring) {
  if (!token || typeof token !== "string") return { refused: "unknown_grant" };
  const g = await grantRow(db, grantIdOf(token));
  const why = grantRefusal(g, now) || await readRefusal(db, { ...g, status: g.artifact_status }, now);
  if (UNKNOWN_REASONS.includes(why)) return { unknown: "access_unconfirmed" };
  if (why) return { refused: why };
  return recordRefusal(g, keyring) ? { unknown: "record_damaged" } : { row: g };
}

export async function retrieve(db, r2, { token, format, if_none_match, now, keyring }) {
  const start = timeOf(now);
  const first = await checkGrant(db, token, start, keyring);
  if (first.unknown) return unavailable(first.unknown);
  if (!first.row) {
    if (token) await receipt(db, grantIdOf(token), start, "denied");
    return DENIED;
  }
  const g = first.row;
  if (format && format !== g.format) return DENIED;
  const etag = `"${g.sha256}"`;
  if (if_none_match && if_none_match === etag) {
    await receipt(db, g.grant_id, start, "not_modified");
    return { status: 304, headers: { ...NO_STORE, etag }, body: null };
  }
  if (!g.object_key) return { status: 410, headers: { ...NO_STORE }, body: { error: "not_archived" } };
  const obj = await r2?.get(g.object_key);
  // Reading the file takes time: whatever ended meanwhile gives no file, and a copy replaced meanwhile says so.
  const end = timeOf(now), again = await checkGrant(db, token, end, keyring);
  if (again.unknown) return unavailable(again.unknown);
  if (!again.row) {
    await receipt(db, g.grant_id, end, "denied");
    return DENIED;
  }
  if (!obj) return unavailable("object_unavailable");
  if (sha256Hex(obj.bytes) !== g.sha256) return unavailable("checksum_mismatch");
  await receipt(db, g.grant_id, end, "served");
  const headers = { ...NO_STORE, etag, "content-type": MIME[g.format], "content-disposition": `attachment; filename="defiscoring-issued-${g.sha256.slice(0, 12)}.${g.format}"` };
  if (again.row.artifact_status === "superseded") headers["x-report-status"] = "superseded";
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
  if (orig.status === "withdrawn") return { ok: false, reason: "already_withdrawn" };
  if (kind === "correction" && orig.status === "superseded") return { ok: false, reason: "already_replaced" };
  if (kind === "correction") {
    // A correction links to a real, live copy of the same book, never to itself.
    const rep = await db.prepare(`SELECT book_id, status FROM pro_issued WHERE artifact_id = ?`).bind(replacement_id).first();
    if (!rep || replacement_id === artifact_id) return { ok: false, reason: "replacement_not_found" };
    if (rep.book_id !== orig.book_id) return { ok: false, reason: "replacement_other_book" };
    if (rep.status === "withdrawn") return { ok: false, reason: "replacement_withdrawn" };
    // Otherwise two copies could each name the other as the current one.
    if (rep.status !== "issued") return { ok: false, reason: "replacement_not_current" };
  }
  const grants = (await db.prepare(`SELECT grant_id FROM pro_access_grants WHERE artifact_id = ? AND revoked_at IS NULL`).bind(artifact_id).all()).results;
  const stmts = [
    db.prepare(`INSERT INTO pro_corrections (correction_id, artifact_id, replacement_id, kind, reason, at) VALUES (?,?,?,?,?,?)`).bind(correction_id, artifact_id, replacement_id, kind, reason, now),
    db.prepare(`UPDATE pro_issued SET status = ?, replaced_by = COALESCE(?, replaced_by) WHERE artifact_id = ?`).bind(kind === "withdrawal" ? "withdrawn" : "superseded", replacement_id, artifact_id),
    ...grants.map((g) => db.prepare(`INSERT OR IGNORE INTO pro_notices (notice_id, correction_id, grant_id, state) VALUES (?,?,?, 'pending')`).bind(`nt_${correction_id}_${g.grant_id}`, correction_id, g.grant_id)),
  ];
  // Both are logged with their record, so restoring an older backup cannot serve the copy as current
  // or lose the reason and the people still to tell.
  stmts.push(db.prepare(`INSERT INTO pro_revocation_log (kind, ref_id, at, detail) VALUES (?,?,?,?)`).bind(kind === "withdrawal" ? "artifact" : "correction", artifact_id, now, JSON.stringify({ correction_id, replacement_id, reason })));
  await db.batch(stmts);
  return { ok: true, notices: grants.length, limitation: DOWNLOADED_COPY_LIMITATION };
}

/**
 * The copy named as the replacement, or null: only one of the same book whose record is intact.
 * The reader learns which file it is, when it was issued and its state. Never the file, its report
 * revision, a reason, a later replacement or who may read it: that needs a link of its own.
 * A current copy that no link could open now is "unavailable", or "unconfirmed" when that could not
 * be worked out: the reader is never sent to ask for a link that cannot be made.
 */
async function replacementOf(db, g, now, keyring) {
  if (!g.replaced_by) return null;
  const r = await db.prepare(`SELECT i.*, j.review_id FROM pro_issued i LEFT JOIN pro_issue_jobs j ON j.job_id = i.job_id WHERE i.artifact_id = ? AND i.book_id = ?`).bind(g.replaced_by, g.book_id).first();
  if (!r || recordRefusal(r, keyring)) return null;
  const why = r.status === "issued" ? await readRefusal(db, { ...r, book_owner: g.book_owner }, now) : null;
  const status = !why ? r.status : UNKNOWN_REASONS.includes(why) ? "unconfirmed" : "unavailable";
  return { artifact_id: r.artifact_id, format: r.format, sha256: r.sha256, issued_at: r.issued_at, status };
}

/** The authorized reader's view: original timestamp, superseded status and the replacement. */
export async function history(db, { token, now, keyring = {} }) {
  const at = timeOf(now), c = await checkGrant(db, token, at, keyring);
  if (c.unknown) return unavailable(c.unknown);
  if (!c.row) return DENIED;
  const g = c.row;
  const corr = (await db.prepare(`SELECT kind, reason, replacement_id, at FROM pro_corrections WHERE artifact_id = ? ORDER BY at`).bind(g.artifact_id).all()).results;
  const replacement = await replacementOf(db, g, at, keyring), known = (id) => (id && id === replacement?.artifact_id ? id : null);
  const notices = (await db.prepare(`SELECT n.notice_id, n.state FROM pro_notices n WHERE n.grant_id = ?`).bind(g.grant_id).all()).results;
  // A corrected copy names every version it superseded (the other direction of replaced_by).
  const supersedes = (await db.prepare(
    `SELECT c.artifact_id, i.revision_digest, i.issued_at, c.reason, c.at FROM pro_corrections c JOIN pro_issued i ON i.artifact_id = c.artifact_id
      WHERE c.replacement_id = ? AND c.kind = 'correction' AND i.book_id = ? ORDER BY c.at`).bind(g.artifact_id, g.book_id).all()).results;
  const manifest = JSON.parse(g.manifest_json);
  return {
    status: 200, headers: { ...NO_STORE },
    body: {
      format: g.format, stored: !!g.object_key,
      // What the reader's own device needs to check the file. A key this server no longer knows stays unknown.
      manifest, signature: g.signature, public_key: Object.hasOwn(keyring, manifest.key_id) ? keyring[manifest.key_id] : null,
      issued_at: g.issued_at, status: g.artifact_status, revision_digest: g.revision_digest, sha256: g.sha256,
      replaced_by: known(g.replaced_by), replacement, supersedes, corrections: corr.map((x) => ({ ...x, replacement_id: known(x.replacement_id) })), pending_notices: notices.filter((n) => n.state === "pending").length,
      limitation: corr.length ? DOWNLOADED_COPY_LIMITATION : null, expires_at: g.expires_at,
    },
  };
}

/* ---------------- restore (#751) ---------------- */

export const REVOCATION_KINDS = Object.freeze(["grant", "artifact", "mandate", "correction", "consent"]);
// Kinds that must leave access closed. A correction keeps the old copy readable, labelled superseded.
const CLOSING_KINDS = new Set(["grant", "artifact", "mandate", "consent"]);

/**
 * Digest of the revocation log in order. The restore procedure keeps
 * { count, digest } outside the D1 that is being restored (#941 keeps the R2
 * ledger), so a truncated, older or edited copy of the log is detected.
 */
export function revocationLogDigest(entries) {
  const lines = (entries || []).map((r) => [r.kind, r.ref_id, r.at, r.detail ?? ""].map((v) => String(v ?? "")).join("\u001f"));
  return "sha256:" + sha256Hex("pro-revocation-log/1\n" + lines.join("\n"));
}

function verifyLog(entries, attested) {
  const reasons = [];
  if (!attested || !Number.isInteger(attested.count) || typeof attested.digest !== "string") reasons.push("no_attested_head");
  else if (entries.length < attested.count) reasons.push("log_older_than_attested");
  else if (entries.length > attested.count) reasons.push("attestation_older_than_log");
  else if (revocationLogDigest(entries) !== attested.digest) reasons.push("log_digest_mismatch");
  let last = -Infinity;
  for (const r of entries) {
    if (r.seq == null) continue;
    if (!(Number(r.seq) > last)) { reasons.push("log_order_invalid"); break; }
    last = Number(r.seq);
  }
  return reasons;
}

/** What correct() logged with an entry, or null when it cannot be read. */
function detailOf(r) {
  let d; try { d = JSON.parse(r.detail || "null"); } catch { d = null; }
  return typeof d?.correction_id === "string" && d.correction_id ? d : null;
}

/** The links a copy had at that time. A link made later was made for a copy already marked. */
async function linksAt(db, artifact_id, at) {
  const rows = (await db.prepare(`SELECT grant_id, revoked_at, created_at FROM pro_access_grants WHERE artifact_id = ?`).bind(artifact_id).all()).results;
  return rows.filter((g) => !(Date.parse(g.created_at) > Date.parse(at)));
}

/**
 * Writes back a correction or withdrawal the backup did not hold; a record that is there stays as it is.
 * Returns the replacement, or null when it is not in this database (issued after the backup) or not of this book.
 */
async function replayRecord(db, r, d, kind) {
  const rep = d.replacement_id && await db.prepare(`SELECT 1 FROM pro_issued r JOIN pro_issued i ON i.book_id = r.book_id WHERE r.artifact_id = ? AND i.artifact_id = ?`).bind(d.replacement_id, r.ref_id).first();
  const replacement_id = rep ? d.replacement_id : null;
  await db.prepare(`INSERT OR IGNORE INTO pro_corrections (correction_id, artifact_id, replacement_id, kind, reason, at) SELECT ?, artifact_id, ?, ?, ?, ? FROM pro_issued WHERE artifact_id = ?`)
    .bind(d.correction_id, replacement_id, kind, String(d.reason ?? ""), r.at, r.ref_id).run();
  return replacement_id;
}

/**
 * After a D1 restore from a backup, re-apply every revocation recorded after
 * the backup point (the log is replicated out of band). A restore must never
 * re-open access that was removed.
 *
 * Every recognised revocation is applied, because applying one only narrows
 * access. `ok` is true only when the log matches the separately retained
 * attestation and no entry was refused; otherwise the restore fence stays
 * closed (#751: missing, older or inconsistent records keep access closed).
 *
 * The records and pending notices of corrections and withdrawals come back too.
 * Notices are written last, when every revocation in the log is in force, so a
 * link the log has closed gets none, and a notice already in the database keeps
 * its state.
 */
export async function reconcileAfterRestore(db, revocations, { attested } = {}) {
  const entries = Array.isArray(revocations) ? revocations : [];
  const reasons = Array.isArray(revocations) ? verifyLog(entries, attested) : ["log_unreadable"];
  const rejected = [];
  const by_kind = {};
  const told = [];
  let applied = 0, notices_restored = 0;
  for (let idx = 0; idx < entries.length; idx++) {
    const r = entries[idx] || {};
    const at = instant(r.at);
    if (!REVOCATION_KINDS.includes(r.kind)) { rejected.push({ index: idx, reason: "unknown_kind" }); continue; }
    if (typeof r.ref_id !== "string" || !r.ref_id) { rejected.push({ index: idx, reason: "missing_ref" }); continue; }
    if (!at) { rejected.push({ index: idx, reason: "invalid_time" }); continue; }
    let res;
    if (r.kind === "grant") res = await db.prepare(`UPDATE pro_access_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL`).bind(r.at, r.ref_id).run();
    else if (r.kind === "artifact") {
      // Entries written before withdrawals carried a detail still close the copy. restoreReport counts them.
      const d = detailOf(r), replacement_id = d && await replayRecord(db, r, d, "withdrawal");
      res = await db.prepare(`UPDATE pro_issued SET status = 'withdrawn', replaced_by = COALESCE(?, replaced_by) WHERE artifact_id = ? AND status <> 'withdrawn'`).bind(replacement_id, r.ref_id).run();
      if (d) told.push([d.correction_id, r]);
      else if (r.detail != null && r.detail !== "") rejected.push({ index: idx, reason: "withdrawal_detail_invalid" });
    }
    else if (r.kind === "mandate") res = await db.prepare(`UPDATE pro_mandates SET revoked_at = ? WHERE mandate_id = ? AND revoked_at IS NULL`).bind(r.at, r.ref_id).run();
    else if (r.kind === "consent") res = await db.prepare(`UPDATE pro_consent_receipts SET revoked_at = ? WHERE receipt_id = ? AND revoked_at IS NULL`).bind(r.at, r.ref_id).run();
    else if (r.kind === "correction") {
      const d = detailOf(r);
      if (!d?.replacement_id) { rejected.push({ index: idx, reason: "correction_detail_invalid" }); continue; }
      const replacement_id = await replayRecord(db, r, d, "correction");
      // Status only moves forward: a withdrawn copy is never brought back as superseded.
      res = await db.prepare(`UPDATE pro_issued SET status = 'superseded', replaced_by = ? WHERE artifact_id = ? AND status = 'issued'`).bind(replacement_id, r.ref_id).run();
      told.push([d.correction_id, r]);
    }
    const n = res?.meta.changes || 0;
    applied += n;
    by_kind[r.kind] = (by_kind[r.kind] || 0) + n;
  }
  for (const [correction_id, r] of told) for (const g of await linksAt(db, r.ref_id, r.at)) {
    if (g.revoked_at) continue;
    const res = await db.prepare(`INSERT OR IGNORE INTO pro_notices (notice_id, correction_id, grant_id, state) SELECT ?, correction_id, ?, 'pending' FROM pro_corrections WHERE correction_id = ?`)
      .bind(`nt_${correction_id}_${g.grant_id}`, g.grant_id, correction_id).run();
    notices_restored += res.meta.changes || 0;
  }
  if (rejected.length) reasons.push("entries_rejected");
  return { ok: reasons.length === 0, applied, by_kind, notices_restored, rejected, reasons };
}

/**
 * What the logged corrections or withdrawals affect, as counts. `links` were open when the copy was
 * marked; one revoked at that same time counts, so none is missed. `downloaded_links` also has links
 * revoked earlier, because their files are still with the reader.
 */
async function affectedBy(db, entries, logged, kind) {
  const out = { copies: 0, links: 0, pending_notices: 0, downloaded_links: 0, without_record: 0, not_in_database: 0 };
  const at = new Map(entries.filter((r) => r?.kind === logged && typeof r.ref_id === "string").map((r) => [r.ref_id, r.at]));
  for (const [id, when] of at) {
    out.copies++;
    // Erased with its account, or issued after the backup: its links and notices are unknown, not none.
    if (!await db.prepare(`SELECT 1 FROM pro_issued WHERE artifact_id = ?`).bind(id).first()) { out.not_in_database++; continue; }
    if (!await db.prepare(`SELECT 1 FROM pro_corrections WHERE artifact_id = ? AND kind = ?`).bind(id, kind).first()) out.without_record++;
    for (const g of await linksAt(db, id, when)) {
      if (!(Date.parse(g.revoked_at) < Date.parse(when))) out.links++;
      if (await db.prepare(`SELECT 1 FROM pro_access_receipts WHERE grant_id = ? AND outcome = 'served'`).bind(g.grant_id).first()) out.downloaded_links++;
    }
    out.pending_notices += Number((await db.prepare(
      `SELECT COUNT(*) AS n FROM pro_notices n JOIN pro_corrections c ON c.correction_id = n.correction_id JOIN pro_access_grants g ON g.grant_id = n.grant_id
        WHERE c.artifact_id = ? AND c.kind = ? AND n.state = 'pending' AND g.revoked_at IS NULL`).bind(id, kind).first()).n);
  }
  return out;
}

/**
 * Offline reconciliation record for a restore rehearsal (#751 criterion 5):
 * affected objects per class, reads that are still denied, reads that would
 * still succeed although a closing revocation covers them, copies already
 * served before revocation (beyond service control), the links of
 * corrected and withdrawn copies with the notices still pending, and elapsed time.
 * `resume_allowed` requires a verified log and zero unauthorized open reads.
 * Counts and opaque ids only: no token, recipient, client or wallet value.
 */
export async function restoreReport(db, revocations, { attested, now, clock = () => Date.now() } = {}) {
  const t0 = clock();
  const rec = await reconcileAfterRestore(db, revocations, { attested });
  const entries = Array.isArray(revocations) ? revocations : [];
  const affected = {};
  for (const r of entries) if (REVOCATION_KINDS.includes(r?.kind)) affected[r.kind] = (affected[r.kind] || 0) + 1;
  const ref = (k) => entries.filter((r) => r?.kind === k && typeof r.ref_id === "string").map((r) => r.ref_id);

  // Every grant a closing revocation reaches: directly, through its copy, or through its book's consent.
  const consentBooks = [];
  for (const id of ref("consent")) {
    const c = await db.prepare(`SELECT book_id FROM pro_consent_receipts WHERE receipt_id = ?`).bind(id).first();
    if (c?.book_id) consentBooks.push(c.book_id);
  }
  const grantIds = new Set(ref("grant"));
  for (const a of ref("artifact")) for (const g of (await db.prepare(`SELECT grant_id FROM pro_access_grants WHERE artifact_id = ?`).bind(a).all()).results) grantIds.add(g.grant_id);
  for (const b of consentBooks) for (const g of (await db.prepare(`SELECT grant_id FROM pro_access_grants WHERE book_id = ?`).bind(b).all()).results) grantIds.add(g.grant_id);

  let denied = 0, unauthorized_open = 0, unresolved_copies = 0;
  const open_refs = [];
  for (const id of [...grantIds].sort()) {
    const row = await grantRow(db, id);
    if (grantRefusal(row, now)) denied++;
    else { unauthorized_open++; open_refs.push(id); }
    const served = await db.prepare(`SELECT COUNT(*) AS n FROM pro_access_receipts WHERE grant_id = ? AND outcome = 'served'`).bind(id).first();
    if (Number(served?.n) > 0) unresolved_copies++;
  }
  for (const id of ref("mandate")) {
    const m = await db.prepare(`SELECT revoked_at FROM pro_mandates WHERE mandate_id = ?`).bind(id).first();
    if (m && !m.revoked_at) { unauthorized_open++; open_refs.push(id); } else denied++;
  }
  return {
    schema: "pro-restore-report/1",
    log: { entries: entries.length, digest: revocationLogDigest(entries), verified: !rec.reasons.some((x) => x !== "entries_rejected"), reasons: rec.reasons },
    affected, applied: rec.applied, applied_by_kind: rec.by_kind, rejected: rec.rejected,
    reads: { checked: grantIds.size + ref("mandate").length, denied, unauthorized_open, open_refs },
    // Lower bound: receipts written after the backup point are not in the restored D1.
    unresolved_copies: { served_before_revocation: unresolved_copies, note: DOWNLOADED_COPY_LIMITATION, lower_bound: true },
    corrected: await affectedBy(db, entries, "correction", "correction"),
    withdrawn: await affectedBy(db, entries, "artifact", "withdrawal"),
    notices_restored: rec.notices_restored,
    elapsed_ms: Math.max(0, clock() - t0),
    resume_allowed: rec.ok && unauthorized_open === 0,
    closing_kinds: [...CLOSING_KINDS],
  };
}
