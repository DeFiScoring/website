// Account erasure (#255). The explicit delete list for POST /api/account/delete.
//
// The outcome does not depend on whether foreign-key enforcement is on.
// Production D1 enforces foreign keys, so ON DELETE CASCADE would remove most
// child rows there; the list is complete so nothing relies on it.
//
// Rules:
// - Children before parents, so the order is valid with foreign keys on.
// - Each statement is independent: a failure on one table is reported in
//   `errors` and the rest still run. The users row is last, so a partial
//   failure leaves an account the caller can sign back into and retry.
// - Every table with a user_id column, and every foreign-key child of one,
//   is in USER_SCOPED or in RETAINED with a reason; test/account-matrix.mjs
//   fails when a new table is in neither.
//
// The handler keeps authentication, the response shape and the cookie; it
// calls accountWallets(), eraseAccountRiskData() and eraseAccount().

const inUserRules = "rule_id IN (SELECT id FROM alert_rules WHERE user_id = ?)";
const inUserPortfolios = "portfolio_id IN (SELECT id FROM portfolios WHERE user_id = ?)";

const ACCOUNT_RISK_DELETES = [
  ["asset_watchlist_items", "DELETE FROM asset_watchlist_items WHERE list_id IN (SELECT id FROM asset_watchlists WHERE user_id = ?)"],
  ["asset_watchlists", "DELETE FROM asset_watchlists WHERE user_id = ?"],
  ["asset_watchlist_visits", "DELETE FROM asset_watchlist_visits WHERE user_id = ?"],
  ["subject_alert_rules", "DELETE FROM subject_alert_rules WHERE user_id = ?"],
  ["alert_preferences", "DELETE FROM alert_preferences WHERE user_id = ?"],
];

const inUserSubjectRules = "rule_id IN (SELECT id FROM subject_alert_rules WHERE user_id = ?)";
// Migration 0071. Before ACCOUNT_RISK_DELETES, which removes the rules these name.
const SUBJECT_ALERT_DELETES = [
  ["subject_alert_deliveries", "DELETE FROM subject_alert_deliveries WHERE user_id = ?"],
  ["subject_alert_events", `DELETE FROM subject_alert_events WHERE ${inUserSubjectRules}`],
  ["subject_alert_observations", `DELETE FROM subject_alert_observations WHERE ${inUserSubjectRules}`],
  ["subject_alert_state", `DELETE FROM subject_alert_state WHERE ${inUserSubjectRules}`],
];

// Migration 0075, on its own: 0071 may be applied without it.
const ALERT_ACK_DELETES = [["subject_alert_acks", "DELETE FROM subject_alert_acks WHERE user_id = ?"]];
const SAVED_VIEW_DELETES = [["saved_views", "DELETE FROM saved_views WHERE user_id = ?"]];

const RISK_RUN_DELETES = [
  ["scenario_runs", "DELETE FROM scenario_runs WHERE user_id = ?"],
  ["portfolio_exposures", `DELETE FROM portfolio_exposures WHERE run_id IN (SELECT id FROM portfolio_lookthrough_runs WHERE ${inUserPortfolios})`],
  ["portfolio_lookthrough_runs", `DELETE FROM portfolio_lookthrough_runs WHERE ${inUserPortfolios}`],
];

/**
 * Delete migration 0060, 0064, 0066, 0071 and 0075 data atomically before the route revokes the
 * session. Each migration is checked on its own, so an installation that has
 * some and still awaits the others can delete accounts.
 */
export async function eraseAccountRiskData(db, userId) {
  const present = [];
  for (const group of [ALERT_ACK_DELETES, SUBJECT_ALERT_DELETES, ACCOUNT_RISK_DELETES, SAVED_VIEW_DELETES, RISK_RUN_DELETES]) {
    const schema = await db.prepare(
      `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN (${group.map(() => "?").join(", ")})`,
    ).bind(...group.map(([table]) => table)).first();
    if (schema?.n === 0) continue;
    if (schema?.n !== group.length) throw new Error("Incomplete account risk schema");
    present.push(...group);
  }
  if (!present.length) return {};
  const results = await db.batch(present.map(([, sql]) => db.prepare(sql).bind(userId)));
  return Object.fromEntries(present.map(([table], i) => [table, results[i].meta.changes]));
}

/** Leave the account and session in place so the caller can retry. */
export function accountRiskDeleteFailure() {
  return {
    success: false,
    deleted: {},
    wallets_erased: [],
    notes: [],
    errors: { account_risk: "delete_query_failed" },
  };
}

