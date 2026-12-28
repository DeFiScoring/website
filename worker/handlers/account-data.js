import { accountRiskDeleteFailure, accountWallets, eraseAccount, eraseAccountRiskData } from "../lib/account-delete.js";
import { telemetryKey } from "../lib/risk/review-telemetry-writer.js";
import { collectAccountExport } from "../lib/account-export.js";
import { requireSession, buildLogoutCookie, isCrossSiteRequest } from "../lib/auth.js";
import { DISCLAIMER_TEXT, json } from "../lib/json-response.js";
import { hasLiveSubscription } from "./billing.js";
import { accountDeletionRefusal } from "../lib/owner.js";
import { sha256 } from "../lib/sha256-hex.js";

// Phase 4 — DSAR export. Returns a JSON dump of every row in our D1 that
// can be tied to the requested address. Read-only; no auth (the spec asks
// for a signed-link-via-email flow which lands with Phase 2 / mail
// integration). Anyone can call this for any address — but the response
// reveals nothing not already in the public chain or aggregated public APIs.
//
// `intel_events` is keyed by HMAC-SHA256(sha256(addr), INTEL_SALT), so we
// recompute that double hash here to find the rows the requesting address
// contributed.
export async function handleAccountExport(request, env, url) {
  if (!url.searchParams.has("address")) {
    const auth = await requireSession(request, env);
    if (auth instanceof Response) return auth;
    // Identities, wallets and personal-feature data (#255): worker/lib/account-export.js.
    const data = await collectAccountExport(env.HEALTH_DB, auth.user.id);
    return Response.json({ success: true, profile: auth.user, ...data }, { headers: { "cache-control": "no-store", "content-disposition": 'attachment; filename="defiscoring-account.json"' } });
  }

  const addr = (url.searchParams.get("address") || "").toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(addr)) {
    return json({ success: false, error: "address query param required (0x… 40 hex)" }, 400);
  }
  if (!env.HEALTH_DB) {
    return json({ success: false, error: "HEALTH_DB binding unavailable" }, 503);
  }
  const out = {
    success: true,
    address: addr,
    generated_at: new Date().toISOString(),
    notes: [
      "This is a Data Subject Access Request export covering every row in the",
      "DeFiScoring database that can be associated with this address.",
      "Aggregated, non-identifying rollups (intel_daily_aggregates) are kept",
      "indefinitely per the data retention policy (see /privacy/).",
    ],
    tables: {},
  };
  const safeAll = async (label, query, ...binds) => {
    try {
      const r = await env.HEALTH_DB.prepare(query).bind(...binds).all();
      out.tables[label] = (r && r.results) || [];
    } catch (e) {
      out.tables[label] = { error: e && e.message ? e.message : String(e) };
    }
  };
  await safeAll("health_scores",   "SELECT * FROM health_scores  WHERE wallet = ? ORDER BY computed_at DESC", addr);
  await safeAll("watchlists",      "SELECT * FROM watchlists     WHERE wallet = ? ORDER BY added_at   DESC", addr);
  await safeAll("community_votes", "SELECT * FROM community_votes WHERE wallet = ? ORDER BY updated_at DESC", addr);
  if (env.INTEL_SALT) {
    try {
      const inner = await sha256(addr);
      const keyBuf = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(env.INTEL_SALT),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );
      const sig = await crypto.subtle.sign("HMAC", keyBuf, new TextEncoder().encode(inner));
      const hashed = Array.from(new Uint8Array(sig))
        .map((b) => b.toString(16).padStart(2, "0")).join("");
      await safeAll(
        "intel_events",
        "SELECT id, event_type, defi_score, risk_profile, chain, metadata, created_at " +
        "FROM intel_events WHERE hashed_wallet = ? ORDER BY created_at DESC",
        hashed
      );
    } catch (e) {
      out.tables.intel_events = { error: "hash failure: " + (e && e.message ? e.message : String(e)) };
    }
  } else {
    out.tables.intel_events = { error: "INTEL_SALT secret unset; cannot resolve hashed_wallet" };
  }
  return json({ ...out, disclaimer: DISCLAIMER_TEXT });
}

// Phase 4 — DSAR erasure. This endpoint used to fail closed with a 503
// ("shipping in Phase 2") because there was no way to prove that the caller
// controlled the address they wanted erased. SIWE now provides exactly that
// proof, so the block no longer applies: we erase the signed-in user and every
// wallet they have proved ownership of, and nothing else.
//
// Deletes run in dependency order rather than relying on ON DELETE CASCADE, so
// the outcome does not depend on whether foreign-key enforcement is on for the
// D1 instance. Each statement is independent — a failure on one table is
// reported in the response instead of aborting the erasure half-done.
export async function handleAccountDelete(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  if (!env.HEALTH_DB) return json({ success: false, error: "HEALTH_DB binding unavailable" }, 503);

  const userId = auth.user.id;
  // #243: before anything is erased. The database would refuse only the last
  // statement below, after the owner's sessions and wallets were gone.
  const refusal = await accountDeletionRefusal(env, { user: auth.user, request });
  if (refusal) return json(refusal.body, refusal.status);
  // Stripe would go on charging, with no account left to cancel it from. A plan
  // that is already cancelled for the end of its period is not charged again.
  let plan;
  try {
    plan = await env.HEALTH_DB.prepare(
      `SELECT stripe_subscription_id, status, current_period_end, cancel_at_period_end, metadata
         FROM subscriptions WHERE user_id = ?`
    ).bind(userId).first();
  } catch {
    return json({ success: false, error: "subscription_check_unavailable", message: "We could not check whether this account has a paid subscription, so nothing was deleted. Try again later." }, 503);
  }
  if (hasLiveSubscription(plan) && !plan.cancel_at_period_end) return json({
    success: false,
    error: "subscription_active",
    message: "This account has a paid subscription that would go on being charged, so nothing was deleted. Cancel it in the billing portal first: open the pricing page and choose Manage subscription. Then delete the account.",
    portal_endpoint: "/api/billing/portal",
  }, 409);
  // Read first: an unreadable list is not an empty one, and the rows that key
  // on the address could not be found again once the links are gone.
  let wallets;
  try { wallets = await accountWallets(env.HEALTH_DB, auth.user); }
  catch { return json({ success: false, error: "wallets_unavailable" }, 503); }
  const risk = await eraseAccountRiskData(env.HEALTH_DB, userId, { r2: env.PRO_REPORTS_R2, telemetryKey: telemetryKey(env) }).catch(() => null);
  if (!risk) return json(accountRiskDeleteFailure(), 207);

  // One list of tables, shared with its tests (#255).
  const { deleted, errors, skipped } = await eraseAccount(env.HEALTH_DB, { userId, wallets, intelSalt: env.INTEL_SALT || null });
  for (const [label, n] of Object.entries(risk)) deleted[label] = (deleted[label] || 0) + n;

  const body = {
    success: Object.keys(errors).length === 0,
    deleted,
    wallets_erased: wallets,
    notes: [
      "Aggregated, non-identifying rollups (intel_daily_aggregates) are retained",
      "by design and contain no wallet address — see /privacy/.",
    ],
  };
  if (skipped.length) body.skipped = skipped;
  if (Object.keys(errors).length) body.errors = errors;

  return new Response(JSON.stringify(body), {
    status: body.success ? 200 : 207,
    headers: {
      "Content-Type": "application/json",
      "set-cookie": buildLogoutCookie({ crossSite: isCrossSiteRequest(request) }),
    },
  });
}
