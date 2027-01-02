// worker/handlers/client-books.js
// ----------------------------------------------------------------------------
// The client-report workflow under /api/v2/reports (#779, #780, #781, #782):
// books and members, reviews, issued copies, recipient links, corrections and
// recurring drafts. Contract: docs/data-contracts/reports-v2.md.
//
// handleReportsV2 calls this after the session check. Every route first reads
// its flag and answers 404 feature_disabled, without a query, while it is off.
// The server stores digests, roles and decisions here, never report figures.
// ----------------------------------------------------------------------------

import { can, DENIAL_REASONS } from "../../assets/js/pro/capabilities.js";
import * as B from "../lib/pro/books.js";
import { correct, createGrant, readRefusal, revokeGrant } from "../lib/pro/distribution.js";
import * as schedules from "../lib/pro/schedules.js";
import { layoutId, PERSONAL, templateOf } from "../../assets/js/pro/scheduled-draft.js";
import { instant, stillValid } from "../lib/pro/instant.js";
import { hashOf } from "../lib/pi-hash.js";
import { policyRoutes } from "./client-policies.js";
import { recordReviewStep, telemetryOn } from "../lib/risk/review-telemetry-writer.js";

export const LIMITS = Object.freeze({ books: 50, members: 20, schedules: 20, link_days: 90, text: 500, alias: 80 });
export const CLIENT_ROUTES = Object.freeze({ books: "client_books", reviews: "client_books", exceptions: "client_books", issued: "report_issuance", links: "report_sharing", schedules: "report_sync", drafts: "report_sync" });
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const ROLES = ["analyst", "reviewer", "client_viewer"];
const DAY = 86_400_000;

const refuse = (error, status, extra = {}) => ({ status, body: { error, ...extra } });
const ok = (body, status = 200) => ({ status, body });
const id = (prefix) => `${prefix}_${crypto.randomUUID()}`;
const token = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
/** A short label or reason: trimmed text without control characters, or null. */
const line = (v, max) => (typeof v === "string" && v.trim() && v.trim().length <= max && !/[\u0000-\u001f\u007f]/.test(v) ? v.trim() : null);

/** Usage figures (#802), off by default. A failed write never changes the answer. */
async function measure(c, rv, step, extra) {
  if (!telemetryOn(c.env)) return false;
  try {
    const book = await c.db.prepare("SELECT owner_user_id FROM pro_books WHERE book_id = ?").bind(rv.book_id).first();
    return book ? (await recordReviewStep(c.env, { ...rv, owner_user_id: book.owner_user_id }, step, { now: c.now, ...extra })).recorded : false;
  } catch { return false; /* counted as missing, never as zero */ }
}

