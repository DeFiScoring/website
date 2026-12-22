// worker/handlers/reports-v2.js
// ----------------------------------------------------------------------------
// /api/v2/reports (#774, #779, #780, #781). Contract: docs/data-contracts/reports-v2.md.
// Routed in worker/index.js (after the CSRF guard) with
// { session: requireSession, r2: env.PRO_REPORTS_R2, queue: env.PRO_REPORTS_QUEUE }.
//
//   GET  /api/v2/reports/capabilities[?book=<id>]   allowed actions + typed denial reasons (server decision)
//   POST /api/v2/reports                             issue job { idempotency_key, book_id, review_id, formats[], archive }
//   GET  /api/v2/reports/{job_id}                    job status (book members only)
//   POST /api/v2/reports/{review_id}/approve         { expected_version } reviewer approval of that exact revision
//   GET  /api/v2/reports/{artifact}/files/{format}   recipient retrieval: token in `Authorization: Bearer`, no-store
//   GET  /api/v2/reports/{artifact}/history          recipient history view
//
// Personal Pro reports need only the capabilities route: they are built,
// saved and exported in the browser. Every other route is behind its own
// flag in env.PRO_REPORT_FLAGS (JSON; all false by default) and returns
// 404 feature_disabled while off, so nothing new is reachable in production.
// ----------------------------------------------------------------------------

import { resolveCapabilities, can, DEFAULT_FLAGS, DENIAL_REASONS } from "../../assets/js/pro/capabilities.js";
import { authorizeBook, transition, activeConsent } from "../lib/pro/books.js";
import { createIssueJob, publicJob } from "../lib/pro/issuance.js";
import { retrieve, history } from "../lib/pro/distribution.js";
import { opaqueRef } from "../lib/pi-hash.js";

const NO_STORE = { "content-type": "application/json", "cache-control": "no-store, private" };
const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...NO_STORE, ...extra } });

// Optional read-only provider. It is absent in the live router until the
// verified commentary release gate is enabled and a store is connected.
async function commentaryCapability(provider, user, digest, now) {
  const outcome = { account_ref: opaqueRef("acct", user.id), commentary_available: true };
  if (!/^sha256:[a-f0-9]{64}$/.test(digest || "")) return outcome;
  let accepted;
  try { accepted = await provider({ user_id: user.id, revision_digest: digest, now }); } catch { return outcome; }
  if (accepted?.authorized !== true || accepted.revision_digest !== digest || !Array.isArray(accepted.evidence_ids)
      || !accepted.evidence_ids.length || !accepted.evidence_ids.every((id) => typeof id === "string")
      || ![accepted.id, accepted.text, accepted.method, accepted.accepted_receipt].every((s) => typeof s === "string" && s.trim())) return outcome;
  const { id, text, method, evidence_ids, accepted_receipt } = accepted;
  return { ...outcome, accepted_commentary: { id, text, method, evidence_ids, accepted_receipt, revision_digest: digest, authorized: true } };
}

export function flagsOf(env) {
  try { return { ...DEFAULT_FLAGS, ...(env.PRO_REPORT_FLAGS ? JSON.parse(env.PRO_REPORT_FLAGS) : {}) }; }
  catch { return { ...DEFAULT_FLAGS }; }
}

/**
 * Plan and status from the subscription row; a read failure is "unknown", never "free".
 * Same paid-period cutoff as getSubscription() in worker/lib/tiers.js: a past_due
 * or cancel-at-period-end plan whose current_period_end (epoch ms) has passed is
 * "expired" (lapsed: new work denied, local reopen/export of authorized work kept).
 */
export async function accountFor(env, user, nowMs = Date.now()) {
  try {
    const row = await env.HEALTH_DB.prepare("SELECT tier, status, current_period_end, cancel_at_period_end FROM subscriptions WHERE user_id = ?").bind(user.id).first();
    if (!row) return { id: user.id, plan: "free", plan_status: "active" };
    const ended = row.current_period_end != null && Number(row.current_period_end) < nowMs;
    if (ended && (row.status === "past_due" || row.cancel_at_period_end)) return { id: user.id, plan: row.tier, plan_status: "expired" };
    return { id: user.id, plan: row.tier, plan_status: row.status };
  } catch {
    return { id: user.id, plan: null, plan_status: null };
  }
}

/**
 * Restricted-action grants, from server-side records only; never from the request.
 *   issuance        env.PRO_ISSUANCE_ACCOUNTS (JSON array of user ids; unset = nobody)
 *   archive_consent an active `archive` consent receipt (book-scoped or account-wide)
 * A read failure grants nothing. The consent table is read only while
 * `report_issuance` is on: with it off, `archive` is refused as
 * feature_disabled before any grant is looked at, so the lookup could not
 * change a decision (and its table may not be migrated yet).
 */
export async function grantsFor(env, user, book_id = null) {
  let issuance = false;
  try { issuance = JSON.parse(env.PRO_ISSUANCE_ACCOUNTS || "[]").includes(user.id); } catch { issuance = false; }
  let archive_consent = false;
  if (flagsOf(env).report_issuance) {
    try { archive_consent = await activeConsent(env.HEALTH_DB, { user_id: user.id, scope: "archive", book_id }); } catch { archive_consent = false; }
  }
  return { issuance, archive_consent };
}

