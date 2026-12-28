// tools/intel/lib/review.mjs: the reviewer's entry points on the processor
// Worker (INT-017, #1085; identities INT-004, #1072).
//
//   POST /review/replay      {"message_id", "reason"}  send a dead letter again
//   POST /review/reconcile   {}                        compare the bucket with the manifest
//   POST /review/open        {}                        what waits for a person
//   POST /review/held        {"digest"}                why one batch is held: rules and fields, never content
//   POST /review/decide      {"command", ...}          one knowledge decision (knowledge.mjs)
//
// A reviewer is a named person with their own bearer token. The Worker holds
// only SHA-256 hashes of the tokens (INTEL_REVIEWER_TOKEN_HASHES):
//
//   { "<key id>": { "reviewer": "<id>", "sha256": "<64 hex>", "status": "active" | "retiring" | "revoked",
//                   "not_before": "<ISO>", "not_after": "<ISO>" } }
//
// The person's id, not the token's, goes into the audit. Replaying decides
// nothing about evidence: the work is checked again from its bytes. A token
// alone decides nothing either: /review/decide also needs that person's grant
// in INTEL_REVIEWER_GRANTS (the INT-026 registry), and refuses without one.
// The Worker has no route, so these paths are unreachable until the owner
// gives it one (docs/intel/owner-readiness.md).
import IDENTITIES from "../contracts/identities.v1.json" with { type: "json" };
import LIMITS from "../contracts/limits.v1.json" with { type: "json" };
import { admitRequest, operationAllowed } from "./limits.mjs";
import { d1CounterStore, d1Manifest } from "./d1-stores.mjs";
import { createKnowledge, loadGrants } from "./knowledge.mjs";
import { PREFIX } from "./r2-intake.mjs";
import { loadTokenList, matchToken } from "./token-list.mjs";

const MAX_BODY = 4096, MAX_DECISION = 32768, MAX_OBJECTS = 100000;
// path -> the fields its body may have; null: the library checks them.
const PATHS = Object.freeze({ "/review/replay": ["message_id", "reason"], "/review/reconcile": [], "/review/open": [], "/review/held": ["digest"], "/review/decide": null });
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

const loadReviewers = (text) => loadTokenList(text, { owner: "reviewer", credential: IDENTITIES.identities.reviewer.credentials[0] });

const STORE_FAILURES = new Set(["store_error", "audit_failed", "enqueue_failed", "replay_incomplete", "inventory_incomplete"]);
const BAD = new Set(["bad_request", "contains_secret"]);

/** createReviewHandler({ role: processorRole(env), now, log }) → { fetch(request, env) } */
export function createReviewHandler({ role, now = () => Date.now(), log = () => {} }) {
  const answer = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
  const refuse = (status, code, headers) => { log("review.request", { status, code }); return answer(status, { error: { code } }, headers); };

  // What reconcile compares. An object whose receipt is still in the inbox is
  // work not yet done, not an orphan. One that retention removed may have been
  // sent again; it will be removed again.
  const inventory = (env) => ({
    async listObjectKeys() {
      const list = async (prefix) => {
        const keys = [];
        for (let cursor; ;) {
          const p = await env.INTEL_QUARANTINE.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
          for (const o of p.objects) keys.push(o.key);
          if (!p.truncated) return { keys, complete: true };
          if (keys.length >= MAX_OBJECTS) return { keys, complete: false };
          cursor = p.cursor;
        }
      };
      const [objects, inbox] = [await list(PREFIX.objects), await list(PREFIX.inbox)];
      const removed = (await env.INTEL_DB.prepare("SELECT digest FROM ei_quarantine_removals").all()).results;
      const known = new Set([...inbox.keys.map((k) => PREFIX.objects + k.slice(PREFIX.inbox.length)), ...removed.map((r) => PREFIX.objects + r.digest)]);
      return { keys: objects.keys.filter((k) => !known.has(k)), complete: objects.complete && inbox.complete };
    },
    objectExists: async (key) => (await env.INTEL_QUARANTINE.head(key)) !== null,
    listObjectRows: () => d1Manifest(env.INTEL_DB).objectRows(MAX_OBJECTS),
  });

  // A failure of the store, or a log that does not verify, is never an answer about the item.
  const stored = async (fn) => { try { return await fn(); } catch { return { ok: false, reason: "store_error" }; } };
  const knowledge = (env) => createKnowledge({ db: env.INTEL_DB, evidence: env.INTEL_EVIDENCE, registry: loadGrants(env.INTEL_REVIEWER_GRANTS), environment: env.INTEL_ENVIRONMENT, now });
  const answers = {
    "/review/replay": ({ id }, body) => role.forReviewer(id).replay({ identity: { role: "reviewer", id }, message_id: body.message_id, reason: body.reason }),
    "/review/reconcile": ({ id }, _body, env) => role.forReviewer(id).reconcile({ identity: { role: "reviewer", id }, inventory: inventory(env) }),
    "/review/open": (_who, _body, env) => stored(async () => ({ ...await knowledge(env).open(), held: await role.listHeld() })),
    "/review/held": (_who, body) => (typeof body.digest === "string" && /^sha256:[0-9a-f]{64}$/.test(body.digest) ? stored(() => role.explainHeld(body.digest)) : { ok: false, reason: "bad_request" }),
    "/review/decide": (who, body, env) => stored(() => knowledge(env).decide(who, body)),
  };

  return {
    async fetch(request, env) {
      const path = new URL(request.url).pathname;
      if (!Object.hasOwn(PATHS, path)) return refuse(404, "not_found");
      if (request.method !== "POST") return refuse(405, "method_not_allowed", { allow: "POST" });
      const reviewers = loadReviewers(env.INTEL_REVIEWER_TOKEN_HASHES);
      if (!reviewers) return refuse(503, "misconfigured");
      const who = await matchToken(reviewers, request.headers.get("authorization"), now(), "reviewer");
      if (!who) return refuse(401, "unauthorized", { "www-authenticate": "Bearer" });
      if (!operationAllowed(LIMITS, env.INTEL_INGEST_STATE, path === "/review/decide" ? "admission.decide" : "queue.consume").allow) return refuse(503, "kill_switch");

      const length = request.headers.get("content-length");
      if (!/^\d{1,6}$/.test(length ?? "")) return refuse(411, "length_required");
      if (Number(length) > (path === "/review/decide" ? MAX_DECISION : MAX_BODY)) return refuse(413, "too_large");
      const quota = await admitRequest(LIMITS, d1CounterStore(env.INTEL_DB), { identity: "reviewer", bytes: Number(length), now: new Date(now()).toISOString() });
      if (!quota.allow) return refuse(quota.reason === "store-unavailable" ? 503 : 429, quota.reason, { "retry-after": String(quota.retry_after_s ?? 60) });

      let body;
      try { body = JSON.parse(await request.text()); } catch { body = null; }
      if (!isObj(body) || (PATHS[path] && Object.keys(body).some((k) => !PATHS[path].includes(k)))) return refuse(400, "bad_request");

      const r = await answers[path](who, body, env);
      if (!r.ok) return refuse(STORE_FAILURES.has(r.reason) ? 503 : BAD.has(r.reason) ? 400 : 409, r.reason);
      log("review.request", { status: 200, code: path.slice("/review/".length) });
      return answer(200, r);
    },
  };
}
