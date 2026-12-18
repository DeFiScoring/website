#!/usr/bin/env node
// Migration ordering and populated-upgrade checks (#82, #200).
//
// Two checks, run by test/run.mjs (suite "migrations-order") and by
// scripts/migration-candidates.mjs against pinned PR heads:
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
//      no pre-existing table lost a row, every row that existed before it
//      still holds the same values in its original columns (compared per
//      primary key and column, #594; only REVIEWED_TRANSFORMS may change a
//      value, drop or rename a column), and the queries the 0014-era Worker
//      runs (old-Worker compatibility probes) return the same answers. A
//      third seed stage after 0021 puts rows in job, registry, lineage and
//      model-registry tables, and a fourth after 0027 in the observation and
//      cap/fdv tables. A migration that alters, drops, guards (trigger or
//      unique index) or rewrites an existing table with no seeded rows fails
//      (#82); tables no later migration touches and that never hold rows are
//      listed as not compared.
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
  // Job state (0016), registry (0018) and lineage (0020) tables, so the
  // migrations after 0021 are compared against rows in them too (#594).
  { after: 21, file: "populated-0021.sql" },
  // Observation and derived-row tables (0027), so 0042's guards are created
  // over existing cap/fdv rows (#82).
  { after: 27, file: "populated-0027.sql" },
  // Staff role assignments (0029), so 0031's last-owner guards are created
  // over existing rows (#239, #243).
  { after: 30, file: "populated-0030.sql" },
];

// Reviewed transformations (#594): the only value changes a post-baseline
// migration may make to rows that existed before it. Each entry names the
// migration, table and original column, the rule and the issue where the
// change was reviewed:
//   rule "drop"             the column is removed
//   rule { rename: "new" }  the column is renamed; values must be unchanged
//   rule (row) => value     the expected new value, from the old row
// An entry that matches nothing (its migration is not in the set, the column
// held no rows, or the function changes no value) fails as stale. Empty for
// main: no migration on main rewrites a populated value.
export const REVIEWED_TRANSFORMS = [];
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
  const gaps = [];
  let expect = 1;
  for (const num of nums) {
    if (num !== expect) gaps.push(`gap: expected ${pad(expect)}, next is ${pad(num)}`);
    expect = num + 1;
  }
  // A gap is an error in a composition of every pending head (nothing should
  // be missing), but main legitimately has one while allocated slots wait for
  // their PRs (0023 landed ahead of 0018–0022). opts.gapsAreWarnings.
  return { errors: [...errors, ...gaps], gaps, highest: nums.length ? nums[nums.length - 1] : 0 };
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

// ── Value comparison (#594) ─────────────────────────────────────────────
// Every row of every table, over its columns as they are before a migration,
// so the migration is compared with the state just before it.
export function snapshot(db) {
  const out = {};
  for (const t of userTables(db)) {
    const info = db.prepare("SELECT name, pk FROM pragma_table_info(?) ORDER BY cid").all(t);
    const cols = info.map((c) => c.name);
    const pk = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    const rows = db.prepare(`SELECT ${cols.map(q).join(", ")} FROM ${q(t)}`).all().map((r) => ({ ...r }));
    out[t] = { cols, pk, rows };
  }
  return out;
}
function q(name) { return `"${String(name).replace(/"/g, '""')}"`; }
// Type-tagged so 1, '1', 1.0 as REAL text and a BLOB never compare equal.
function enc(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return { int: v.toString() };
  if (v instanceof Uint8Array) return { blob: Buffer.from(v).toString("hex") };
  return v;
}
function show(v) {
  const e = enc(v);
  const s = typeof e === "string" ? JSON.stringify(e) : JSON.stringify(e);
  return s.length > 60 ? s.slice(0, 57) + "…" : s;
}
const rowKey = (row, cols) => JSON.stringify(cols.map((c) => enc(row[c])));
const MAX_NOTES_PER_TABLE = 5;

