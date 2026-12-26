/* DeFiScoring – Alert rule + channel CRUD
 *
 *   GET    /api/alerts/rules               → list current user's rules
 *   POST   /api/alerts/rules               → create a rule (Pro+)
 *   PUT    /api/alerts/rules/{id}          → update rule
 *   DELETE /api/alerts/rules/{id}          → delete rule
 *
 *   GET    /api/alerts/channels            → list delivery channels
 *   POST   /api/alerts/channels            → add an email, telegram, or
 *                                            webhook channel and send a code
 *                                            to it (webhook = Plus+; returns
 *                                            its signing secret once). For a
 *                                            destination that is there already
 *                                            it returns that channel
 *   POST   /api/alerts/channels/{id}/code  → send another code
 *   POST   /api/alerts/channels/{id}/verify → confirm the channel with { code }
 *   DELETE /api/alerts/channels/{id}       → remove a channel
 *
 *   GET    /api/alerts/deliveries          → recent delivery audit log
 */

import { requireSession, newId } from "../lib/auth.js";
import { requireTier, tierLimit } from "../lib/tiers.js";
import { whatFired } from "../lib/alerts.js";
import { DEFAULT_POLICY, REASON } from "../lib/alert-delivery.js";
import { validateWebhookUrl } from "../lib/webhook.js";
import { mailbox } from "../lib/one-time-code.js";
import {
  afterConfirming, channelUnavailable, codeOpenUntil, confirmChannel, findChannel, rearmRules, sendCode, takeCodeSlot,
} from "../lib/channel-code.js";
import { CHAINS_BY_ID } from "../lib/chains.js";
import { allWithOptionalColumns } from "../lib/schema-window.js";

const VALID_KINDS = new Set([
  "health_factor", "price", "score_change",
  "approval_change", "liquidation_risk", "protocol_event",
]);

/* Kinds the schema accepts but that we cannot honestly evaluate yet.
 *
 * evaluateRule() has working evaluators for these, but the state they read
 * (state.prices / state.approvals) is still an empty stub in the cron's
 * fetchWalletState — no price feed and no approval scanner is wired up. A
 * rule of either kind would therefore sit permanently at
 * `not_ready:missing_price` / `no_new_approvals` and never fire, while the
 * UI happily showed it as "armed".
 *
 * Refusing at creation is the honest behaviour: a user gets told now, rather
 * than discovering months later that the alert they were relying on was
 * inert. Delete an entry here the moment its evaluator has real inputs —
 * nothing else needs to change.
 */
// price and approval_change left this list when the cron gained a live price
// feed and the approval scanner. protocol_event is back on it (#227,
// 2026-12-15): its evaluator exists (lib/alerts.js), but the scan loop passes
// `protocol_events: []` (handlers/cron.js) and nothing calls
// control-events.js protocolEventsForAlerts, so such a rule can never fire.
// Remove the entry when the scan loop feeds it (#293).
const UNSUPPORTED_KINDS = {
  protocol_event: "Protocol-event alerts are not available yet: the alert scan has no protocol-event feed, so such a rule could never fire.",
};

const VALID_CHANNELS = new Set(["email", "telegram", "webhook"]);
const WEBHOOK_MIN_TIER = "plus"; // matches the pricing table: Plus and Enterprise

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json", ...headers },
  });
}

/* ============================================================
 * Rules
 * ============================================================ */

// The checks of a rule's fields, the same for a new rule and an edited one.
// A rule with a malformed token, chain or threshold would be accepted into a
// state where it can never fire, the silent limbo UNSUPPORTED_KINDS exists to
// prevent, so the parameters the evaluator reads are checked here.

function channelsError(channels) {
  return Array.isArray(channels) && channels.length && channels.every((c) => VALID_CHANNELS.has(c)) ? null : { error: "invalid_channels" };
}

