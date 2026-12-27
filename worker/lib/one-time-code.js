/* DeFiScoring – One-time codes sent to a mailbox, a chat or an endpoint.
 *
 * Shared by email sign-in (handlers/auth-email.js) and by the confirmation of
 * alert channels (lib/channel-code.js). A code is 8 digits. What the database
 * holds of it is a digest keyed with SESSION_HMAC_KEY, and the rows that limit
 * how many are sent (auth_email_throttles) are named by such digests too, so a
 * copy of the database gives away neither an open code nor who it went to.
 */
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export const WINDOW_MS = 10 * 60 * 1000;
const enc = new TextEncoder();

export function mac(env, ...parts) {
  return bytesToHex(hmac(sha256, enc.encode(env.SESSION_HMAC_KEY), enc.encode(JSON.stringify(parts))));
}

export function mailbox(raw) {
  if (typeof raw !== "string" || raw.length > 254) return null;
  const match = /^([A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*)@((?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63})$/.exec(raw.trim());
  if (!match || match[1].length > 64) return null;
  return match[1] + "@" + match[2].toLowerCase();
}

export function randomCode() {
  // Rejection sampling keeps every fixed-width decimal code equally likely.
  const range = 100000000;
  const limit = Math.floor(0x100000000 / range) * range;
  let n;
  do { n = crypto.getRandomValues(new Uint32Array(1))[0]; } while (n >= limit);
  return String(n % range).padStart(8, "0");
}

/** Counts one more in a bucket. False when it has had `limit` in this window. */
export async function takeSlot(env, key, limit, now) {
  const statement = env.HEALTH_DB.prepare(
    `INSERT INTO auth_email_throttles (bucket, count, expires_at) VALUES (?, 1, ?)
     ON CONFLICT(bucket) DO UPDATE SET
       count = CASE WHEN expires_at <= ? THEN 1 ELSE count + 1 END,
       expires_at = CASE WHEN expires_at <= ? THEN excluded.expires_at ELSE expires_at END
     WHERE expires_at <= ? OR count < ? RETURNING count`
  );
  return Boolean(await statement.bind(key, now + WINDOW_MS, now, now, now, limit).first());
}

/**
 * Uncounts what takeSlot counted at `now`, for a code that was not sent. A
 * window opened since then ends later than that call could have set it, and is
 * left alone.
 */
export async function giveSlotsBack(env, keys, now) {
  if (!keys.length) return;
  await env.HEALTH_DB.prepare(
    `UPDATE auth_email_throttles SET count = count - 1
     WHERE bucket IN (${keys.map(() => "?").join(",")}) AND count > 0 AND expires_at <= ?`
  ).bind(...keys, now + WINDOW_MS).run();
}

/** Seconds until a full bucket counts from the start again. */
export async function secondsLeft(env, key, now) {
  const row = await env.HEALTH_DB.prepare("SELECT expires_at FROM auth_email_throttles WHERE bucket = ?").bind(key).first();
  return Math.max(1, Math.ceil(((row ? row.expires_at : now + WINDOW_MS) - now) / 1000));
}