/**
 * Compare the rows a migration found with what is there after it.
 * @returns {string[]} notes, each naming the table, and for a changed row
 *   its primary key and column
 */
export function compareRows(db, before, migration, transforms, used) {
  const notes = [];
  const nowTables = new Set(userTables(db));
  for (const [t, snap] of Object.entries(before)) {
    if (!snap.rows.length || !nowTables.has(t)) continue; // a lost table is reported by the count check
    const nowCols = new Set(db.prepare("SELECT name FROM pragma_table_info(?)").all(t).map((c) => c.name));
    const mine = transforms.filter((x) => x.migration === migration && x.table === t);
    const ruleFor = (c) => mine.find((x) => x.column === c);
    const compare = []; // [originalColumn, columnNow]
    for (const c of snap.cols) {
      const tr = ruleFor(c);
      if (tr && tr.rule === "drop") {
        if (!nowCols.has(c)) used.add(tr); else notes.push(`table ${t}: column ${c} is listed as dropped but is still there`);
        continue;
      }
      const to = tr && typeof tr.rule === "object" && tr.rule.rename ? tr.rule.rename : c;
      if (to !== c) used.add(tr);
      if (!nowCols.has(to)) {
        notes.push(`table ${t}: column ${c} was dropped or renamed (${snap.rows.length} row(s) held values; not in REVIEWED_TRANSFORMS)`);
        continue;
      }
      compare.push([c, to]);
    }
    if (!compare.length) continue;
    // Expected rows: the old values with every function rule applied.
    const expected = snap.rows.map((r) => {
      const e = {};
      for (const [c, to] of compare) {
        const tr = ruleFor(c);
        if (tr && typeof tr.rule === "function") {
          const v = tr.rule(r);
          if (rowKey({ v }, ["v"]) !== rowKey({ v: r[c] }, ["v"])) used.add(tr);
          e[to] = v;
        } else e[to] = r[c];
      }
      return e;
    });
    const newCols = compare.map(([, to]) => to);
    const actual = db.prepare(`SELECT ${newCols.map(q).join(", ")} FROM ${q(t)}`).all().map((r) => ({ ...r }));
    const pool = new Map();
    for (const r of actual) { const k = rowKey(r, newCols); pool.set(k, (pool.get(k) || 0) + 1); }
    const missing = [];
    for (const r of expected) {
      const k = rowKey(r, newCols);
      const n = pool.get(k) || 0;
      if (n > 0) pool.set(k, n - 1); else missing.push(r);
    }
    if (!missing.length) continue;
    const pkNow = snap.pk.map((c) => compare.find(([o]) => o === c)?.[1]).filter(Boolean);
    const usePk = snap.pk.length > 0 && pkNow.length === snap.pk.length;
    const tableNotes = [];
    for (const r of missing) {
      if (!usePk) { tableNotes.push(`table ${t}: row ${rowKey(r, newCols)} changed or removed (table has no primary key)`); continue; }
      const id = pkNow.map((c) => `${c}=${show(r[c])}`).join(", ");
      const match = actual.find((a) => pkNow.every((c) => rowKey(a, [c]) === rowKey(r, [c])));
      if (!match) { tableNotes.push(`table ${t}: row (${id}) removed`); continue; }
      for (const c of newCols) {
        if (rowKey(match, [c]) !== rowKey(r, [c])) tableNotes.push(`table ${t}: row (${id}) column ${c} changed: ${show(r[c])} → ${show(match[c])}`);
      }
    }
    notes.push(...tableNotes.slice(0, MAX_NOTES_PER_TABLE));
    if (tableNotes.length > MAX_NOTES_PER_TABLE) notes.push(`table ${t}: and ${tableNotes.length - MAX_NOTES_PER_TABLE} more changed value(s)`);
  }
  return notes;
}

