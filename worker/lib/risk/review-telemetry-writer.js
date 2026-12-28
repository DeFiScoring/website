// worker/lib/risk/review-telemetry-writer.js
// ----------------------------------------------------------------------------
// Writes review telemetry (#802) when a client review is submitted, approved,
// withdrawn or replaced, or when an
// approved report is opened again. Off unless REVIEW_TELEMETRY_ENABLED is "true" and
// REVIEW_TELEMETRY_KEY holds at least 32 characters.
//
// Stored ids are keyed hashes, so the table does not name a member, a book or a
// review. With the key the same member always gets the same id, which is what
// lets an account deletion find the rows. Keep one key: rows written under an
// older key can no longer be found, only expire.
//
// What a review concluded and how many evidence items it had is not in the
// review record. The reviewer's page has to state it; without it the decision is
// kept and does not count as completed. Nothing is filled in here.
//
// A failed write never changes the answer to the member.
// ----------------------------------------------------------------------------

import { D1ReviewTelemetryStore, REVIEW_TELEMETRY_RETENTION_DAYS } from "./review-telemetry-d1.js";

export const DISPOSITIONS = Object.freeze(["no_change", "action_taken", "escalated", "deferred"]);
const KEY_LENGTH = 32;

export function telemetryKey(env) {
  const key = env?.REVIEW_TELEMETRY_KEY;
  return typeof key === "string" && key.length >= KEY_LENGTH ? key : null;
}
export const telemetryOn = (env) => env?.REVIEW_TELEMETRY_ENABLED === "true" && telemetryKey(env) !== null;

/** A stable opaque id. The kind is part of the hash, so a book and a member never share one. */
export async function pseudonym(secret, prefix, id) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`review-telemetry/1|${prefix}|${id}`)));
  return `${prefix}_${[...mac.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** What the reviewer's page states about a decision, or null for each part that is absent or malformed. */
export function statedOutcome(body) {
  const t = body && typeof body === "object" ? body : {};
  return {
    disposition: DISPOSITIONS.includes(t.disposition) ? t.disposition : null,
    evidence_items: Number.isInteger(t.evidence_items) && t.evidence_items >= 0 && t.evidence_items <= 10000 ? t.evidence_items : null,
    evidence_permitted: typeof t.evidence_permitted === "boolean" ? t.evidence_permitted : null,
  };
}

/**
 * review: { owner_user_id, book_id, review_id, manifest_digest }.
 * step: "submitted" | "approved" | "withdrawn" | "replaced" (then `successor` is the new review's id)
 * | "opened_again" (the approved report was opened and matched).
 * Every other step is not telemetry and writes nothing.
 */
export async function recordReviewStep(env, review, step, { version, now, stated = null, successor = null }) {
  if (!telemetryOn(env)) return { recorded: false, reason: "off" };
  const id = (prefix, value) => pseudonym(telemetryKey(env), prefix, value);
  const tenant = await id("mb", review.owner_user_id);
  const base = { workspace: await id("bk", review.book_id), review: await id("rv", review.review_id), at: now };
  const event_id = (type) => id("ev", `${review.review_id}|${version}|${type}`);
  const decision = await id("dc", review.review_id);
  const manifest = await id("mf", review.manifest_digest);
  const scope_hash = await id("sh", review.book_id);
  let events = [];
  if (step === "submitted") events = [
    { ...base, type: "scope_selected", scope_hash }, { ...base, type: "evidence_attached", manifest },
  ];
  else if (step === "approved") {
    const s = statedOutcome(stated);
    events = [{ ...base, type: "disposition", decision, scope_hash, manifest, ...(s.disposition && { disposition: s.disposition }),
      ...(s.evidence_items !== null && { manifest_items: s.evidence_items }), ...(s.evidence_permitted !== null && { manifest_permitted: s.evidence_permitted }) }];
  } else if (step === "withdrawn") events = [{ ...base, type: "withdrawn", decision }];
  else if (step === "replaced" && successor) events = [{ ...base, type: "correction", decision: await id("dc", successor), revises: decision }];
  else if (step === "opened_again") events = [{ ...base, type: "retrieval_verified", manifest }];
  if (!events.length) return { recorded: false, reason: "not_a_telemetry_step" };
  for (const e of events) e.event_id = await event_id(e.type);
  const store = new D1ReviewTelemetryStore(env.HEALTH_DB);
  const r = await store.record(tenant, events);
  await store.rebuild(tenant);
  return { recorded: r.stored > 0, stored: r.stored, refused: r.refused };
}

async function tablesExist(db) {
  const has = await db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('review_events', 'review_decisions')").first();
  return Number(has?.n) === 2;
}

/**
 * The daily expiry over every member. It runs whether or not writing is on, so switching off
 * does not keep old rows. Null when the database does not have the tables yet.
 */
export async function expireReviewTelemetry(env, { now = Date.now(), days = REVIEW_TELEMETRY_RETENTION_DAYS, limits } = {}) {
  if (!(await tablesExist(env.HEALTH_DB))) return null;
  return new D1ReviewTelemetryStore(env.HEALTH_DB, { clock: () => now }).expireAll({ days, limits });
}

/**
 * Statements that remove everything held for one member, for the account deletion.
 * Throws when rows exist that cannot be attributed because the key is missing:
 * the account then stays, and the member can try again.
 */
export async function memberTelemetryDeletes(db, userId, key) {
  if (!(await tablesExist(db))) return [];
  if (!key) {
    if (await db.prepare("SELECT 1 AS x FROM review_events LIMIT 1").first()) throw new Error("Review telemetry key unavailable");
    return [];
  }
  const tenant = await pseudonym(key, "mb", userId);
  return [
    ["review_events", db.prepare("DELETE FROM review_events WHERE tenant = ?").bind(tenant)],
    ["review_decisions", db.prepare("DELETE FROM review_decisions WHERE tenant = ?").bind(tenant)],
  ];
}
