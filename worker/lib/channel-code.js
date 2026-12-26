/* DeFiScoring – Confirming an alert channel with a code that is sent to it.
 *
 * Alerts go to confirmed channels only (handlers/cron.js). A code is sent to
 * the mailbox, the chat or the endpoint, and the account holder types it on
 * the Alerts page. That proves that messages arrive there, and that whoever
 * added the channel can read them.
 *
 * alert_channels.verification_token holds the one code that is open, or NULL:
 *
 *   v1.<valid until, unix ms>.<attempts left>.<digest>
 *
 * The digest is keyed and covers the channel, its owner and its destination.
 * Every change is one UPDATE that names the value it replaces. Of two requests
 * at once one makes its change and the other reads again, so guessing in
 * parallel gives no extra attempts.
 *
 * Nothing here logs or returns a code, a destination or what a provider
 * answered, because such an answer can repeat both.
 */
import { newId } from "./auth.js";
import { giveSlotsBack, mac, randomCode, secondsLeft, takeSlot } from "./one-time-code.js";
import { isConfigured as emailConfigured, send as sendEmail } from "./email.js";
import { escapeHtml, getMe, isConfigured as telegramConfigured, send as sendTelegram } from "./telegram.js";
import { send as sendWebhook } from "./webhook.js";

const CODE_MS = 30 * 60 * 1000;
const ATTEMPTS = 5;
// Codes sent in 10 minutes. One that was refused is not counted, so the tries
// have a limit of their own: nobody can use a failing endpoint to make us send
// requests without end.
const PER_DESTINATION = 3;
const PER_ACCOUNT = 10;
const TRIES_PER_ACCOUNT = 30;
const ROUNDS = 10; // more than parallel requests can need; bounds the database calls

/* ---------- the stored value ---------- */

const pack = (c) => `v1.${c.until}.${c.left}.${c.digest}`;
function unpack(value) {
  const m = /^v1\.(\d+)\.(\d+)\.([0-9a-f]{64})$/.exec(value || "");
  return m && { until: Number(m[1]), left: Number(m[2]), digest: m[3] };
}
const digestOf = (env, channel, code) => mac(env, "channel-code", channel.id, channel.user_id, channel.destination, code);

/** Until when a code can be entered for this channel, or null when none can. */
export function codeOpenUntil(value) {
  const open = unpack(value);
  return open && open.left > 0 && open.until > Date.now() ? open.until : null;
}

export function findChannel(env, userId, id) {
  return env.HEALTH_DB.prepare(
    "SELECT id, user_id, kind, destination, secret, is_verified, verification_token FROM alert_channels WHERE id = ? AND user_id = ?"
  ).bind(id, userId).first();
}

async function replaceValue(env, channel, value) {
  const res = await env.HEALTH_DB.prepare(
    `UPDATE alert_channels SET verification_token = ?
     WHERE id = ? AND user_id = ? AND is_verified = 0 AND verification_token IS ?`
  ).bind(value, channel.id, channel.user_id, channel.verification_token).run();
  return res.meta.changes === 1;
}

/* ---------- sending ---------- */

/** Why no channel of this kind can work on this server, or null. */
export function channelUnavailable(env, kind) {
  if (kind === "email" && !emailConfigured(env)) return "email_unavailable";
  if (kind === "telegram" && !telegramConfigured(env)) return "telegram_unavailable";
  return null;
}

/**
 * Counts one code against the limits, before it is sent. The counters belong to
 * the account and the destination, not to the channel, so removing a channel and
 * adding it again does not start them over. Returns { ok: true, giveBack } or
 * { ok: false, retry_after_s }.
 */
export async function takeCodeSlot(env, { user_id, kind, destination }) {
  const now = Date.now();
  const tries = mac(env, "channel-tries", user_id);
  const account = mac(env, "channel-account", user_id);
  const address = mac(env, "channel-destination", kind, destination.toLowerCase());
  const taken = [];
  for (const [bucket, limit] of [[tries, TRIES_PER_ACCOUNT], [account, PER_ACCOUNT], [address, PER_DESTINATION]]) {
    if (!(await takeSlot(env, bucket, limit, now))) {
      await giveSlotsBack(env, taken, now);
      return { ok: false, retry_after_s: await secondsLeft(env, bucket, now) };
    }
    taken.push(bucket);
  }
  return { ok: true, giveBack: () => giveSlotsBack(env, [account, address], now) };
}

/**
 * Sends a new code to a channel; from then on it is the only one that counts.
 * `slot` comes from takeCodeSlot. Never throws. Returns
 *   { code_sent: true, code_expires_at } or
 *   { code_sent: false, reason, endpoint_status?, bot? }, and then no code is
 *   open. It is counted only when the endpoint may have received it.
 * Reasons: not_sent, telegram_start_required, webhook_refused (with
 * endpoint_status), webhook_redirect, webhook_timeout, webhook_unreachable, and
 * confirmed or channel_not_found when another request got there first.
 */
