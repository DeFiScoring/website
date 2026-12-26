/* DeFiScoring – Stripe billing endpoints
 *
 *   GET  /api/billing/config       → publishable key + price IDs (for client checkout)
 *   POST /api/billing/checkout     → create a Stripe Checkout session, return redirect URL
 *                                    (409 already_subscribed while a subscription is live)
 *   POST /api/billing/portal       → open the Stripe Customer Portal
 *                                    ({ return_to: "settings" | "pricing" }: where it leads back to)
 *   POST /api/webhooks/stripe      → idempotent subscription sync from Stripe events
 *
 * The webhook is the source of truth for subscription state; checkout/portal
 * just kick off the user-facing flows. We never trust the client's claim of
 * what tier they're on — the tier is always read from D1.
 */

import { requireSession } from "../lib/auth.js";
import {
  isConfigured, createCheckoutSession, createPortalSession,
  verifyWebhook, tierForPriceId, getCustomer, getSubscription as stripeGetSubscription,
} from "../lib/stripe.js";
import { syncPlanMembership } from "../lib/plan-membership-sync.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json" },
  });
}

export function handleBillingConfig(request, env) {
  return json({
    success: true,
    enabled: isConfigured(env),
    publishable_key: env.STRIPE_PUBLISHABLE_KEY || null,
    prices: {
      pro:  env.STRIPE_PRICE_ID_PRO  || null,
      plus: env.STRIPE_PRICE_ID_PLUS || null,
    },
  });
}

/* Is Stripe still running the subscription recorded in this row? The webhook
 * folds four Stripe states into "incomplete" and keeps Stripe's own word in
 * metadata: an unpaid or paused subscription goes on until it is canceled, while
 * one that was never paid for does not, so that person may try again. Without a
 * subscription id the row is the Free plan from sign-up or a plan set by hand. */
export function hasLiveSubscription(sub) {
  if (!sub?.stripe_subscription_id) return false;
  // Ended, even if Stripe's deleted event never arrived (as in lib/tiers.js).
  if (sub.cancel_at_period_end && sub.current_period_end && sub.current_period_end < Date.now()) return false;
  if (sub.status !== "incomplete") return ["active", "trialing", "past_due"].includes(sub.status);
  let stripeStatus = null;
  try { stripeStatus = JSON.parse(sub.metadata).stripe_status; } catch { /* no usable metadata */ }
  return stripeStatus === "unpaid" || stripeStatus === "paused";
}

export async function handleBillingCheckout(request, env) {
  if (!isConfigured(env)) return json({ success: false, error: "stripe_not_configured" }, 503);

  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  let body;
  try { body = await request.json(); } catch { body = {}; }
  const tier = body.tier;
  const priceId = tier === "pro" ? env.STRIPE_PRICE_ID_PRO
                : tier === "plus" ? env.STRIPE_PRICE_ID_PLUS
                : null;
  if (!priceId) return json({ success: false, error: "invalid_or_unconfigured_tier", tier }, 400);

  const origin = request.headers.get("origin") || "https://defiscoring.com";
  const successUrl = `${origin}/dashboard/?billing=success&tier=${tier}`;
  const cancelUrl  = `${origin}/pricing/?billing=cancelled`;

  const sub = await env.HEALTH_DB.prepare(
    `SELECT stripe_customer_id, stripe_subscription_id, status, current_period_end, cancel_at_period_end, metadata
       FROM subscriptions WHERE user_id = ?`
  ).bind(auth.user.id).first();

  // Checkout always starts a new subscription, so a second one would bill the
  // person twice. We keep one row per user: the webhook would replace the first
  // subscription there, and nothing on the site could end it any more.
  if (hasLiveSubscription(sub)) {
    return json({
      success: false,
      error: "already_subscribed",
      message: "This account already has a subscription, so no new checkout was started and nothing was charged. Change the plan in the billing portal.",
      portal_endpoint: "/api/billing/portal",
    }, 409);
  }

  try {
    // Reuse stripe customer id if we already have one
    const session = await createCheckoutSession(env, {
      priceId,
      customerId: sub?.stripe_customer_id || null,
      customerEmail: auth.user.email || null,
      successUrl, cancelUrl,
      userId: auth.user.id,
      tier,
    });
    return json({ success: true, url: session.url, session_id: session.id });
  } catch (e) {
    logStripeFailure("checkout", e);
    return json({ success: false, error: "stripe_checkout_failed" }, 502);
  }
}

