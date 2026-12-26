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
//   GET  /api/v2/reports/consents                    consent wording and the member's own receipts (#816)
//   POST /api/v2/reports/consents                    give one: { scope, book_id?, text_digest }
//   DELETE /api/v2/reports/consents/{scope}[?book=]  withdraw one scope; the others stay
//   GET  /api/v2/reports/{artifact}/files/{format}   recipient retrieval: token in `Authorization: Bearer`, no-store
//   GET  /api/v2/reports/{artifact}/history          recipient history view, with what is needed to check the file
//                                                    The token alone decides which copy is read; the shared page sends "shared" as {artifact}.
//
// Personal Pro reports need only the capabilities route: they are built,
// saved and exported in the browser. Every other route is behind its own
// flag in env.PRO_REPORT_FLAGS (JSON; all false by default) and returns
// 404 feature_disabled while off, so nothing new is reachable in production.
// ----------------------------------------------------------------------------

import { resolveCapabilities, can, DEFAULT_FLAGS, DENIAL_REASONS } from "../../assets/js/pro/capabilities.js";
import { authorizeBook, transition, activeConsent, recordConsent, revokeConsent, listConsents, consentDigest, CONSENT_TEXT, BOOK_ONLY_CONSENTS } from "../lib/pro/books.js";
import { approvalRecheck, consumeIssueQueue, createIssueJob, ed25519Signer, publicJob } from "../lib/pro/issuance.js";
import { reportStore } from "../lib/pro/report-store.js";
import { retrieve, history } from "../lib/pro/distribution.js";
import { accountFor } from "../lib/pro/account.js";
import { approvalRefusal } from "../lib/pro/release-gate.js";
import { opaqueRef } from "../lib/pi-hash.js";
import { CLIENT_ROUTES, handleClientBooks, runReportSchedules } from "./client-books.js";

export { accountFor };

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
 * Restricted-action grants, from server-side records only; never from the request.
 *   issuance        env.PRO_ISSUANCE_ACCOUNTS (JSON array of user ids; unset = nobody)
 *   archive_consent an active `archive` consent receipt for exactly this book (or the account, without one)
 *   sync            an active `sync` consent receipt, matched the same way
 *   client_mandate  with a book: a current role on it. Without: env.PRO_CLIENT_BOOK_ACCOUNTS (JSON array; unset = nobody)
 *   recipient_share an active `client_share` consent receipt for exactly this book
 * A read failure grants nothing and names the grant in `unreadable`: the answer is unknown,
 * so a caller says so and does not record a refusal. Each receipt is read only while its flag is
 * on: with `report_issuance` or `report_sync` off the action is refused as
 * feature_disabled before any grant is looked at, so the lookup could not
 * change a decision (and its table may not be migrated yet).
 */
export async function grantsFor(env, user, book_id = null, now = new Date().toISOString()) {
  let issuance = false;
  const unreadable = [];
  try { issuance = JSON.parse(env.PRO_ISSUANCE_ACCOUNTS || "[]").includes(user.id); } catch { issuance = false; }
  const flags = flagsOf(env);
  const consented = async (scope, grant) => {
    try { return await activeConsent(env.HEALTH_DB, { user_id: user.id, scope, book_id }); } catch { unreadable.push(grant); return false; }
  };
  const grants = { issuance, archive_consent: flags.report_issuance ? await consented("archive", "archive_consent") : false };
  if (flags.report_sync) grants.sync = await consented("sync", "sync");
  // Client work: on one book, a current role; to open a new book, the owner's account list.
  if (flags.client_books) {
    if (book_id) grants.client_mandate = (await authorizeBook(env.HEALTH_DB, { user_id: user.id, book_id, action: "read", now }).catch(() => { unreadable.push("client_mandate"); return {}; })).ok === true;
    else try { grants.client_mandate = JSON.parse(env.PRO_CLIENT_BOOK_ACCOUNTS || "[]").includes(user.id); } catch { grants.client_mandate = false; }
  }
  if (flags.report_sharing && book_id) grants.recipient_share = await consented("client_share", "recipient_share");
  if (unreadable.length) grants.unreadable = unreadable;
  return grants;
}

/**
 * The consent center (#816). A member sees and changes only their own receipts.
 * Giving a consent for a book needs the owner role on it. Withdrawing needs only
 * the receipt, so a member who has lost a book can still withdraw.
 * A storage failure is 503, never an empty list or a withdrawal that did not happen.
 */