// The settings that hold a number, the two older names included. A setting that
// is left out gets the evaluator's default. One that is no number, or not above
// 0, would never fire, or fire on every change.
const NUMBER_PARAMS = ["threshold", "delta", "lt", "drop"];
const aboveZero = (v) => (typeof v === "number" || typeof v === "string") && Number(v) > 0 && Number.isFinite(Number(v));

function paramsError(kind, params) {
  if (params != null && (typeof params !== "object" || Array.isArray(params))) return { error: "invalid_params" };
  const p = params || {};
  // Any other value would be compared with nothing, so the rule never fires.
  const bad = (field) => ({ error: "invalid_params", field });
  const badNumber = (v) => v !== undefined && !(["number", "string"].includes(typeof v) && Number.isFinite(Number(v)) && Number(v) > 0);
  const badChoice = (v, choices) => v !== undefined && !choices.includes(v);
  if (kind === "health_factor" || kind === "liquidation_risk") {
    if (badNumber(p.threshold)) return bad("threshold");
    if (kind === "health_factor" && badChoice(p.direction, ["above", "below"])) return bad("direction");
  }
  if (kind === "score_change") {
    if (badNumber(p.delta)) return bad("delta");
    if (badChoice(p.direction, ["up", "down", "either"])) return bad("direction");
  }
  if (kind !== "price") return NUMBER_PARAMS.every((k) => !Object.hasOwn(p, k) || aboveZero(p[k])) ? null : { error: "invalid_params" };
  const threshold = Number(p.threshold);
  if (/^0x[0-9a-fA-F]{40}$/.test(p.token || "") && CHAINS_BY_ID[p.chain || "ethereum"] && Number.isFinite(threshold) && threshold > 0 &&
      ["above", "below"].includes(p.direction || "below")) return null;
  return {
    error: "invalid_price_params",
    message: "A price rule needs params.token (an 0x… contract address), a positive " +
             "params.threshold in USD, and optionally params.chain (a supported chain id, " +
             "default 'ethereum') and params.direction ('above' or 'below', default 'below').",
  };
}

const linked = async (env, userId, wallet) => !!(await env.HEALTH_DB.prepare(
  "SELECT 1 FROM wallet_connections WHERE user_id = ? AND wallet_address = ? COLLATE NOCASE"
).bind(userId, wallet).first());

export async function handleAlertRulesList(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  const { results } = await env.HEALTH_DB.prepare(
    `SELECT id, wallet_address, kind, params_json, channels_json, is_active,
            cooldown_secs, last_fired_at, last_value, created_at, updated_at
     FROM alert_rules WHERE user_id = ? ORDER BY created_at DESC LIMIT 200`
  ).bind(auth.user.id).all();
  return json({
    success: true,
    rules: (results || []).map(deserializeRule),
  });
}

export async function handleAlertRuleCreate(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  const sub = await requireTier(auth.user.id, "pro", env);
  if (sub instanceof Response) return sub;

  let body; try { body = await request.json(); } catch { return json({ success: false, error: "invalid_json" }, 400); }
  const { wallet_address, kind, params, channels, cooldown_secs, is_active } = body || {};

  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet_address || "")) {
    return json({ success: false, error: "invalid_wallet_address" }, 400);
  }
  if (!VALID_KINDS.has(kind)) return json({ success: false, error: "invalid_kind" }, 400);
  if (UNSUPPORTED_KINDS[kind]) {
    return json({
      success: false,
      error: "kind_not_yet_supported",
      kind,
      message: UNSUPPORTED_KINDS[kind],
      supported_kinds: [...VALID_KINDS].filter((k) => !UNSUPPORTED_KINDS[k]),
    }, 400);
  }
  const refused = channelsError(channels) || paramsError(kind, params);
  if (refused) return json({ success: false, ...refused }, 400);

  // Wallet must be linked to this user
  if (!(await linked(env, auth.user.id, wallet_address))) return json({ success: false, error: "wallet_not_linked_to_user" }, 403);

  // Quota
  const cap = tierLimit(sub.tier, "alerts.rules");
  const id = newId();
  const now = Date.now();
  // Counted in the statement that adds the row, so that requests at the same
  // moment cannot get past the limit together.
  const res = await env.HEALTH_DB.prepare(
    `INSERT INTO alert_rules
       (id, user_id, wallet_address, kind, params_json, channels_json, is_active, cooldown_secs, created_at, updated_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10
     WHERE (SELECT COUNT(*) FROM alert_rules WHERE user_id = ?2) < ?11`
  ).bind(
    id, auth.user.id, wallet_address.toLowerCase(), kind,
    JSON.stringify(params || {}),
    JSON.stringify([...new Set(channels)]),
    is_active === false ? 0 : 1,
    Math.max(60, Math.min(86400, parseInt(cooldown_secs, 10) || 3600)),
    now, now, cap,
  ).run();
  if (!res.meta.changes) {
    const { count } = await env.HEALTH_DB.prepare(
      "SELECT COUNT(*) as count FROM alert_rules WHERE user_id = ?"
    ).bind(auth.user.id).first();
    return json({
      success: false, error: "alert_limit_reached",
      current: count, limit: cap, current_tier: sub.tier, upgrade_url: "/pricing/",
    }, 402);
  }

  return json({ success: true, id });
}