// Stripe's error message is not returned to the browser (S17, CWE-209): it can
// name customer and price identifiers, and for a rejected key it quotes the key
// in masked form. Only Stripe's status and error code are logged, never the
// message, so the same text does not reach the logs either.
function logStripeFailure(op, e) {
  const se = (e && e.stripeError) || {};
  console.warn(`[billing] ${op} failed: status=${e && e.stripeStatus || "none"} type=${se.type || "none"} code=${se.code || (e && e.stripeStatus ? "none" : "network_or_config")}`);
}

/* Where the portal leads back to. The page asks by name; an address from the
 * request is never used, because Stripe would send the person there. */
const PORTAL_RETURN = { settings: "/dashboard/settings/", pricing: "/pricing/" };

export async function handleBillingPortal(request, env) {
  if (!isConfigured(env)) return json({ success: false, error: "stripe_not_configured" }, 503);

  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  const sub = await env.HEALTH_DB.prepare(
    "SELECT stripe_customer_id FROM subscriptions WHERE user_id = ?"
  ).bind(auth.user.id).first();
  if (!sub?.stripe_customer_id) {
    // Free-tier accounts have never been through Checkout, so there is no
    // Stripe customer to open a portal for. This is an expected state, not a
    // failure — tell the caller what to do about it instead of the bare
    // "no_stripe_customer" that used to surface verbatim in the UI.
    return json({
      success: false,
      error: "no_billing_account",
      message: "This account has no paid subscription yet.",
      upgrade_url: "/pricing/",
      checkout_endpoint: "/api/billing/checkout",
    }, 409);
  }

  const body = await request.json().catch(() => null);
  const name = body?.return_to;
  const back = typeof name === "string" && Object.hasOwn(PORTAL_RETURN, name) ? PORTAL_RETURN[name] : "/dashboard/";
  const origin = request.headers.get("origin") || "https://defiscoring.com";
  try {
    const portal = await createPortalSession(env, {
      customerId: sub.stripe_customer_id,
      returnUrl: origin + back,
    });
    return json({ success: true, url: portal.url });
  } catch (e) {
    logStripeFailure("portal", e);
    return json({ success: false, error: "stripe_portal_failed" }, 502);
  }
}

/* ---------- webhook ---------- */

export async function handleStripeWebhook(request, env) {
  if (!env.STRIPE_WEBHOOK_SECRET) return json({ success: false, error: "webhook_secret_unset" }, 503);

  const sig = request.headers.get("stripe-signature");
  const raw = await request.text();
  const event = await verifyWebhook(raw, sig, env.STRIPE_WEBHOOK_SECRET);
  if (!event) return json({ success: false, error: "invalid_signature" }, 400);

  // Idempotency — Stripe delivers at least once and retries any non-2xx for
  // up to ~3 days. Each event id is claimed atomically in stripe_events
  // (migration 0014) before it is applied, and only marked 'done' after the
  // subscription write succeeded. A failed attempt deletes its claim, so the
  // retry applies the event instead of being acked as a duplicate. A
  // duplicate that arrives while another delivery holds the claim gets 409:
  // the first copy can still fail, so acking the duplicate could lose the
  // event, and Stripe will simply try again later.
  const claim = await claimStripeEvent(env, event.id);
  if (claim.error) {
    // Without the ledger we cannot tell a retry from a duplicate. Failing
    // loudly makes Stripe hold the event for retry rather than risk losing
    // or double-applying it.
    return json({ success: false, error: "webhook_dedupe_unavailable" }, 503);
  }
  if (claim.done) return json({ success: true, idempotent: true });
  if (claim.inFlight) return json({ success: false, error: "event_in_flight" }, 409);

  try {
    switch (event.type) {
      case "checkout.session.completed":
        await syncFromCheckoutSession(env, event.data.object);
        break;
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        await syncFromSubscription(env, event.data.object);
        break;
      case "invoice.payment_failed":
        await markPastDue(env, event.data.object);
        break;
      // ignore everything else
    }
  } catch (e) {
    await releaseStripeEvent(env, event.id, claim.token);
    return json({ success: false, error: "webhook_processing_failed", detail: e.message }, 500);
  }
  // The event has been applied. If recording that fails, the claim stays
  // 'processing' and a later retry re-applies it after the stale timeout;
  // every handler writes absolute state, so that is harmless.
  await completeStripeEvent(env, event.id, claim.token);
  return json({ success: true });
}

/* A claim older than this is treated as abandoned by a crashed or timed-out
 * worker and may be taken over. Applying one event is a single Stripe GET and
 * one D1 write, so a live delivery is long finished by then, while Stripe's
 * retries are spaced far wider, so an abandoned event is not held up for long. */
const STRIPE_CLAIM_STALE_MS = 5 * 60 * 1000;

