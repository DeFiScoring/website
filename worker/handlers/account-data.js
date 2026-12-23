import { accountRiskDeleteFailure, eraseAccountRiskData } from "../lib/account-delete.js";
import { collectAccountExport } from "../lib/account-export.js";
import { requireSession, buildLogoutCookie, isCrossSiteRequest } from "../lib/auth.js";
import { DISCLAIMER_TEXT, json } from "../lib/json-response.js";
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
  const deleted = await eraseAccountRiskData(env.HEALTH_DB, userId).catch(() => null);
  if (!deleted) return json(accountRiskDeleteFailure(), 207);

  const { results: walletRows } = await env.HEALTH_DB
    .prepare("SELECT wallet_address FROM wallet_connections WHERE user_id = ?")
    .bind(userId).all().catch(() => ({ results: [] }));
  const wallets = (walletRows || []).map((r) => r.wallet_address).filter(Boolean);
  if (auth.user.primary_wallet && !wallets.includes(auth.user.primary_wallet)) {
    wallets.push(auth.user.primary_wallet);
  }

  const errors = {};
  const skipped = [];
  const run = async (label, sql, binds) => {
    try {
      const r = await env.HEALTH_DB.prepare(sql).bind(...binds).run();
      deleted[label] = (deleted[label] || 0) + ((r && r.meta && r.meta.changes) || 0);
    } catch {
      errors[label] = "delete_query_failed";
    }
  };

  // User-scoped rows, children first.
  await run("alert_deliveries", "DELETE FROM alert_deliveries WHERE user_id = ?", [userId]);
  await run("alert_rules",      "DELETE FROM alert_rules WHERE user_id = ?",      [userId]);
  await run("alert_channels",   "DELETE FROM alert_channels WHERE user_id = ?",   [userId]);
  await run("tier_quotas",      "DELETE FROM tier_quotas WHERE user_id = ?",      [userId]);
  await run("subscriptions",    "DELETE FROM subscriptions WHERE user_id = ?",    [userId]);
  await run("account_identities", "DELETE FROM account_identities WHERE user_id = ?", [userId]);
  await run("sessions",         "DELETE FROM sessions WHERE user_id = ?",         [userId]);
  await run("wallet_connections", "DELETE FROM wallet_connections WHERE user_id = ?", [userId]);

  // Wallet-scoped rows. These tables predate the user model and key on the
  // address itself, so they have to be erased per proven-owned wallet.
  for (const w of wallets) {
    await run("health_scores",   "DELETE FROM health_scores WHERE wallet = ?",   [w]);
    await run("watchlists",      "DELETE FROM watchlists WHERE wallet = ?",      [w]);
    await run("community_votes", "DELETE FROM community_votes WHERE wallet = ?", [w]);
  }

  // intel_events is keyed by HMAC-SHA256(sha256(addr), INTEL_SALT) and cannot
  // be located without the salt — mirror handleAccountExport's derivation.
  if (env.INTEL_SALT) {
    for (const w of wallets) {
      try {
        const inner = await sha256(w);
        const keyBuf = await crypto.subtle.importKey(
          "raw", new TextEncoder().encode(env.INTEL_SALT),
          { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
        );
        const sig = await crypto.subtle.sign("HMAC", keyBuf, new TextEncoder().encode(inner));
        const hashed = Array.from(new Uint8Array(sig))
          .map((b) => b.toString(16).padStart(2, "0")).join("");
        await run("intel_events", "DELETE FROM intel_events WHERE hashed_wallet = ?", [hashed]);
      } catch {
        errors.intel_events = "delete_query_failed";
      }
    }
  } else {
    // No salt configured means no intel_events were ever written under a
    // resolvable key, so there is nothing to erase. That is a deployment
    // note, not a failed erasure — reporting it as an error would tell the
    // user their deletion request only partly succeeded when it fully did.
    skipped.push("intel_events: INTEL_SALT unset, no hashed rows to resolve");
  }

  // The user row last, so a partial failure above still leaves an account the
  // caller can sign back into and retry with.
  await run("users", "DELETE FROM users WHERE id = ?", [userId]);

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