export async function handleAlertRuleUpdate(request, env, id) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  let body; try { body = await request.json(); } catch { return json({ success: false, error: "invalid_json" }, 400); }
  const updates = [];
  const binds = [];
  if (!body || typeof body !== "object") return json({ success: false, error: "invalid_json" }, 400);
  const rule = await env.HEALTH_DB.prepare("SELECT kind, wallet_address FROM alert_rules WHERE id = ? AND user_id = ?").bind(id, auth.user.id).first();
  if (!rule) return json({ success: false, error: "rule_not_found" }, 404);
  const refused = (body.channels ? channelsError(body.channels) : null) || (body.params ? paramsError(rule.kind, body.params) : null);
  if (refused) return json({ success: false, ...refused }, 400);
  // Unlinking a wallet stops its rules (handlers/wallets.js). They start again only once it is linked again.
  if (body.is_active === true && !(await linked(env, auth.user.id, rule.wallet_address))) return json({ success: false, error: "wallet_not_linked_to_user" }, 403);
  if (body.params)         { updates.push("params_json = ?");   binds.push(JSON.stringify(body.params)); }
  if (body.channels)       {
    updates.push("channels_json = ?"); binds.push(JSON.stringify([...new Set(body.channels)]));
  }
  if (typeof body.is_active === "boolean") { updates.push("is_active = ?"); binds.push(body.is_active ? 1 : 0); }
  if (Number.isFinite(body.cooldown_secs)) {
    updates.push("cooldown_secs = ?"); binds.push(Math.max(60, Math.min(86400, body.cooldown_secs)));
  }
  if (!updates.length) return json({ success: false, error: "nothing_to_update" }, 400);
  updates.push("updated_at = ?"); binds.push(Date.now());

  binds.push(id, auth.user.id);
  const res = await env.HEALTH_DB.prepare(
    `UPDATE alert_rules SET ${updates.join(", ")} WHERE id = ? AND user_id = ?`
  ).bind(...binds).run();

  if (!res.meta?.changes) return json({ success: false, error: "rule_not_found" }, 404);
  // It may have fired while none of its channels could be used, and now name one that can.
  if (body.channels) await rearmRules(env, auth.user.id, body.channels);
  return json({ success: true });
}

export async function handleAlertRuleDelete(request, env, id) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  const res = await env.HEALTH_DB.prepare(
    "DELETE FROM alert_rules WHERE id = ? AND user_id = ?"
  ).bind(id, auth.user.id).run();
  if (!res.meta?.changes) return json({ success: false, error: "rule_not_found" }, 404);
  return json({ success: true });
}

/* ============================================================
 * Channels
 *
 * Alerts are sent to confirmed channels only. A channel is confirmed with a
 * code that is sent to it (lib/channel-code.js), or at once when it is the
 * email address the account signs in with. No answer contains a code.
 * ============================================================ */

