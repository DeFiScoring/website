/**
 * worker/handlers/review-queue.js — staff routes for the research review
 * queue (#235).
 *
 *   GET  /api/v1/review/items?type=&state=&subject_id=&holder=&overdue=&sort=&limit=&cursor=
 *   GET  /api/v1/review/items/{id}            the item and its history
 *   POST /api/v1/review/items/{id}/actions    { type: claim|release|resolve|dismiss, reason?, resolved_by? }  If-Match: version
 *
 * Dispatched by handleV1 only when REVIEW_QUEUE_API_ENABLED is "true". Every
 * request needs a session and is authorized here, by authorize() in the
 * current AUTHZ_MODE. In the "legacy" mode these permissions are not in force
 * for anyone, so every caller gets 403.
 *
 * Contract: docs/data-contracts/review-queue.md, "Routes".
 */

import { requirePrincipal } from "../lib/admin.js";
import { authorize } from "../lib/permissions.js";
import { redactText, REASON_MAX } from "../lib/audit.js";
import { transition } from "../lib/review-queue.js";
import { holderAccess } from "../lib/holder-access.js";
import { parseItemQuery, listItems } from "../lib/reviewer-list.js";
import { D1ReviewQueue, resolutionProblem } from "../lib/review-queue-d1.js";

export const REVIEW_QUEUE_ROUTES = Object.freeze([
  { method: "GET", path: "/api/v1/review/items", issue: 235 },
  { method: "GET", path: "/api/v1/review/items/{id}", issue: 235 },
  { method: "POST", path: "/api/v1/review/items/{id}/actions", issue: 235 },
]);

export const READ_PERMISSION = "universe.read";

/**
 * Who may act on an item: whoever may make the decision it asks for in the
 * workflow that owns it. No permission is new. A type missing here can be
 * acted on by nobody.
 */
export const ITEM_PERMISSION = Object.freeze({
  evidence_review_due: "universe.configure",
  withheld_missing_fact: "universe.configure",
  override_expiring: "evidence.override",
  correction_request: "corrections.apply",
  reconciliation_finding: "corrections.apply",
  model_card_review_due: "model.propose",
  model_monitoring_breach: "model.propose",
});

const MAX_BODY = 4 * 1024;
const REFUSAL_WINDOW_MS = 3600_000;
export const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra },
});

export async function handleReviewQueue(request, env, opts = {}) {
  const m = /^\/api\/v1\/review\/items(?:\/([^/]+)(\/actions)?)?\/?$/.exec(new URL(request.url).pathname);
  if (!m) return null;
  const [, id, actions] = m;
  if (!env?.HEALTH_DB) return json({ error: "store_unavailable" }, 503);
  const auth = await requirePrincipal(request, env);
  if (auth instanceof Response) return auth;
  const now = (opts.now || Date.now)();
  const store = new D1ReviewQueue(env.HEALTH_DB);
  const may = (permission) => authorize(auth.principal, permission, {}, { mode: auth.mode, now }).allow;
  const caller = { store, now, auth, holderLapsed: holderAccess(env.HEALTH_DB, { mode: auth.mode, now }), canRead: may(READ_PERMISSION), authorize: (_role, _action, type) => Object.hasOwn(ITEM_PERMISSION, type) && may(ITEM_PERMISSION[type]) };
  try {
    if (actions) return request.method === "POST" ? await act(request, env, id, caller) : json({ error: "method_not_allowed" }, 405, { allow: "POST" });
    if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405, { allow: "GET" });
    if (!caller.canRead) return json({ error: "forbidden" }, 403);
    return id ? await one(id, caller) : await list(new URL(request.url).searchParams, caller);
  } catch (e) {
    console.warn("[review-queue] failed:", String(e?.message || e).slice(0, 200));
    return json({ error: "store_unavailable" }, 503);   // also before migration 0053
  }
}

/** The ids of the items whose holder may no longer act on them. */
async function lapsedHolders(items, c) {
  const lapsed = new Set();
  for (const i of items) {
    if (i.state === "claimed" && i.holder !== c.auth.user.id && Object.hasOwn(ITEM_PERMISSION, i.type) && await c.holderLapsed(i.holder, ITEM_PERMISSION[i.type])) lapsed.add(i.id);
  }
  return lapsed;
}
const rows = async (items, query, c) => listItems(items, query, { role: c.auth.user.role, user_id: c.auth.user.id, authorize: c.authorize, now: c.now, lapsed: await lapsedHolders(items, c) });

