// Gives synthetic accounts a paid plan in a test database: issuing and reading a signed copy need one (#780, #781).
export function paidPlan(db, ...ids) {
  for (const id of ids) {
    db.db.prepare("INSERT OR IGNORE INTO users (id, created_at, last_login_at) VALUES (?, 0, 0)").run(id);
    db.db.prepare("INSERT OR IGNORE INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, 'pro', 'active', 0, 0)").run(id);
  }
}