// The mailbox this account has proven by signing in with a code. A Google
// sign-in proves one too, but only Google's account number is kept of it, so
// there is no address to compare with. users.email is typed by the person, or
// comes from a channel, and proves nothing.
async function signInEmail(env, userId) {
  const row = await env.HEALTH_DB.prepare(
    "SELECT subject FROM account_identities WHERE user_id = ? AND provider = 'email'"
  ).bind(userId).first();
  return row ? row.subject : null;
}

export async function handleAlertChannelsList(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  // NB: `secret` is deliberately absent from this column list — a webhook
  // signing secret is shown once at creation and never read back over the API.
  // Of verification_token only the time until which a code is valid gets out.
  const { results } = await env.HEALTH_DB.prepare(
    `SELECT id, kind, destination, label, is_verified, verification_token, created_at, verified_at
     FROM alert_channels WHERE user_id = ? ORDER BY created_at DESC`
  ).bind(auth.user.id).all();
  return json({
    success: true,
    channels: (results || []).map(({ verification_token, ...channel }) => ({ ...channel, code_expires_at: codeOpenUntil(verification_token) })),
    sign_in_email: await signInEmail(env, auth.user.id),
  });
}

const tooManyCodes = (wait) => json({ success: false, error: "too_many_codes", retry_after_s: wait }, 429, { "retry-after": String(wait) });

// An account has one channel per destination, so that an alert goes there once.
// Adding it again, also because the first answer got lost, changes nothing and
// sends nothing. Only the sign-in address may still be waiting for a code that
// it does not need. null when the destination is new.
async function alreadyAdded(env, { user_id, kind, destination }, proven) {
  const channel = await env.HEALTH_DB.prepare(
    `SELECT id, user_id, kind, destination, is_verified, verification_token FROM alert_channels
     WHERE user_id = ? AND kind = ? AND destination = ? ORDER BY is_verified DESC, created_at LIMIT 1`
  ).bind(user_id, kind, destination).first();
  if (!channel) return null;
  const res = { success: true, id: channel.id, already_added: true, confirmed: Boolean(channel.is_verified || proven) };
  if (!res.confirmed) res.code_expires_at = codeOpenUntil(channel.verification_token);
  if (!channel.is_verified && proven) {
    await env.HEALTH_DB.prepare("UPDATE alert_channels SET is_verified = 1, verified_at = ?, verification_token = NULL WHERE id = ? AND is_verified = 0")
      .bind(Date.now(), channel.id).run();
    await afterConfirming(env, channel);
    res.confirmed_by = "sign_in";
  }
  return json(res);
}