async function list(params, c) {
  const q = parseItemQuery(params);
  if (!q.ok) return json({ error: q.error, field: q.field }, 400);
  const out = await rows(await c.store.items(q.query.state), q.query, c);
  return json({ items: out.rows, next_cursor: out.next_cursor, matched: out.matched });
}

async function one(id, c) {
  const item = await c.store.item(id);
  if (!item) return json({ error: "not_found" }, 404);
  return json({ item: (await rows([item], { sort: "age", limit: 1 }, c)).rows[0], history: await c.store.history(id) });
}

/** { body } or { refused: Response }. A page on another site can only send this type after a preflight, which it does not pass. */
export async function readBody(request, { max = MAX_BODY } = {}) {
  if (!/^application\/json\b/i.test(request.headers.get("content-type") || "")) return { refused: json({ error: "json_required" }, 415) };
  const text = await request.text();
  if (text.length > max) return { refused: json({ error: "payload_too_large" }, 413) };
  let body;
  try { body = JSON.parse(text); } catch { body = null; }
  return body && typeof body === "object" && !Array.isArray(body) ? { body } : { refused: json({ error: "invalid_json" }, 400) };
}

/** The version in If-Match, or null. */
export const ifMatch = (request) => { const m = /^"?(\d{1,15})"?$/.exec(request.headers.get("if-match") || ""); return m ? Number(m[1]) : null; };

/**
 * An account without a review role tried to act. The log can be neither pruned
 * nor erased with an account, so it gets one entry an hour for all such
 * callers, without their id. The Worker log has it.
 */
export async function refuseWithoutRole(store, userId, action, now) {
  console.warn("[review-queue] refused", JSON.stringify({ principal: userId, action: String(action ?? "").slice(0, 20) }));
  if (!(await store.recorded("refused:no_review_role", now - REFUSAL_WINDOW_MS))) {
    await store.append("refused:no_review_role", { action: "refused_without_role", actor: null, role: null, at: now, refused: "forbidden" });
  }
  return json({ error: "forbidden" }, 403);
}

async function act(request, env, id, c) {
  const { body, refused } = await readBody(request);
  if (refused) return refused;
  const user = c.auth.user;
  // The refusal is the same whether or not the item exists.
  if (!c.canRead) return refuseWithoutRole(c.store, user.id, body.type, c.now);
  const item = await c.store.item(id);
  if (!item) return json({ error: "not_found" }, 404);

  if (body.reason != null && (typeof body.reason !== "string" || body.reason.length > REASON_MAX)) return json({ error: "invalid_reason", max: REASON_MAX }, 422);
  const link = body.resolved_by;
  const action = {
    type: typeof body.type === "string" ? body.type.slice(0, 20) : null,
    reason: body.reason == null ? undefined : redactText(body.reason),
    resolved_by: link && /^[a-z_]{1,40}$/.test(link.kind) && /^[A-Za-z0-9_.:-]{1,80}$/.test(link.id) ? { kind: link.kind, id: link.id } : undefined,
  };
  const version = ifMatch(request);
  if (version == null) return json({ error: "if_match_required" }, 428);

  const entries = [];
  const out = transition(item, action, { actor: { user_id: user.id, role: user.role ?? null }, now: c.now, if_match: version, holder_lapsed: (await lapsedHolders([item], c)).has(id),
    authorize: c.authorize, writeAudit: (e) => { entries.push(e); } });
  const refuse = async (status, error, extra = {}) => {
    await c.store.append(`item:${id}`, { ...entries[0], after: undefined, resolution: undefined, refused: error });
    return json({ error, ...extra }, status);
  };
  if (!out.ok) { const { ok, http, error, ...extra } = out; return refuse(http, error, extra); }
  if (action.type === "resolve") {
    const problem = await resolutionProblem(env.HEALTH_DB, item, action.resolved_by);
    if (problem) return refuse(422, problem);
  }
  if (!(await c.store.change(item, out.item, entries[0]))) {
    const cur = await c.store.item(id);
    return refuse(409, "stale_version", { current_version: cur.version, state: cur.state, holder: cur.holder });
  }
  return json({ item: (await rows([out.item], { sort: "age", limit: 1 }, c)).rows[0] });
}
