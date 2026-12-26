/* DeFiScoring – Multi-wallet linking
 *
 *   GET    /api/wallets               → list every wallet linked to the session user
 *   POST   /api/wallets/link          → prove ownership of a NEW wallet via SIWE,
 *                                        then attach it to the current user
 *   DELETE /api/wallets/{address}     → unlink a non-primary wallet
 *
 * Linking another wallet requires a fresh SIWE signature from THAT wallet
 * (not the primary), so the user must connect each wallet in turn from the
 * frontend wallet picker.
 */

import { requireSession, verifySiwe, siweDomainsFor } from "../lib/auth.js";
import { RECENT_FACTOR_MS, RECENT_FACTOR_SESSION_SQL } from "../lib/identity-session.js";
import { requireTier, tierLimit } from "../lib/tiers.js";
import { syncPlanMembership } from "../lib/plan-membership-sync.js";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json" },
  });
}

function allowedDomains(env) {
  const list = String(env.ALLOWED_ORIGINS || "")
    .split(/[\s,]+/).filter(Boolean)
    .map((o) => { try { return new URL(o).host; } catch { return null; } })
    .filter(Boolean);
  return [...new Set([...list, "defiscoring.com"])];
}

export async function handleWalletsList(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  // tags is a CSV column added in migrations/0008_address_book.sql; we LEFT
  // it out of the older schema, so SELECT it defensively and let SQLite
  // raise if the migration hasn't run (caller will see a 500 — preferable
  // to silently dropping the field).
  const { results } = await env.HEALTH_DB.prepare(
    `SELECT wallet_address, label, tags, is_primary, connected_at, last_seen_at
     FROM wallet_connections WHERE user_id = ? ORDER BY is_primary DESC, connected_at ASC`
  ).bind(auth.user.id).all();

  const wallets = (results || []).map((w) => ({
    ...w,
    tags: w.tags
      ? w.tags.split(",").map((s) => s.trim()).filter(Boolean)
      : [],
  }));
  return json({ success: true, wallets });
}

/**
 * PATCH /api/wallets/{address} — rename or re-tag a linked wallet.
 *   body: { label?: string|null, tags?: string[]|null }
 * The user must own the wallet; primary or non-primary doesn't matter.
 */
export async function handleWalletUpdate(request, env, walletAddress) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  const target = (walletAddress || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(target)) return json({ success: false, error: "invalid_address" }, 400);

  let body; try { body = await request.json(); } catch { return json({ success: false, error: "invalid_json" }, 400); }

  const updates = [];
  const binds = [];
  if ("label" in body) {
    const label = body.label == null ? null : String(body.label).trim().slice(0, 80);
    updates.push("label = ?"); binds.push(label || null);
  }
  if ("tags" in body) {
    let tagsCsv = null;
    if (Array.isArray(body.tags)) {
      const cleaned = body.tags
        .map((t) => String(t || "").toLowerCase().trim().replace(/[^a-z0-9_-]+/g, "-"))
        .filter(Boolean)
        .slice(0, 8);
      tagsCsv = cleaned.length ? cleaned.join(",") : null;
    }
    updates.push("tags = ?"); binds.push(tagsCsv);
  }
  if (!updates.length) return json({ success: false, error: "nothing_to_update" }, 400);

  binds.push(auth.user.id, target);
  const res = await env.HEALTH_DB.prepare(
    `UPDATE wallet_connections SET ${updates.join(", ")} WHERE user_id = ? AND wallet_address = ?`
  ).bind(...binds).run();

  if (!res?.meta?.changes) return json({ success: false, error: "wallet_not_found" }, 404);
  return json({ success: true });
}

function recentSignInRequired() {
  return json({ success: false, error: "recent_signin_required" }, 403);
}

