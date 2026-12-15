// worker/handlers/reports-v2.js
// ----------------------------------------------------------------------------
// /api/v2/reports (#774, #779, #780, #781). Contract: docs/data-contracts/reports-v2.md.
// NOT routed yet: worker/index.js wiring is requested from session 03 on #200
// (one line: `if (url.pathname.startsWith("/api/v2/reports")) return handleReportsV2(request, env);`).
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
import { authorizeBook, transition } from "../lib/pro/books.js";
import { createIssueJob, publicJob } from "../lib/pro/issuance.js";
import { retrieve, history } from "../lib/pro/distribution.js";

const NO_STORE = { "content-type": "application/json", "cache-control": "no-store, private" };
const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), { status, headers: { ...NO_STORE, ...extra } });

export function flagsOf(env) {
  try { return { ...DEFAULT_FLAGS, ...(env.PRO_REPORT_FLAGS ? JSON.parse(env.PRO_REPORT_FLAGS) : {}) }; }
  catch { return { ...DEFAULT_FLAGS }; }
}

/** Plan and status straight from the subscription row; a read failure is "unknown", never "free". */
export async function accountFor(env, user) {
  try {
    const row = await env.HEALTH_DB.prepare("SELECT tier, status FROM subscriptions WHERE user_id = ?").bind(user.id).first();
    if (!row) return { id: user.id, plan: "free", plan_status: "active" };
    return { id: user.id, plan: row.tier, plan_status: row.status };
  } catch {
    return { id: user.id, plan: null, plan_status: null };
  }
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
  const account = await accountFor(env, s.user);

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
    const caps = resolveCapabilities({ account, book, flags, grants: {}, quota: {} });
    return json({ ...caps, messages: Object.fromEntries(Object.entries(caps.denied).map(([k, v]) => [k, DENIAL_REASONS[v]])) });
  }

  if (request.method === "POST" && parts.length === 0) {
    if (!flags.report_issuance) return json({ error: "feature_disabled" }, 404);
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const a = await authorizeBook(env.HEALTH_DB, { user_id: s.user.id, book_id: body.book_id, action: "issue", now });
    if (!a.ok) return json({ error: a.reason }, a.status);
    const rv = await env.HEALTH_DB.prepare("SELECT * FROM pro_reviews WHERE review_id = ? AND book_id = ?").bind(body.review_id, body.book_id).first();
    if (!rv) return json({ error: "not_found" }, 404);
    if (rv.state !== "approved") return json({ error: "approval_required", state: rv.state }, 409);
    const grants = { issuance: true, archive_consent: !!body.archive };
    const c = can({ account, flags, grants, quota: deps.quota || {} }, "sign");
    if (!c.ok) return json({ error: c.reason, message: DENIAL_REASONS[c.reason] }, 403);
    const r = await createIssueJob(env.HEALTH_DB, { org_id: s.user.id, idempotency_key: body.idempotency_key, book_id: body.book_id, review_id: body.review_id,
      revision_digest: rv.revision_digest, formats: body.formats, archive: body.archive, now });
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
