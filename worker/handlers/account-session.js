// Wallet, Google and email sessions share the same signed HTTP-only cookie.
// Email and Google identities use separate namespaces. An alerts address is
// contact data and is never proof of control of an existing account.
import { RECENT_FACTOR_MS, RECENT_FACTOR_SESSION_SQL } from "../lib/identity-session.js";
import { buildLogoutCookie, buildSessionCookie, createSession, isCrossSiteRequest, newId, requireSession, signSessionToken } from "../lib/auth.js";

export function authOrigins(env) {
  try {
    const app = new URL(env.ACCOUNT_APP_ORIGIN);
    const api = new URL(env.ACCOUNT_API_ORIGIN);
    for (const url of [app, api]) {
      if (url.protocol !== "https:" || url.href !== url.origin + "/") return null;
    }
    return { app: app.origin, api: api.origin };
  } catch {
    return null;
  }
}

// Linking a new way into an existing account requires a freshly authenticated
// session at both ends of the proof, including after the Google redirect.
export async function recentLinkSession(env, request) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response || auth.user.is_admin || Date.now() - auth.session.created_at > RECENT_FACTOR_MS) return null;
  return auth.session.id;
}

export async function handleIdentities(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  const methods = await env.HEALTH_DB.prepare(
    "SELECT provider, subject FROM account_identities WHERE user_id = ?"
  ).bind(auth.user.id).all();
  const wallet = await env.HEALTH_DB.prepare(
    "SELECT 1 AS found FROM wallet_connections WHERE user_id = ? LIMIT 1"
  ).bind(auth.user.id).first();
  const providers = methods.results.map(row => row.provider);
  // The address the account signs in with, so its page can say whose it is.
  // users.email is a contact address and may be another one.
  const address = methods.results.find(row => row.provider === "email")?.subject || null;
  return Response.json({ success: true, email: providers.includes("email"), google: providers.includes("google"), wallet: Boolean(wallet), email_address: address },
    { headers: { "cache-control": "no-store" } });
}

export async function createIdentityCookie(env, request, provider, subject, linkSessionId = null) {
  const db = env.HEALTH_DB;
  const findIdentity = () => db.prepare(
    "SELECT u.id, u.suspended_at, u.is_admin FROM account_identities i JOIN users u ON u.id = i.user_id WHERE i.provider = ? AND i.subject = ?"
  ).bind(provider, subject).first();
  const now = Date.now();
  if (linkSessionId) {
    const auth = await requireSession(request, env);
    if (auth instanceof Response || auth.user.is_admin || auth.session.id !== linkSessionId || now - auth.session.created_at > RECENT_FACTOR_MS) {
      throw new Error("recent_signin_required");
    }
    // Both unique constraints are enforced in D1. A conflict can only be
    // idempotent when the same verified identity already belongs to this user.
    const result = await db.prepare(
      `INSERT INTO account_identities (provider, subject, user_id)
       SELECT ?, ?, u.id FROM users u WHERE u.id = ? AND u.is_admin = 0
         AND ${RECENT_FACTOR_SESSION_SQL}
       ON CONFLICT DO NOTHING`
    ).bind(provider, subject, auth.user.id, auth.session.id, now - RECENT_FACTOR_MS, now).run();
    if (!result.meta.changes && !await recentLinkSession(env, request)) throw new Error("recent_signin_required");
    const owner = await findIdentity();
    if (owner?.id !== auth.user.id) throw new Error("linked_conflict");
    return buildSessionCookie(signSessionToken(auth.session.id, env.SESSION_HMAC_KEY), {
      maxAgeMs: auth.session.expires_at - now, crossSite: isCrossSiteRequest(request),
    });
  }
  let user = await findIdentity();
  if (!user) {
    const id = newId();
    try {
      await db.batch([
        db.prepare("INSERT INTO users (id, created_at, last_login_at) VALUES (?, ?, ?)").bind(id, now, now),
        db.prepare("INSERT INTO account_identities (provider, subject, user_id) VALUES (?, ?, ?)").bind(provider, subject, id),
        db.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, 'free', 'active', ?, ?)").bind(id, now, now),
      ]);
      user = { id, suspended_at: null };
    } catch (error) {
      // A concurrent first login can already have committed this identity.
      // D1 rolls back our entire batch on its uniqueness conflict.
      user = await findIdentity();
      if (!user) throw error;
    }
  }
  if (user.is_admin || user.suspended_at != null) throw new Error("account_unavailable");
  await db.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").bind(now, user.id).run();
  const session = await createSession(env, { userId: user.id, walletAddress: null, request });
  return buildSessionCookie(signSessionToken(session.id, env.SESSION_HMAC_KEY), { crossSite: isCrossSiteRequest(request) });
}

