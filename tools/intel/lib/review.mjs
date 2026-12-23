// tools/intel/lib/review.mjs: the reviewer's entry points on the processor
// Worker (INT-017, #1085; identities INT-004, #1072).
//
//   POST /review/replay      {"message_id", "reason"}  send a dead letter again
//   POST /review/reconcile   {}                        compare the bucket with the manifest
//
// A reviewer is a named person with their own bearer token. The Worker holds
// only SHA-256 hashes of the tokens (INTEL_REVIEWER_TOKEN_HASHES):
//
//   { "<key id>": { "reviewer": "<id>", "sha256": "<64 hex>", "status": "active" | "retiring" | "revoked",
//                   "not_before": "<ISO>", "not_after": "<ISO>" } }
//
// The person's id, not the token's, goes into the replay audit. Replaying
// decides nothing about evidence: the work is checked again from its bytes.
// The Worker has no route, so these paths are unreachable until the owner
// gives it one (docs/intel/owner-readiness.md).
import IDENTITIES from "../contracts/identities.v1.json" with { type: "json" };
import LIMITS from "../contracts/limits.v1.json" with { type: "json" };
import { admitRequest, operationAllowed } from "./limits.mjs";
import { d1CounterStore, d1Manifest } from "./d1-stores.mjs";
import { sha256Hex } from "./quarantine.js";
import { PREFIX } from "./r2-intake.mjs";

const CREDENTIAL = IDENTITIES.identities.reviewer.credentials[0];
const MAX_WINDOW_MS = (CREDENTIAL.rotation_max_days + CREDENTIAL.overlap_days) * 86400_000;
const MAX_BODY = 4096, MAX_OBJECTS = 100000;
const ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/, HEX = /^[0-9a-f]{64}$/;
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const time = (s) => (typeof s === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(s) ? Date.parse(s) : NaN);

/** The verifier list, or null when any entry is malformed: one bad entry must not leave the rest half-trusted. */
export function loadReviewers(text) {
  let v;
  try { v = JSON.parse(text); } catch { return null; }
  if (!isObj(v) || !Object.keys(v).length) return null;
  const seen = new Set();
  for (const [key_id, e] of Object.entries(v)) {
    const span = isObj(e) ? time(e.not_after) - time(e.not_before) : NaN;
    if (!ID.test(key_id) || !isObj(e) || !ID.test(e.reviewer) || !HEX.test(e.sha256) || seen.has(e.sha256)
      || !["active", "retiring", "revoked"].includes(e.status) || !(span > 0 && span <= MAX_WINDOW_MS)) return null;
    seen.add(e.sha256);
  }
  return v;
}

function equalHex(a, b) {
  let x = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

/** The reviewer's id, or null. Every entry is compared, so timing does not show which one matched. */
export async function verifyReviewer(reviewers, authorization, now) {
  const m = /^Bearer ([\x21-\x7e]{32,512})$/.exec(authorization ?? "");
  if (!m) return null;
  const h = await sha256Hex(new TextEncoder().encode(m[1]));
  let who = null;
  for (const e of Object.values(reviewers)) {
    const live = e.status !== "revoked" && now >= time(e.not_before) && now < time(e.not_after);
    if (equalHex(h, e.sha256) && live) who = e.reviewer;
  }
  return who;
}

const STORE_FAILURES = new Set(["store_error", "audit_failed", "enqueue_failed", "replay_incomplete", "inventory_incomplete"]);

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

  return {
    async fetch(request, env) {
      const path = new URL(request.url).pathname;
      if (path !== "/review/replay" && path !== "/review/reconcile") return refuse(404, "not_found");
      if (request.method !== "POST") return refuse(405, "method_not_allowed", { allow: "POST" });
      const reviewers = loadReviewers(env.INTEL_REVIEWER_TOKEN_HASHES);
      if (!reviewers) return refuse(503, "misconfigured");
      const id = await verifyReviewer(reviewers, request.headers.get("authorization"), now());
      if (!id) return refuse(401, "unauthorized", { "www-authenticate": "Bearer" });
      if (!operationAllowed(LIMITS, env.INTEL_INGEST_STATE, "queue.consume").allow) return refuse(503, "kill_switch");

      const length = request.headers.get("content-length");
      if (!/^\d{1,6}$/.test(length ?? "")) return refuse(411, "length_required");
      if (Number(length) > MAX_BODY) return refuse(413, "too_large");
      const quota = await admitRequest(LIMITS, d1CounterStore(env.INTEL_DB), { identity: "reviewer", bytes: Number(length), now: new Date(now()).toISOString() });
      if (!quota.allow) return refuse(quota.reason === "store-unavailable" ? 503 : 429, quota.reason, { "retry-after": String(quota.retry_after_s ?? 60) });

      let body;
      try { body = JSON.parse(await request.text()); } catch { body = null; }
      const fields = path === "/review/replay" ? ["message_id", "reason"] : [];
      if (!isObj(body) || Object.keys(body).some((k) => !fields.includes(k))) return refuse(400, "bad_request");

      const reviewer = role.forReviewer(id), identity = { role: "reviewer", id };
      const r = path === "/review/replay"
        ? await reviewer.replay({ identity, message_id: body.message_id, reason: body.reason })
        : await reviewer.reconcile({ identity, inventory: inventory(env) });
      if (!r.ok) return refuse(STORE_FAILURES.has(r.reason) ? 503 : 409, r.reason);
      log("review.request", { status: 200, code: path.slice("/review/".length) });
      return answer(200, r);
    },
  };
}