async function claimStripeEvent(env, eventId) {
  const token = crypto.randomUUID();
  const now = Date.now();
  try {
    // One statement, so two concurrent deliveries cannot both win: the INSERT
    // takes a fresh event, and the conflict branch only takes over a claim
    // that is still 'processing' and older than the stale cutoff.
    const r = await env.HEALTH_DB.prepare(
      `INSERT INTO stripe_events (event_id, state, claim_token, claimed_at)
       VALUES (?, 'processing', ?, ?)
       ON CONFLICT(event_id) DO UPDATE SET
         claim_token = excluded.claim_token,
         claimed_at  = excluded.claimed_at
       WHERE stripe_events.state = 'processing' AND stripe_events.claimed_at < ?`
    ).bind(eventId, token, now, now - STRIPE_CLAIM_STALE_MS).run();
    if (r?.meta?.changes > 0) return { token };
    const row = await env.HEALTH_DB.prepare(
      "SELECT state FROM stripe_events WHERE event_id = ?"
    ).bind(eventId).first();
    if (row?.state === "done") return { done: true };
    return { inFlight: true };
  } catch (e) {
    return { error: e };
  }
}

async function releaseStripeEvent(env, eventId, token) {
  // Scoped to our token so a delivery whose claim was taken over as stale
  // cannot delete the new owner's claim.
  await env.HEALTH_DB.prepare(
    "DELETE FROM stripe_events WHERE event_id = ? AND claim_token = ? AND state = 'processing'"
  ).bind(eventId, token).run().catch(() => {});
}

async function completeStripeEvent(env, eventId, token) {
  await env.HEALTH_DB.prepare(
    "UPDATE stripe_events SET state = 'done', completed_at = ? WHERE event_id = ? AND claim_token = ?"
  ).bind(Date.now(), eventId, token).run().catch(() => {});
}

async function syncFromCheckoutSession(env, session) {
  const userId = session.metadata?.user_id;
  if (!userId) return;
  const customerId = session.customer;
  const subscriptionId = session.subscription;
  if (!subscriptionId) return; // one-time payment, ignore for now

  // Fetch the subscription to get the canonical state
  await syncSubscriptionRow(env, { userId, customerId, read: () => stripeGetSubscription(env, subscriptionId) });
}

async function syncFromSubscription(env, sub) {
  const userId = sub.metadata?.user_id;
  if (!userId) return;
  // Stripe does not guarantee delivery order, and a failed event is now
  // genuinely retried later, so the payload may be older than a change that
  // was already applied (an "updated: active" landing after "deleted" would
  // resurrect a cancelled plan). Write the subscription as Stripe has it now.
  await syncSubscriptionRow(env, { userId, customerId: sub.customer, read: async () => (isConfigured(env) ? stripeGetSubscription(env, sub.id) : sub) });
}

async function markPastDue(env, invoice) {
  if (!invoice.customer) return;
  // A payment_failed can land after the retry that fixed it (out of order, or
  // genuinely retried after an earlier 500), so writing past_due straight from
  // the invoice could demote a subscription that is active again. When we can
  // ask Stripe, apply the subscription as it is now, exactly as
  // syncFromSubscription does. Only rows we already hold are touched, as
  // before: the user is the one already linked to this Stripe customer.
  if (isConfigured(env) && invoice.subscription) {
    const row = await env.HEALTH_DB.prepare(
      "SELECT user_id FROM subscriptions WHERE stripe_customer_id = ?"
    ).bind(invoice.customer).first();
    if (!row) return;
    const subId = typeof invoice.subscription === "string" ? invoice.subscription : invoice.subscription.id;
    await syncSubscriptionRow(env, { userId: row.user_id, customerId: invoice.customer, read: () => stripeGetSubscription(env, subId) });
    return;
  }
  // No API key: the invoice is all we have, and it says nothing about any other
  // subscription than its own. Errors propagate so a failed write releases the
  // claim and Stripe retries, instead of being acked as done.
  await env.HEALTH_DB.prepare(
    "UPDATE subscriptions SET status = 'past_due', updated_at = ? WHERE stripe_customer_id = ? AND stripe_subscription_id IS COALESCE(?, stripe_subscription_id)"
  ).bind(Date.now(), invoice.customer, invoice.subscription?.id ?? invoice.subscription ?? null).run();
  const row = await env.HEALTH_DB.prepare("SELECT user_id FROM subscriptions WHERE stripe_customer_id = ?").bind(invoice.customer).first();
  if (row) await syncPlanMembership(env, row.user_id);
}

/* May a report about another subscription take the row from the live one in it?
 * Stripe reports on everything a person ever started: a first try that was never
 * paid, a plan that ended, the one they pay for now, and it does so late or out
 * of order. There is one row, so a paid subscription gives way only to another
 * paid one, and one with an overdue payment also to another overdue one. */
