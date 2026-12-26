/* DeFiScoring – Admin: review of challenged research-assistant answers (#806)
 *
 *   GET  /api/admin/answer-reviews                what is waiting; no figure, no member
 *   GET  /api/admin/answer-reviews/{id}           one item; its content only for its holder
 *   POST /api/admin/answer-reviews/{id}/take      { version }
 *   POST /api/admin/answer-reviews/{id}/decide    { version, outcome, statement_id?, explanation, corrected_text? }
 *
 * Off until ANSWER_REVIEW_ENABLED is "true". Every route needs
 * `disposition.record`, which only a staff role gives (AUTHZ_MODE "dual" or
 * "roles"); the legacy admin flag does not. Taking and deciding are audited in
 * the same batch as the change. The audit row holds ids and states: never a
 * figure, the note or the reviewer's text, because it cannot be erased.
 * Contract: docs/data-contracts/answer-review.md.
 */
import { requirePermission, recordAudited } from "../../lib/admin.js";
import { AuditError, auditErrorResponse } from "../../lib/audit.js";
import { isConflict, prepareDecision, prepareTake, reviewItem, reviewQueue } from "../../lib/answer-review.js";
import { json, readObject, reply } from "../answer-challenges.js";

const KEYS = { take: new Set(["version"]), decide: new Set(["version", "outcome", "statement_id", "explanation", "corrected_text"]) };

/** The answer, or null when the path is not one of these or the switch is off. */
export async function handleAdminAnswerReviews(request, env, url, { now = Date.now() } = {}) {
  if (env.ANSWER_REVIEW_ENABLED !== "true") return null;
  const m = /^\/api\/admin\/answer-reviews(?:\/(ach_[0-9A-Za-z]{26})(?:\/(take|decide))?)?$/.exec(url.pathname);
  if (!m) return null;
  const [, id, verb] = m, method = verb ? "POST" : "GET";
  if (request.method !== method) return json({ success: false, error: "method_not_allowed" }, 405, { allow: method });
  const auth = await requirePermission(request, env, "disposition.record");
  if (auth instanceof Response) return auth;
  const db = env.HEALTH_DB, me = auth.user.id;
  if (!id) return json({ ok: true, ...await reviewQueue(db, me, now) });
  if (!verb) return reply(await reviewItem(db, me, id, now));
  const { refused, body } = await readObject(request, KEYS[verb], 8192);
  if (refused) return refused;
  if (!Number.isSafeInteger(body.version)) return json({ ok: false, error: "invalid_request", field: "version" }, 400);
  const p = verb === "take" ? await prepareTake(db, me, id, body.version, now) : await prepareDecision(db, me, id, body, now);
  if (!p.ok) return reply(p);
  const after = verb === "take" ? { state: "in_review", version: p.row.seq + 1 } : { state: "decided", outcome: body.outcome, version: p.row.seq + 1 };
  try {
    await recordAudited(env, request, auth, { action: "answer_review." + verb, targetId: id, before: { state: p.row.state, version: p.row.seq }, after,
      reason: verb === "take" ? "Taken for review" : `Decision recorded: ${body.outcome}` }, [p.statement]);
  } catch (e) {
    if (isConflict(e) || isConflict(e?.cause)) return json({ ok: false, error: "version_conflict" }, 409);
    if (e instanceof AuditError) return auditErrorResponse(e);
    throw e;
  }
  return reply(await reviewItem(db, me, id, now));
}
