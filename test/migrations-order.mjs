#!/usr/bin/env node
// Migration ordering and populated-upgrade checks (#82, #200).
//
// Two checks, both standalone (not wired into test/run.mjs; that file has
// its own owners — see the #200 ledger):
//
//   1. Ordering. Every file in migrations/ is NNNN_name.sql, no numeric prefix
//      is used twice, and the prefixes run 0001, 0002, … with no gap. Wrangler
//      applies migrations in filename order, so two "0018_*" files apply in
//      alphabetical order of their suffix, which nobody chose.
//
//   2. Populated upgrade. test/d1.mjs only ever applies migrations to an empty
//      database, so a rebuild that loses rows (0011, or #256's 0015) passes
//      every suite. Here a database is migrated to 0010, seeded with
//      test/fixtures/migrations/populated-0010.sql, migrated to 0014, seeded
//      with populated-0014.sql, then every later migration is applied. After
//      each later migration: integrity_check and foreign_key_check are clean,
//      no pre-existing table lost a row, and the queries the 0014-era Worker
//      runs (old-Worker compatibility probes) return the same answers.
//
// Usage:
//   node test/migrations-order.mjs              # working tree's migrations/
//   node test/migrations-order.mjs <dir>        # any directory of .sql files
//   node test/migrations-order.mjs --self-test  # prove each check can fail
//
// Exports checkOrdering() and checkPopulatedUpgrade() for
// scripts/migration-candidates.mjs, which runs both against pinned PR heads.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const FIXTURES = path.join(here, "fixtures", "migrations");

const NAME = /^(\d{4})_([a-z0-9][a-z0-9_]*)\.sql$/;

// The seed stages. A stage's SQL runs once every migration whose number is
// <= `after` has been applied, and before the next one.
export const SEED_STAGES = [
  { after: 10, file: "populated-0010.sql" },
  { after: 14, file: "populated-0014.sql" },
];
// Migrations beyond this are the "candidates": each one is checked against
// the populated baseline. main ends at 0014 (bc3abb18).
export const BASELINE = 14;

/** @param {string[]} names file names (not paths) */
export function checkOrdering(names) {
  const errors = [];
  const byNum = new Map();
  for (const n of names) {
    if (!n.endsWith(".sql")) continue;
    const m = NAME.exec(n);
    if (!m) { errors.push(`bad name: ${n} (want NNNN_lower_snake.sql)`); continue; }
    const num = Number(m[1]);
    if (!byNum.has(num)) byNum.set(num, []);
    byNum.get(num).push(n);
  }
  for (const [num, files] of [...byNum].sort((a, b) => a[0] - b[0])) {
    if (files.length > 1) errors.push(`duplicate prefix ${pad(num)}: ${files.sort().join(", ")}`);
  }
  const nums = [...byNum.keys()].sort((a, b) => a - b);
  let expect = 1;
  for (const num of nums) {
    if (num !== expect) errors.push(`gap: expected ${pad(expect)}, next is ${pad(num)}`);
    expect = num + 1;
  }
  return { errors, highest: nums.length ? nums[nums.length - 1] : 0 };
}

// Queries the 0014-era Worker runs (paraphrased from worker/handlers/* at
// bc3abb18). After every later migration they must still run and return the
// same rows: the old Worker keeps serving while a migration is applied, and
// is what a rollback returns to.
export const OLD_WORKER_PROBES = [
  ["session → user → tier",
   `SELECT s.id, s.user_id, s.wallet_address, u.primary_wallet, u.is_admin, u.suspended_at,
           COALESCE(sub.tier, 'free') AS tier
      FROM sessions s JOIN users u ON u.id = s.user_id
      LEFT JOIN subscriptions sub ON sub.user_id = u.id ORDER BY s.id`],
  ["linked wallets",
   `SELECT user_id, wallet_address, label, is_primary, tags FROM wallet_connections
     ORDER BY user_id, wallet_address`],
  ["admin subscriptions list",
   `SELECT s.user_id, s.tier, s.status, u.primary_wallet FROM subscriptions s
      LEFT JOIN users u ON u.id = s.user_id ORDER BY s.user_id`],
  ["alert deliveries audit (admin)",
   `SELECT d.id, d.rule_id, d.channel_id, d.status, u.primary_wallet FROM alert_deliveries d
      LEFT JOIN users u ON u.id = d.user_id ORDER BY d.id`],
  ["alert rules with channels",
   `SELECT r.id, r.kind, r.is_active, r.channels_json, r.last_fired_at FROM alert_rules r ORDER BY r.id`],
  ["channels incl. webhook secret",
   `SELECT id, kind, is_verified, secret FROM alert_channels ORDER BY id`],
  ["admin notes",
   `SELECT n.id, n.user_id, n.author_id FROM admin_notes n ORDER BY n.id`],
  ["admin audit log",
   `SELECT id, actor_id, action, target_id, created_at FROM admin_audit_log ORDER BY id`],
  ["watched wallets + rescore queue",
   `SELECT id, user_id, wallet FROM watched_wallets ORDER BY id`],
  ["api key lookup + usage",
   `SELECT k.id, k.user_id, k.revoked_at, COALESCE(SUM(u.requests), 0) AS req
      FROM api_keys k LEFT JOIN api_key_usage u ON u.key_id = k.id GROUP BY k.id ORDER BY k.id`],
  ["latest score per wallet",
   `SELECT wallet, MAX(computed_at) AS at, COUNT(*) AS n FROM health_scores GROUP BY wallet ORDER BY wallet`],
  ["quotas", `SELECT user_id, quota_key, used FROM tier_quotas ORDER BY user_id, quota_key`],
  ["stripe idempotency", `SELECT event_id, state FROM stripe_events ORDER BY event_id`],
];

