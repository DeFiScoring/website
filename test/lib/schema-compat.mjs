// Shared by worker-schema-compat.mjs (previous schema commits) and
// production-schema-routes.mjs (the recorded production schema): linked rows
// that fit any schema since 0013, the routes read, and one request (#82).
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "../d1.mjs";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const MIGRATION = /^\d{4}_.+\.sql$/;
export const currentMigrations = () => readdirSync(path.join(root, "migrations")).filter((f) => MIGRATION.test(f)).sort();
export const ORIGIN = "https://defiscoring.com";
export const KEY = "compat-hmac-key";
export const NOW = 1_765_000_000_000;
export const W_A = "0x" + "a".repeat(40);
export const W_ADMIN = "0x" + "d".repeat(40);

// Routes whose answer differs until a later migration is applied, with the
// first migration they need and why. They still answer 200 on the older
// schema and say what they could not read.
export const NEEDS_MIGRATION = {
  "/api/account/export": "0040: sections kept in tables from 0040-0064 are listed as unavailable, never as empty",
};

// Routes a signed-in user and an admin read (GET only: nothing here writes).
// Each answers 200 with a seeded value in its body (the last field), so a
// route that refuses both schemas alike cannot pass as "compatible".
export const ROUTES = [
  ["user", "/api/auth/me", "a@example.test"],
  ["user", "/api/auth/identities", '"email":true'],
  ["user", "/api/wallets", W_A],
  ["user", "/api/watched-wallets", "cold"],
  ["user", "/api/alerts/rules", "ar-a"],
  ["user", "/api/alerts/channels", "ac-a"],
  ["user", "/api/alerts/deliveries", "ad-a"],
  ["user", "/api/keys", "dsk_ab12"],
  ["user", "/api/quota", "pro"],
  ["user", "/api/account/export", "a@example.test"],
  ["anon", `/api/health-score/${W_A}/history`, "702"],
  ["anon", `/api/watchlist/${W_A}`, "aave-v3"],
  ["admin", "/api/admin/users", "user-a"],
  ["admin", "/api/admin/subscriptions", "user-a"],
  ["admin", "/api/admin/alerts/deliveries", "ad-a"],
  ["admin", "/api/admin/audit", "al-1"],
];

export function seed(db, have) {
  const run = (sql, ...a) => db.db.prepare(sql).run(...a);
  run("INSERT INTO users (id, primary_wallet, email, created_at, last_login_at) VALUES ('user-a', ?, 'a@example.test', ?, ?)", W_A, NOW, NOW);
  run("INSERT INTO users (id, primary_wallet, email, is_admin, created_at, last_login_at) VALUES ('user-admin', ?, 'admin@example.test', 1, ?, ?)", W_ADMIN, NOW, NOW);
  if (have.has("account_identities")) run("INSERT INTO account_identities (provider, subject, user_id) VALUES ('email', 'a@example.test', 'user-a')");
  run("INSERT INTO wallet_connections (user_id, wallet_address, label, signature, message_hash, is_primary, connected_at, last_seen_at) VALUES ('user-a', ?, 'main', 'sig', 'mh', 1, ?, ?)", W_A, NOW, NOW);
  run("INSERT INTO subscriptions (user_id, tier, status, current_period_end, created_at, updated_at) VALUES ('user-a', 'pro', 'active', ?, ?, ?)", NOW + 1e9, NOW, NOW);
  run("INSERT INTO tier_quotas (user_id, quota_key, used, window_start, window_end) VALUES ('user-a', 'ai.explain.day', 2, ?, ?)", NOW, NOW + 1e6);
  run("INSERT INTO watched_wallets (id, user_id, wallet, label, created_at) VALUES ('ww-a', 'user-a', ?, 'cold', ?)", "0x" + "c".repeat(40), NOW);
  run("INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, created_at, updated_at) VALUES ('ar-a', 'user-a', ?, 'health_factor', '{\"threshold\":1.2}', '[\"email\"]', ?, ?)", W_A, NOW, NOW);
  run("INSERT INTO alert_channels (id, user_id, kind, destination, label, is_verified, created_at) VALUES ('ac-a', 'user-a', 'email', 'alerts@example.test', 'inbox', 1, ?)", NOW);
  run("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES ('ad-a', 'ar-a', 'ac-a', 'user-a', ?, 'sent', '{\"hf\":1.1}')", NOW);
  run("INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at, last_used_at) VALUES ('ak-a', 'user-a', 'prod', 'dsk_ab12', 'hash-a', ?, ?)", NOW, NOW);
  run("INSERT INTO api_key_usage (key_id, day, requests) VALUES ('ak-a', '2026-12-01', 7)");
  run("INSERT INTO watchlists (wallet, item, kind, added_at) VALUES (?, 'aave-v3', 'protocol', ?)", W_A, NOW);
  for (let i = 0; i < 3; i++) run("INSERT INTO health_scores (wallet, score, loan_reliability, liquidity_provision, governance, account_age, raw_h_s, source_json, computed_at) VALUES (?, ?, 71.5, 40.25, 12.125, 88, 55.5, '{}', ?)", W_A, 700 + i, NOW - i * 86_400_000);
  run("INSERT INTO admin_notes (id, user_id, author_id, body, created_at, updated_at) VALUES ('an-a', 'user-a', 'user-admin', 'note', ?, ?)", NOW, NOW);
  run("INSERT INTO admin_audit_log (id, actor_id, actor_wallet, action, target_type, target_id, created_at) VALUES ('al-1', 'user-admin', ?, 'user.suspend', 'user', 'user-a', ?)", W_ADMIN, NOW);
  for (const [id, uid, w] of [["sess-a", "user-a", W_A], ["sess-admin", "user-admin", W_ADMIN]]) {
    run("INSERT INTO sessions (id, user_id, wallet_address, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)", id, uid, w, NOW, 4_000_000_000_000, NOW);
  }
}

export const tables = (db) => new Set(db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));

// A populated database at the old schema; with `upgrade`, the later files of
// this tree applied on top of the seeded rows (what migrate:remote does).
export function database(oldDir, upgrade) {
  const db = new D1(oldDir);
  seed(db, tables(db));
  if (upgrade) for (const f of upgrade) db.db.exec(readFileSync(path.join(root, "migrations", f), "utf8"));
  return db;
}

export async function call(worker, signToken, db, who, route) {
  const env = { HEALTH_DB: db, DEFI_CACHE: new KV(), ALLOWED_ORIGINS: ORIGIN, SESSION_HMAC_KEY: KEY };
  const headers = { origin: ORIGIN };
  if (who !== "anon") headers.cookie = "ds_session=" + signToken(who === "admin" ? "sess-admin" : "sess-a", KEY);
  const realNow = Date.now;
  Date.now = () => NOW + 60_000;
  try {
    const r = await worker.fetch(new Request(ORIGIN + route, { headers }), env, { waitUntil() {}, passThroughOnException() {} });
    const text = await r.text();
    return { status: r.status, body: text };
  } catch (e) {
    return { status: "threw", body: e.message };
  } finally {
    Date.now = realNow;
  }
}