export async function handleWalletLink(request, env) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  if (auth.session.created_at < Date.now() - RECENT_FACTOR_MS) return recentSignInRequired();

  // Tier gate: wallets-linked cap
  const sub = await requireTier(auth.user.id, "free", env); // any tier OK; we just need the tier
  if (sub instanceof Response) return sub;

  let body;
  try { body = await request.json(); }
  catch { return json({ success: false, error: "invalid_json" }, 400); }

  const { message, signature, label } = body || {};
  // The message must name the host the page was on (#80, siweDomainsFor).
  const expectedDomains = siweDomainsFor(request, allowedDomains(env));
  if (!expectedDomains) return json({ success: false, error: "domain_mismatch" }, 401);
  const result = await verifySiwe(env, {
    message, signature,
    expectedDomains, linkSessionId: auth.session.id,
  });
  if (!result.ok) return json({ success: false, error: result.error }, result.error === "nonce_lookup_failed" ? 503 : 401);

  const newWallet = result.address.toLowerCase();

  const db = env.HEALTH_DB;
  const cap = tierLimit(sub.tier, "wallets.linked");
  const now = Date.now();
  const sessionProof = [auth.session.id, now - RECENT_FACTOR_MS, now];
  // One write tests the session, legacy primary ownership and capacity.
  // Its unique index resolves simultaneous first claims across accounts.
  const ins = await db.prepare(
    `INSERT INTO wallet_connections
       (user_id, wallet_address, label, signature, message_hash, is_primary, connected_at, last_seen_at)
     SELECT ?, ?, ?, ?, ?, 0, ?, ?
     WHERE ${RECENT_FACTOR_SESSION_SQL}
       AND NOT EXISTS (SELECT 1 FROM users WHERE primary_wallet = ? COLLATE NOCASE AND id <> ?)
       AND (SELECT COUNT(*) FROM wallet_connections WHERE user_id = ?) < ?
     ON CONFLICT DO NOTHING`
  ).bind(auth.user.id, newWallet, label || null, signature, result.messageHash, now, now,
    ...sessionProof, newWallet, auth.user.id, auth.user.id, cap).run();

  if (!ins.meta.changes) {
    const state = await db.prepare(
      `SELECT ${RECENT_FACTOR_SESSION_SQL} AS recent,
        COALESCE((SELECT id FROM users WHERE primary_wallet = ? COLLATE NOCASE),
                 (SELECT user_id FROM wallet_connections WHERE wallet_address = ? COLLATE NOCASE)) AS owner,
        (SELECT COUNT(*) FROM wallet_connections WHERE user_id = ?) AS count`
    ).bind(...sessionProof, newWallet, newWallet, auth.user.id).first();
    if (!state.recent) return recentSignInRequired();
    if (state.owner === auth.user.id) {
      await db.prepare(`UPDATE wallet_connections SET last_seen_at = ?
        WHERE user_id = ? AND wallet_address = ? COLLATE NOCASE AND ${RECENT_FACTOR_SESSION_SQL}`)
        .bind(now, auth.user.id, newWallet, ...sessionProof).run();
      return json({ success: true, already_linked: true, wallet: { wallet_address: newWallet } });
    }
    if (state.owner) return json({ success: false, error: "wallet_owned_by_another_user" }, 409);
    return json({ success: false, error: "wallet_limit_reached",
      current: state.count, limit: cap, current_tier: sub.tier, upgrade_url: "/pricing/" }, 402);
  }

  // A wallet put back on the account may be in portfolios that paused it when it left.
  await syncPlanMembership(env, auth.user.id);
  return json({ success: true, wallet: { wallet_address: newWallet, label: label || null } });
}

export async function handleWalletUnlink(request, env, walletAddress) {
  const auth = await requireSession(request, env);
  if (auth instanceof Response) return auth;

  if (auth.session.created_at < Date.now() - RECENT_FACTOR_MS) return recentSignInRequired();
  const target = (walletAddress || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(target)) return json({ success: false, error: "invalid_address" }, 400);
  if (target === auth.user.primary_wallet?.toLowerCase()) {
    return json({ success: false, error: "cannot_unlink_primary_wallet" }, 400);
  }

  const now = Date.now();
  const user = auth.user.id;
  const proof = [auth.session.id, now - RECENT_FACTOR_MS, now];
  const eligible = `user_id = ? AND wallet_address = ? COLLATE NOCASE AND is_primary = 0
    AND ${RECENT_FACTOR_SESSION_SQL}
    AND EXISTS (SELECT 1 FROM users u WHERE u.id = ? AND (
      u.primary_wallet IS NOT NULL OR
      (u.is_admin = 0 AND EXISTS (SELECT 1 FROM account_identities WHERE user_id = u.id)) OR
      EXISTS (SELECT 1 FROM wallet_connections w WHERE w.user_id = u.id AND w.wallet_address <> ? COLLATE NOCASE)
    ))`;
  const args = [user, target, ...proof, user, target];
  // All changes commit together. The delete trigger revokes the removed
  // wallet's sessions; unrelated sign-in methods retain their sessions.
  const db = env.HEALTH_DB;
  const [rules, removed] = await db.batch([
    db.prepare(`UPDATE alert_rules SET is_active = 0, updated_at = ?
      WHERE user_id = ? AND wallet_address = ? COLLATE NOCASE AND is_active = 1
        AND EXISTS (SELECT 1 FROM wallet_connections WHERE ${eligible})`)
      .bind(now, user, target, ...args),
    db.prepare(`DELETE FROM wallet_connections WHERE ${eligible}`).bind(...args),
  ]);
  if (!removed.meta.changes) {
    const row = await db.prepare(`SELECT ${RECENT_FACTOR_SESSION_SQL} AS recent,
      EXISTS (SELECT 1 FROM wallet_connections WHERE user_id = ? AND wallet_address = ? COLLATE NOCASE) AS linked`)
      .bind(...proof, user, target).first();
    if (!row.recent) return recentSignInRequired();
    if (row.linked) return json({ success: false, error: "last_signin_method" }, 409);
  }
  await syncPlanMembership(env, user);
  return json({ success: true, removed: removed.meta.changes, deactivated_alert_rules: rules.meta.changes });
}