/** c: { db, env, user, account, flags, now, grantsFor(book_id), quota } */
export async function handleClientBooks(request, parts, c) {
  const [area, ref, sub, subRef] = parts;
  if (!c.flags[CLIENT_ROUTES[area]]) return refuse("feature_disabled", 404);
  let body = {};
  if (request.method === "POST") {
    try { body = await request.json(); } catch { return refuse("invalid_json", 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return refuse("invalid_json", 400);
  }
  const at = `${request.method} ${area}${ref ? "/:id" : ""}${sub ? `/${sub}` : ""}${subRef ? "/:ref" : ""}`;
  const route = ROUTES[at];
  if (!route || parts.length > 4) return refuse("not_found", 404);
  try { return await route({ ...c, body, ref, subRef }); }
  catch { return refuse("reports_unavailable", 503); }   // never an empty list, or a change that did not happen
}

const member = (c, book_id, action) => B.authorizeBook(c.db, { user_id: c.user.id, book_id, action, now: c.now });
const denied = (a) => refuse(a.reason, a.status);
/** A plan or grant that could not be read is unknown, not refused. Thrown, so a route answers 503 and a run tries again. */
const readable = (x) => { if (x.unreadable) throw new Error("permission_unreadable"); return x; };
async function permitted(c, action, book_id) {
  const r = can({ account: readable(c.account), flags: c.flags, grants: readable(await c.grantsFor(book_id)), quota: c.quota }, action);
  return r.ok ? null : refuse(r.reason, 403, { action, message: DENIAL_REASONS[r.reason] });
}
const count = async (c, sql, ...args) => Number((await c.db.prepare(sql).bind(...args).first()).n);

const ROUTES = {
  // ── books and members ─────────────────────────────────────────────────────
  "GET books": async (c) => ok({ books: await B.listBooks(c.db, { user_id: c.user.id, now: c.now }) }),

  "POST books": async (c) => {
    const no = await permitted(c, "client_review", null);
    if (no) return no;
    const alias = line(c.body.client_alias, LIMITS.alias);
    if (!alias) return refuse("invalid_alias", 400);
    if (await count(c, "SELECT COUNT(*) AS n FROM pro_books WHERE owner_user_id = ?", c.user.id) >= LIMITS.books) return refuse("limit_reached", 409);
    const book_id = id("bk");
    await B.createBook(c.db, { book_id, org_id: c.user.id, owner_user_id: c.user.id, kind: "client", client_alias: alias, purpose: "client_review", now: c.now });
    return ok({ book: { book_id, client_alias: alias, role: "owner" } }, 201);
  },

  "GET books/:id/members": async (c) => {
    const a = await member(c, c.ref, "assign");
    return a.ok ? ok({ members: await B.listMembers(c.db, { book_id: c.ref, now: c.now }) }) : denied(a);
  },

  "POST books/:id/members": async (c) => {
    const a = await member(c, c.ref, "assign");
    if (!a.ok) return denied(a);
    const { user_id, role, expires_at } = c.body;
    if (!ROLES.includes(role)) return refuse("invalid_role", 400);
    if (typeof user_id !== "string" || !user_id) return refuse("member_not_found", 404);
    // The owner's own access never changes here, so a book cannot lose its owner.
    if (user_id === c.user.id) return refuse("owner_role_fixed", 409);
    if (!stillValid(expires_at, c.now)) return refuse("invalid_expiry", 400);
    if (!(await c.db.prepare("SELECT 1 AS x FROM users WHERE id = ?").bind(user_id).first())) return refuse("member_not_found", 404);
    const members = await B.listMembers(c.db, { book_id: c.ref, now: c.now });
    if (!members.some((m) => m.user_id === user_id) && members.length >= LIMITS.members) return refuse("limit_reached", 409);
    const mandate_id = id("md");
    const r = await B.grantMandate(c.db, { mandate_id, book_id: c.ref, user_id, role, purpose: "client_review", expires_at, now: c.now });
    return r.ok === false ? refuse(r.reason, 400) : ok({ member: { mandate_id, user_id, role, expires_at } }, 201);
  },

  // Ends every role the person holds on the book, older ones included.
  "DELETE books/:id/members/:ref": async (c) => {
    const a = await member(c, c.ref, "assign");
    if (!a.ok) return denied(a);
    if (c.subRef === c.user.id) return refuse("owner_role_fixed", 409);
    const revoked = await B.removeMember(c.db, { book_id: c.ref, user_id: c.subRef, now: c.now });
    return revoked ? ok({ revoked }) : refuse("not_found", 404);
  },

  // ── reviews ───────────────────────────────────────────────────────────────
  "GET reviews": async (c) => ok({ reviews: await B.inbox(c.db, { user_id: c.user.id, now: c.now }) }),

  // The server keeps the report's digest, not the report. `replaces` names the revision this one edits.
  "POST books/:id/reviews": async (c) => {
    const a = await member(c, c.ref, "submit");
    if (!a.ok) return denied(a);
    const { revision_digest, manifest_digest, replaces = null } = c.body;
    if (!DIGEST.test(revision_digest) || !DIGEST.test(manifest_digest) || (replaces !== null && !DIGEST.test(replaces)) || replaces === revision_digest) return refuse("invalid_digest", 400);
    // Said to replace a report this client does not have: nothing would be ended, so nothing is started.
    if (replaces && !(await c.db.prepare("SELECT 1 AS x FROM pro_reviews WHERE book_id = ? AND revision_digest = ?").bind(c.ref, replaces).first())) return refuse("replaced_report_not_found", 404);
    const r = await B.openReview(c.db, { book_id: c.ref, revision_digest, manifest_digest, author: c.user.id, now: c.now });
    const rv = await B.getReview(c.db, r.review_id);
    if (rv.manifest_digest !== manifest_digest) return refuse("manifest_differs", 409);
    const old = replaces ? await B.invalidateOnChange(c.db, { book_id: c.ref, old_digest: replaces, actor: c.user.id, now: c.now }) : null;
    if (old?.invalidated) {
      const before = await c.db.prepare("SELECT review_id, book_id, manifest_digest, version FROM pro_reviews WHERE book_id = ? AND revision_digest = ?").bind(c.ref, replaces).first();
      await measure(c, before, "replaced", { version: before.version, successor: rv.review_id });
    }
    return ok({ review: rv, replaced_approval: old?.invalidated ?? false }, r.created ? 201 : 200);
  },

  // Every review of one book, so its author and owner can find one after it leaves their inbox.
  "GET books/:id/reviews": async (c) => {
    const a = await member(c, c.ref, "read");
    return a.ok ? ok({ role: a.role, reviews: await B.listReviews(c.db, { book_id: c.ref }) }) : denied(a);
  },

  "GET reviews/:id": async (c) => {
    const rv = await B.getReview(c.db, c.ref);
    const a = rv ? await member(c, rv.book_id, "read") : null;
    return a?.ok ? ok({ review: rv, history: await B.reviewHistory(c.db, c.ref), usage_figures: telemetryOn(c.env) }) : refuse("not_found", 404);
  },

  // The page opened the file of an approved report and it matched. Counted once per approval (#802).
  "POST reviews/:id/opened": async (c) => {
    const rv = await B.getReview(c.db, c.ref);
    const a = rv ? await member(c, rv.book_id, "read") : null;
    if (!a?.ok) return refuse("not_found", 404);
    if (c.body.revision_digest !== rv.revision_digest || c.body.manifest_digest !== rv.manifest_digest) return refuse("different_revision", 409);
    return ok({ recorded: rv.state === "approved" && await measure(c, rv, "opened_again", { version: rv.version }) });
  },

  // The decision names the version and the exact revision the person was looking at.
  "POST reviews/:id/state": async (c) => {
    const { to, expected_version, revision_digest } = c.body;
    const reason = c.body.reason == null ? null : line(c.body.reason, LIMITS.text);
    if (c.body.reason != null && !reason) return refuse("invalid_reason", 400);
    if (!Number.isSafeInteger(expected_version)) return refuse("expected_version_required", 400);
    const rv = await B.getReview(c.db, c.ref);
    const a = rv ? await member(c, rv.book_id, "read") : null;
    if (!a?.ok) return refuse("not_found", 404);
    if (revision_digest !== rv.revision_digest) return refuse("different_revision", 409);
    const r = await B.transition(c.db, { review_id: c.ref, to, actor: c.user.id, reason, expected_version, now: c.now });
    if (r.ok) await measure(c, rv, r.state, { version: r.version, stated: c.body.outcome });
    return r.ok ? ok({ review_id: r.review_id, state: r.state, version: r.version }) : denied(r);
  },

  // ── issued copies, links and corrections ──────────────────────────────────
  "GET books/:id/issued": async (c) => {
    if (!c.flags.report_issuance) return refuse("feature_disabled", 404);
    let a = await member(c, c.ref, "read");
    if (!a.ok && a.reason === "role_not_permitted") {
      // A client viewer sees issued copies only while the owner's sharing consent stands.
      a = await member(c, c.ref, "read_issued");
      if (a.ok && !(await B.ownerConsents(c.db, { book_id: c.ref, scope: "client_share" }))) return refuse("share_consent_absent", 403);
    }
    if (!a.ok) return denied(a);
    const rows = (await c.db.prepare(`SELECT i.artifact_id, i.revision_digest, i.format, i.sha256, i.status, i.replaced_by, i.issued_at, i.book_id, j.review_id, b.owner_user_id AS book_owner
        FROM pro_issued i JOIN pro_books b ON b.book_id = i.book_id LEFT JOIN pro_issue_jobs j ON j.job_id = i.job_id WHERE i.book_id = ? ORDER BY i.issued_at DESC, i.artifact_id LIMIT 200`).bind(c.ref).all()).results;
    const shown = ({ book_id: _b, review_id: _r, book_owner: _o, ...row }) => row;
    if (a.role !== "client_viewer") return ok({ issued: rows.map(shown) });
    // A client sees a copy under the same conditions as a recipient's link. One review can stand behind several copies.
    const open = new Map(), issued = [];
    for (const r of rows) {
      const key = `${r.review_id}|${r.status}`;
      if (!open.has(key)) open.set(key, await readRefusal(c.db, r, c.now));
      if (open.get(key) === "plan_unknown") return refuse("reports_unavailable", 503);
      if (!open.get(key)) issued.push(shown(r));
    }
    return ok({ issued });
  },

  "GET issued/:id/links": async (c) => {
    if (!c.flags.report_sharing) return refuse("feature_disabled", 404);
    const own = await artifactFor(c, "share");
    if (own.error) return own.error;
    return ok({ links: (await c.db.prepare(`SELECT grant_id, recipient_ref, expires_at, revoked_at, created_at FROM pro_access_grants WHERE artifact_id = ? ORDER BY created_at DESC, grant_id`).bind(c.ref).all()).results });
  },

  // The link's token is returned once and never stored.
  "POST issued/:id/links": async (c) => {
    if (!c.flags.report_sharing) return refuse("feature_disabled", 404);
    const own = await artifactFor(c, "share");
    if (own.error) return own.error;
    const no = await permitted(c, "share", own.artifact.book_id);
    if (no) return no;
    if (own.artifact.status !== "issued") return refuse("copy_not_current", 409);
    // The limit is measured on the same instant that is stored.
    const expires_at = instant(c.body.expires_at);
    if (!expires_at) return refuse("invalid_expiry", 400);
    if (Date.parse(expires_at) - Date.parse(c.now) > LIMITS.link_days * DAY) return refuse("expiry_too_far", 400, { max_days: LIMITS.link_days });
    const r = await createGrant(c.db, { artifact_id: c.ref, book_id: own.artifact.book_id, recipient_ref: id("rcp"), expires_at, now: c.now, random: token });
    return r.ok ? ok({ grant_id: r.grant_id, token: r.token, link_path: r.link_path, expires_at: r.expires_at }, 201) : refuse(r.reason, 400);
  },

  "DELETE links/:id": async (c) => {
    const g = await c.db.prepare("SELECT book_id, revoked_at FROM pro_access_grants WHERE grant_id = ?").bind(c.ref).first();
    const a = g ? await member(c, g.book_id, "share") : null;
    if (!a?.ok) return refuse("not_found", 404);
    if (!g.revoked_at) await revokeGrant(c.db, { grant_id: c.ref, now: c.now });
    return ok({ grant_id: c.ref, revoked: true });
  },

  "POST issued/:id/corrections": async (c) => {
    const own = await artifactFor(c, "issue");
    if (own.error) return own.error;
    const reason = line(c.body.reason, LIMITS.text);
    if (!reason) return refuse("reason_required", 400);
    const { kind, replacement_id = null } = c.body;
    const r = await correct(c.db, { correction_id: id("co"), artifact_id: c.ref, replacement_id: kind === "correction" ? replacement_id : null, kind, reason, now: c.now });
    if (!r.ok) return refuse(r.reason, ["already_withdrawn", "already_replaced"].includes(r.reason) ? 409 : 400);
    // The approval that produced a wrong copy cannot issue it again.
    const rep = replacement_id && kind === "correction" ? await c.db.prepare("SELECT revision_digest FROM pro_issued WHERE artifact_id = ?").bind(replacement_id).first() : null;
    if (rep?.revision_digest !== own.artifact.revision_digest) {
      await B.invalidateOnChange(c.db, { book_id: own.artifact.book_id, old_digest: own.artifact.revision_digest, actor: c.user.id, reason: "report_corrected", now: c.now });
    }
    return ok({ status: kind === "withdrawal" ? "withdrawn" : "superseded", notices: r.notices, limitation: r.limitation }, 201);
  },

  // ── investment policies and limit exceptions (#827) ───────────────────────
  ...policyRoutes({ member, denied, refuse, ok, line, id, count, textMax: LIMITS.text }),

  // ── recurring drafts ──────────────────────────────────────────────────────
  "GET schedules": async (c) => {
    const rows = (await c.db.prepare("SELECT schedule_id FROM pro_schedules WHERE owner_user_id = ? ORDER BY created_at, schedule_id").bind(c.user.id).all()).results;
    return ok({ schedules: await Promise.all(rows.map((r) => schedules.status(c.db, { schedule_id: r.schedule_id, owner_user_id: c.user.id, now: c.now }))) });
  },

  "POST schedules": async (c) => {
    const { book_id = PERSONAL, cadence, tz, layout } = c.body;
    // A built-in template, or the member's own section order. The order is all that is stored: no name, title or figure.
    if (layout !== undefined && (c.body.template_id !== undefined || !layoutId(layout))) return refuse("invalid_layout", 400);
    const template_id = layout === undefined ? c.body.template_id : layoutId(layout);
    if (!templateOf(template_id)) return refuse("unknown_template", 400);
    if (typeof book_id !== "string" || typeof tz !== "string") return refuse("invalid_schedule", 400);
    const p = await schedulePermission(c, { book_id, owner_user_id: c.user.id });
    if (!p.ok) return refuse(p.reason, 403);
    // The same request again, for example after a lost answer, must not give two drafts per period.
    if (await count(c, "SELECT COUNT(*) AS n FROM pro_schedules WHERE owner_user_id = ? AND book_id = ? AND cadence = ? AND tz = ? AND template_id = ? AND state <> 'cancelled'", c.user.id, book_id, cadence, tz, template_id)) return refuse("already_scheduled", 409);
    if (await count(c, "SELECT COUNT(*) AS n FROM pro_schedules WHERE owner_user_id = ? AND state <> 'cancelled'", c.user.id) >= LIMITS.schedules) return refuse("limit_reached", 409);
    const schedule_id = id("sc");
    const r = await schedules.createSchedule(c.db, { schedule_id, book_id, owner_user_id: c.user.id, cadence, tz, template_id, now: c.now });
    return r.ok ? ok({ schedule: await schedules.status(c.db, { schedule_id, owner_user_id: c.user.id, now: c.now }) }, 201) : refuse(r.reason, 400);
  },

  "POST schedules/:id/state": async (c) => {
    if (c.body.action === "resume") {
      const s = await c.db.prepare("SELECT book_id, owner_user_id FROM pro_schedules WHERE schedule_id = ? AND owner_user_id = ?").bind(c.ref, c.user.id).first();
      if (!s) return refuse("not_found", 404);
      const p = await schedulePermission(c, s);
      if (!p.ok) return refuse(p.reason, 403);
    }
    if (c.body.action === "skip" && !schedules.PERIOD_KEY.test(c.body.period_key)) return refuse("invalid_period", 400);
    const r = await schedules.setState(c.db, { schedule_id: c.ref, owner_user_id: c.user.id, action: c.body.action, period_key: c.body.period_key, now: c.now });
    return r.ok ? ok({ schedule: await schedules.status(c.db, { schedule_id: c.ref, owner_user_id: c.user.id, now: c.now }) }) : denied(r);
  },

  // What the member's device needs to build a prepared draft. The permission is asked again each time it is opened.
  "GET drafts/:id": async (c) => {
    const d = await schedules.findDraft(c.db, { draft_id: c.ref, owner_user_id: c.user.id });
    if (!d) return refuse("not_found", 404);
    const p = await schedulePermission(c, d);
    if (!p.ok) return refuse(p.reason, 403);
    const { owner_user_id: _o, ...draft } = d;
    return ok({ draft });
  },
};

async function artifactFor(c, action) {
  const artifact = await c.db.prepare("SELECT artifact_id, book_id, revision_digest, status FROM pro_issued WHERE artifact_id = ?").bind(c.ref).first();
  const a = artifact ? await member(c, artifact.book_id, action) : null;
  if (!a || (!a.ok && a.status === 404)) return { error: refuse("not_found", 404) };
  return a.ok ? { artifact } : { error: denied(a) };
}

// ── the recurring run ───────────────────────────────────────────────────────
export { PERSONAL };

/** The same question when a schedule is made, resumed and run: plan, saved-draft consent and book access. */
async function schedulePermission(c, s) {
  const personal = can({ account: readable(c.account), flags: c.flags, grants: {}, quota: {} }, "create");
  if (!personal.ok) return personal;
  if (!readable(await c.grantsFor(null)).sync) return { ok: false, reason: "sync_consent_required" };
  if (s.book_id === PERSONAL) return { ok: true };
  if (!c.flags.client_books) return { ok: false, reason: "feature_disabled" };
  return B.authorizeBook(c.db, { user_id: s.owner_user_id, book_id: s.book_id, action: "edit", now: c.now });
}

const CURSOR = "pro:schedules:cursor";
/**
 * One bounded pass, continuing where the last one stopped so that no schedule
 * waits behind the first page for ever. A draft here is only an id for the
 * period: the member's own device builds the report when they open it, and
 * nothing is approved or sent.
 * deps: { flags, accountFor(user), grantsFor(user), now }
 */
export async function runReportSchedules(env, deps) {
  if (!deps.flags.report_sync) return { skipped: true, reason: "feature_disabled" };
  const { now } = deps;
  const out = await schedules.tick(env.HEALTH_DB, {
    now, limit: 100, after: (await env.DEFI_CACHE.get(CURSOR)) || "",
    permitted: async (s) => {
      const user = { id: s.owner_user_id };
      return schedulePermission({ db: env.HEALTH_DB, flags: deps.flags, now, account: await deps.accountFor(user), grantsFor: () => deps.grantsFor(user) }, s);
    },
    createDraft: async (s, per) => "dr_" + hashOf({ schedule: s.schedule_id, version: s.version, period: per.key }).slice(7, 31),
  });
  await env.DEFI_CACHE.put(CURSOR, out.next ?? "");
  return out;
}
