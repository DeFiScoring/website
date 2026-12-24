// worker/lib/pro/books.js
// ----------------------------------------------------------------------------
// Private client books, mandates, consent receipts and independent approval
// (#779). D1-backed over the proposed `pro_reports` tables
// (test/fixtures/pro-reports/proposed-pro-reports.sql until a slot lands).
// Personal Pro reports never touch this module (#774: no mandate needed).
//
//   authorizeBook(db, { user_id, book_id, action, now })   → { ok, role, mandate } | { ok:false, status:404|403, reason }
//   openReview(db, { book_id, revision_digest, manifest_digest, author, now })
//   transition(db, { review_id, to, actor, reason, expected_version, now }) → one winner per version
//   invalidateOnChange(db, { book_id, old_digest, actor, now })   an edit/correction voids approval
//   recordConsent / revokeConsent / activeConsent / listConsents
//   inbox(db, { user_id, now })
//   clientSwitchPurge(state)                                       client-side purge list
// ----------------------------------------------------------------------------

import { digestOf } from "../../../assets/js/pro/canon.js";
import { instant, stillValid } from "./instant.js";

export const REVIEW_STATES = Object.freeze(["draft", "submitted", "changes_requested", "rejected", "approved", "withdrawn", "invalidated"]);

/** Allowed transitions and which role may take each. */
export const TRANSITIONS = Object.freeze({
  "draft>submitted":             ["owner", "analyst"],
  "changes_requested>submitted": ["owner", "analyst"],
  "submitted>changes_requested": ["reviewer"],
  "submitted>rejected":          ["reviewer"],
  "submitted>approved":          ["reviewer"],
  "submitted>withdrawn":         ["owner", "analyst"],
  "approved>withdrawn":          ["owner", "analyst", "reviewer"],
  "submitted>draft":             ["reviewer"],          // return to author
  "changes_requested>draft":     ["owner", "analyst"],
});

/** What each role may do on a client book. Client viewers never see internal notes. */
export const ROLE_ACTIONS = Object.freeze({
  owner:         ["read", "read_internal_notes", "edit", "submit", "withdraw", "issue", "share", "assign"],
  analyst:       ["read", "read_internal_notes", "edit", "submit", "withdraw"],
  reviewer:      ["read", "read_internal_notes", "review"],
  client_viewer: ["read_issued"],
});

const nf = { ok: false, status: 404, reason: "not_found" }; // same answer for "exists, not yours"

export async function authorizeBook(db, { user_id, book_id, action, now }) {
  if (!user_id) return { ok: false, status: 401, reason: "not_authenticated" };
  const m = await db.prepare(
    `SELECT m.*, b.kind, b.org_id FROM pro_mandates m JOIN pro_books b ON b.book_id = m.book_id
      WHERE m.user_id = ? AND m.book_id = ? ORDER BY m.grant_revision DESC LIMIT 1`).bind(user_id, book_id).first();
  if (!m) return nf;
  if (m.revoked_at) return nf;
  if (!stillValid(m.expires_at, now)) return { ok: false, status: 403, reason: "mandate_expired" };
  if (!ROLE_ACTIONS[m.role]?.includes(action)) return { ok: false, status: 403, reason: "role_not_permitted" };
  return { ok: true, role: m.role, mandate: { id: m.mandate_id, grant_revision: m.grant_revision, expires_at: m.expires_at } };
}

export async function createBook(db, { book_id, org_id, owner_user_id, kind, client_alias, purpose, now }) {
  await db.batch([
    db.prepare(`INSERT INTO pro_books (book_id, org_id, owner_user_id, kind, client_alias, purpose, created_at) VALUES (?,?,?,?,?,?,?)`)
      .bind(book_id, org_id, owner_user_id, kind, client_alias || null, purpose, now),
    db.prepare(`INSERT INTO pro_mandates (mandate_id, book_id, user_id, role, purpose, expires_at, grant_revision, created_at) VALUES (?,?,?,?,?,?,1,?)`)
      .bind(`md_${book_id}_${owner_user_id}`, book_id, owner_user_id, "owner", purpose, "9999-12-31T00:00:00.000Z", now),
  ]);
}

export async function grantMandate(db, { mandate_id, book_id, user_id, role, purpose, expires_at, now }) {
  const prev = await db.prepare(`SELECT MAX(grant_revision) AS r FROM pro_mandates WHERE book_id = ? AND user_id = ?`).bind(book_id, user_id).first();
  const rev = (prev?.r || 0) + 1;
  const exp = instant(expires_at);
  if (!exp) return { ok: false, reason: "invalid_expiry" };
  await db.prepare(`INSERT INTO pro_mandates (mandate_id, book_id, user_id, role, purpose, expires_at, grant_revision, created_at) VALUES (?,?,?,?,?,?,?,?)`)
    .bind(mandate_id, book_id, user_id, role, purpose, exp, rev, now).run();
  return { grant_revision: rev };
}

