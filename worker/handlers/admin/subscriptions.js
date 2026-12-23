/* DeFiScoring – Admin: subscriptions
 *
 *   GET    /api/admin/subscriptions?tier=&status=&limit=&offset=
 *   POST   /api/admin/subscriptions/{userId}/cancel        { atPeriodEnd?, reason }
 *   POST   /api/admin/subscriptions/{userId}/refund        { amountCents?, chargeId?, reason }
 *   PATCH  /api/admin/subscriptions/{userId}               { tier, reason }   (manual override)
 *
 * All three are critical (#236): a reason is required, and Stripe calls are
 * preceded by an `intent` audit row and completed by `succeeded`/`failed`.
 *
 * The Stripe webhook is still the long-term source of truth; manual tier
 * overrides set `metadata.manual_override` so we can tell them apart from
 * webhook-synced rows. Cancel + refund both call live Stripe.
 */

import { syncPlanMembership } from "../../lib/plan-membership-sync.js";
import { requirePermission, recordAudited, readReason } from "../../lib/admin.js";
import { AuditError, auditErrorResponse, requireReason as requireReasonOrThrow } from "../../lib/audit.js";
import {
  isConfigured as stripeConfigured,
  cancelSubscription, createRefund, listInvoices,
} from "../../lib/stripe.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}

const VALID_TIERS = new Set(["free", "pro", "plus", "enterprise"]);

export async function handleAdminSubsList(request, env, url) {
  const auth = await requirePermission(request, env, "subscriptions.read");
  if (auth instanceof Response) return auth;

  const tier   = url.searchParams.get("tier");
  const status = url.searchParams.get("status");
  const limit  = Math.max(1, Math.min(200, parseInt(url.searchParams.get("limit")  || "50", 10) || 50));
  const offset = Math.max(0, parseInt(url.searchParams.get("offset") || "0", 10) || 0);

  const where = [];
  const binds = [];
  if (tier && VALID_TIERS.has(tier)) { where.push("s.tier = ?"); binds.push(tier); }
  if (status) { where.push("s.status = ?"); binds.push(status); }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

  binds.push(limit, offset);
  const rows = await env.HEALTH_DB.prepare(
    `SELECT s.user_id, s.tier, s.status, s.stripe_customer_id, s.stripe_subscription_id,
            s.current_period_end, s.cancel_at_period_end, s.updated_at,
            u.primary_wallet, u.email
     FROM subscriptions s
     LEFT JOIN users u ON u.id = s.user_id
     ${whereSql}
     ORDER BY s.updated_at DESC LIMIT ? OFFSET ?`
  ).bind(...binds).all();

  return json({ success: true, subscriptions: rows.results || [], limit, offset });
}

// Run fn, turning an AuditError into its response.
async function audited(fn) {
  try { return await fn(); }
  catch (e) { if (e instanceof AuditError) return auditErrorResponse(e); throw e; }
}

export async function handleAdminSubCancel(request, env, userId) {
  const auth = await requirePermission(request, env, "subscriptions.cancel");
  if (auth instanceof Response) return auth;
  if (!stripeConfigured(env)) return json({ success: false, error: "stripe_not_configured" }, 503);

  const sub = await env.HEALTH_DB.prepare(
    "SELECT stripe_subscription_id, tier, cancel_at_period_end FROM subscriptions WHERE user_id = ?"
  ).bind(userId).first();
  if (!sub) return json({ success: false, error: "subscription_not_found" }, 404);
  if (!sub.stripe_subscription_id) return json({ success: false, error: "no_stripe_subscription" }, 400);

  let body; try { body = await request.json(); } catch { body = {}; }
  const atPeriodEnd = body.atPeriodEnd !== false;
  const reason = readReason(request, body);
  const before = { cancel_at_period_end: sub.cancel_at_period_end, tier: sub.tier };
  const mode = atPeriodEnd ? "at_period_end" : "immediate";

  return audited(async () => {
    // Stripe is an external effect: record the intent before calling it.
    const intent = await recordAudited(env, request, auth, {
      action: "sub.cancel", targetId: userId, before, after: { mode }, reason, outcome: "intent",
    });
    const reqId = intent.request_id;

    let result;
    try {
      result = await cancelSubscription(env, sub.stripe_subscription_id, { atPeriodEnd });
    } catch (e) {
      await recordAudited(env, request, auth, {
        action: "sub.cancel", targetId: userId, before, after: { mode, error: "stripe_cancel_failed" },
        reason, outcome: "failed", completesId: intent.id, reqId,
      }).catch(() => {});
      return json({ success: false, error: "stripe_cancel_failed", detail: e.message }, 502);
    }

    // Reflect immediately in our row (the webhook will catch up too), in the
    // same batch as the completion row.
    // If that batch cannot commit, Stripe has still cancelled: answer so,
    // with the intent row as the record; the webhook syncs the row later.
    const db = env.HEALTH_DB;
    const done = await recordAudited(env, request, auth, {
      action: "sub.cancel", targetId: userId, before,
      after: { cancel_at_period_end: atPeriodEnd ? 1 : 0, mode, stripe_status: result.status },
      reason, outcome: "succeeded", completesId: intent.id, reqId,
    }, [db.prepare(
      "UPDATE subscriptions SET cancel_at_period_end = ?, status = ?, updated_at = ? WHERE user_id = ?"
    ).bind(atPeriodEnd ? 1 : 0, atPeriodEnd ? "active" : "canceled", Date.now(), userId)]).catch(() => null);
    if (done) await syncPlanMembership(env, userId);

    return json({ success: true, stripe: { id: result.id, status: result.status }, ...(done ? {} : { audit: "intent_only" }) });
  });
}