async function handleConsents(request, env, { user, parts, url, now }) {
  const db = env.HEALTH_DB, user_id = user.id;
  try {
    if (request.method === "GET" && parts.length === 1) {
      return json({
        scopes: Object.entries(CONSENT_TEXT).map(([scope, text]) => ({ scope, text, text_digest: consentDigest(scope), book_required: BOOK_ONLY_CONSENTS.includes(scope) })),
        receipts: await listConsents(db, { user_id }),
      });
    }
    if (request.method === "POST" && parts.length === 1) {
      let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
      const scope = body?.scope, book_id = body?.book_id ?? null;
      if (typeof scope !== "string" || !Object.hasOwn(CONSENT_TEXT, scope)) return json({ error: "unknown_scope" }, 400);
      if (book_id !== null && (typeof book_id !== "string" || !book_id)) return json({ error: "invalid_book" }, 400);
      if (!book_id && BOOK_ONLY_CONSENTS.includes(scope)) return json({ error: "book_required" }, 400);
      // The receipt records the wording the member saw, so that wording must be the current one.
      if (body.text_digest !== consentDigest(scope)) return json({ error: "consent_wording_changed" }, 409);
      if (book_id) {
        const a = await authorizeBook(db, { user_id, book_id, action: "assign", now }); // owner only
        if (!a.ok) return json({ error: a.reason }, a.status);
      }
      const open = (await listConsents(db, { user_id })).find((r) => r.scope === scope && r.book_id === book_id && !r.revoked_at && r.text_digest === body.text_digest);
      if (open) return json({ receipt: open });
      const r = await recordConsent(db, { receipt_id: `cr_${crypto.randomUUID()}`, user_id, book_id, scope, now });
      return json({ receipt: { ...r.receipt, revoked_at: null } }, 201);
    }
    if (request.method === "DELETE" && parts.length === 2) {
      if (!Object.hasOwn(CONSENT_TEXT, parts[1])) return json({ error: "unknown_scope" }, 400);
      const r = await revokeConsent(db, { user_id, scope: parts[1], book_id: url.searchParams.get("book") || null, now });
      return json({ scope: parts[1], revoked: r.revoked, links_revoked: r.grants_revoked });
    }
  } catch {
    return json({ error: "consent_unavailable" }, 503);
  }
  return json({ error: "not_found" }, 404);
}

/** Public halves of the issuing keys: retired ones from configuration, the current one from its private half. */
export function issuerKeys(env) {
  const keys = {};
  try { for (const [id, hex] of Object.entries(JSON.parse(env.PRO_REPORTS_PUBLIC_KEYS || "{}"))) if (/^[0-9a-f]{64}$/.test(hex)) keys[id] = hex; } catch { /* unreadable: those keys stay unknown */ }
  if (/^[0-9a-f]{64}$/.test(env.PRO_REPORTS_SIGNING_KEY || "") && env.PRO_REPORTS_SIGNING_KEY_ID) keys[env.PRO_REPORTS_SIGNING_KEY_ID] = ed25519Signer(env.PRO_REPORTS_SIGNING_KEY, env.PRO_REPORTS_SIGNING_KEY_ID).publicKeyHex;
  return keys;
}

/**
 * deps (tests): { session(request, env) → { user } | Response, now(), r2, queue }
 * In production `session` is requireSession from worker/lib/auth.js, injected
 * by the router so this module does not import the auth stack.
 */
export async function handleReportsV2(request, env, deps) {
  const url = new URL(request.url);
  const parts = url.pathname.replace(/\/+$/, "").split("/").slice(4); // after /api/v2/reports
  const clock = deps.now || (() => new Date().toISOString());
  const now = clock();
  const flags = flagsOf(env);

  // Recipient routes authenticate by bearer token, not by session.
  if (request.method === "GET" && parts.length >= 2 && (parts[1] === "files" || parts[1] === "history")) {
    if (!flags.report_sharing) return json({ error: "feature_disabled" }, 404);
    const auth = request.headers.get("authorization") || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
    if (parts[1] === "history") {
      const r = await history(env.HEALTH_DB, { token, now: clock, keyring: issuerKeys(env) });
      return json(r.body, r.status, r.headers);
    }
    const r = await retrieve(env.HEALTH_DB, reportStore(deps.r2 || env.PRO_REPORTS_R2), { token, format: parts[2], if_none_match: request.headers.get("if-none-match"), now: clock, keyring: issuerKeys(env) });
    if (r.status === 200) return new Response(r.body, { status: 200, headers: r.headers });
    return new Response(r.body ? JSON.stringify(r.body) : null, { status: r.status, headers: r.headers });
  }

  const s = await deps.session(request, env);
  if (s instanceof Response) return s;
  if (parts[0] === "consents") {
    if (!flags.consent_center) return json({ error: "feature_disabled" }, 404);
    return handleConsents(request, env, { user: s.user, parts, url, now });
  }
  const account = await accountFor(env, s.user, Date.parse(now));
  const grants = await grantsFor(env, s.user);

  if (Object.hasOwn(CLIENT_ROUTES, parts[0])) {
    const r = await handleClientBooks(request, parts, { db: env.HEALTH_DB, user: s.user, account, flags, now, quota: deps.quota || {}, grantsFor: (book_id) => grantsFor(env, s.user, book_id, now) });
    return json(r.body, r.status);
  }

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
    const lapsed = await approvalRefusal(env.HEALTH_DB, { review_id: rv.review_id, book_id: rv.book_id, revision_digest: rv.revision_digest, now });
    if (lapsed) return json({ error: lapsed }, 409);
    // Grants come from server-side records; `archive: true` in the body is a request, not consent.
    const g = await grantsFor(env, s.user, body.book_id);
    if (g.unreadable || account.unreadable) return json({ error: "reports_unavailable" }, 503);
    const ctx = { account, flags, grants: g, quota: deps.quota || {} };
    for (const action of body.archive ? ["sign", "archive"] : ["sign"]) {
      const c = can(ctx, action);
      if (!c.ok) return json({ error: c.reason, action, message: DENIAL_REASONS[c.reason] }, 403);
    }
    if (!deps.queue) return json({ error: "issuance_unavailable" }, 503);
    const r = await createIssueJob(env.HEALTH_DB, { org_id: s.user.id, idempotency_key: body.idempotency_key, book_id: body.book_id, review_id: body.review_id,
      revision_digest: rv.revision_digest, formats: body.formats, archive: !!body.archive, now });
    if (!r.ok) return json({ error: r.reason }, r.status);
    // The same request sent again is the retry: a job that is waiting is queued again. The consumer drops duplicates.
    if (["queued", "failed", "unavailable"].includes(r.job.state)) {
      try { await deps.queue.send({ job_id: r.job.id }); } catch { return json({ error: "issuance_unavailable", id: r.job.id }, 503); }
    }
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
    let body; try { body = await request.json(); } catch { return json({ error: "invalid_json" }, 400); }
    // As on /reviews/{id}/state: the decision names the version and the exact revision the reviewer had on screen.
    if (!Number.isSafeInteger(body?.expected_version)) return json({ error: "expected_version_required" }, 400);
    const rv = await env.HEALTH_DB.prepare("SELECT book_id, revision_digest FROM pro_reviews WHERE review_id = ?").bind(parts[0]).first();
    const a = rv ? await authorizeBook(env.HEALTH_DB, { user_id: s.user.id, book_id: rv.book_id, action: "read", now }) : null;
    if (!a?.ok) return json({ error: "not_found" }, 404);
    if (body.revision_digest !== rv.revision_digest) return json({ error: "different_revision" }, 409);
    const r = await transition(env.HEALTH_DB, { review_id: parts[0], to: "approved", actor: s.user.id, expected_version: body.expected_version, now });
    if (!r.ok) return json({ error: r.reason }, r.status);
    return json(r);
  }

  return json({ error: "not_found" }, 404);
}

