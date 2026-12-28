/* DeFiScoring – SIWE authentication endpoints
 *
 *   GET  /api/auth/nonce   → mint a single-use nonce (5 min TTL)
 *   POST /api/auth/verify  → consume nonce, verify signature, set cookie
 *   POST /api/auth/logout  → destroy session, clear cookie
 *   GET  /api/auth/me      → return current session's user (or 401)
 */

import {
  mintNonce, verifySiwe, findOrCreateUser, createSession, destroySession,
  buildSessionCookie, buildLogoutCookie, signSessionToken,
  requireSession, readCookie, verifySessionToken, toChecksumAddress,
  isCrossSiteRequest, siweDomainsFor,
} from "../lib/auth.js";
import { RECENT_FACTOR_MS } from "../lib/identity-session.js";
import { getSubscription } from "../lib/tiers.js";
import { CHAINS_BY_CHAINID } from "../lib/chains.js";

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

function allowedDomains(env) {
  const list = String(env.ALLOWED_ORIGINS || "")
    .split(/[\s,]+/).filter(Boolean)
    .map((origin) => {
      try { return new URL(origin).host; } catch { return null; }
    })
    .filter(Boolean);
  // Always accept the canonical production domain even if ALLOWED_ORIGINS is misconfigured.
  return [...new Set([...list, "defiscoring.com"])];
}

export async function handleAuthNonce(request, env) {
  if (!env.HEALTH_DB) return json({ success: false, error: "db_unavailable" }, 503);
  try {
    const url = new URL(request.url);
    const intent = url.searchParams.get("intent");
    if (intent != null && intent !== "link") return json({ success: false, error: "invalid_intent" }, 400);
    let linkSessionId = null;
    if (intent === "link") {
      const auth = await requireSession(request, env);
      if (auth instanceof Response) return auth;
      if (auth.session.created_at < Date.now() - RECENT_FACTOR_MS) {
        return json({ success: false, error: "recent_signin_required" }, 403);
      }
      linkSessionId = auth.session.id;
    }
    const chain = url.searchParams.get("chain_id");
    if (chain !== null && (!/^[1-9][0-9]*$/.test(chain) || !Object.hasOwn(CHAINS_BY_CHAINID, chain))) {
      return json({ success: false, error: "unsupported_chain" }, 400, { "cache-control": "no-store" });
    }
    const { nonce, expiresAt } = await mintNonce(env, linkSessionId);
    // Optional ?address= lets the client receive the EIP-55 checksum form
    // for the SIWE message line. Strict wallets (Coinbase Wallet) reject
    // lowercase addresses, even though eth_requestAccounts returns them
    // lowercase — so we always do this server-side rather than bundling
    // keccak on the frontend.
    const rawAddr = url.searchParams.get("address");
    let addressChecksum = null;
    if (rawAddr) addressChecksum = toChecksumAddress(rawAddr);
    return json({ success: true, nonce, expires_at: expiresAt, address_checksum: addressChecksum }, 200, { "cache-control": "no-store" });
  } catch {
    return json({ success: false, error: "nonce_mint_failed" }, 500);
  }
}

export async function handleAuthVerify(request, env) {
  if (!env.HEALTH_DB) return json({ success: false, error: "db_unavailable" }, 503);
  if (!env.SESSION_HMAC_KEY) return json({ success: false, error: "session_hmac_key_unset" }, 503);

  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: "invalid_json" }, 400); }

  const { message, signature } = body || {};
  const expectedDomains = siweDomainsFor(request, allowedDomains(env));
  if (!expectedDomains) return json({ success: false, error: "domain_mismatch" }, 401);
  const result = await verifySiwe(env, { message, signature, expectedDomains });
  if (!result.ok) return json({ success: false, error: result.error }, result.error === "nonce_lookup_failed" ? 503 : 401);

  let user, session;
  try {
    user = await findOrCreateUser(env, result.address);
    session = await createSession(env, { userId: user.id, walletAddress: result.address, request });
  } catch (error) {
    if (error.message === "account_unavailable") return json({ success: false, error: error.message }, 403);
    throw error;
  }
  const token = signSessionToken(session.id, env.SESSION_HMAC_KEY);
  const cookie = buildSessionCookie(token, { crossSite: isCrossSiteRequest(request) });

  return json(
    {
      success: true,
      user: {
        id: user.id,
        primary_wallet: user.primary_wallet,
        is_admin: !!user.is_admin,
        is_new: !!user.isNew,
      },
      // Which signing scheme proved ownership: "eoa" (secp256k1) or
      // "eip1271" (smart-contract wallet). Useful in support tickets.
      auth_method: result.method || "eoa",
      session: { expires_at: session.expiresAt },
    },
    200,
    { "set-cookie": cookie },
  );
}

export async function handleAuthLogout(request, env) {
  const cookie = readCookie(request);
  if (cookie) {
    const sessionId = verifySessionToken(cookie, env.SESSION_HMAC_KEY || "");
    // The cookie stays, so that the same person can try again.
    if (sessionId && !(await destroySession(env, sessionId))) return json({ success: false, error: "sign_out_failed" }, 503);
  }
  return json({ success: true }, 200, {
    "set-cookie": buildLogoutCookie({ crossSite: isCrossSiteRequest(request) }),
  });
}

export async function handleAuthMe(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  const sub = await getSubscription(env, auth.user.id);
  return json({
    success: true,
    user: {
      id: auth.user.id,
      primary_wallet: auth.user.primary_wallet,
      email: auth.user.email,
      display_name: auth.user.display_name,
      is_admin: !!auth.user.is_admin,
    },
    subscription: {
      tier: sub.tier,
      status: sub.status,
      current_period_end: sub.current_period_end || null,
      cancel_at_period_end: !!sub.cancel_at_period_end,
    },
    session: {
      wallet_address: auth.session.wallet_address,
      expires_at: auth.session.expires_at,
    },
  });
}
