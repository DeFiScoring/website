/* DeFiScoring – Alert rule + channel CRUD
 *
 *   GET    /api/alerts/rules               → list current user's rules
 *   POST   /api/alerts/rules               → create a rule (Pro+)
 *   PUT    /api/alerts/rules/{id}          → update rule
 *   DELETE /api/alerts/rules/{id}          → delete rule
 *
 *   GET    /api/alerts/channels            → list delivery channels
 *   POST   /api/alerts/channels            → add an email, telegram, or
 *                                            webhook channel (webhook = Plus+;
 *                                            returns its signing secret once)
 *   POST   /api/alerts/channels/{id}/verify → mark verified (token check)
 *   DELETE /api/alerts/channels/{id}       → remove a channel
 *
 *   GET    /api/alerts/deliveries          → recent delivery audit log
 */

import { requireSession, newId } from "../lib/auth.js";
import { requireTier, tierLimit } from "../lib/tiers.js";
import { validateWebhookUrl } from "../lib/webhook.js";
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

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json" },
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
  if (kind !== "price") return null;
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
  const { count } = await env.HEALTH_DB.prepare(
    "SELECT COUNT(*) as count FROM alert_rules WHERE user_id = ?"
  ).bind(auth.user.id).first();
  if (count >= cap) {
    return json({
      success: false, error: "alert_limit_reached",
      current: count, limit: cap, current_tier: sub.tier, upgrade_url: "/pricing/",
    }, 402);
  }

  const id = newId();
  const now = Date.now();
  await env.HEALTH_DB.prepare(
    `INSERT INTO alert_rules
       (id, user_id, wallet_address, kind, params_json, channels_json, is_active, cooldown_secs, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, auth.user.id, wallet_address.toLowerCase(), kind,
    JSON.stringify(params || {}),
    JSON.stringify(channels),
    is_active === false ? 0 : 1,
    Math.max(60, Math.min(86400, parseInt(cooldown_secs, 10) || 3600)),
    now, now,
  ).run();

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
    updates.push("channels_json = ?"); binds.push(JSON.stringify(body.channels));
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
 * ============================================================ */

export async function handleAlertChannelsList(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  // NB: `secret` is deliberately absent from this column list — a webhook
  // signing secret is shown once at creation and never read back over the API.
  const { results } = await env.HEALTH_DB.prepare(
    `SELECT id, kind, destination, label, is_verified, created_at, verified_at
     FROM alert_channels WHERE user_id = ? ORDER BY created_at DESC`
  ).bind(auth.user.id).all();
  return json({ success: true, channels: results || [] });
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
  if (kind === "email" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(destination)) {
    return json({ success: false, error: "invalid_email" }, 400);
  }
  if (kind === "telegram" && !/^-?\d+$/.test(destination)) {
    return json({ success: false, error: "invalid_telegram_chat_id" }, 400);
  }
  let dest = destination;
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

  // Quota
  const cap = tierLimit(sub.tier, "alerts.channels");
  const { count } = await env.HEALTH_DB.prepare(
    "SELECT COUNT(*) as count FROM alert_channels WHERE user_id = ?"
  ).bind(auth.user.id).first();
  if (count >= cap) {
    return json({
      success: false, error: "channel_limit_reached",
      current: count, limit: cap, current_tier: sub.tier, upgrade_url: "/pricing/",
    }, 402);
  }

  const id = newId();
  const verifToken = newId();
  // Webhook channels get a signing secret; email/telegram have no MAC to
  // compute so the column stays NULL for them.
  const secret = kind === "webhook" ? `whsec_${newId()}${newId()}` : null;
  const now = Date.now();
  await env.HEALTH_DB.prepare(
    `INSERT INTO alert_channels (id, user_id, kind, destination, label, is_verified, verification_token, secret, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`
  ).bind(id, auth.user.id, kind, dest, label || null, verifToken, secret, now).run();

  // For email: persist user.email if not yet set, so billing/portal can prefill it.
  if (kind === "email" && !auth.user.email) {
    await env.HEALTH_DB.prepare("UPDATE users SET email = ? WHERE id = ?")
      .bind(destination, auth.user.id).run().catch(() => {});
  }

  const res = { success: true, id, verification_token: verifToken };
  if (secret) {
    // Shown exactly once. No read endpoint ever returns it again, and we have
    // no way to recover it — losing it means deleting the channel and
    // recreating it. Say so in the response rather than in docs the caller
    // may never open.
    res.secret = secret;
    res.secret_notice =
      "Store this now — it is shown only once and cannot be retrieved later. " +
      "Use it to verify the X-DeFiScoring-Signature header (HMAC-SHA256 over `${t}.${rawBody}`).";
  }
  return json(res);
}

export async function handleAlertChannelVerify(request, env, id) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  let body; try { body = await request.json(); } catch { return json({ success: false, error: "invalid_json" }, 400); }
  const { token } = body || {};
  if (!token) return json({ success: false, error: "missing_token" }, 400);

  const row = await env.HEALTH_DB.prepare(
    "SELECT verification_token FROM alert_channels WHERE id = ? AND user_id = ?"
  ).bind(id, auth.user.id).first();
  if (!row) return json({ success: false, error: "channel_not_found" }, 404);
  if (row.verification_token !== token) return json({ success: false, error: "invalid_token" }, 401);

  await env.HEALTH_DB.prepare(
    "UPDATE alert_channels SET is_verified = 1, verified_at = ?, verification_token = NULL WHERE id = ? AND user_id = ?"
  ).bind(Date.now(), id, auth.user.id).run();
  return json({ success: true });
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
    deliveries: (results || []).map((r) => ({
      ...r,
      payload: safeParseJson(r.payload_json),
      payload_json: undefined,
    })),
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