function pad(n) { return String(n).padStart(4, "0"); }

function userTables(db) {
  return db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all().map((r) => r.name);
}
function counts(db) {
  const out = {};
  for (const t of userTables(db)) out[t] = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n);
  return out;
}
function runProbes(db) {
  const out = {};
  for (const [name, sql] of OLD_WORKER_PROBES) {
    try { out[name] = JSON.stringify(db.prepare(sql).all()); }
    catch (e) { out[name] = `ERROR: ${e.message}`; }
  }
  return out;
}
function health(db) {
  const errs = [];
  const ic = db.prepare("PRAGMA integrity_check").all().map((r) => Object.values(r)[0]);
  if (!(ic.length === 1 && ic[0] === "ok")) errs.push(`integrity_check: ${ic.join("; ")}`);
  const fk = db.prepare("PRAGMA foreign_key_check").all();
  if (fk.length) errs.push(`foreign_key_check: ${fk.length} violation(s), e.g. ${JSON.stringify(fk[0])}`);
  return errs;
}

/**
 * @param {{name: string, sql: string}[]} migrations in apply order
 * @param {{seeds?: typeof SEED_STAGES, baseline?: number, fixturesDir?: string}} [opts]
 * @returns {{errors: string[], steps: {name: string, ok: boolean, notes: string[]}[], tables: number}}
 */
export function checkPopulatedUpgrade(migrations, opts = {}) {
  const seeds = opts.seeds ?? SEED_STAGES;
  const baseline = opts.baseline ?? BASELINE;
  const fixturesDir = opts.fixturesDir ?? FIXTURES;
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  const errors = [];
  const steps = [];
  const pending = [...seeds].sort((a, b) => a.after - b.after);
  const num = (m) => Number(m.name.slice(0, 4));
  const seedThrough = (n) => {
    while (pending.length && pending[0].after <= n) {
      const s = pending.shift();
      try { db.exec(readFileSync(path.join(fixturesDir, s.file), "utf8")); }
      catch (e) { errors.push(`seed ${s.file}: ${e.message}`); }
    }
  };

  let before = null, probes = null;
  for (let i = 0; i < migrations.length; i++) {
    const m = migrations[i];
    const n = num(m);
    // Seed every stage whose cut-off lies before this migration.
    seedThrough(n - 1);
    if (n > baseline && before === null) {
      before = counts(db);
      probes = runProbes(db);
      const bad = health(db);
      if (bad.length) errors.push(...bad.map((b) => `baseline: ${b}`));
      for (const [p, v] of Object.entries(probes)) if (v.startsWith("ERROR")) errors.push(`baseline probe "${p}": ${v}`);
    }
    const notes = [];
    try { db.exec(m.sql); }
    catch (e) {
      const msg = `${m.name}: failed on the populated database: ${e.message}`;
      errors.push(msg); steps.push({ name: m.name, ok: false, notes: [e.message] });
      break; // later migrations would apply to a half-migrated schema
    }
    if (before) {
      notes.push(...health(db));
      const now = counts(db);
      for (const [t, c] of Object.entries(before)) {
        if (!(t in now)) notes.push(`table ${t} (${c} rows) no longer exists`);
        else if (now[t] < c) notes.push(`table ${t} lost rows: ${c} → ${now[t]}`);
      }
      const p = runProbes(db);
      for (const [k, v] of Object.entries(probes)) {
        if (p[k] !== v) notes.push(`old-Worker probe "${k}" changed: ${p[k].startsWith("ERROR") ? p[k] : "different rows"}`);
      }
      errors.push(...notes.map((x) => `${m.name}: ${x}`));
    }
    steps.push({ name: m.name, ok: notes.length === 0, notes });
  }
  seedThrough(Infinity);
  const tables = userTables(db).length;
  db.close();
  return { errors, steps, tables };
}

export function loadDir(dir) {
  return readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()
    .map((name) => ({ name, sql: readFileSync(path.join(dir, name), "utf8") }));
}