export async function sendCode(env, channel, slot) {
  const code = randomCode();
  const until = Date.now() + CODE_MS;
  const digest = digestOf(env, channel, code);
  const refused = await store(env, channel, pack({ until, left: ATTEMPTS, digest })).catch(() => "not_sent");
  const failure = refused ? { reason: refused } : await deliver(env, channel, code, until);
  if (!failure) return { code_sent: true, code_expires_at: until };
  if (!refused) await withdraw(env, channel, digest).catch(() => {});
  if (!/^webhook_(timeout|unreachable)$/.test(failure.reason)) await slot.giveBack().catch(() => {});
  console.warn("[alerts] channel code not sent:", channel.kind, failure.reason, failure.endpoint_status || "");
  return { code_sent: false, ...failure };
}

// null when the code is in the row, or why it is not.
async function store(env, channel, value) {
  let row = channel;
  for (let round = 0; round < ROUNDS; round++) {
    if (!row) return "channel_not_found";
    if (row.is_verified) return "confirmed";
    if (await replaceValue(env, row, value)) return null;
    row = await findChannel(env, channel.user_id, channel.id);
  }
  return "not_sent";
}

// Takes back a code that did not arrive, whatever attempts were made on it
// meanwhile. A newer code is left alone.
async function withdraw(env, channel, digest) {
  for (let round = 0; round < ROUNDS; round++) {
    const row = await findChannel(env, channel.user_id, channel.id);
    if (unpack(row?.verification_token)?.digest !== digest || await replaceValue(env, row, null)) return;
  }
}

// null when the message was taken, or why it was not. Mail and Telegram throw
// when nobody knows (send() in lib/email.js and lib/telegram.js). The message may
// well arrive then, so its code stays valid and is counted.
async function deliver(env, channel, code, until) {
  const sent = await transports[channel.kind](env, channel, code, until).catch(() => ({ ok: channel.kind !== "webhook" }));
  if (sent.ok) return null;
  if (channel.kind === "telegram" && (sent.status === 400 || sent.status === 403)) {
    // Telegram's answer until the person has opened the bot and pressed Start.
    const bot = await getMe(env).then((me) => me?.username, () => null);
    return { reason: "telegram_start_required", bot: /^\w{5,32}$/.test(bot || "") ? bot : null };
  }
  if (channel.kind !== "webhook") return { reason: "not_sent" };
  if (sent.error === "redirect_not_followed") return { reason: "webhook_redirect" };
  if (sent.status) return { reason: "webhook_refused", endpoint_status: sent.status };
  return { reason: sent.error === "timeout" ? "webhook_timeout" : "webhook_unreachable" };
}

const transports = {
  async email(env, channel, code) {
    return sendEmail(env, { to: channel.destination, ...codeEmail(code) });
  },
  async telegram(env, channel, code) {
    return sendTelegram(env, { chatId: channel.destination, text: codeTelegram(code) });
  },
  async webhook(env, channel, code, until) {
    return sendWebhook(env, {
      url: channel.destination, secret: channel.secret, deliveryId: newId(),
      event: "channel.confirmation", payload: codeWebhook(code, until),
    });
  },
};

/* ---------- the messages ----------
 * Who is writing and why, the code, how long it is valid, and what happens when
 * it is ignored. The reader may be a stranger to whoever added the channel, so
 * no text of theirs (the label) is in it. */

const ALERTS_PAGE = "https://defiscoring.com/dashboard/alerts/";
const VALID = `within ${CODE_MS / 60000} minutes`;
const about = (what) => ({
  title: `Confirm this ${what} for DeFi Scoring alerts`,
  why: `This ${what} was added to an account on DeFi Scoring (defiscoring.com) to receive its alerts.`,
  ignore: "If you did not ask for this, ignore this message. No alerts are sent here unless the code is entered.",
});

function codeEmail(code) {
  const m = about("email address");
  const p = (html) => `<p style="margin:0 0 16px;color:#444;font-family:Inter,sans-serif">${html}</p>`;
  return {
    subject: "Your code for DeFi Scoring alerts",
    text: [m.title, "", m.why, "", `Your code: ${code}`, "", `Enter it on the Alerts page ${VALID}: ${ALERTS_PAGE}`, "", m.ignore].join("\n"),
    html: [
      `<h2 style="margin:0 0 8px;color:#0a0a0a;font-family:Inter,sans-serif">${m.title}</h2>`,
      p(m.why),
      p(`Your code. Enter it on the <a href="${ALERTS_PAGE}" style="color:#a855f7">Alerts page</a> ${VALID}:`),
      `<pre style="background:#0a0a0a;color:#00f5ff;padding:12px;border-radius:6px;font-family:JetBrains Mono,monospace;font-size:20px;overflow:auto">${code}</pre>`,
      p(m.ignore),
    ].join("\n"),
  };
}

function codeTelegram(code) {
  const m = about("chat");
  return [
    `<b>${escapeHtml(m.title)}</b>`,
    escapeHtml(m.why),
    `Your code: <code>${escapeHtml(code)}</code>`,
    `Enter it on the <a href="${ALERTS_PAGE}">Alerts page</a> ${VALID}.`,
    escapeHtml(m.ignore),
  ].join("\n");
}

