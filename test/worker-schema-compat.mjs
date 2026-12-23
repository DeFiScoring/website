// Old and new Worker code against two schema states (#82, items 10 and 11 of
// the data and migration track).
//
// The contract (docs/release-publisher.md §6 "D1 compatibility"): a rollback
// changes the Worker, not D1, so migrations are expand-only and the previous
// Worker must keep serving on the upgraded schema. The deploy gate (§7,
// scripts/release-schema-gate.mjs) makes "migrate first, then deploy" the
// normal order, so the new Worker on the pre-upgrade schema happens only in
// the window the gate does not cover (report-only, or a rollback of D1 that
// is never done here); there each route must answer as it does on the
// upgraded schema, or be listed in NEEDS_MIGRATION with the migration it
// needs and a non-5xx answer.
//
// For each step OLD → this tree:
//   old Worker = worker/ at OLD (git archive into a temp dir; the real code,
//                not paraphrased SQL)
//   old schema = migrations/ at OLD, populated with linked rows
//   new schema = the same populated database after this tree's later files
// Checks, per route a signed-in user or an admin reads:
//   10  old Worker on new schema answers exactly as old Worker on old schema
//   11  new Worker on old schema answers as new Worker on new schema, except
//       for listed routes, which must still answer below 500
//
//   node test/worker-schema-compat.mjs [--old <rev>]...
// Default steps: the commit before the newest migration file was added (the
// immediately previous schema), and the commit before 0040/0041 (the last
// step that added tables a route reads). Needs git history. No network.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { D1, KV } from "./d1.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", maxBuffer: 256 << 20 });
const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail).slice(0, 1500)));
}
globalThis.fetch = async () => { throw new Error("network disabled in test"); };

const MIGRATION = /^\d{4}_.+\.sql$/;
const ORIGIN = "https://defiscoring.com";
const KEY = "compat-hmac-key";
const NOW = 1_765_000_000_000;
const W_A = "0x" + "a".repeat(40);
const W_ADMIN = "0x" + "d".repeat(40);

// Routes that need a migration newer than an old schema, with the reason.
// The new Worker may answer them differently on that schema, never with 5xx.
// Empty today: every route below answers the same on both schemas.
export const NEEDS_MIGRATION = {};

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

const migrationsAt = (rev) => git("ls-tree", "--name-only", `${rev}:migrations`).split("\n").filter((f) => MIGRATION.test(f)).sort();

// The previous schema states: the parent of the commit that added the newest
// migration file, and the parent of the commit that added 0040/0041.
function defaultSteps() {
  const newest = readdirSync(path.join(root, "migrations")).filter((f) => MIGRATION.test(f)).sort().pop();
  const added = (f) => git("log", "-1", "--format=%H", "--diff-filter=A", "--", `migrations/${f}`).trim();
  const portfolios = readdirSync(path.join(root, "migrations")).find((f) => f.startsWith("0041_"));
  return [...new Set([`${added(newest)}^`, `${added(portfolios)}^`])];
}

function seed(db, have) {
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

const tables = (db) => new Set(db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));

// A populated database at the old schema; with `upgrade`, the later files of
// this tree applied on top of the seeded rows (what migrate:remote does).
function database(oldDir, upgrade) {
  const db = new D1(oldDir);
  seed(db, tables(db));
  if (upgrade) for (const f of upgrade) db.db.exec(readFileSync(path.join(root, "migrations", f), "utf8"));
  return db;
}

async function call(worker, signToken, db, who, route) {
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

const steps = process.argv.includes("--old")
  ? process.argv.flatMap((a, i) => (process.argv[i - 1] === "--old" ? [a] : []))
  : defaultSteps();
const current = readdirSync(path.join(root, "migrations")).filter((f) => MIGRATION.test(f)).sort();
const newWorker = (await import("../worker/index.js")).default;
const { signSessionToken: newSign } = await import("../worker/lib/auth.js");
const tmp = mkdtempSync(path.join(tmpdir(), "worker-compat-"));
try {
  for (const rev of steps) {
    const sha = git("rev-parse", "--short=12", rev).trim();
    const dir = path.join(tmp, sha);
    mkdirSync(dir, { recursive: true });
    execFileSync("sh", ["-c", `git archive ${sha} worker assets/js docs/data-contracts package.json migrations | tar -x -C "${dir}"`], { cwd: root });
    symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"));
    const oldFiles = migrationsAt(sha);
    const later = current.filter((f) => !oldFiles.includes(f));
    const removed = oldFiles.filter((f) => !current.includes(f));
    console.log(`\nstep ${sha}: old schema ${oldFiles.length} files (to ${oldFiles.at(-1)}), upgrade applies ${later.join(", ") || "nothing"}`);
    check(`${sha}: every migration of the old schema is still in this tree (expand-only history)`, !removed.length, removed);
    const oldWorker = (await import(pathToFileURL(path.join(dir, "worker/index.js")).href)).default;
    const { signSessionToken: oldSign } = await import(pathToFileURL(path.join(dir, "worker/lib/auth.js")).href);
    const oldMig = path.join(dir, "migrations");
    // Negative control: a contract-breaking upgrade (a column the old Worker
    // reads renamed, as a rebuild could do by mistake) must be caught.
    {
      const bad = database(oldMig, later);
      bad.db.exec("ALTER TABLE watched_wallets RENAME COLUMN label TO nickname");
      const oo = await call(oldWorker, oldSign, database(oldMig), "user", "/api/watched-wallets");
      const ob = await call(oldWorker, oldSign, bad, "user", "/api/watched-wallets");
      check(`${sha} control: an upgrade that renames a column the old Worker reads changes its answer (the comparison can fail)`,
        oo.status === 200 && (ob.status !== oo.status || ob.body !== oo.body), { before: oo, after: ob });
    }
    for (const [who, route, seen] of ROUTES) {
      const oo = await call(oldWorker, oldSign, database(oldMig), who, route);
      const on = await call(oldWorker, oldSign, database(oldMig, later), who, route);
      check(`${sha} item 10: old Worker on the upgraded schema answers ${who} ${route} as on its own schema (${oo.status})`,
        oo.status === 200 && oo.body.includes(seen) && oo.status === on.status && oo.body === on.body, { before: oo, after: on });
      const nn = await call(newWorker, newSign, database(oldMig, later), who, route);
      const no = await call(newWorker, newSign, database(oldMig), who, route);
      const same = nn.status === no.status && nn.body === no.body;
      const listed = NEEDS_MIGRATION[route] && later.some((f) => NEEDS_MIGRATION[route].startsWith(f));
      check(`${sha} item 11: new Worker on the pre-upgrade schema answers ${who} ${route} ${same ? `as on the upgraded schema (${nn.status})` : `below 500 (${no.status}; ${NEEDS_MIGRATION[route] ?? "not listed"})`}`,
        nn.status === 200 && nn.body.includes(seen) && (same || (listed && typeof no.status === "number" && no.status < 500)), { upgraded: nn, pre: no });
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} worker-schema-compat checks passed`);
process.exit(failed ? 1 : 0);