// ── Self-test: each check must be able to fail ────────────────────────────
function selfTest() {
  let fails = 0;
  const ok = (cond, msg) => { console.log(`${cond ? "  ✓" : "  ✗"} ${msg}`); if (!cond) fails++; };
  const main = loadDir(path.join(repoRoot, "migrations")).filter((m) => Number(m.name.slice(0, 4)) <= BASELINE);

  console.log("ordering");
  ok(checkOrdering(main.map((m) => m.name)).errors.length === 0, "main's 0001–0014 pass");
  const dup = checkOrdering([...main.map((m) => m.name), "0015_a.sql", "0015_b.sql"]);
  ok(dup.errors.some((e) => e.startsWith("duplicate prefix 0015")), "two files claiming 0015 fail");
  const gap = checkOrdering([...main.map((m) => m.name), "0016_skip.sql"]);
  ok(gap.errors.some((e) => e === "gap: expected 0015, next is 0016"), "a gap at 0015 fails");
  ok(checkOrdering(["0001_init.sql", "1_x.sql", "0002-Bad.sql"]).errors.length === 2, "malformed names fail");

  console.log("populated upgrade");
  const base = checkPopulatedUpgrade(main);
  ok(base.errors.length === 0, `main migrates and seeds cleanly${base.errors.length ? ": " + base.errors.join("; ") : ""}`);
  // 0011 maps a delivery whose channel is gone to NULL instead of dropping it.
  {
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    for (const m of main) {
      if (Number(m.name.slice(0, 4)) === 11) db.exec(readFileSync(path.join(FIXTURES, "populated-0010.sql"), "utf8"));
      db.exec(m.sql);
    }
    const row = db.prepare("SELECT channel_id FROM alert_deliveries WHERE id = 'dlv_orphan'").get();
    ok(row && row.channel_id === null, "0011 rebuild keeps the orphaned delivery with channel_id NULL");
    ok(Number(db.prepare("SELECT COUNT(*) AS n FROM alert_deliveries").get().n) === 3, "0011 rebuild keeps all 3 deliveries");
    db.close();
  }
  const add = (name, sql) => checkPopulatedUpgrade([...main, { name, sql }]);
  ok(add("0015_ok.sql", "CREATE TABLE extra (id TEXT PRIMARY KEY); ALTER TABLE users ADD COLUMN locale TEXT;").errors.length === 0,
     "an additive migration passes");
  ok(add("0015_drop.sql", "DROP TABLE users;").errors.some((e) => /lost rows|no longer exists/.test(e)),
     "dropping a parent (cascading into children) fails");
  ok(add("0015_lossy.sql", "DELETE FROM api_key_usage WHERE requests < 10;").errors.some((e) => /api_key_usage lost rows/.test(e)),
     "a migration that deletes rows fails");
  ok(add("0015_rename.sql", "ALTER TABLE sessions RENAME COLUMN wallet_address TO wallet;").errors.some((e) => /old-Worker probe/.test(e)),
     "a rename that breaks the 0014-era Worker's queries fails");
  ok(add("0015_rewrite.sql", "UPDATE subscriptions SET tier = 'free';").errors.some((e) => /probe "session → user → tier" changed/.test(e)),
     "a migration that rewrites existing values fails");
  ok(add("0015_broken.sql", "CREATE TABLE x (").errors.some((e) => /failed on the populated database/.test(e)),
     "a migration that errors fails");
  ok(add("0015_unique.sql", "CREATE UNIQUE INDEX u ON watched_wallets (wallet);").errors.some((e) => /failed on the populated/.test(e)),
     "a unique index the populated rows violate fails (empty-DB runs cannot see this)");
  return fails;
}

// ── CLI ───────────────────────────────────────────────────────────────────
function main(argv) {
  if (argv.includes("--self-test")) {
    const f = selfTest();
    console.log(f ? `\n${f} self-test check(s) failed` : "\nself-test passed");
    return f ? 1 : 0;
  }
  const dir = path.resolve(argv[0] ?? path.join(repoRoot, "migrations"));
  const migs = loadDir(dir);
  const ord = checkOrdering(migs.map((m) => m.name));
  console.log(`ordering: ${migs.length} files, highest ${pad(ord.highest)}`);
  for (const e of ord.errors) console.log(`  ✗ ${e}`);
  if (!ord.errors.length) console.log("  ✓ unique, contiguous, well-named");
  const up = checkPopulatedUpgrade(migs);
  console.log(`populated upgrade: ${up.tables} tables at the end`);
  for (const s of up.steps.filter((s) => Number(s.name.slice(0, 4)) > BASELINE)) {
    console.log(`  ${s.ok ? "✓" : "✗"} ${s.name}${s.notes.length ? "\n      " + s.notes.join("\n      ") : ""}`);
  }
  const other = up.errors.filter((e) => !up.steps.some((s) => e.startsWith(s.name + ":") && Number(s.name.slice(0, 4)) > BASELINE));
  for (const e of other) console.log(`  ✗ ${e}`);
  if (!up.errors.length) console.log("  ✓ rows, relationships and 0014-era queries preserved");
  return ord.errors.length || up.errors.length ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