export async function revokeMandate(db, { mandate_id, now }) {
  await db.batch([
    db.prepare(`UPDATE pro_mandates SET revoked_at = ? WHERE mandate_id = ? AND revoked_at IS NULL`).bind(now, mandate_id),
    db.prepare(`INSERT INTO pro_revocation_log (kind, ref_id, at) VALUES ('mandate', ?, ?)`).bind(mandate_id, now),
  ]);
}

export async function openReview(db, { book_id, revision_digest, manifest_digest, author, now }) {
  const review_id = "rv_" + digestOf({ book_id, revision_digest }).slice(7, 31);
  const r = await db.prepare(
    `INSERT OR IGNORE INTO pro_reviews (review_id, book_id, revision_digest, manifest_digest, state, version, author_user_id, updated_at)
     VALUES (?,?,?,?, 'draft', 1, ?, ?)`).bind(review_id, book_id, revision_digest, manifest_digest, author, now).run();
  return { review_id, created: r.meta.changes === 1 };
}

/**
 * Compare-and-set on (state, version): of two reviewers racing on the same
 * version exactly one UPDATE changes a row; the loser gets 409.
 */
export async function transition(db, { review_id, to, actor, reason = null, expected_version, now }) {
  const rv = await db.prepare(`SELECT * FROM pro_reviews WHERE review_id = ?`).bind(review_id).first();
  if (!rv) return { ok: false, status: 404, reason: "not_found" };
  const auth = await authorizeBook(db, { user_id: actor, book_id: rv.book_id, action: "read", now });
  if (!auth.ok) return auth;
  // A reviewer retracts an approval with the review permission; authors withdraw with theirs.
  const action = to === "approved" || to === "rejected" || to === "changes_requested" || (to === "draft" && rv.state === "submitted") ? "review"
    : to === "submitted" ? "submit" : to === "withdrawn" && auth.role === "reviewer" ? "review" : "withdraw";
  if (!ROLE_ACTIONS[auth.role]?.includes(action)) return { ok: false, status: 403, reason: "role_not_permitted" };
  const key = `${rv.state}>${to}`;
  const roles = TRANSITIONS[key];
  if (!roles) return { ok: false, status: 409, reason: "transition_not_allowed", from: rv.state, to };
  if (!roles.includes(auth.role)) return { ok: false, status: 403, reason: "role_not_permitted" };
  if (to === "approved" && rv.author_user_id === actor) return { ok: false, status: 403, reason: "self_approval" };
  if ((to === "changes_requested" || to === "rejected") && !reason) return { ok: false, status: 400, reason: "reason_required" };
  const v = expected_version ?? rv.version;
  const res = await db.batch([
    db.prepare(`UPDATE pro_reviews SET state = ?, version = version + 1, updated_at = ?,
                 assignee_user_id = CASE WHEN ? = 'draft' THEN author_user_id ELSE assignee_user_id END
                WHERE review_id = ? AND version = ? AND state = ?`).bind(to, now, to, review_id, v, rv.state),
    db.prepare(`INSERT INTO pro_review_events (review_id, from_state, to_state, version, actor_user_id, reason, at)
                SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`).bind(review_id, rv.state, to, v + 1, actor, reason, now),
  ]);
  if (res[0].meta.changes !== 1) return { ok: false, status: 409, reason: "stale_version" };
  return { ok: true, review_id, state: to, version: v + 1 };
}

/** A new revision or an evidence correction invalidates the approval of the old one; history stays. */
export async function invalidateOnChange(db, { book_id, old_digest, actor, reason = "revision_changed", now }) {
  const rv = await db.prepare(`SELECT * FROM pro_reviews WHERE book_id = ? AND revision_digest = ?`).bind(book_id, old_digest).first();
  if (!rv || !["approved", "submitted"].includes(rv.state)) return { ok: true, invalidated: false };
  const res = await db.batch([
    db.prepare(`UPDATE pro_reviews SET state = 'invalidated', version = version + 1, updated_at = ? WHERE review_id = ? AND version = ?`).bind(now, rv.review_id, rv.version),
    db.prepare(`INSERT INTO pro_review_events (review_id, from_state, to_state, version, actor_user_id, reason, at) SELECT ?, ?, 'invalidated', ?, ?, ?, ? WHERE changes() = 1`)
      .bind(rv.review_id, rv.state, rv.version + 1, actor, reason, now),
  ]);
  return { ok: true, invalidated: res[0].meta.changes === 1 };
}

export async function reviewHistory(db, review_id) {
  return (await db.prepare(`SELECT from_state, to_state, version, actor_user_id, reason, at FROM pro_review_events WHERE review_id = ? ORDER BY version`).bind(review_id).all()).results;
}