export async function handleAlertChannelCreate(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  const sub = await requireTier(auth.user.id, "pro", env);
  if (sub instanceof Response) return sub;

  let body; try { body = await request.json(); } catch { return json({ success: false, error: "invalid_json" }, 400); }
  const { kind, destination, label } = body || {};
  if (!VALID_CHANNELS.has(kind)) return json({ success: false, error: "invalid_kind" }, 400);
  if (!destination || typeof destination !== "string" || destination.length > 500) {
    return json({ success: false, error: "invalid_destination" }, 400);
  }
  // One spelling per destination, so that the limits below count it as one.
  let dest;
  if (kind === "email") {
    dest = mailbox(destination);
    if (!dest) return json({ success: false, error: "invalid_email" }, 400);
  }
  if (kind === "telegram") {
    if (!/^-?\d+$/.test(destination)) return json({ success: false, error: "invalid_telegram_chat_id" }, 400);
    dest = String(BigInt(destination));
  }
  if (kind === "webhook") {
    const gate = await requireTier(auth.user.id, WEBHOOK_MIN_TIER, env);
    if (gate instanceof Response) return gate;
    // Reject SSRF-shaped URLs here as well as at send time, so the user finds
    // out while they are looking at the form rather than from a failed
    // delivery row hours later.
    const guard = validateWebhookUrl(destination);
    if (!guard.ok) {
      return json({ success: false, error: "invalid_webhook_url", reason: guard.error }, 400);
    }
    dest = guard.url;
  }
  const unavailable = channelUnavailable(env, kind);
  if (unavailable) return json({ success: false, error: unavailable }, 503);

  const proven = kind === "email" && dest === await signInEmail(env, auth.user.id);
  const known = await alreadyAdded(env, { user_id: auth.user.id, kind, destination: dest }, proven);
  if (known) return known;

  // Quota
  const cap = tierLimit(sub.tier, "alerts.channels");
  const { count } = await env.HEALTH_DB.prepare(
    "SELECT COUNT(*) as count FROM alert_channels WHERE user_id = ?"
  ).bind(auth.user.id).first();
  const full = (current) => json({
    success: false, error: "channel_limit_reached",
    current, limit: cap, current_tier: sub.tier, upgrade_url: "/pricing/",
  }, 402);
  if (count >= cap) return full(count);

  const channel = {
    id: newId(), user_id: auth.user.id, kind, destination: dest,
    // Webhook channels get a signing secret; email/telegram have no MAC to
    // compute so the column stays NULL for them.
    secret: kind === "webhook" ? `whsec_${newId()}${newId()}` : null,
    is_verified: proven ? 1 : 0, verification_token: null,
  };
  // Counted before the channel is stored: over the limit, nothing is added.
  const slot = proven ? null : await takeCodeSlot(env, channel);
  if (slot && !slot.ok) return tooManyCodes(slot.retry_after_s);

  const now = Date.now();
  let added = false;
  try {
    // Several requests at once can all get this far, so the limit and the
    // destination are checked again in the statement that adds the row.
    const res = await env.HEALTH_DB.prepare(
      `INSERT INTO alert_channels (id, user_id, kind, destination, label, is_verified, secret, created_at, verified_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
       WHERE (SELECT COUNT(*) FROM alert_channels WHERE user_id = ?2) < ?10
         AND NOT EXISTS (SELECT 1 FROM alert_channels WHERE user_id = ?2 AND kind = ?3 AND destination = ?4)`
    ).bind(channel.id, channel.user_id, kind, dest, label || null, channel.is_verified, channel.secret, now, proven ? now : null, cap).run();
    added = res.meta.changes === 1;
  } finally {
    if (!added) await slot?.giveBack().catch(() => {}); // no channel, so no code went out
  }
  if (!added) return await alreadyAdded(env, channel, proven) || full(cap);

  const res = { success: true, id: channel.id, confirmed: proven };
  if (proven) {
    res.confirmed_by = "sign_in";
    await afterConfirming(env, channel);
  } else {
    // The channel stays when its code could not be sent: another one can be asked for.
    Object.assign(res, await sendCode(env, channel, slot));
  }
  if (channel.secret) {
    // Shown exactly once. No read endpoint ever returns it again, and we have
    // no way to recover it — losing it means deleting the channel and
    // recreating it. Say so in the response rather than in docs the caller
    // may never open.
    res.secret = channel.secret;
    res.secret_notice =
      "Store this now — it is shown only once and cannot be retrieved later. " +
      "Use it to verify the X-DeFiScoring-Signature header (HMAC-SHA256 over `${t}.${rawBody}`).";
  }
  return json(res);
}