function mayReplace(held, status) {
  const paid = ["active", "trialing"];
  return paid.includes(status) || (status === "past_due" && !paid.includes(held.status));
}

/* Which plan a subscription is. After the owner sets a new price for a plan,
 * older subscriptions keep theirs, so a price that is not configured does not
 * mean Free. What the row says about that same price comes before the note from
 * the checkout: a plan changed in the billing portal keeps its first note. */
function planOf(env, stripeSub, priceId, held) {
  const configured = tierForPriceId(env, priceId);
  if (configured) return configured;
  const before = held?.stripe_subscription_id === stripeSub.id && held.tier !== "free" ? held.tier : null;
  let priceBefore = null;
  try { priceBefore = JSON.parse(held.metadata).price_id; } catch { /* no usable metadata */ }
  if (before && priceBefore === priceId) return before;
  const noted = stripeSub.metadata?.tier;
  return noted === "pro" || noted === "plus" ? noted : before || "free";
}

/* `read` answers with the subscription as Stripe has it now. Two reports can be
 * handled at the same moment, and the answer that was asked for first can arrive
 * last. So the row is read before Stripe is asked, and written only if nobody
 * wrote it since; otherwise Stripe is asked again. */
const SYNC_TRIES = 5;

async function syncSubscriptionRow(env, { userId, customerId, read }) {
  for (let i = 0; i < SYNC_TRIES; i++) {
    if (await writeSubscriptionRow(env, { userId, customerId, read })) return;
  }
  // The claim is released and Stripe delivers the event again.
  throw new Error("subscription_row_busy");
}

/** One attempt. False when another report wrote the row in the meantime. */
async function writeSubscriptionRow(env, { userId, customerId, read }) {
  const held = await env.HEALTH_DB.prepare(
    `SELECT tier, stripe_subscription_id, status, current_period_end, cancel_at_period_end, metadata, updated_at
       FROM subscriptions WHERE user_id = ?`
  ).bind(userId).first();
  const heldId = held?.stripe_subscription_id ?? null;
  const stripeSub = await read();
  // The account was deleted, and Stripe still reports on its subscription. That
  // is no failure: an error here would make Stripe send the report for days.
  if (!(await env.HEALTH_DB.prepare("SELECT 1 AS x FROM users WHERE id = ?").bind(userId).first())) {
    console.warn(`[billing] report about a deleted account not stored: status=${stripeSub.status}`);
    return true;
  }
  if (heldId !== stripeSub.id && hasLiveSubscription(held) && !mayReplace(held, stripeSub.status)) return true;

  const priceId = stripeSub.items?.data?.[0]?.price?.id;
  const tier = planOf(env, stripeSub, priceId, held);
  const status = stripeSub.status === "active" || stripeSub.status === "trialing"
    ? stripeSub.status
    : (stripeSub.status === "past_due" ? "past_due"
    : (stripeSub.status === "canceled" ? "canceled" : "incomplete"));
  const periodEnd = (stripeSub.current_period_end || 0) * 1000;
  const cancelAtEnd = stripeSub.cancel_at_period_end ? 1 : 0;
  // Always later than the time it replaces: the condition below tells writes apart by it.
  const now = Math.max(Date.now(), (held?.updated_at ?? 0) + 1);

  const written = await env.HEALTH_DB.prepare(
    `INSERT INTO subscriptions
       (user_id, tier, stripe_customer_id, stripe_subscription_id, status, current_period_end, cancel_at_period_end, metadata, created_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM users WHERE id = ?)
     ON CONFLICT(user_id) DO UPDATE SET
       tier = excluded.tier,
       stripe_customer_id = excluded.stripe_customer_id,
       stripe_subscription_id = excluded.stripe_subscription_id,
       status = excluded.status,
       current_period_end = excluded.current_period_end,
       cancel_at_period_end = excluded.cancel_at_period_end,
       metadata = excluded.metadata,
       updated_at = excluded.updated_at
     WHERE subscriptions.stripe_subscription_id IS ? AND subscriptions.updated_at IS ?`
  ).bind(
    userId, tier, stripeSub.customer || customerId, stripeSub.id, status, periodEnd, cancelAtEnd,
    JSON.stringify({ price_id: priceId, stripe_status: stripeSub.status }),
    now, now, userId, heldId, held?.updated_at ?? null
  ).run();
  // Another report wrote the row, or the account was deleted: decide again.
  if (written.meta.changes === 0) return false;
  await syncPlanMembership(env, userId);
  return true;
}