// Removing a sign-in method (#255). Email and Google only: wallets are removed
// with DELETE /api/wallets/{address} (worker/handlers/wallets.js), which has
// the same recent-session and last-method rules.
//
// - The session must be recent (RECENT_FACTOR_MS), checked in the same
//   statement as the delete: 403 recent_signin_required.
// - The last way into the account is never removed: another identity, a
//   linked wallet or the primary wallet must remain: 409 last_signin_method
//   (the code wallet unlink already answers).
// - Sessions do not record which method created them. A walletless session
//   may have come from the removed method, so every other walletless session
//   of the account ends with it; the current session and wallet sessions stay.
// All of it commits in one D1 batch, or not at all.
export const UNLINKABLE_PROVIDERS = ["email", "google"];

export async function handleIdentityUnlink(request, env, provider) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  if (!UNLINKABLE_PROVIDERS.includes(provider)) return noStore({ success: false, error: "invalid_provider" }, 400);
  if (Date.now() - auth.session.created_at > RECENT_FACTOR_MS) return noStore({ success: false, error: "recent_signin_required" }, 403);

  const db = env.HEALTH_DB;
  const now = Date.now();
  const user = auth.user.id;
  const proof = [auth.session.id, now - RECENT_FACTOR_MS, now];
  const eligible = `EXISTS (SELECT 1 FROM account_identities WHERE user_id = ? AND provider = ?)
    AND ${RECENT_FACTOR_SESSION_SQL}
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND (
      u.primary_wallet IS NOT NULL
      OR EXISTS (SELECT 1 FROM wallet_connections w WHERE w.user_id = u.id)
      OR EXISTS (SELECT 1 FROM account_identities o WHERE o.user_id = u.id AND o.provider <> ?)
    ))`;
  const args = [user, provider, ...proof, user, provider];
  // The session delete runs first and reads the same condition; it never
  // touches the current session, so it cannot change the condition itself.
  const [ended, removed] = await db.batch([
    db.prepare(`DELETE FROM sessions WHERE user_id = ? AND wallet_address IS NULL AND id <> ? AND ${eligible}`)
      .bind(user, auth.session.id, ...args),
    db.prepare(`DELETE FROM account_identities WHERE user_id = ? AND provider = ? AND ${eligible}`)
      .bind(user, provider, ...args),
  ]);
  if (!removed.meta.changes) {
    const row = await db.prepare(`SELECT ${RECENT_FACTOR_SESSION_SQL} AS recent,
      EXISTS (SELECT 1 FROM account_identities WHERE user_id = ? AND provider = ?) AS linked`)
      .bind(...proof, user, provider).first();
    if (!row.recent) return noStore({ success: false, error: "recent_signin_required" }, 403);
    if (!row.linked) return noStore({ success: false, error: "identity_not_linked" }, 404);
    return noStore({ success: false, error: "last_signin_method" }, 409);
  }
  return noStore({ success: true, removed: provider, sessions_ended: ended.meta.changes });
}

// Sign out everywhere (#255): every session of the account ends, this one
// included, and the cookie is cleared. No recent sign-in is required: it only
// takes access away. Wallet-signed administrator sessions end the same way.
export async function handleSignOutAll(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;
  const r = await env.HEALTH_DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(auth.user.id).run();
  return noStore({ success: true, sessions_ended: (r.meta && r.meta.changes) || 0 }, 200, {
    "set-cookie": buildLogoutCookie({ crossSite: isCrossSiteRequest(request) }),
  });
}

function noStore(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}