/**
 * @param {{name: string, sql: string}[]} migrations in apply order
 * @param {{seeds?: typeof SEED_STAGES, baseline?: number, fixturesDir?: string,
 *          transforms?: typeof REVIEWED_TRANSFORMS}} [opts]
 * @returns {{errors: string[], steps: {name: string, ok: boolean, notes: string[]}[], tables: number,
 *            compared: number, uncompared: string[]}}
 */
export function checkPopulatedUpgrade(migrations, opts = {}) {
  const seeds = opts.seeds ?? SEED_STAGES;
  const baseline = opts.baseline ?? BASELINE;
  const fixturesDir = opts.fixturesDir ?? FIXTURES;
  const transforms = opts.transforms ?? REVIEWED_TRANSFORMS;
  const used = new Set();
  const seen = new Set(), populated = new Set(); // tables present / with rows before a candidate
  let compared = 0;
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
    let rows = null;
    if (before) {
      rows = snapshot(db);
      for (const [t, v] of Object.entries(rows)) { seen.add(t); if (v.rows.length) populated.add(t); }
    }
    if (rows) {
      // A table this migration changes must hold rows when it runs, or the
      // change is checked against nothing (#82): seed it in a stage.
      for (const t of changedTables(m.sql)) {
        if (t in rows && !rows[t].rows.length) notes.push(`changes table ${t}, which has no seeded rows before it: add rows to a populated-*.sql stage`);
      }
    }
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
      notes.push(...compareRows(db, rows, m.name, transforms, used));
      compared += Object.values(rows).reduce((n, v) => n + v.rows.length, 0);
      const p = runProbes(db);
      for (const [k, v] of Object.entries(probes)) {
        if (p[k] !== v) notes.push(`old-Worker probe "${k}" changed: ${p[k].startsWith("ERROR") ? p[k] : "different rows"}`);
      }
      errors.push(...notes.map((x) => `${m.name}: ${x}`));
    }
    steps.push({ name: m.name, ok: notes.length === 0, notes });
  }
  // Stages after the last migration in the set seed it (main once ended at
  // 0014); a stage for tables the set never creates is not applied.
  seedThrough(migrations.length ? num(migrations[migrations.length - 1]) : 0);
  const applied = new Set(steps.filter((s) => s.ok || s.notes.length).map((s) => s.name));
  for (const tr of transforms) {
    if (used.has(tr)) continue;
    const why = applied.has(tr.migration) ? "matched no row or column" : "names a migration that was not applied";
    errors.push(`reviewed transform ${tr.migration} ${tr.table}.${tr.column} (${tr.issue ?? "no issue"}) ${why}: stale, remove it`);
  }
  const tables = userTables(db).length;
  db.close();
  const uncompared = [...seen].filter((t) => !populated.has(t)).sort();
  return { errors, steps, tables, compared, uncompared };
}

/**
 * Existing tables a migration alters, drops, rebuilds, guards with a trigger
 * or a unique index, or rewrites with UPDATE/DELETE. Tables it creates itself
 * are not "existing". Comments are ignored.
 * @param {string} sql
 * @returns {string[]}
 */