export async function handleAdminSubRefund(request, env, userId) {
  const auth = await requirePermission(request, env, "subscriptions.refund");
  if (auth instanceof Response) return auth;
  if (!stripeConfigured(env)) return json({ success: false, error: "stripe_not_configured" }, 503);

  const sub = await env.HEALTH_DB.prepare(
    "SELECT stripe_customer_id, tier FROM subscriptions WHERE user_id = ?"
  ).bind(userId).first();
  if (!sub || !sub.stripe_customer_id) return json({ success: false, error: "no_stripe_customer" }, 400);

  let body; try { body = await request.json(); } catch { body = {}; }
  const reason = readReason(request, body);

  let amountCents = null;
  if (body.amountCents != null) {
    const n = Number(body.amountCents);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1 || n > 100_000_00) {
      return json({ success: false, error: "invalid_amount_cents" }, 400);
    }
    amountCents = n;
  }

  return audited(async () => {
    // Refuse before any Stripe call when the reason is missing.
    const intentBase = { action: "sub.refund", targetId: userId, before: null, reason };
    let chargeId = body.chargeId || null;
    if (!chargeId) {
      requireReasonOrThrow("sub.refund", reason);
      try {
        const invs = await listInvoices(env, sub.stripe_customer_id, 5);
        const paid = (invs.data || []).find((i) => i.status === "paid" && i.charge);
        if (paid) chargeId = paid.charge;
      } catch (e) {
        return json({ success: false, error: "stripe_invoice_lookup_failed", detail: e.message }, 502);
      }
    }
    if (!chargeId) return json({ success: false, error: "no_refundable_charge_found" }, 400);

    const intent = await recordAudited(env, request, auth, {
      ...intentBase, after: { charge_id: chargeId, amount_cents: amountCents }, outcome: "intent",
    });
    const reqId = intent.request_id;

    let refund;
    try {
      refund = await createRefund(env, { chargeId, amountCents });
    } catch (e) {
      await recordAudited(env, request, auth, {
        ...intentBase, after: { charge_id: chargeId, amount_cents: amountCents, error: "stripe_refund_failed" },
        outcome: "failed", completesId: intent.id, reqId,
      }).catch(() => {});
      return json({ success: false, error: "stripe_refund_failed", detail: e.message }, 502);
    }

    const done = await recordAudited(env, request, auth, {
      ...intentBase,
      after: { charge_id: chargeId, amount_cents: amountCents || refund.amount, refund_id: refund.id, refund_status: refund.status },
      outcome: "succeeded", completesId: intent.id, reqId,
    }).catch(() => null);   // the refund happened; its intent row already records the attempt

    return json({ success: true, refund: { id: refund.id, amount: refund.amount, status: refund.status }, ...(done ? {} : { audit: "intent_only" }) });
  });
}

export async function handleAdminSubPatch(request, env, userId) {
  const auth = await requirePermission(request, env, "subscriptions.tier_override");
  if (auth instanceof Response) return auth;

  let body; try { body = await request.json(); } catch { body = {}; }
  if (!VALID_TIERS.has(body.tier)) return json({ success: false, error: "invalid_tier" }, 400);

  const before = await env.HEALTH_DB.prepare(
    "SELECT tier, status, metadata FROM subscriptions WHERE user_id = ?"
  ).bind(userId).first();
  if (!before) return json({ success: false, error: "subscription_not_found" }, 404);

  const meta = (() => {
    try { return JSON.parse(before.metadata || "{}"); } catch { return {}; }
  })();
  meta.manual_override = { by: auth.user.id, at: Date.now(), prev_tier: before.tier };

  return audited(async () => {
    await recordAudited(env, request, auth, {
      action: "sub.tier_override", targetId: userId,
      before: { tier: before.tier }, after: { tier: body.tier, manual_override: true },
      reason: readReason(request, body),
    }, [env.HEALTH_DB.prepare(
      "UPDATE subscriptions SET tier = ?, metadata = ?, updated_at = ? WHERE user_id = ?"
    ).bind(body.tier, JSON.stringify(meta), Date.now(), userId)]);
    await syncPlanMembership(env, userId);
    return json({ success: true, tier: body.tier });
  });
}