export async function handleAlertChannelCode(request, env, id) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  const channel = await findChannel(env, auth.user.id, id);
  if (!channel) return json({ success: false, error: "channel_not_found" }, 404);
  if (channel.is_verified) return json({ success: true, confirmed: true });

  const sub = await requireTier(auth.user.id, channel.kind === "webhook" ? WEBHOOK_MIN_TIER : "pro", env);
  if (sub instanceof Response) return sub;
  const unavailable = channelUnavailable(env, channel.kind);
  if (unavailable) return json({ success: false, error: unavailable }, 503);
  const slot = await takeCodeSlot(env, channel);
  if (!slot.ok) return tooManyCodes(slot.retry_after_s);

  const sent = await sendCode(env, channel, slot);
  if (sent.code_sent) return json({ success: true, confirmed: false, ...sent });
  // Confirmed with the code before this one, or removed, at the same moment.
  if (sent.reason === "confirmed") return json({ success: true, confirmed: true });
  if (sent.reason === "channel_not_found") return json({ success: false, error: "channel_not_found" }, 404);
  return json({ success: false, error: "code_not_sent", ...sent }, 502);
}

export async function handleAlertChannelVerify(request, env, id) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  let body; try { body = await request.json(); } catch { return json({ success: false, error: "invalid_json" }, 400); }
  // Something that is not a code cannot be the right one, so it costs no attempt.
  if (typeof body?.code !== "string" || !/^\d{8}$/.test(body.code)) return json({ success: false, error: "invalid_code" }, 400);

  // Never 401: the pages read that as the end of the session.
  const { status, ...answer } = await confirmChannel(env, auth.user.id, id, body.code);
  return json(status === 200 ? { success: true, confirmed: true } : { success: false, ...answer }, status);
}

export async function handleAlertChannelDelete(request, env, id) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  const res = await env.HEALTH_DB.prepare(
    "DELETE FROM alert_channels WHERE id = ? AND user_id = ?"
  ).bind(id, auth.user.id).run();
  if (!res.meta?.changes) return json({ success: false, error: "channel_not_found" }, 404);
  return json({ success: true });
}

/* ============================================================
 * Deliveries (audit log)
 * ============================================================ */

export async function handleAlertDeliveriesList(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  const url = new URL(request.url);
  const limit = Math.max(1, Math.min(200, parseInt(url.searchParams.get("limit") || "50", 10)));

  // `reason` arrives with migration 0040; before it, no delivery has one (#82).
  const { result: { results } } = await allWithOptionalColumns((col) => env.HEALTH_DB.prepare(
    `SELECT id, rule_id, channel_id, fired_at, status, ${col("reason")}, payload_json, error_message, delivered_at
     FROM alert_deliveries WHERE user_id = ?
     ORDER BY fired_at DESC LIMIT ?`
  ).bind(auth.user.id, limit).all(), ["reason"]);

  return json({
    success: true,
    deliveries: (results || []).map(({ payload_json, ...r }) => {
      const payload = safeParseJson(payload_json);
      // The result of a send that was never stored is not known any more.
      if (r.status === "sending" && !r.reason && Date.now() - r.fired_at >= DEFAULT_POLICY.sending_lease_ms) r.reason = REASON.OUTCOME_UNKNOWN;
      return { ...r, payload, summary: whatFired(payload?.kind, payload?.snapshot) };
    }),
  });
}

/* ---------- helpers ---------- */

function deserializeRule(row) {
  // Surface the next time this rule is eligible to fire so clients can
  // render "armed" vs "cooling down (next eligible 14:32 UTC)" without a
  // second roundtrip. Mirrors the cron's gating logic
  // (cron.js: `now - last_fired_at < cooldown_secs * 1000`).
  const cooldownMs = (row.cooldown_secs || 3600) * 1000;
  const nextEligibleAt = row.last_fired_at ? row.last_fired_at + cooldownMs : null;
  return {
    id: row.id,
    wallet_address: row.wallet_address,
    kind: row.kind,
    params: safeParseJson(row.params_json) || {},
    channels: safeParseJson(row.channels_json) || [],
    is_active: !!row.is_active,
    cooldown_secs: row.cooldown_secs,
    last_fired_at: row.last_fired_at,
    last_value: safeParseJson(row.last_value),
    next_eligible_at: nextEligibleAt,
    is_cooling_down: nextEligibleAt != null && nextEligibleAt > Date.now(),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
function safeParseJson(s) { try { return JSON.parse(s); } catch { return null; } }