/** Inbox: reviews awaiting this reviewer, never across books the user lacks a mandate for. */
export async function inbox(db, { user_id, now }) {
  const rows = (await db.prepare(
    `SELECT r.review_id, r.book_id, r.revision_digest, r.state, r.version, r.author_user_id, r.updated_at, m.role, m.expires_at
       FROM pro_reviews r JOIN pro_mandates m ON m.book_id = r.book_id
      WHERE m.user_id = ? AND m.revoked_at IS NULL
        AND ((m.role = 'reviewer' AND r.state = 'submitted' AND r.author_user_id <> ?)
          OR (m.role IN ('owner','analyst') AND r.state IN ('changes_requested','draft') AND (r.assignee_user_id = ? OR r.author_user_id = ?)))
      ORDER BY r.updated_at`).bind(user_id, user_id, user_id, user_id).all()).results;
  // Expiry is compared as an instant here, not in SQL text order.
  return rows.filter((r) => stillValid(r.expires_at, now)).map(({ expires_at: _e, ...r }) => ({ ...r, recusal_required: false }));
}

/* ---------------- consent receipts ---------------- */

export const CONSENT_TEXT = Object.freeze({
  sync: "Store encrypted copies of my report drafts on DeFi Scoring so I can open them on other devices. I can withdraw this at any time; local drafts are unaffected.",
  client_share: "Allow the named client viewers to read issued copies of reports in this book until their access expires or I revoke it.",
  ai: "Allow the optional assistant to read this book's computed facts for commentary. Scores and figures are never produced by the assistant.",
  archive: "Keep approved issued copies of reports in private storage for retrieval and verification.",
});

/** These name one book in their wording, so they are never given for the whole account. */
export const BOOK_ONLY_CONSENTS = Object.freeze(["client_share", "ai"]);
export const consentDigest = (scope) => digestOf({ scope, text: CONSENT_TEXT[scope] });

export async function recordConsent(db, { receipt_id, user_id, book_id = null, scope, now }) {
  if (!CONSENT_TEXT[scope]) return { ok: false, reason: "unknown_scope" };
  const text_digest = consentDigest(scope);
  await db.prepare(`INSERT INTO pro_consent_receipts (receipt_id, user_id, book_id, scope, text_digest, granted_at) VALUES (?,?,?,?,?,?)`)
    .bind(receipt_id, user_id, book_id, scope, text_digest, now).run();
  return { ok: true, receipt: { receipt_id, scope, book_id, granted_at: now, text: CONSENT_TEXT[scope], text_digest } };
}
// Each withdrawn receipt is also written to the revocation log, so restoring a
// backup taken before the withdrawal cannot bring the consent back (#751).
export async function revokeConsent(db, { user_id, scope, book_id = null, now }) {
  const ids = (await db.prepare(`SELECT receipt_id FROM pro_consent_receipts WHERE user_id = ? AND scope = ? AND (book_id IS ? OR book_id = ?) AND revoked_at IS NULL`)
    .bind(user_id, scope, book_id, book_id).all()).results.map((r) => r.receipt_id);
  if (!ids.length) return { ok: true, revoked: 0, grants_revoked: 0 };
  // Withdrawing client_share also ends the book's live recipient links, so a
  // later consent does not silently re-open them; each is logged as a grant.
  const grants = scope === "client_share" && book_id
    ? (await db.prepare(`SELECT grant_id FROM pro_access_grants WHERE book_id = ? AND revoked_at IS NULL`).bind(book_id).all()).results.map((g) => g.grant_id)
    : [];
  const res = await db.batch([
    ...ids.flatMap((id) => [
      db.prepare(`UPDATE pro_consent_receipts SET revoked_at = ? WHERE receipt_id = ? AND revoked_at IS NULL`).bind(now, id),
      db.prepare(`INSERT INTO pro_revocation_log (kind, ref_id, at) VALUES ('consent', ?, ?)`).bind(id, now),
    ]),
    ...grants.flatMap((g) => [
      db.prepare(`UPDATE pro_access_grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL`).bind(now, g),
      db.prepare(`INSERT INTO pro_revocation_log (kind, ref_id, at) VALUES ('grant', ?, ?)`).bind(g, now),
    ]),
  ]);
  return { ok: true, revoked: ids.reduce((n, _, i) => n + (res[2 * i]?.meta?.changes || 0), 0), grants_revoked: grants.length };
}
/** The member's own receipts, newest first, withdrawn ones included. */
export async function listConsents(db, { user_id }) {
  return (await db.prepare(`SELECT receipt_id, scope, book_id, text_digest, granted_at, revoked_at FROM pro_consent_receipts WHERE user_id = ? ORDER BY granted_at DESC, receipt_id`)
    .bind(user_id).all()).results;
}
/** Exact match: a receipt for one book does not cover the account, or the reverse. */
export async function activeConsent(db, { user_id, scope, book_id = null }) {
  const r = await db.prepare(`SELECT receipt_id FROM pro_consent_receipts WHERE user_id = ? AND scope = ? AND (book_id IS ? OR book_id = ?) AND revoked_at IS NULL LIMIT 1`)
    .bind(user_id, scope, book_id, book_id).first();
  return !!r;
}

/** Client-side state that must be dropped when the active client book changes. */
export const CLIENT_SWITCH_PURGE = Object.freeze(["preview", "recipients", "ai_state", "notes_draft", "scope_cache"]);
export function clientSwitchPurge(state) {
  const out = { ...state };
  for (const k of CLIENT_SWITCH_PURGE) delete out[k];
  return out;
}