/**
 * deps (tests): { session(request, env) → { user } | Response, now(), r2, queue }
 * In production `session` is requireSession from worker/lib/auth.js, injected
 * by the router so this module does not import the auth stack.
 */
export async function handleReportsV2(request, env, deps) {
  const url = new URL(request.url);
  const parts = url.pathname.replace(/\/+$/, "").split("/").slice(4); // after /api/v2/reports
  const now = (deps.now || (() => new Date().toISOString()))();
  const flags = flagsOf(env);

  // Recipient routes authenticate by bearer token, not by session.
  if (request.method === "GET" && parts.length >= 2 && (parts[1] === "files" || parts[1] === "history")) {
    if (!flags.report_sharing) return json({ error: "feature_disabled" }, 404);
    const auth = request.headers.get("authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
    if (parts[1] === "history") {
      const r = await history(env.HEALTH_DB, { token, now });
      return json(r.body, r.status);
    }
    const r = await retrieve(env.HEALTH_DB, deps.r2 || env.PRO_REPORTS_R2, { token, format: parts[2], if_none_match: request.headers.get("if-none-match"), now });
    if (r.status === 200) return new Response(r.body, { status: 200, headers: r.headers });
    return new Response(r.body ? JSON.stringify(r.body) : null, { status: r.status, headers: r.headers });
  }

  const s = await deps.session(request, env);
  if (s instanceof Response) return s;
  const account = await accountFor(env, s.user, Date.parse(now));
  const grants = await grantsFor(env, s.user);

  if (request.method === "GET" && parts[0] === "capabilities" && parts.length === 1) {
    const bookId = url.searchParams.get("book");
    let book = null;
    if (bookId && bookId !== "personal") {
      if (!flags.client_books) return json({ error: "feature_disabled" }, 404);
      const a = await authorizeBook(env.HEALTH_DB, { user_id: s.user.id, book_id: bookId, action: "read", now });
      // A book outside the membership is indistinguishable from a missing one.
      if (!a.ok) return json({ error: a.reason === "not_found" ? "not_found" : a.reason }, a.status);
      book = { id: bookId, kind: "client", owner_id: null, purpose: "client_review" };
    }
    const caps = resolveCapabilities({ account, book, flags, grants: bookId && bookId !== "personal" ? await grantsFor(env, s.user, bookId) : grants, quota: deps.quota || {} });
    const commentary = !book && caps.allowed.includes("render_preview") && typeof deps.acceptedReportCommentary === "function"
      ? await commentaryCapability(deps.acceptedReportCommentary, s.user, url.searchParams.get("revision"), now) : {};
    return json({ ...caps, ...commentary, messages: Object.fromEntries(Object.entries(caps.denied).map(([k, v]) => [k, DENIAL_REASONS[v]])) });
  }

  if (request.method === "POST" && parts.length === 0) {
    if (!flags.report_issuance) return json({ error: "feature_disabled" }, 404);
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const a = await authorizeBook(env.HEALTH_DB, { user_id: s.user.id, book_id: body.book_id, action: "issue", now });
    if (!a.ok) return json({ error: a.reason }, a.status);
    const rv = await env.HEALTH_DB.prepare("SELECT * FROM pro_reviews WHERE review_id = ? AND book_id = ?").bind(body.review_id, body.book_id).first();
    if (!rv) return json({ error: "not_found" }, 404);
    if (rv.state !== "approved") return json({ error: "approval_required", state: rv.state }, 409);
    // Grants come from server-side records; `archive: true` in the body is a request, not consent.
    const g = await grantsFor(env, s.user, body.book_id);
    const ctx = { account, flags, grants: g, quota: deps.quota || {} };
    for (const action of body.archive ? ["sign", "archive"] : ["sign"]) {
      const c = can(ctx, action);
      if (!c.ok) return json({ error: c.reason, action, message: DENIAL_REASONS[c.reason] }, 403);
    }
    const r = await createIssueJob(env.HEALTH_DB, { org_id: s.user.id, idempotency_key: body.idempotency_key, book_id: body.book_id, review_id: body.review_id,
      revision_digest: rv.revision_digest, formats: body.formats, archive: !!body.archive, now });
    if (!r.ok) return json({ error: r.reason }, r.status);
    if (r.created && deps.queue) await deps.queue.send({ job_id: r.job.id });
    return json(r.job, r.status);
  }

  if (request.method === "GET" && parts.length === 1) {
    if (!flags.report_issuance) return json({ error: "feature_disabled" }, 404);
    const job = await env.HEALTH_DB.prepare("SELECT * FROM pro_issue_jobs WHERE job_id = ?").bind(parts[0]).first();
    if (!job) return json({ error: "not_found" }, 404);
    const a = await authorizeBook(env.HEALTH_DB, { user_id: s.user.id, book_id: job.book_id, action: "read", now });
    if (!a.ok) return json({ error: "not_found" }, 404);
    return json(publicJob(job));
  }

  if (request.method === "POST" && parts.length === 2 && parts[1] === "approve") {
    if (!flags.client_books) return json({ error: "feature_disabled" }, 404);
    let body = {}; try { body = await request.json(); } catch { /* empty body allowed */ }
    const r = await transition(env.HEALTH_DB, { review_id: parts[0], to: "approved", actor: s.user.id, expected_version: body.expected_version, now });
    if (!r.ok) return json({ error: r.reason }, r.status);
    return json(r);
  }

  return json({ error: "not_found" }, 404);
}
