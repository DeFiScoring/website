/**
 * worker/handlers/answer-challenges.js — a member asks for a person to check a
 * research-assistant answer (#806).
 *
 *   GET  /api/v1/answer-challenges?run=scn_…       what was sent, and the decisions
 *   POST /api/v1/answer-challenges                 { run_id, statement_id?, note?, share: true }
 *   POST /api/v1/answer-challenges/{id}/withdraw   take it back before a decision
 *
 * New requests need ANSWER_REVIEW_ENABLED "true"; until then these paths are the
 * typed 404. One exception: what a member sent before the switch was turned off
 * stays readable (`accepting: false`) and can be taken back. Otherwise the page
 * would show an answer again that a reviewer had withdrawn.
 * Signed in only, and only the member's own.
 * Contract: docs/data-contracts/answer-review.md.
 */
import { requireSession } from "../lib/auth.js";
import { D1PortfolioStore } from "../lib/portfolio-store-d1.js";
import { listForAsker, submitChallenge, withdrawChallenge } from "../lib/answer-review.js";

export const ANSWER_CHALLENGE_ROUTES = Object.freeze([
  { method: "GET", path: "/api/v1/answer-challenges", issue: 806 },
  { method: "POST", path: "/api/v1/answer-challenges", issue: 806 },
  { method: "POST", path: "/api/v1/answer-challenges/{id}/withdraw", issue: 806 },
]);

const MAX_BODY = 4096, KEYS = new Set(["run_id", "statement_id", "note", "share"]);
export const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...extra } });
export const reply = ({ ok, status = 200, ...rest }) => json({ ok, ...rest }, status);
const RUN = /^scn_[0-9a-f]{32}$/;

/** A JSON object of at most `max` characters, or a refusal. */
export async function readObject(request, keys, max = MAX_BODY) {
  const text = await request.text();
  if (text.length > max) return { refused: json({ ok: false, error: "payload_too_large" }, 413) };
  let body;
  try { body = JSON.parse(text); } catch { return { refused: json({ ok: false, error: "invalid_json" }, 400) }; }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { refused: json({ ok: false, error: "invalid_request", field: "body" }, 400) };
  const extra = Object.keys(body).filter((k) => !keys.has(k)).sort();
  return extra.length ? { refused: json({ ok: false, error: "invalid_request", field: extra[0] }, 400) } : { body };
}

/** Switched off: the member's earlier requests, or null (the typed 404) when there are none. A failed read is an error, never "none". */
async function sentBefore(request, env, url, id, opts) {
  if (!env?.HEALTH_DB || request.method !== (id ? "POST" : "GET")) return null;
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth.status === 401 ? null : auth;
  const db = env.HEALTH_DB, user = auth.user.id, run = url.searchParams.get("run");
  try {
    if (id) { const r = await withdrawChallenge(db, user, id, (opts.now || Date.now)()); return r.status === 404 ? null : reply(r); }
    if (run !== null && !RUN.test(run)) return null;
    const challenges = await listForAsker(db, user, run);
    return challenges.length ? json({ ok: true, accepting: false, challenges }) : null;
  } catch (e) {
    if (/no such table: (?:main\.)?answer_challenge/.test(String(e?.message))) return null; // before migration 0087
    throw e;
  }
}

export async function handleAnswerChallenges(request, env, opts = {}) {
  const url = new URL(request.url), m = /^\/api\/v1\/answer-challenges(?:\/(ach_[0-9A-Za-z]{26})\/withdraw)?\/?$/.exec(url.pathname);
  if (!m) return null;
  if (env?.ANSWER_REVIEW_ENABLED !== "true") return sentBefore(request, env, url, m[1], opts);
  const allow = m[1] ? ["POST"] : ["GET", "POST"];
  if (!allow.includes(request.method)) return json({ error: "method_not_allowed" }, 405, { allow: allow.join(", ") });
  if (!env?.HEALTH_DB) return json({ error: "store_unavailable" }, 503);
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  const db = env.HEALTH_DB, user = auth.user.id, now = (opts.now || Date.now)();
  if (m[1]) return reply(await withdrawChallenge(db, user, m[1], now));
  if (request.method === "GET") {
    const run = url.searchParams.get("run");
    if (run !== null && !RUN.test(run)) return json({ ok: false, error: "invalid_request", field: "run" }, 400);
    return json({ ok: true, accepting: true, challenges: await listForAsker(db, user, run) });
  }
  const { refused, body } = await readObject(request, KEYS);
  if (refused) return refused;
  const field = !RUN.test(body.run_id ?? "") ? "run_id" : ![undefined, null].includes(body.statement_id) && typeof body.statement_id !== "string" ? "statement_id"
    : ![undefined, null].includes(body.note) && typeof body.note !== "string" ? "note" : null;
  if (field) return json({ ok: false, error: "invalid_request", field }, 400);
  // Sending shows figures from a private portfolio to a member of staff, so it is never assumed.
  if (body.share !== true) return json({ ok: false, error: "consent_required", field: "share" }, 422);
  const store = new D1PortfolioStore(db, { clock: () => now });
  return reply(await submitChallenge(db, store, user, { run_id: body.run_id, statement_id: body.statement_id ?? null, note: body.note ?? "" }, now));
}