function codeWebhook(code, until) {
  const m = about("endpoint");
  return {
    event: "channel.confirmation",
    sent_at: Date.now(),
    code,
    expires_at: until,
    message: `${m.why} To confirm it, enter the code on the Alerts page ${VALID}. ${m.ignore}`,
    alerts_url: ALERTS_PAGE,
  };
}

/* ---------- confirming ---------- */

/** What goes with it, however the channel was confirmed. */
export async function afterConfirming(env, channel) {
  await saveContactEmail(env, channel);
  await rearmRules(env, channel.user_id, [channel.kind]);
}

// The first confirmed address becomes the account's contact address, which billing fills in for the customer.
async function saveContactEmail(env, channel) {
  if (channel.kind !== "email") return;
  await env.HEALTH_DB.prepare("UPDATE users SET email = ? WHERE id = ? AND (email IS NULL OR email = '')")
    .bind(channel.destination, channel.user_id).run().catch(() => {});
}

// Reasons in the log for an alert that nothing was tried with.
const UNHEARD = "('no_verified_channel', 'webhook_not_in_plan')";

// A rule that fires while no channel of its kinds is confirmed uses up its event:
// the scheduled run (handlers/cron.js) sends nothing, stores the reading and
// starts the cooldown. Once a channel is confirmed, such a rule is set back to
// where it was before the event, and the next run sends what still holds. The
// same goes for one that had only a webhook that the plan does not include. A
// level then counts as newly crossed, and a score is compared with the one
// before the change. For approvals only the cooldown ends: what is in the log
// is not read again and stays there as not sent.
//
// This is done once per event, and not when another channel had it. The cooldown
// that is running must be that event's own, and an earlier one is at least 60
// seconds older, the shortest cooldown a rule can have.
//
// `kinds` are the kinds of channel that may now work. Only one with a confirmed
// channel counts.
export async function rearmRules(env, userId, kinds) {
  await env.HEALTH_DB.prepare(
    `UPDATE alert_rules SET
       last_fired_at = (SELECT MAX(fired_at) FROM alert_deliveries WHERE rule_id = alert_rules.id AND COALESCE(error_message, '') NOT IN ${UNHEARD}),
       last_value = CASE alert_rules.kind
         WHEN 'score_change' THEN json_object('score', json_extract(event.payload_json, '$.snapshot.previous'))
         WHEN 'approval_change' THEN alert_rules.last_value END
     FROM alert_deliveries AS event
     WHERE alert_rules.user_id = ?1 AND EXISTS (SELECT 1 FROM alert_channels ch WHERE ch.user_id = ?1 AND ch.is_verified = 1
         AND ch.kind IN (SELECT value FROM json_each(?2)) AND ch.kind IN (SELECT value FROM json_each(alert_rules.channels_json)))
       AND event.id = (SELECT id FROM alert_deliveries WHERE rule_id = alert_rules.id ORDER BY fired_at DESC LIMIT 1)
       AND event.error_message IN ${UNHEARD} AND alert_rules.last_fired_at > event.fired_at - 60000
       AND NOT EXISTS (SELECT 1 FROM alert_deliveries AS other WHERE other.rule_id = alert_rules.id
         AND other.fired_at > event.fired_at - 60000 AND COALESCE(other.error_message, '') NOT IN ${UNHEARD})`
  ).bind(userId, JSON.stringify(kinds)).run().catch(() => console.warn("[alerts] rules that fired before a channel was confirmed could not be set back"));
}

/**
 * Checks an entered code. The attempt is used up before the code is compared.
 * Returns { status, error?, attempts_left? } for the answer: 200 confirmed (also
 * when it already was), 404, 410 code_expired, 422 wrong_code, 429
 * no_attempts_left.
 */
export async function confirmChannel(env, userId, id, code) {
  let matched = null; // the digest the code was found to fit
  for (let round = 0; round < ROUNDS; round++) {
    const channel = await findChannel(env, userId, id);
    if (!channel) return { status: 404, error: "channel_not_found" };
    if (channel.is_verified) {
      await rearmRules(env, userId, [channel.kind]); // again, in case that failed the first time
      return { status: 200 };
    }
    const open = unpack(channel.verification_token);
    if (!open || open.until <= Date.now()) return { status: 410, error: "code_expired" };
    if (open.digest !== matched) {
      if (open.left < 1) return { status: 429, error: "no_attempts_left" };
      const spent = pack({ ...open, left: open.left - 1 });
      if (!(await replaceValue(env, channel, spent))) continue;
      if (digestOf(env, channel, code) !== open.digest) return { status: 422, error: "wrong_code", attempts_left: open.left - 1 };
      matched = open.digest;
      channel.verification_token = spent;
    }
    const res = await env.HEALTH_DB.prepare(
      `UPDATE alert_channels SET is_verified = 1, verified_at = ?, verification_token = NULL
       WHERE id = ? AND user_id = ? AND is_verified = 0 AND verification_token = ?`
    ).bind(Date.now(), id, userId, channel.verification_token).run();
    if (res.meta.changes === 1) {
      await afterConfirming(env, channel);
      return { status: 200 };
    }
  }
  return { status: 503, error: "try_again" };
}