export function changedTables(sql) {
  const body = sql.replace(/--[^\n]*/g, "");
  const created = new Set([...body.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)/gi)].map((x) => x[1]));
  const out = new Set();
  const PATTERNS = [
    /ALTER\s+TABLE\s+["`]?(\w+)/gi,
    /DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?["`]?(\w+)/gi,
    /CREATE\s+TRIGGER\b[^;]*?\bON\s+["`]?(\w+)/gi,
    /CREATE\s+UNIQUE\s+INDEX\b[^;]*?\bON\s+["`]?(\w+)/gi,
    /(?:^|;)\s*UPDATE\s+["`]?(\w+)/gi,
    /(?:^|;)\s*DELETE\s+FROM\s+["`]?(\w+)/gi,
  ];
  for (const re of PATTERNS) for (const x of body.matchAll(re)) if (!created.has(x[1])) out.add(x[1]);
  return [...out].sort();
}

export function loadDir(dir) {
  return readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()
    .map((name) => ({ name, sql: readFileSync(path.join(dir, name), "utf8") }));
}

// ── Cross-head content and allocation (used by scripts/migration-candidates) ─
// copies: Map name -> [{pr, sha, hash}] in argument order. contains(a, b) is
// true when commit a is an ancestor of b. Two bodies under one name are an
// in-stack edit when the later head contains the earlier, otherwise a
// divergent copy; one body under two names is a stale copy of a renumber.
export function contentFindings(copies, contains) {
  const notes = [], errors = [];
  for (const [name, list] of copies) {
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1], b = list[i];
      if (a.hash === b.hash) continue;
      const kind = contains(a.sha, b.sha) ? "in-stack edit"
        : contains(b.sha, a.sha) ? "in-stack edit (older head listed later)" : "divergent copy";
      notes.push(`${name}: #${a.pr} sha256:${a.hash.slice(0, 12)} vs #${b.pr} sha256:${b.hash.slice(0, 12)} — ${kind}`);
      if (kind !== "in-stack edit") errors.push(`${name}: ${kind} between #${a.pr} and #${b.pr}; the later-listed body was used`);
    }
  }
  const byHash = new Map();
  for (const [name, list] of copies) for (const c of list) {
    if (!byHash.has(c.hash)) byHash.set(c.hash, new Map());
    const m = byHash.get(c.hash);
    if (!m.has(name)) m.set(name, []);
    if (!m.get(name).includes(c.pr)) m.get(name).push(c.pr);
  }
  for (const [hash, m] of byHash) if (m.size > 1) {
    errors.push(`same body sha256:${hash.slice(0, 12)} under ${[...m].map(([n, prs]) => `${n} (#${prs.join(", #")})`).join(" and ")}: a stale copy of a renumber`);
  }
  return { notes, errors };
}

// index: #380's contract index. files: Map name -> {from}, the composition.
export function checkAllocation(index, files, copies = new Map()) {
  const rows = [], errors = [];
  for (const m of index.migrations || []) {
    if (m.status === "main") {
      if (!files.has(m.file)) errors.push(`index ${m.slot}: ${m.file} is recorded on main but the base lacks it`);
      continue;
    }
    const present = files.get(m.file);
    const sameSlot = [...files.keys()].filter((n) => n.slice(0, 4) === m.slot && n !== m.file);
    const elsewhere = [...new Set([...copies.keys(), ...files.keys()])]
      .filter((n) => n !== m.file && n.slice(5) === m.file.slice(5));
    const where = (n) => copies.has(n) ? `#${copies.get(n).map((c) => c.pr).join(", #")}` : files.get(n)?.from;
    const row = { slot: m.slot, file: m.file, index_pr: m.pr ?? null, carrier: present ? present.from : null,
      squatters: sameSlot.map((n) => `${n} (${files.get(n).from})`),
      other_numbers: elsewhere.map((n) => `${n} (${where(n)})`) };
    row.ok = !!present && !sameSlot.length;
    rows.push(row);
    if (!present) errors.push(`index ${m.slot}: ${m.file} not carried by any listed head${row.other_numbers.length ? `; found as ${row.other_numbers.join(", ")}` : ""}`);
    if (sameSlot.length) errors.push(`index ${m.slot}: also occupied by ${row.squatters.join(", ")}`);
  }
  const allocated = new Set((index.migrations || []).map((m) => m.file));
  for (const [n, f] of files) if (f.from !== "main" && !allocated.has(n)) errors.push(`${n} (${f.from}) has no slot in the index`);
  return { rows, errors };
}

// ── Self-test: each check must be able to fail ────────────────────────────
let selfTotal = 0;
function selfTest() {
  let fails = 0;
  const ok = (cond, msg) => { selfTotal++; console.log(`${cond ? "  ✓" : "  ✗"} ${msg}`); if (!cond) fails++; };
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
     "a rewrite of a column an old-Worker probe reads fails the probe");

  // #594: same-count value edits. Each must be rejected with the table named;
  // none of these columns is read by an old-Worker probe.
  const valueEdit = (label, sql, table, re) => {
    const r = add("0015_edit.sql", sql);
    const hit = r.errors.filter((e) => e.includes(`table ${table}:`));
    ok(hit.length > 0 && (!re || hit.some((e) => re.test(e))), `${label} fails, naming ${table}${hit.length ? "" : ` (got: ${r.errors.join("; ") || "no error"})`}`);
    return r;
  };
  ok(add("0015_probe_blind.sql", "SELECT 1;").errors.length === 0, "a no-op migration passes (control)");
  valueEdit("a migration that rewrites existing values (score 712 → 612, no probe reads score)",
    "UPDATE health_scores SET score = 612 WHERE score = 712;", "health_scores",
    /row \(id=\d+\) column score changed: 712 → 612/);
  valueEdit("emptied score evidence", "UPDATE health_scores SET source_json = '{}';", "health_scores", /column source_json changed/);
  valueEdit("API usage moved between days, total unchanged",
    "UPDATE api_key_usage SET requests = requests - 1 WHERE day = '2026-01-01'; UPDATE api_key_usage SET requests = requests + 1 WHERE day = '2026-01-02';",
    "api_key_usage", /row \(key_id="key_live", day="2026-01-01"\) column requests changed: 120 → 119/);
  valueEdit("a changed Stripe claim token on the in-flight event",
    "UPDATE stripe_events SET claim_token = 'clm_x' WHERE state = 'processing';", "stripe_events", /column claim_token changed/);
  valueEdit("an emptied alert delivery body", "UPDATE alert_deliveries SET payload_json = '{}' WHERE status = 'sent';",
    "alert_deliveries", /column payload_json changed/);
  valueEdit("a removed watched-wallet label", "UPDATE watched_wallets SET label = NULL;", "watched_wallets", /column label changed: "Treasury" → null/);
  valueEdit("every score set to 300", "UPDATE health_scores SET score = 300;", "health_scores");
  valueEdit("all four pillar values set to 0",
    "UPDATE health_scores SET loan_reliability = 0, liquidity_provision = 0, governance = 0, account_age = 0;", "health_scores");
  valueEdit("every API key hash rewritten", "UPDATE api_keys SET key_hash = lower(hex(randomblob(32)));", "api_keys", /column key_hash changed/);
  valueEdit("every session expiry set to 0", "UPDATE sessions SET expires_at = 0;", "sessions", /column expires_at changed/);
  valueEdit("a column dropped from a populated table", "ALTER TABLE watched_wallets DROP COLUMN label;", "watched_wallets",
    /column label was dropped or renamed/);
  valueEdit("a column renamed on a populated table", "ALTER TABLE health_scores RENAME COLUMN raw_h_s TO raw_hs;", "health_scores",
    /column raw_h_s was dropped or renamed/);
  {
    const sql = "ALTER TABLE watched_wallets DROP COLUMN label;";
    const drop = { migration: "0015_edit.sql", table: "watched_wallets", column: "label", rule: "drop", issue: "#594 self-test" };
    ok(checkPopulatedUpgrade([...main, { name: "0015_edit.sql", sql }], { transforms: [drop] }).errors.length === 0,
       "a drop listed as a reviewed transform passes");
    const ren = { migration: "0015_edit.sql", table: "health_scores", column: "raw_h_s", rule: { rename: "raw_hs" }, issue: "#594 self-test" };
    ok(checkPopulatedUpgrade([...main, { name: "0015_edit.sql", sql: "ALTER TABLE health_scores RENAME COLUMN raw_h_s TO raw_hs;" }],
       { transforms: [ren] }).errors.length === 0, "a rename listed as a reviewed transform passes (values still compared)");
    const renBad = checkPopulatedUpgrade([...main, { name: "0015_edit.sql",
      sql: "ALTER TABLE health_scores RENAME COLUMN raw_h_s TO raw_hs; UPDATE health_scores SET raw_hs = 0;" }], { transforms: [ren] });
    ok(renBad.errors.some((e) => /table health_scores: .*column raw_hs changed/.test(e)), "a listed rename that also changes values fails");
    const norm = { migration: "0015_edit.sql", table: "watched_wallets", column: "label",
      rule: (r) => (r.label === null ? null : r.label.toUpperCase()), issue: "#594 self-test" };
    ok(checkPopulatedUpgrade([...main, { name: "0015_edit.sql", sql: "UPDATE watched_wallets SET label = upper(label);" }],
       { transforms: [norm] }).errors.length === 0, "a value rule listed as a reviewed transform passes");
    ok(checkPopulatedUpgrade([...main, { name: "0015_edit.sql", sql: "UPDATE watched_wallets SET label = label || 'x';" }],
       { transforms: [norm] }).errors.some((e) => /table watched_wallets: .*column label changed/.test(e)),
       "a rewrite that differs from the listed rule fails");
    ok(checkPopulatedUpgrade([...main, { name: "0015_ok.sql", sql: "SELECT 1;" }], { transforms: [{ ...drop, migration: "0015_ok.sql" }] })
       .errors.some((e) => /reviewed transform 0015_ok.sql watched_wallets.label .*matched no row or column: stale/.test(e)),
       "a listed transform that matches nothing fails as stale");
    ok(checkPopulatedUpgrade(main, { transforms: [drop] }).errors.some((e) => /names a migration that was not applied/.test(e)),
       "a listed transform for a migration not in the set fails as stale");
  }
  {
    // Later seed stage: tables created after 0014 hold rows, so their values are compared too.
    const all = loadDir(path.join(repoRoot, "migrations"));
    const last = Number(all[all.length - 1].name.slice(0, 4));
    const next = `${pad(last + 1)}_edit.sql`;
    const r = checkPopulatedUpgrade([...all, { name: next, sql: "UPDATE job_runs SET outcome = 'failed' WHERE outcome = 'ok';" }]);
    ok(r.errors.some((e) => /table job_runs: row \(id=\d+\) column outcome changed: "ok" → "failed"/.test(e)), "a rewritten job_runs outcome (seeded after 0021) fails");
    // Registry and lineage rows are guarded by triggers that refuse UPDATE, so
    // an in-place edit already fails; the gap is a rebuild (copy, drop, rename),
    // which drops the triggers with the table and can rewrite values silently.
    const rebuild = (t, set) => `CREATE TABLE ${t}_new AS SELECT * FROM ${t}; DROP TABLE ${t}; ALTER TABLE ${t}_new RENAME TO ${t}; UPDATE ${t} SET ${set};`;
    ok(checkPopulatedUpgrade([...all, { name: next, sql: "UPDATE registry_names SET value = 'FXC' WHERE state = 'current';" }])
       .errors.some((e) => /failed on the populated database: registry_names/.test(e)), "an in-place registry edit is refused by its trigger");
    const r2 = checkPopulatedUpgrade([...all, { name: next, sql: rebuild("registry_names", "value = 'FXC' WHERE state = 'current'") }]);
    ok(r2.errors.some((e) => /table registry_names: row \(id=\d+\) column value changed: "FXB" → "FXC"/.test(e)), "a registry rebuild that rewrites a name fails");
    const r3 = checkPopulatedUpgrade([...all, { name: next, sql: rebuild("observation_dead_letters", "reason = 'other'") }]);
    ok(r3.errors.some((e) => /table observation_dead_letters: .*column reason changed/.test(e)), "a lineage rebuild that rewrites a dead letter fails");
    ok(checkPopulatedUpgrade([...all, { name: next, sql: rebuild("registry_names", "value = value WHERE 0") }]).errors
       .every((e) => !/table registry_names:/.test(e)), "a rebuild that keeps every value is not reported as a value change");
    const full = checkPopulatedUpgrade(all);
    ok(full.uncompared.length > 0 && !full.uncompared.includes("job_runs") && full.uncompared.includes("risk_snapshots"),
       "tables with no seeded rows are reported as not compared");
    // #82: a later migration that guards or alters an unseeded table fails.
    ok(changedTables("CREATE TABLE a (x); CREATE TRIGGER t BEFORE INSERT ON b BEGIN SELECT 1; END; ALTER TABLE c ADD COLUMN y; CREATE INDEX i ON d (x);").join() === "b,c",
       "changedTables: a trigger or ALTER on an existing table counts; a new table and a plain index do not");
    const unseeded = checkPopulatedUpgrade([...all, { name: next, sql: "ALTER TABLE risk_snapshots ADD COLUMN fixture_note TEXT;" }]);
    ok(unseeded.errors.some((e) => e.startsWith(`${next}: changes table risk_snapshots, which has no seeded rows`)),
       "a migration that alters a table with no seeded rows fails, named");
    ok(full.errors.length === 0 && ["cap_observations", "fdv_observations", "model_transitions"].every((t) => !full.uncompared.includes(t)),
       "every table a later migration guards or alters is seeded before it (cap/fdv before 0042, model_transitions before 0025)");
  }
  ok(add("0015_broken.sql", "CREATE TABLE x (").errors.some((e) => /failed on the populated database/.test(e)),
     "a migration that errors fails");
  ok(add("0015_unique.sql", "CREATE UNIQUE INDEX u ON watched_wallets (wallet);").errors.some((e) => /failed on the populated/.test(e)),
     "a unique index the populated rows violate fails (empty-DB runs cannot see this)");
  console.log("cross-head content and allocation");
  {
    const anc = new Set(["s1>s2"]); // s2 contains s1
    const contains = (a, b) => anc.has(`${a}>${b}`);
    const cp = (entries) => new Map(entries);
    ok(contentFindings(cp([["0030_a.sql", [{ pr: 1, sha: "s1", hash: "h1" }, { pr: 2, sha: "s2", hash: "h1" }]]]), contains).errors.length === 0,
       "identical copies along a stack pass");
    const inStack = contentFindings(cp([["0030_a.sql", [{ pr: 1, sha: "s1", hash: "h1" }, { pr: 2, sha: "s2", hash: "h2" }]]]), contains);
    ok(inStack.errors.length === 0 && /in-stack edit/.test(inStack.notes[0]), "a changed body inside a stack is noted, not failed");
    ok(contentFindings(cp([["0030_a.sql", [{ pr: 1, sha: "s1", hash: "h1" }, { pr: 3, sha: "s3", hash: "h3" }]]]), contains)
       .errors.some((e) => /divergent copy between #1 and #3/.test(e)), "two unrelated heads with different bodies fail");
    ok(contentFindings(cp([["0034_step.sql", [{ pr: 4, sha: "s4", hash: "hx" }]], ["0030_step.sql", [{ pr: 5, sha: "s5", hash: "hx" }]]]), contains)
       .errors.some((e) => /stale copy of a renumber/.test(e)), "one body under two numbers fails as a stale renumber");
    const idx = { migrations: [
      { slot: "0001", file: "0001_init.sql", status: "main" },
      { slot: "0030", file: "0030_step_up.sql", status: "planned", pr: 360 },
      { slot: "0034", file: "0034_risk_overrides.sql", status: "planned", pr: 366 }] };
    const fl = (names) => new Map(names.map(([n, from]) => [n, { from }]));
    ok(checkAllocation(idx, fl([["0001_init.sql", "main"], ["0030_step_up.sql", "#360"], ["0034_risk_overrides.sql", "#364"]])).errors.length === 0,
       "a composition matching the index passes (carrier may differ from the index PR)");
    const stale = checkAllocation(idx, fl([["0001_init.sql", "main"], ["0034_step_up.sql", "#360"], ["0034_risk_overrides.sql", "#364"]]));
    ok(stale.errors.some((e) => /index 0030: 0030_step_up.sql not carried.*found as 0034_step_up.sql/.test(e))
       && stale.errors.some((e) => /index 0034: also occupied by 0034_step_up.sql/.test(e))
       && stale.errors.some((e) => /0034_step_up.sql \(#360\) has no slot/.test(e)), "an unapplied renumber fails three ways");
    ok(checkAllocation(idx, fl([["0030_step_up.sql", "#360"], ["0034_risk_overrides.sql", "#364"]]))
       .errors.some((e) => /recorded on main but the base lacks it/.test(e)), "an index slot on main missing from the base fails");
  }
  return fails;
}

// ── CLI ───────────────────────────────────────────────────────────────────
function main(argv) {
  // With no arguments (as test/run.mjs runs it) both the self-test and the
  // repository's own migrations are checked.
  let selfFails = 0;
  if (argv.includes("--self-test") || !argv.length) {
    selfFails = selfTest();
    console.log(selfFails ? `\n${selfFails} self-test check(s) failed` : "\nself-test passed");
    if (argv.length) return selfFails ? 1 : 0;
  }
  const dir = path.resolve(argv.find((a) => !a.startsWith("--")) ?? path.join(repoRoot, "migrations"));
  const migs = loadDir(dir);
  const ord = checkOrdering(migs.map((m) => m.name));
  // The repository's own directory may have reserved gaps; --strict refuses them.
  const strict = argv.includes("--strict");
  const ordErrors = strict ? ord.errors : ord.errors.filter((e) => !ord.gaps.includes(e));
  console.log(`ordering: ${migs.length} files, highest ${pad(ord.highest)}`);
  for (const e of ordErrors) console.log(`  ✗ ${e}`);
  if (!strict) for (const g of ord.gaps) console.log(`  ! ${g} (allowed: slot reserved for a pending PR; --strict fails it)`);
  if (!ordErrors.length) console.log(`  ✓ unique, well-named${ord.gaps.length ? "" : ", contiguous"}`);
  const up = checkPopulatedUpgrade(migs);
  console.log(`populated upgrade: ${up.tables} tables at the end`);
  for (const s of up.steps.filter((s) => Number(s.name.slice(0, 4)) > BASELINE)) {
    console.log(`  ${s.ok ? "✓" : "✗"} ${s.name}${s.notes.length ? "\n      " + s.notes.join("\n      ") : ""}`);
  }
  const other = up.errors.filter((e) => !up.steps.some((s) => e.startsWith(s.name + ":") && Number(s.name.slice(0, 4)) > BASELINE));
  for (const e of other) console.log(`  ✗ ${e}`);
  if (!up.errors.length) console.log(`  ✓ rows, values (${up.compared} row comparisons), relationships and 0014-era queries preserved`);
  if (up.uncompared.length) {
    console.log(`  ! not compared: ${up.uncompared.length} table(s) had no rows before any later migration: ${up.uncompared.join(", ")}`);
  }
  // One total test/run.mjs can count: self-test checks plus one per candidate
  // migration plus the ordering check.
  const cand = up.steps.filter((s) => Number(s.name.slice(0, 4)) > BASELINE);
  const total = selfTotal + cand.length + 1;
  const passed = selfTotal - selfFails + cand.filter((s) => s.ok).length + (ordErrors.length ? 0 : 1) - (other.length ? 1 : 0);
  console.log(`\n${Math.max(0, passed)}/${total} migrations-order checks passed`);
  return ordErrors.length || up.errors.length || selfFails ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