/** The daily recurring-draft run. Off, and without a query, until `report_sync` is on. */
export const runSchedules = (env, now = new Date().toISOString()) => runReportSchedules(env, {
  now, flags: flagsOf(env), accountFor: (user) => accountFor(env, user, Date.parse(now)), grantsFor: (user) => grantsFor(env, user),
});

/**
 * What a queued job must still pass: the review, its reviewer and the consent
 * (approvalRecheck), then the requester's role on the book, plan and issuance
 * grant. The allowance was checked when the request was accepted.
 * A plan, consent, role or review that cannot be read is unknown, not refused:
 * the job then waits, keeps its attempts and leaves no file (UNKNOWN_REASONS).
 */
const ACCEPTED = { "issued.reports": { remaining: 1 }, "archive.bytes": { remaining: 1 } };
export function issueRecheck(env, now) {
  const clock = typeof now === "function" ? now : () => now;
  const approved = approvalRecheck(env.HEALTH_DB, clock);
  const recheck = async (job) => {
    const now = clock();
    const r = await approved(job);
    if (!r.ok) return r;
    const user = { id: job.org_id };
    const a = await authorizeBook(env.HEALTH_DB, { user_id: user.id, book_id: job.book_id, action: "issue", now });
    if (!a.ok) return { ok: false, reason: a.reason };
    const ctx = { account: await accountFor(env, user, Date.parse(now)), flags: flagsOf(env), grants: await grantsFor(env, user, job.book_id, now), quota: ACCEPTED };
    if (ctx.account.unreadable) return { ok: false, reason: "plan_unknown" };
    if (ctx.grants.unreadable) return { ok: false, reason: "permission_unknown" };
    for (const action of job.archive ? ["sign", "archive"] : ["sign"]) {
      const c = can(ctx, action);
      if (!c.ok) return { ok: false, reason: c.reason };
    }
    return { ok: true };
  };
  return async (job) => { try { return await recheck(job); } catch { return { ok: false, reason: "permission_unknown" }; } };
}

/**
 * The issuance queue. Until `report_issuance` is on, messages wait. The signing
 * key is read here and nowhere else. No renderer is wired: the server holds a
 * report's digest, not the report, so a job ends as `renderer_unavailable`.
 */
export const runIssueQueue = (batch, env, opts = {}) => consumeIssueQueue(batch, env.HEALTH_DB, async () => {
  if (!flagsOf(env).report_issuance) return null;
  const now = opts.now || (() => new Date().toISOString());
  const key = env.PRO_REPORTS_SIGNING_KEY, key_id = env.PRO_REPORTS_SIGNING_KEY_ID;
  return {
    now, recheck: issueRecheck(env, now), r2: reportStore(env.PRO_REPORTS_R2),
    signer: /^[0-9a-f]{64}$/.test(key || "") && key_id ? ed25519Signer(key, key_id) : null,
    render: opts.render || (async () => { throw Object.assign(new Error("no renderer"), { code: "unavailable" }); }),
    charge: opts.charge,
  };
});