// [label (table), statement]. Every statement binds the user id once.
export const USER_SCOPED = [
  ["alert_deliveries", "DELETE FROM alert_deliveries WHERE user_id = ?"],
  ["alert_events", `DELETE FROM alert_events WHERE ${inUserRules}`],
  ["alert_observations", `DELETE FROM alert_observations WHERE ${inUserRules}`],
  ["alert_rule_state", `DELETE FROM alert_rule_state WHERE ${inUserRules}`],
  ["alert_rules", "DELETE FROM alert_rules WHERE user_id = ?"],
  ["alert_channels", "DELETE FROM alert_channels WHERE user_id = ?"],
  ["tier_quotas", "DELETE FROM tier_quotas WHERE user_id = ?"],
  ["watched_wallets", "DELETE FROM watched_wallets WHERE user_id = ?"],
  ["api_key_usage", "DELETE FROM api_key_usage WHERE key_id IN (SELECT id FROM api_keys WHERE user_id = ?)"],
  ["api_keys", "DELETE FROM api_keys WHERE user_id = ?"],
  ["wallet_proofs", "DELETE FROM wallet_proofs WHERE user_id = ?"],
  ["wallet_proof_challenges", "DELETE FROM wallet_proof_challenges WHERE user_id = ?"],
  ["portfolio_membership_events", `DELETE FROM portfolio_membership_events WHERE ${inUserPortfolios}`],
  ["portfolio_membership_removals", "DELETE FROM portfolio_membership_removals WHERE user_id = ?"],
  ["shared_observation_projections", "DELETE FROM shared_observation_projections WHERE user_id = ?"],
  ["shared_observation_subscriptions", "DELETE FROM shared_observation_subscriptions WHERE user_id = ?"],
  ...RISK_RUN_DELETES,
  ["portfolio_positions", `DELETE FROM portfolio_positions WHERE ${inUserPortfolios}`],
  ["portfolio_import_runs", `DELETE FROM portfolio_import_runs WHERE ${inUserPortfolios}`],
  ["portfolio_sources", `DELETE FROM portfolio_sources WHERE ${inUserPortfolios}`],
  ["portfolios", "DELETE FROM portfolios WHERE user_id = ?"],
  ["admin_notes", "DELETE FROM admin_notes WHERE user_id = ?"],
  ["subscriptions", "DELETE FROM subscriptions WHERE user_id = ?"],
  ["account_identities", "DELETE FROM account_identities WHERE user_id = ?"],
  ["sessions", "DELETE FROM sessions WHERE user_id = ?"],
  ["wallet_connections", "DELETE FROM wallet_connections WHERE user_id = ?"],
  ...ALERT_ACK_DELETES,
  ...SUBJECT_ALERT_DELETES,
  ...ACCOUNT_RISK_DELETES,
  ...SAVED_VIEW_DELETES,
];

// Tables that predate the user model and key on the address itself; erased
// per wallet the account has proved it owns.
export const WALLET_SCOPED = [
  ["health_scores", "DELETE FROM health_scores WHERE wallet = ?"],
  ["watchlists", "DELETE FROM watchlists WHERE wallet = ?"],
  ["community_votes", "DELETE FROM community_votes WHERE wallet = ?"],
];

// Tables that reference a user but are deliberately not erased here.
export const RETAINED = {
  users: "deleted last, by eraseAccount itself",
};

/** Every wallet the account has proved it owns: linked wallets and the primary. Throws when they cannot be read. */
export async function accountWallets(db, user) {
  const { results } = await db
    .prepare("SELECT wallet_address FROM wallet_connections WHERE user_id = ?")
    .bind(user.id).all();
  const wallets = (results || []).map((r) => r.wallet_address).filter(Boolean);
  if (user.primary_wallet && !wallets.includes(user.primary_wallet)) wallets.push(user.primary_wallet);
  return wallets;
}

const hex = (buf) => Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");

/** intel_events key: HMAC-SHA256(sha256hex(wallet), INTEL_SALT), as the export derives it. */
export async function hashedWallet(wallet, salt) {
  const inner = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(wallet)));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(salt), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(inner)));
}

/**
 * Erase one account. Returns { deleted, errors, skipped }: rows removed per
 * table, tables whose statement failed, and notes for steps not applicable.
 */
export async function eraseAccount(db, { userId, wallets = [], intelSalt = null }) {
  const deleted = {};
  const errors = {};
  const skipped = [];
  // A table whose migration has not been applied holds nothing to erase. If
  // the schema cannot be read every statement runs and reports for itself.
  const tables = await db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
    .then((r) => new Set(r.results.map((t) => t.name))).catch(() => null);
  const run = async (label, sql, binds) => {
    if (tables && !tables.has(label)) return;
    try {
      const r = await db.prepare(sql).bind(...binds).run();
      deleted[label] = (deleted[label] || 0) + ((r && r.meta && r.meta.changes) || 0);
    } catch {
      errors[label] = "delete_query_failed";
    }
  };

  for (const [label, sql] of USER_SCOPED) await run(label, sql, [userId]);
  for (const w of wallets) for (const [label, sql] of WALLET_SCOPED) await run(label, sql, [w]);

  if (intelSalt) {
    for (const w of wallets) {
      let hashed;
      try { hashed = await hashedWallet(w, intelSalt); } catch { errors.intel_events = "delete_query_failed"; continue; }
      await run("intel_events", "DELETE FROM intel_events WHERE hashed_wallet = ?", [hashed]);
    }
  } else {
    // No salt means no intel_events were written under a resolvable key, so
    // there is nothing to erase. A deployment note, not a failed erasure.
    skipped.push("intel_events: INTEL_SALT unset, no hashed rows to resolve");
  }

  await run("users", "DELETE FROM users WHERE id = ?", [userId]);
  return { deleted, errors, skipped };
}
