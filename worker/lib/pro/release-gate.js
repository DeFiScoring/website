// worker/lib/pro/release-gate.js
// ----------------------------------------------------------------------------
// May an issued copy be made, or read, at this moment? (#779, #780, #781)
//
// The issuing queue asks before each render, before signing and before release.
// The reader's route asks before and after it reads the file. Every answer comes
// from the records as they are now; nothing is remembered from an earlier check.
//
//   approvalRefusal(db, { review_id, book_id, revision_digest, now, superseded })
//        null while the named revision is approved and the person who approved it
//        is still an authorized reviewer of the book; otherwise why not
//   HELD_SQL, heldArgs(job, now)
//        the same conditions inside the final write, for a change that lands
//        between the last check and the write
//   recordRefusal(row, keyring)
//        "record_damaged" when a stored copy's row disagrees with its manifest,
//        or its signature fails under a key this server knows
// ----------------------------------------------------------------------------

import { ed25519 } from "@noble/curves/ed25519";
import { canonicalJson } from "../../../assets/js/pro/canon.js";
import { authorizeBook, submittedBy } from "./books.js";
import { instant } from "./instant.js";

/** Reasons that mean "cannot tell", never "no". They must not close a job or a link for good. */
export const UNKNOWN_REASONS = Object.freeze(["plan_unknown", "permission_unknown"]);

/** The person whose decision is the approval now in force, from the append-only review history. */
export async function approverOf(db, review_id) {
  const e = await db.prepare("SELECT actor_user_id, version FROM pro_review_events WHERE review_id = ? AND to_state = 'approved' ORDER BY version DESC LIMIT 1").bind(review_id).first();
  return e ? { user_id: e.actor_user_id, version: Number(e.version) } : null;
}

/**
 * `superseded`: the copy has been replaced by a corrected one. Its approval ended
 * with the correction, so an ended approval is expected there and the reader sees
 * the copy marked as superseded. A withdrawn approval closes every copy.
 */
export async function approvalRefusal(db, { review_id, book_id, revision_digest, now, superseded = false }) {
  const rv = await db.prepare("SELECT state, version, revision_digest, book_id, author_user_id FROM pro_reviews WHERE review_id = ?").bind(review_id).first();
  if (!rv || rv.book_id !== book_id) return "approval_missing";
  if (rv.state === "withdrawn") return "withdrawn";
  const ended = superseded && rv.state === "invalidated";
  if (rv.state !== "approved" && !ended) return "approval_required";
  if (rv.revision_digest !== revision_digest) return "revision_changed";
  const by = await approverOf(db, review_id);
  // An approved review without the decision that approved it is a damaged record, not an approval.
  if (!by || (!ended && by.version !== Number(rv.version))) return "approval_missing";
  if (by.user_id === rv.author_user_id || await submittedBy(db, { review_id, user_id: by.user_id })) return "self_approval";
  const a = await authorizeBook(db, { user_id: by.user_id, book_id, action: "review", now });
  return a.ok ? null : "reviewer_not_authorized";
}

// `now` and every expires_at are canonical ISO text of one length, so text order is time order.
const NEWEST = (user) => `SELECT m.role || CASE WHEN m.revoked_at IS NULL AND m.expires_at > ? THEN '' ELSE ' ended' END
    FROM pro_mandates m WHERE m.user_id = ${user} AND m.book_id = j.book_id ORDER BY m.grant_revision DESC LIMIT 1`;

export const HELD_SQL = `EXISTS (SELECT 1 FROM pro_issue_jobs j JOIN pro_reviews v ON v.review_id = j.review_id
    JOIN pro_review_events e ON e.review_id = v.review_id AND e.version = v.version AND e.to_state = 'approved'
   WHERE j.job_id = ? AND j.state = 'signing' AND j.attempts = ? AND v.state = 'approved' AND v.book_id = j.book_id AND v.revision_digest = j.revision_digest
     AND (${NEWEST("j.org_id")}) = 'owner'
     AND (${NEWEST("e.actor_user_id")}) = 'reviewer'
     AND EXISTS (SELECT 1 FROM subscriptions s WHERE s.user_id = j.org_id AND s.tier IN ('pro','plus','enterprise') AND s.status IN ('active','trialing','past_due')
                   AND NOT ((s.status = 'past_due' OR s.cancel_at_period_end) AND s.current_period_end IS NOT NULL AND s.current_period_end <= ?))
     AND (j.archive = 0 OR EXISTS (SELECT 1 FROM pro_consent_receipts c WHERE c.user_id = j.org_id AND c.scope = 'archive' AND c.book_id = j.book_id AND c.revoked_at IS NULL)))`;
export function heldArgs(job, now) {
  const at = instant(now);
  return [job.job_id, job.attempts, at, at, Date.parse(at)];
}

const unhex = (s) => Uint8Array.from(String(s).match(/../g) || [], (h) => parseInt(h, 16));

/** row: a pro_issued row. An unknown key is not damage: the reader is told the file cannot be checked. */
export function recordRefusal(row, keyring = {}) {
  let m;
  try { m = JSON.parse(row.manifest_json); } catch { return "record_damaged"; }
  if (!m || m.artifact_sha256 !== row.sha256 || m.revision_digest !== row.revision_digest || m.format !== row.format
      || m.key_id !== row.key_id || m.review_id !== row.review_id || m.issued_at !== row.issued_at) return "record_damaged";
  if (row.object_key && row.object_key !== `issued/${row.book_id}/${row.job_id}/${row.format}`) return "record_damaged";
  if (!Object.hasOwn(keyring, m.key_id)) return null;
  try {
    return ed25519.verify(unhex(row.signature), new TextEncoder().encode(canonicalJson(m)), unhex(keyring[m.key_id])) ? null : "record_damaged";
  } catch { return "record_damaged"; }
}
