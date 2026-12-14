// Mailbox proof for ordinary accounts. The email transport is server-side and
// shares no credentials with Google OIDC. Codes and rate-limit keys are keyed
// digests so a database snapshot cannot be used to recover active codes.
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { isConfigured, send } from "../lib/email.js";
import { authOrigins, createIdentityCookie, recentLinkSession } from "./account-session.js";

const WINDOW_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const enc = new TextEncoder();

function json(body, status, extraHeaders = {}) {
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...extraHeaders } });
}

export function emailConfigured(env) {
  return Boolean(env.AUTH_EMAIL_ENABLED === "true" && env.HEALTH_DB && env.SESSION_HMAC_KEY && isConfigured(env) && authOrigins(env));
}

function allowedRequest(request, env) {
  const origins = authOrigins(env);
  return origins && new URL(request.url).origin === origins.api &&
    request.headers.get("origin") === origins.app;
}

function mac(env, ...parts) {
  return bytesToHex(hmac(sha256, enc.encode(env.SESSION_HMAC_KEY), enc.encode(JSON.stringify(parts))));
}

function mailbox(raw) {
  if (typeof raw !== "string" || raw.length > 254) return null;
  const match = /^([A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*)@((?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63})$/.exec(raw.trim());
  if (!match || match[1].length > 64) return null;
  return match[1] + "@" + match[2].toLowerCase();
}

function randomCode() {
  // Rejection sampling keeps every fixed-width decimal code equally likely.
  const range = 100000000;
  const limit = Math.floor(0x100000000 / range) * range;
  let n;
  do { n = crypto.getRandomValues(new Uint32Array(1))[0]; } while (n >= limit);
  return String(n % range).padStart(8, "0");
}

async function takeSlot(env, key, limit, now) {
  const statement = env.HEALTH_DB.prepare(
    `INSERT INTO auth_email_throttles (bucket, count, expires_at) VALUES (?, 1, ?)
     ON CONFLICT(bucket) DO UPDATE SET
       count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
       expires_at = CASE WHEN expires_at <= ? THEN excluded.expires_at ELSE expires_at END
     WHERE expires_at <= ? OR count < ? RETURNING count`
  );
  return Boolean(await statement.bind(key, now + WINDOW_MS, now, now, now, limit).first());
}

export async function handleEmailStart(request, env) {
  if (!emailConfigured(env)) return json({ success: false, error: "email_unavailable" }, 503);
  if (!allowedRequest(request, env)) return json({ success: false, error: "origin_not_allowed" }, 403);
  const body = await request.json().catch(() => null);
  const email = mailbox(body?.email);
  if (!email) return json({ success: false, error: "invalid_email" }, 400);
  if (body.intent != null && body.intent !== "login" && body.intent !== "link") {
    return json({ success: false, error: "invalid_intent" }, 400);
  }
  const linkSession = body.intent === "link" ? await recentLinkSession(env, request) : null;
  if (body.intent === "link" && !linkSession) return json({ success: false, error: "recent_signin_required" }, 403);
  const now = Date.now();
  const ipBucket = mac(env, "sender", request.headers.get("cf-connecting-ip") || "unknown");
  const addressBucket = mac(env, "recipient", email.toLowerCase());
  if (!await takeSlot(env, ipBucket, 10, now) || !await takeSlot(env, addressBucket, 3, now)) {
    return json({ success: false, error: "rate_limited" }, 429, { "retry-after": String(WINDOW_MS / 1000) });
  }
  const id = crypto.randomUUID();
  const code = randomCode();
  const db = env.HEALTH_DB;
  await db.prepare(
    "INSERT INTO auth_email_challenges (id, email, code_mac, attempts, expires_at, link_session_id) VALUES (?, ?, ?, 0, ?, ?)"
  ).bind(id, email, mac(env, "email-code", id, code), now + WINDOW_MS, linkSession).run();
  const delivered = await send(env, {
    to: email, subject: "Your DeFi Scoring sign-in code",
    text: "Enter " + code + " in the DeFi Scoring sign-in form within 10 minutes. If you did not request this code, you can ignore this email.",
  }).catch(() => ({ ok: false }));
  if (!delivered.ok) {
    await db.prepare("DELETE FROM auth_email_challenges WHERE id = ?").bind(id).run();
    return json({ success: false, error: "delivery_unavailable" }, 503);
  }
  return json({ success: true, challenge_id: id }, 202);
}

export async function handleEmailVerify(request, env) {
  if (!emailConfigured(env)) return json({ success: false, error: "email_unavailable" }, 503);
  if (!allowedRequest(request, env)) return json({ success: false, error: "origin_not_allowed" }, 403);
  const invalid = () => json({ success: false, error: "invalid_or_expired_code" }, 401);
  const body = await request.json().catch(() => null);
  const id = body?.challenge_id;
  if (typeof id !== "string" || id.length !== 36 || typeof body.code !== "string" || !/^\d{8}$/.test(body.code)) return invalid();
  const db = env.HEALTH_DB;
  const attempt = await db.prepare(
    "UPDATE auth_email_challenges SET attempts = attempts + 1 WHERE id = ? AND expires_at > ? AND attempts < ? RETURNING id"
  ).bind(id, Date.now(), MAX_ATTEMPTS).first();
  if (!attempt) return invalid();
  // Exactly one successful verification consumes the row even under races.
  const success = await db.prepare(
    "DELETE FROM auth_email_challenges WHERE id = ? AND expires_at > ? AND code_mac = ? RETURNING email, link_session_id"
  ).bind(id, Date.now(), mac(env, "email-code", id, body.code)).first();
  if (!success) return invalid();
  try {
    const cookie = await createIdentityCookie(env, request, "email", success.email, success.link_session_id);
    return json({ success: true }, 200, { "set-cookie": cookie });
  } catch (error) {
    if (error.message === "recent_signin_required") return json({ success: false, error: error.message }, 403);
    if (error.message === "linked_conflict") return json({ success: false, error: error.message }, 409);
    return json({ success: false, error: "account_unavailable" }, 503);
  }
}
