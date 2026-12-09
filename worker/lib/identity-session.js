// Factor mutations must re-check their authorizing proof in the same
// statement as the write. A session row can be revoked, reach expiry, or
// lose ownership of its signing wallet between a request's reads and write.
export const RECENT_FACTOR_MS = 10 * 60 * 1000;
export const RECENT_FACTOR_SESSION_SQL = `EXISTS (
  SELECT 1 FROM sessions AS factor JOIN users AS owner ON owner.id = factor.user_id
  WHERE factor.id = ? AND factor.created_at >= ? AND factor.expires_at > ?
    AND owner.suspended_at IS NULL AND (
      (factor.wallet_address IS NULL AND owner.is_admin = 0)
      OR owner.primary_wallet = factor.wallet_address COLLATE NOCASE
      OR EXISTS (SELECT 1 FROM wallet_connections AS binding WHERE binding.user_id = owner.id
        AND binding.wallet_address = factor.wallet_address COLLATE NOCASE)
    )
)`;
