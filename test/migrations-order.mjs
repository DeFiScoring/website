#!/usr/bin/env node
// Migration ordering and populated-upgrade checks (#82, #200).
//
// Checks run by test/run.mjs (suite "migrations-order"); 1 and 2 also by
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
//      Values are read with BigInt integers, so an INTEGER that becomes a
//      REAL, or a 64-bit value past 2^53, is a changed value, not an equal
//      JavaScript number. The schema of every pre-existing table is compared
//      too: a column's type, NOT NULL, DEFAULT and primary key, each foreign
//      key with its ON DELETE/ON UPDATE action, each unique and plain index,
//      each CHECK, each trigger and AUTOINCREMENT, and the AUTOINCREMENT
//      counter (sqlite_sequence) may not go back. Only
//      REVIEWED_CONSTRAINT_CHANGES may remove one of these.
//
//   3. 0011 from 0010. The same comparison from a 0010 baseline, so the 0011
//      alert_deliveries rebuild is compared per row and column; its two
//      reviewed changes (channel_id nullable, ON DELETE SET NULL; a delivery
//      whose channel is gone keeps its row with channel_id NULL) are listed.
//
//   4. Production's previous schema (PRODUCTION_PREVIOUS). The last recorded
//      production D1 state is not "0001–0014 in order": its ledger records
//      0001–0013 and 0015, and stripe_events (0014's table) was made by hand.
//      That state is built and populated, then wrangler's pending list (0014,
//      unrecorded, runs again; then 0016 onward) is applied with every check
//      above, and the final schema must equal the one filename order gives.
//
//   5. Empty database. Kept as its own case: every file applies in filename
//      order to an empty database, and the schema it leaves is the schema the
//      populated runs leave.
//
// Fixture names and expected versions: docs/dev/migration-fixtures.md (the
// suite checks that the document lists every seed stage and the production
// record below).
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
  // Edge values for the same tables: ms timestamps, a 64-bit integer, REALs
  // that do not round-trip at fewer digits, omitted DEFAULT columns, NULLs,
  // queued/suppressed deliveries on a second rule, and an AUTOINCREMENT
  // counter above the highest surviving id.
  { after: 10, file: "populated-0010-values.sql" },
  { after: 14, file: "populated-0014.sql" },
  // Job state (0016), registry (0018) and lineage (0020) tables, so the
  // migrations after 0021 are compared against rows in them too (#594).
  { after: 21, file: "populated-0021.sql" },
  // One published risk snapshot with its item and pointer (0021), so 0047 adds
  // its triggers and columns over existing rows (#179).
  { after: 26, file: "populated-0026.sql" },
  // Observation and derived-row tables (0027), so 0042's guards are created
  // over existing cap/fdv rows (#82).
  { after: 27, file: "populated-0027.sql" },
  // A corrected ranking and an incomplete build (0023), so 0077 adds its column
  // to a table that holds rows (#169).
  { after: 27, file: "populated-0027-ranks.sql" },
  // Staff role assignments (0029), so 0031's last-owner guards are created
  // over existing rows (#239, #243).
  { after: 30, file: "populated-0030.sql" },
  // Risk overrides (0034), so 0048 adds its condition columns to a table that
  // holds rows (#525).
  { after: 34, file: "populated-0034.sql" },
  // Evidence, model, ranking and coverage tables (0019-0045), so 0067's guards
  // are created over existing rows (#251).
  { after: 45, file: "populated-0045.sql" },
];

// Reviewed transformations (#594): the only value changes a post-baseline
// migration may make to rows that existed before it. Each entry names the
// migration, table and original column, the rule and the issue where the
// change was reviewed:
//   rule "drop"             the column is removed
//   rule { rename: "new" }  the column is renamed; values must be unchanged
//   rule (row, before) => value  the expected new value, from the old row
//                                (before: every table's rows before the migration)
// An entry that matches nothing (its migration is not in the set, the column
// held no rows, or the function changes no value) fails as stale. Only
// entries for migrations past the run's baseline apply. On main the one entry
// is 0011's, used by the run from a 0010 baseline: no migration after 0014
// rewrites a populated value.
export const REVIEWED_TRANSFORMS = [
  { migration: "0011_alert_deliveries_audit.sql", table: "alert_deliveries", column: "channel_id",
    rule: (r, before) => (before.alert_channels.rows.some((c) => c.id === r.channel_id) ? r.channel_id : null),
    issue: "0011 header: a delivery whose channel is gone is kept with channel_id NULL (docs/smoke-checklist.md § B)" },
];

// Reviewed schema changes: the only constraints a migration may remove from a
// pre-existing table. `lost` is the fact exactly as schemaFacts() prints it.
// Same rules as REVIEWED_TRANSFORMS: only entries past the run's baseline
// apply, and one that matches nothing fails as stale.
export const REVIEWED_CONSTRAINT_CHANGES = [
  { migration: "0011_alert_deliveries_audit.sql", table: "alert_deliveries", lost: "column channel_id TEXT NOT NULL",
    issue: "0011 header: a suppression has no channel to point at" },
  { migration: "0011_alert_deliveries_audit.sql", table: "alert_deliveries",
    lost: "foreign key (channel_id) → alert_channels(id) ON DELETE CASCADE ON UPDATE NO ACTION",
    issue: "0011 header: deleting a channel may not erase its audit rows; now ON DELETE SET NULL" },
  { migration: "0015_account_identities.sql", table: "users", lost: "column primary_wallet TEXT NOT NULL",
    issue: "#255: a person can sign in before linking a wallet (UNIQUE kept)" },
  { migration: "0015_account_identities.sql", table: "sessions", lost: "column wallet_address TEXT NOT NULL",
    issue: "#255: an email or Google session has no wallet" },
  { migration: "0040_alert_store.sql", table: "alert_deliveries",
    lost: "check status IN ('queued', 'sent', 'failed', 'suppressed')",
    issue: "#228/#623: replaced by a superset CHECK (0040 header)" },
];

// Migrations beyond this are the "candidates": each one is checked against
// the populated baseline. main ends at 0014 (bc3abb18).
export const BASELINE = 14;

// The last recorded production D1 state (docs/release-evidence-record-2026-12-14.md
// § 4, the owner's 12-13 record): d1_migrations holds 0001–0013 and 0015;
// stripe_events exists but was made by hand, so 0014 is not in the ledger.
// The hand-made table is assumed to be 0014's own statement: the record does
// not give its columns. Whether production changed since 12-13 is unknown.
export const PRODUCTION_PREVIOUS = {
  record: "docs/release-evidence-record-2026-12-14.md § 4 (owner's 12-13 record)",
  ledger: [...Array.from({ length: 13 }, (_, i) => i + 1), 15],
  by_hand: ["0014_stripe_events.sql"],
};

// The 0010-era Worker's queries: the 0014-era probes minus the tables 0012–0014
// add, and minus the deliveries audit read, whose orphan row 0011 changes
// on purpose (REVIEWED_TRANSFORMS).
export const PROBES_0010_EXCLUDED = ["alert deliveries audit (admin)", "watched wallets + rescore queue", "api key lookup + usage", "stripe idempotency"];

/** @param {string[]} names file names (not paths) */
export function checkOrdering(names, retiredSlots = []) {
  const errors = [];
  const retired = new Set(retiredSlots.map(Number));
  const byNum = new Map();
  for (const n of names) {
    if (!n.endsWith(".sql")) continue;
    const m = NAME.exec(n);
    if (!m) { errors.push(`bad name: ${n} (want NNNN_lower_snake.sql)`); continue; }
    const num = Number(m[1]);
    if (retired.has(num)) errors.push(`retired slot ${pad(num)} is occupied by ${n}`);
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
    while (expect < num && retired.has(expect)) expect++;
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
function runProbes(db, probes = OLD_WORKER_PROBES) {
  const out = {};
  for (const [name, sql] of probes) {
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
    const rows = allTyped(db, `SELECT ${cols.map(q).join(", ")} FROM ${q(t)}`);
    out[t] = { cols, pk, rows };
  }
  return out;
}
// INTEGER as BigInt, REAL as number: the storage class is part of the value,
// and an integer past 2^53 is read exactly instead of throwing or rounding.
function allTyped(db, sql) {
  const st = db.prepare(sql);
  st.setReadBigInts(true);
  return st.all().map((r) => ({ ...r }));
}

// ── Schema comparison (#82: constraints survive table rebuilds) ─────────
function stripComments(sql) { return String(sql ?? "").replace(/--[^\n]*/g, ""); }
function checkClauses(sql) {
  const out = [];
  const s = stripComments(sql);
  const re = /\bCHECK\s*\(/gi;
  let m;
  while ((m = re.exec(s))) {
    let i = m.index + m[0].length, depth = 1;
    const start = i;
    while (i < s.length && depth) { if (s[i] === "(") depth++; else if (s[i] === ")") depth--; i++; }
    out.push(s.slice(start, i - 1).replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")").trim());
  }
  return out;
}
/**
 * Per table, the constraint facts a rebuild must keep, as readable strings.
 * @returns {Record<string, Set<string>>}
 */
export function schemaFacts(db) {
  const out = {};
  const T = "FROM sqlite_master m WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%'";
  const tables = db.prepare(`SELECT m.name, m.sql ${T}`).all();
  for (const { name, sql } of tables) {
    const f = new Set();
    for (const c of checkClauses(sql)) f.add(`check ${c}`);
    if (/\bAUTOINCREMENT\b/i.test(stripComments(sql))) f.add("AUTOINCREMENT");
    out[name] = f;
  }
  // One statement per pragma over every table: a schema has ~100 tables and
  // this runs before and after every migration.
  for (const c of db.prepare(`SELECT m.name AS t, p.* ${T.replace("FROM sqlite_master m", "FROM sqlite_master m, pragma_table_info(m.name) p")} ORDER BY m.name, p.cid`).all()) {
    const f = out[c.t];
    f.add(`column ${c.name} ${c.type || "(no type)"}${c.notnull ? " NOT NULL" : ""}`);
    if (c.dflt_value !== null) f.add(`column ${c.name} DEFAULT ${c.dflt_value}`);
    if (c.pk) f.add(`column ${c.name} PRIMARY KEY #${c.pk}`);
  }
  const fks = new Map();
  for (const k of db.prepare(`SELECT m.name AS t, p.* ${T.replace("FROM sqlite_master m", "FROM sqlite_master m, pragma_foreign_key_list(m.name) p")} ORDER BY m.name, p.id, p.seq`).all()) {
    const key = `${k.t}\u0000${k.id}`;
    if (!fks.has(key)) fks.set(key, { ...k, from: [], to: [] });
    fks.get(key).from.push(k.from); fks.get(key).to.push(k.to ?? "<pk>");
  }
  for (const k of fks.values()) {
    out[k.t].add(`foreign key (${k.from.join(", ")}) → ${k.table}(${k.to.join(", ")}) ON DELETE ${k.on_delete} ON UPDATE ${k.on_update}`);
  }
  const cols = new Map();
  for (const c of db.prepare(`SELECT i.name AS idx, x.name, x.coll, x.desc FROM sqlite_master m, pragma_index_list(m.name) i, pragma_index_xinfo(i.name) x
      WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND x.key = 1 ORDER BY i.name, x.seqno`).all()) {
    if (!cols.has(c.idx)) cols.set(c.idx, []);
    cols.get(c.idx).push(`${c.name ?? "<expr>"}${c.coll && c.coll !== "BINARY" ? ` COLLATE ${c.coll}` : ""}${c.desc ? " DESC" : ""}`);
  }
  const idxSql = Object.fromEntries(db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index'").all().map((r) => [r.name, r.sql]));
  for (const i of db.prepare(`SELECT m.name AS t, i.* ${T.replace("FROM sqlite_master m", "FROM sqlite_master m, pragma_index_list(m.name) i")}`).all()) {
    if (i.origin === "pk") continue; // the PRIMARY KEY columns above
    const c = (cols.get(i.name) ?? []).join(", ");
    const where = i.partial ? ` WHERE ${stripComments(idxSql[i.name]).replace(/^[\s\S]*?\bWHERE\b/i, "").replace(/\s+/g, " ").trim()}` : "";
    // Unique constraints are named by their columns (an autoindex name is
    // not stable); a plain index by its name, as readiness checks look it up.
    out[i.t].add(i.unique ? `unique (${c})${where}` : `index ${i.name} (${c})${where}`);
  }
  for (const tr of db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger'").all()) out[tr.tbl_name]?.add(`trigger ${tr.name}`);
  return out;
}
function sequences(db) {
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'sqlite_sequence'").get();
  if (!has) return {};
  return Object.fromEntries(allTyped(db, "SELECT name, seq FROM sqlite_sequence").map((r) => [r.name, r.seq]));
}
/**
 * Facts a pre-existing table had before the migration and lacks after it,
 * minus the reviewed ones; and AUTOINCREMENT counters that went back.
 */
export function compareFacts(beforeFacts, afterFacts, seqBefore, seqAfter, migration, reviewed, used, transforms = []) {
  const notes = [];
  for (const [t, facts] of Object.entries(beforeFacts)) {
    const now = afterFacts[t];
    if (!now) continue; // a lost table is reported by the count check, or was dropped empty on purpose
    // A reviewed drop takes the column's own facts with it; a reviewed rename
    // must keep them under the new name.
    const mine = transforms.filter((x) => x.migration === migration && x.table === t);
    const dropped = mine.filter((x) => x.rule === "drop").map((x) => x.column);
    const renamed = mine.filter((x) => x.rule && typeof x.rule === "object" && x.rule.rename);
    const word = (c) => new RegExp(`(^column |[(, ])${c.replace(/\W/g, "\\$&")}(?=[ ,)]|$)`, "g");
    for (const x of facts) {
      if (now.has(x)) continue;
      if (dropped.some((c) => x.startsWith(`column ${c} `))) continue;
      if (renamed.some((r) => now.has(x.replace(word(r.column), (_, p) => `${p}${r.rule.rename}`)))) continue;
      const ok = reviewed.find((r) => r.migration === migration && r.table === t && r.lost === x);
      if (ok) { used.add(ok); continue; }
      notes.push(`table ${t}: lost ${x} (not in REVIEWED_CONSTRAINT_CHANGES)`);
    }
    if (t in seqBefore && seqBefore[t] > 0n && !(seqAfter[t] >= seqBefore[t])) {
      notes.push(`table ${t}: AUTOINCREMENT counter went back from ${seqBefore[t]} to ${seqAfter[t] ?? "none"}: a deleted id can be issued again`);
    }
  }
  return notes;
}

/** Normalised sqlite_master: one line per table, index, trigger and view. */
export function schemaOf(db) {
  return db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all()
    .map((r) => `${r.type} ${r.name} on ${r.tbl_name}: ${stripComments(r.sql).replace(/\s+/g, " ").trim()}`);
}
/** Lines in one schema and not the other, by object name. */
export function diffSchema(a, b) {
  const A = new Set(a), B = new Set(b);
  const name = (l) => l.split(":")[0];
  return [...a.filter((l) => !B.has(l)).map((l) => `only in the first: ${name(l)}`),
    ...b.filter((l) => !A.has(l)).map((l) => `only in the second: ${name(l)}`)];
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
  if (typeof v === "bigint") return v.toString(); // INTEGER
  if (typeof v === "number" && Number.isInteger(v)) return `${v}.0`; // a REAL holding a whole number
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
          const v = tr.rule(r, before);
          if (rowKey({ v }, ["v"]) !== rowKey({ v: r[c] }, ["v"])) used.add(tr);
          e[to] = v;
        } else e[to] = r[c];
      }
      return e;
    });
    const newCols = compare.map(([, to]) => to);
    const actual = allTyped(db, `SELECT ${newCols.map(q).join(", ")} FROM ${q(t)}`);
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
 * @param {{seeds?: typeof SEED_STAGES, baseline?: number, fixturesDir?: string, baselineViolations?: string[],
 *          transforms?: typeof REVIEWED_TRANSFORMS, constraintChanges?: typeof REVIEWED_CONSTRAINT_CHANGES,
 *          probes?: typeof OLD_WORKER_PROBES, prepare?: (db: DatabaseSync, seed: (file: string) => void) => void}} [opts]
 *   prepare builds the state before the first migration in the list (used for
 *   production's previous schema); seeds then only holds the later stages.
 * @returns {{errors: string[], steps: {name: string, ok: boolean, notes: string[]}[], tables: number,
 *            compared: number, uncompared: string[], schema: string[]}}
 */
export function checkPopulatedUpgrade(migrations, opts = {}) {
  const seeds = opts.seeds ?? SEED_STAGES;
  const baseline = opts.baseline ?? BASELINE;
  const fixturesDir = opts.fixturesDir ?? FIXTURES;
  const num = (m) => Number(m.slice(0, 4));
  // Entries at or below the baseline were checked by a run with a lower
  // baseline. The repository's own lists also skip files not in this set (a
  // run over a prefix of migrations/); that each of their entries names a file
  // that exists is checked against the whole directory (reviewedListsName).
  const names = new Set(migrations.map((m) => m.name));
  const scope = (list, given) => list.filter((x) => num(x.migration) > baseline && (given || names.has(x.migration)));
  const transforms = scope(opts.transforms ?? REVIEWED_TRANSFORMS, !!opts.transforms);
  const reviewedSchema = scope(opts.constraintChanges ?? REVIEWED_CONSTRAINT_CHANGES, !!opts.constraintChanges);
  const probeList = opts.probes ?? OLD_WORKER_PROBES;
  const used = new Set();
  const seen = new Set(), populated = new Set(); // tables present / with rows before a candidate
  let compared = 0;
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  const errors = [];
  const steps = [];
  const pending = [...seeds].sort((a, b) => a.after - b.after);
  const seed = (file) => {
    try { db.exec(readFileSync(path.join(fixturesDir, file), "utf8")); }
    catch (e) { errors.push(`seed ${file}: ${e.message}`); }
  };
  const seedThrough = (n) => {
    while (pending.length && pending[0].after <= n) seed(pending.shift().file);
  };
  if (opts.prepare) {
    try { opts.prepare(db, seed); }
    catch (e) { errors.push(`prepare: ${e.message}`); }
  }

  let before = null, probes = null;
  let factsAfter = null; // seeds add rows, never schema, so the last migration's facts are the next one's
  for (let i = 0; i < migrations.length; i++) {
    const m = migrations[i];
    const n = num(m.name);
    // Seed every stage whose cut-off lies before this migration.
    seedThrough(n - 1);
    if (n > baseline && before === null) {
      before = counts(db);
      probes = runProbes(db, probeList);
      // A baseline may hold a known legacy violation the next migration repairs
      // (0010's orphaned delivery, repaired by 0011): opts.baselineViolations
      // names the tables; any other violation, or none where one is named, fails.
      const expectV = [...(opts.baselineViolations ?? [])].sort().join();
      const fk = [...new Set(db.prepare("PRAGMA foreign_key_check").all().map((r) => r.table))].sort().join();
      const bad = health(db).filter((b) => !(expectV && b.startsWith("foreign_key_check:") && fk === expectV));
      if (expectV && fk !== expectV) bad.push(`expected foreign_key_check violations in ${expectV}, found ${fk || "none"}`);
      if (bad.length) errors.push(...bad.map((b) => `baseline: ${b}`));
      for (const [p, v] of Object.entries(probes)) if (v.startsWith("ERROR")) errors.push(`baseline probe "${p}": ${v}`);
    }
    const notes = [];
    let rows = null, facts = null, seq = null;
    if (before) {
      rows = snapshot(db);
      facts = factsAfter ?? schemaFacts(db);
      seq = sequences(db);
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
      factsAfter = schemaFacts(db);
      notes.push(...compareFacts(facts, factsAfter, seq, sequences(db), m.name, reviewedSchema, used, transforms));
      compared += Object.values(rows).reduce((n, v) => n + v.rows.length, 0);
      const p = runProbes(db, probeList);
      for (const [k, v] of Object.entries(probes)) {
        if (p[k] !== v) notes.push(`old-Worker probe "${k}" changed: ${p[k].startsWith("ERROR") ? p[k] : "different rows"}`);
      }
      errors.push(...notes.map((x) => `${m.name}: ${x}`));
    }
    steps.push({ name: m.name, ok: notes.length === 0, notes });
  }
  // Stages after the last migration in the set seed it (main once ended at
  // 0014); a stage for tables the set never creates is not applied.
  seedThrough(migrations.length ? num(migrations[migrations.length - 1].name) : 0);
  const applied = new Set(steps.filter((s) => s.ok || s.notes.length).map((s) => s.name));
  for (const tr of transforms) {
    if (used.has(tr)) continue;
    const why = applied.has(tr.migration) ? "matched no row or column" : "names a migration that was not applied";
    errors.push(`reviewed transform ${tr.migration} ${tr.table}.${tr.column} (${tr.issue ?? "no issue"}) ${why}: stale, remove it`);
  }
  for (const r of reviewedSchema) {
    if (used.has(r)) continue;
    const why = applied.has(r.migration) ? "matched no lost constraint" : "names a migration that was not applied";
    errors.push(`reviewed constraint change ${r.migration} ${r.table}: "${r.lost}" (${r.issue ?? "no issue"}) ${why}: stale, remove it`);
  }
  const tables = userTables(db).length;
  const schema = schemaOf(db);
  db.close();
  const uncompared = [...seen].filter((t) => !populated.has(t)).sort();
  return { errors, steps, tables, compared, uncompared, schema };
}

/** Entries of the reviewed lists whose migration is not a file in `names`. */
export function reviewedListsName(names) {
  const have = new Set(names);
  return [...REVIEWED_TRANSFORMS, ...REVIEWED_CONSTRAINT_CHANGES].filter((x) => !have.has(x.migration))
    .map((x) => `reviewed entry for ${x.migration} (${x.table}) names no file in migrations/: stale, remove it`);
}

/**
 * Production's previous schema (PRODUCTION_PREVIOUS), populated, then
 * wrangler's pending list applied with every populated-upgrade check. The
 * final schema must equal filename order's.
 * @param {{name: string, sql: string}[]} all every migration, filename order
 * @param {{byHandSql?: Record<string, string>, previous?: typeof PRODUCTION_PREVIOUS, referenceSchema?: string[]}} [opts]
 *   byHandSql replaces the statement assumed for a hand-made object (self-test);
 *   referenceSchema is filename order's final schema, if already computed
 */
export function checkProductionUpgrade(all, opts = {}) {
  const prev = opts.previous ?? PRODUCTION_PREVIOUS;
  const n = (m) => Number(m.name.slice(0, 4));
  const recorded = new Set(prev.ledger);
  const errors = [];
  const missing = prev.ledger.filter((x) => !all.some((m) => n(m) === x));
  if (missing.length) {
    errors.push(`production record names slot(s) with no file: ${missing.map(pad).join(", ")}`);
    return { errors, steps: [], tables: 0, compared: 0, uncompared: [], schema: [], prior: [], pending: [] };
  }
  const prior = all.filter((m) => recorded.has(n(m)));
  const pendingList = all.filter((m) => !recorded.has(n(m))); // what wrangler runs next, in filename order
  const lastPrior = Math.max(...prev.ledger);
  // Seed stages keep their place: those at or below the last recorded slot are
  // loaded while the previous state is built, the rest during the pending list.
  const early = SEED_STAGES.filter((s) => s.after < lastPrior);
  const late = SEED_STAGES.filter((s) => s.after >= lastPrior);
  const prepare = (db, seed) => {
    const stages = [...early];
    const seedThrough = (k) => { while (stages.length && stages[0].after <= k) seed(stages.shift().file); };
    const done = new Set();
    for (const m of prior) {
      // The hand-made objects come where the recorded files leave a gap.
      for (const h of prev.by_hand) {
        if (Number(h.slice(0, 4)) < n(m) && !done.has(h)) {
          seedThrough(Number(h.slice(0, 4)) - 1);
          db.exec(opts.byHandSql?.[h] ?? all.find((x) => x.name === h).sql);
          done.add(h);
        }
      }
      seedThrough(n(m) - 1);
      db.exec(m.sql);
    }
    seedThrough(lastPrior);
  };
  const r = checkPopulatedUpgrade(pendingList, { prepare, seeds: late, baseline: 0 });
  const diff = diffSchema(r.schema, opts.referenceSchema ?? checkPopulatedUpgrade(all).schema);
  return {
    ...r,
    errors: [...errors, ...r.errors, ...diff.map((d) => `final schema differs from filename order: ${d}`)],
    prior: prior.map((m) => m.name), pending: pendingList.map((m) => m.name),
  };
}

/** Every file in filename order on an empty database (the separate empty case). */
export function checkEmptyDatabase(all) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  const errors = [];
  for (const m of all) {
    try { db.exec(m.sql); }
    catch (e) { errors.push(`${m.name}: failed on an empty database: ${e.message}`); break; }
  }
  errors.push(...health(db).map((h) => `empty database: ${h}`));
  const rows = Object.entries(counts(db)).filter(([, c]) => c > 0);
  const schema = schemaOf(db);
  db.close();
  return { errors, schema, seededBy: rows.map(([t, c]) => `${t}=${c}`) };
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

// Read the literal seed declaration from a Git blob, without importing or
// evaluating candidate JavaScript. Unknown syntax is a rehearsal error.
export function parseCandidateSeedStages(source) {
  const match = source.match(/^export const SEED_STAGES = \[\s*\n([\s\S]*?)^\];\s*$/m);
  if (!match) throw new Error("missing literal SEED_STAGES declaration");
  const stages = [], names = new Set();
  for (const line of match[1].split("\n")) {
    if (!line.trim() || /^\s*\/\//.test(line)) continue;
    const m = line.match(/^\s*\{ after: (\d+), file: "(populated-\d{4}(?:-[a-z0-9-]+)?\.sql)" \},\s*$/);
    if (!m || Number(m[1]) !== Number(m[2].slice(10, 14))) throw new Error(`invalid literal seed stage: ${line.trim()}`);
    if (names.has(m[2])) throw new Error(`duplicate seed stage ${m[2]}`);
    names.add(m[2]); stages.push({ after: Number(m[1]), file: m[2] });
  }
  if (!stages.length) throw new Error("empty SEED_STAGES declaration");
  return stages;
}

/** Compose fixture changes relative to each head's merge-base. Existing main
 * stages cannot be silently removed or moved. Identical copies are harmless;
 * conflicting independent edits require an explicit integration decision.
 * read(ref, path) returns exact Git blob text, and never executes branch code.
 */
export function composeCandidateFixtures(base, heads, read, contains) {
  const cache = new Map(), errors = [];
  const readStages = (ref) => {
    if (!cache.has(ref)) {
      try {
        const stages = parseCandidateSeedStages(read(ref, "test/migrations-order.mjs"));
        cache.set(ref, new Map(stages.map(s => [s.file, { ...s, sql: read(ref, `test/fixtures/migrations/${s.file}`), ref }])));
      } catch (e) { throw new Error(`seed fixtures at ${ref}: ${e.message}`); }
    }
    return cache.get(ref);
  };
  const fixture = new Map(readStages(base));
  for (const { pr, sha, mergeBase } of heads) {
    const old = readStages(mergeBase), next = readStages(sha);
    for (const [file, s] of old) {
      if (!next.has(file) || next.get(file).after !== s.after) errors.push(`#${pr}: removes or moves seed stage ${file}`);
    }
    for (const [file, s] of fixture) {
      if (s.ref !== base && contains(s.ref, sha) && !next.has(file)) errors.push(`#${pr}: removes stacked seed stage ${file}`);
    }
    for (const [file, s] of next) {
      const before = old.get(file), prev = fixture.get(file);
      const stacked = prev && prev.ref !== base && contains(prev.ref, sha);
      if (!stacked && before && before.sql === s.sql && before.after === s.after) continue;
      if (prev && prev.sql === s.sql && prev.after === s.after) continue;
      if (prev && (prev.after !== s.after || (prev.sql !== before?.sql && !stacked))) {
        errors.push(`#${pr}: conflicting seed fixture ${file} (already selected from ${prev.ref})`);
        continue;
      }
      fixture.set(file, s);
    }
  }
  // Keep the relative order of every ref's same-cutoff stages. Do not silently
  // move a newly added fixture ahead of or behind one it depends on.
  const stages = [...fixture.values()].sort((a, b) => a.after - b.after);
  const positions = new Map(stages.map((s, i) => [s.file, i]));
  for (const ref of [base, ...heads.map(h => h.sha)]) {
    const ordered = [...readStages(ref).values()].sort((a, b) => a.after - b.after);
    for (let i = 1; i < ordered.length; i++) if (ordered[i-1].after === ordered[i].after && positions.get(ordered[i-1].file) > positions.get(ordered[i].file)) {
      errors.push(`seed stage order conflict at ${ref}: ${ordered[i-1].file} before ${ordered[i].file}`);
    }
  }
  return { stages, errors };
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
    if (m.status === "retired") {
      const occupied = [...files.keys()].filter((n) => n.slice(0, 4) === m.slot);
      rows.push({ slot: m.slot, file: m.file, index_pr: m.pr ?? null, carrier: null,
        retired: true, squatters: occupied.map((n) => `${n} (${files.get(n).from})`), other_numbers: [], ok: !occupied.length });
      if (occupied.length) errors.push(`index ${m.slot}: retired slot occupied by ${occupied.join(", ")}`);
      continue;
    }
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

// ── Fixture document (docs/dev/migration-fixtures.md) ─────────────────────
export const DOC = "docs/dev/migration-fixtures.md";
/** What the document must say: each seed stage on a line with its version, and the production record. */
export function fixtureDocMissing(text) {
  const lines = text.split("\n");
  const missing = [];
  for (const s of SEED_STAGES) {
    if (!lines.some((l) => l.includes(`test/fixtures/migrations/${s.file}`) && l.includes(pad(s.after)))) missing.push(`seed ${s.file} after ${pad(s.after)}`);
  }
  if (!lines.some((l) => l.includes("BASELINE") && l.includes(pad(BASELINE)))) missing.push(`BASELINE ${pad(BASELINE)}`);
  const ledger = PRODUCTION_PREVIOUS.ledger;
  const runs = `${pad(ledger[0])}–${pad(13)}, ${pad(15)}`;
  if (!text.includes(runs)) missing.push(`production ledger ${runs}`);
  for (const h of PRODUCTION_PREVIOUS.by_hand) if (!text.includes(h)) missing.push(`by hand ${h}`);
  return missing;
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
  ok(checkOrdering(["0001_init.sql", "0003_next.sql"], ["0002"]).errors.length === 0, "an explicitly retired gap is allowed");
  ok(checkOrdering(["0001_init.sql", "0004_next.sql"], ["0002"]).errors.some((e) => /expected 0003/.test(e)), "retirement does not conceal another missing slot");
  ok(checkOrdering(["0001_init.sql", "0002_reused.sql", "0003_next.sql"], ["0002"]).errors.some((e) => /retired slot 0002 is occupied/.test(e)), "a retired prefix cannot be used");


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
    const keep = checkPopulatedUpgrade([...all, { name: next, sql: rebuild("registry_names", "value = value WHERE 0") }]).errors;
    ok(keep.every((e) => !/table registry_names: row/.test(e)), "a rebuild that keeps every value is not reported as a value change");
    ok(keep.some((e) => /table registry_names: lost trigger /.test(e)) && keep.some((e) => /table registry_names: lost check /.test(e))
       && keep.some((e) => /table registry_names: lost AUTOINCREMENT/.test(e)),
       "…but the same CREATE TABLE AS SELECT rebuild is reported for the triggers, CHECKs and AUTOINCREMENT it loses");
    const full = checkPopulatedUpgrade(all);
    ok(full.uncompared.length > 0 && !full.uncompared.includes("job_runs") && full.uncompared.includes("chain_checkpoints"),
       "tables with no seeded rows are reported as not compared");
    // #82: a later migration that guards or alters an unseeded table fails.
    ok(changedTables("CREATE TABLE a (x); CREATE TRIGGER t BEFORE INSERT ON b BEGIN SELECT 1; END; ALTER TABLE c ADD COLUMN y; CREATE INDEX i ON d (x);").join() === "b,c",
       "changedTables: a trigger or ALTER on an existing table counts; a new table and a plain index do not");
    const unseeded = checkPopulatedUpgrade([...all, { name: next, sql: "ALTER TABLE chain_checkpoints ADD COLUMN fixture_note TEXT;" }]);
    ok(unseeded.errors.some((e) => e.startsWith(`${next}: changes table chain_checkpoints, which has no seeded rows`)),
       "a migration that alters a table with no seeded rows fails, named");
    ok(full.errors.length === 0 && ["cap_observations", "fdv_observations", "model_transitions"].every((t) => !full.uncompared.includes(t)),
       "every table a later migration guards or alters is seeded before it (cap/fdv before 0042, model_transitions before 0025)");
  }
  console.log("schema facts, precision and identifiers (#82, #594)");
  {
    // CREATE statements as they stand at 0014, for rebuilds that edit one clause.
    const d = new DatabaseSync(":memory:");
    for (const m of main) d.exec(m.sql);
    const creates = Object.fromEntries(d.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all().map((r) => [r.name, r.sql]));
    const createOf = (t) => creates[t];
    const rebuildEdit = (t, edit, insert = `INSERT INTO ${t}_rb SELECT * FROM ${t};`) =>
      `${edit(createOf(t)).replace(new RegExp(`CREATE TABLE\\s+"?${t}"?`), `CREATE TABLE ${t}_rb`)};
       ${insert} DROP TABLE ${t}; ALTER TABLE ${t}_rb RENAME TO ${t};`;
    d.close();
    const lost = (label, sql, re) => {
      const r = add("0015_schema.sql", sql);
      ok(r.errors.some((e) => re.test(e)), `${label} fails${r.errors.some((e) => re.test(e)) ? "" : ` (got: ${r.errors.join("; ") || "no error"})`}`);
    };
    lost("a rebuild that drops a CHECK (stripe_events.state)",
      rebuildEdit("stripe_events", (s) => s.replace(/CHECK \(state IN \('processing', 'done'\)\)/, "")),
      /table stripe_events: lost check state IN \('processing', 'done'\)/);
    lost("a rebuild that drops NOT NULL from an idempotency claim (stripe_events.claim_token)",
      rebuildEdit("stripe_events", (s) => s.replace(/claim_token\s+TEXT NOT NULL/, "claim_token TEXT")),
      /table stripe_events: lost column claim_token TEXT NOT NULL/);
    lost("a CREATE TABLE AS SELECT rebuild loses the ON DELETE CASCADE foreign key (api_key_usage → api_keys)",
      "CREATE TABLE api_key_usage_rb AS SELECT * FROM api_key_usage; DROP TABLE api_key_usage; ALTER TABLE api_key_usage_rb RENAME TO api_key_usage;",
      /table api_key_usage: lost foreign key \(key_id\) → api_keys\(id\) ON DELETE CASCADE/);
    lost("…and its composite primary key", "CREATE TABLE api_key_usage_rb AS SELECT * FROM api_key_usage; DROP TABLE api_key_usage; ALTER TABLE api_key_usage_rb RENAME TO api_key_usage;",
      /table api_key_usage: lost column day PRIMARY KEY #2/);
    lost("a dropped unique index (api_keys.key_hash, the key lookup)", "DROP INDEX idx_api_keys_hash;",
      /table api_keys: lost unique \(key_hash\)/);
    lost("a rebuild that drops a table UNIQUE (watched_wallets user_id, wallet)",
      rebuildEdit("watched_wallets", (s) => s.replace(/,\s*UNIQUE \(user_id, wallet\)/, "")),
      /table watched_wallets: lost unique \(user_id, wallet\)/);
    lost("a dropped plain index (alert_deliveries by rule)", "DROP INDEX idx_alert_deliveries_rule;",
      /table alert_deliveries: lost index idx_alert_deliveries_rule \(rule_id, fired_at DESC\)/);
    lost("a rebuild that changes a DEFAULT (intel_daily_aggregates.score_sum)",
      rebuildEdit("intel_daily_aggregates", (s) => s.replace(/score_sum\s+INTEGER NOT NULL DEFAULT 0/, "score_sum INTEGER NOT NULL DEFAULT 1")),
      /table intel_daily_aggregates: lost column score_sum DEFAULT 0/);
    lost("a rebuild that drops AUTOINCREMENT (health_scores)",
      rebuildEdit("health_scores", (s) => s.replace(/\s+AUTOINCREMENT/, "")), /table health_scores: lost AUTOINCREMENT/);
    lost("a rebuild that keeps AUTOINCREMENT but resets its counter below a deleted id (health_scores 5 → 4)",
      rebuildEdit("health_scores", (s) => s), /table health_scores: AUTOINCREMENT counter went back from 5 to 4/);
    const reviewedOk = { migration: "0015_schema.sql", table: "api_keys", lost: "unique (key_hash)", issue: "self-test" };
    ok(checkPopulatedUpgrade([...main, { name: "0015_schema.sql", sql: "DROP INDEX idx_api_keys_hash;" }], { constraintChanges: [reviewedOk] }).errors.length === 0,
       "a lost constraint listed in REVIEWED_CONSTRAINT_CHANGES passes");
    ok(checkPopulatedUpgrade([...main, { name: "0015_schema.sql", sql: "SELECT 1;" }], { constraintChanges: [reviewedOk] })
       .errors.some((e) => /reviewed constraint change 0015_schema.sql api_keys: "unique \(key_hash\)".*matched no lost constraint: stale/.test(e)),
       "a listed constraint change that matches nothing fails as stale");
    ok(reviewedListsName(loadDir(path.join(repoRoot, "migrations")).map((m) => m.name)).length === 0
       && reviewedListsName(main.map((m) => m.name)).some((e) => /0040_alert_store.sql/.test(e)),
       "every reviewed entry names a file in migrations/ (and one naming a missing file is reported)");

    // Precision: the storage class and every digit are compared.
    valueEdit("INTEGER requests rebuilt as REAL (same number, other storage class)",
      rebuildEdit("api_key_usage", (s) => s.replace(/requests\s+INTEGER/, "requests REAL"),
        "INSERT INTO api_key_usage_rb SELECT key_id, day, CAST(requests AS REAL) FROM api_key_usage;"),
      "api_key_usage", /column requests changed: 120 → 120\.0/);
    valueEdit("a 64-bit integer past 2^53 changed by one (read exactly, no crash)",
      "UPDATE intel_daily_aggregates SET score_sum = score_sum - 1 WHERE date = '2026-01-03';",
      "intel_daily_aggregates", /column score_sum changed: 9007199254740993 → 9007199254740992/);
    valueEdit("a REAL rounded to 6 places", "UPDATE health_scores SET raw_h_s = round(raw_h_s, 6);",
      "health_scores", /column raw_h_s changed: 50\.12345678901234 → 50\.123457/);
    valueEdit("millisecond timestamps truncated to seconds", "UPDATE alert_deliveries SET fired_at = fired_at / 1000 * 1000;",
      "alert_deliveries", /row \(id="dlv_queued"\) column fired_at changed: 1767300000123 → 1767300000000/);
    valueEdit("a TEXT date rewritten as a timestamp", "UPDATE intel_daily_aggregates SET date = date || 'T00:00:00Z';",
      "intel_daily_aggregates", /row \(date="2026-01-0\d", chain="\w+"\) removed/);
    valueEdit("NULL rewritten as an empty string", "UPDATE users SET email = '' WHERE email IS NULL;",
      "users", /row \(id="usr_dflt"\) column email changed: null → ""/);
    valueEdit("a stored DEFAULT rewritten (usr_dflt is_admin 0 → 1)", "UPDATE users SET is_admin = 1 WHERE id = 'usr_dflt';",
      "users", /row \(id="usr_dflt"\) column is_admin changed: 0 → 1/);
    // Identifiers and idempotency keys.
    valueEdit("an idempotency key re-cased (stripe event_id)", "UPDATE stripe_events SET event_id = upper(event_id);",
      "stripe_events", /row \(event_id="evt_test_done"\) removed/);
    valueEdit("AUTOINCREMENT ids renumbered by a rebuild",
      rebuildEdit("health_scores", (s) => s,
        "INSERT INTO health_scores_rb (wallet, score, loan_reliability, liquidity_provision, governance, account_age, raw_h_s, source_json, computed_at) SELECT wallet, score, loan_reliability, liquidity_provision, governance, account_age, raw_h_s, source_json, computed_at FROM health_scores ORDER BY computed_at DESC;"),
      "health_scores", /row \(id=\d\) column (wallet|score|computed_at) changed/);
  }

  console.log("0011 from a 0010 baseline (#82)");
  {
    const probes0010 = OLD_WORKER_PROBES.filter(([n]) => !PROBES_0010_EXCLUDED.includes(n));
    const from10 = (migs, o = {}) => checkPopulatedUpgrade(migs, { baseline: 10, probes: probes0010, baselineViolations: ["alert_deliveries"], ...o });
    const r = from10(main);
    const s11 = r.steps.find((s) => s.name.startsWith("0011_"));
    ok(r.errors.length === 0 && s11?.ok, `0011–0014 pass from a populated 0010 baseline: rows, values, constraints and 0010-era queries${r.errors.length ? ": " + r.errors.join("; ") : ""}`);
    const noT = from10(main, { transforms: [] });
    ok(noT.errors.some((e) => /^0011_alert_deliveries_audit.sql: table alert_deliveries: row \(id="dlv_orphan"\) column channel_id changed: "chn_deleted" → null/.test(e))
       && noT.errors.filter((e) => /table alert_deliveries: row/.test(e)).length === 1,
       "without the reviewed transform, 0011's one value change is reported (the orphan) and no other delivery differs");
    const noC = from10(main, { constraintChanges: [] });
    ok(["lost column channel_id TEXT NOT NULL", "lost foreign key (channel_id) → alert_channels(id) ON DELETE CASCADE"]
       .every((x) => noC.errors.some((e) => e.includes(`table alert_deliveries: ${x}`))) && noC.errors.length === 2,
       "without the reviewed schema changes, exactly 0011's two are reported (NOT NULL and the CASCADE on channel_id)");
    const m11 = main.find((m) => m.name.startsWith("0011_"));
    const variant = (edit) => main.map((m) => (m === m11 ? { name: m.name, sql: edit(m.sql) } : m));
    ok(from10(variant((s) => s.replace("LEFT JOIN alert_channels", "JOIN alert_channels"))).errors
       .some((e) => /0011_alert_deliveries_audit.sql: table alert_deliveries lost rows: 5 → 4/.test(e)),
       "a 0011 that inner-joins channels (dropping the orphan) fails: rows lost");
    ok(from10(variant((s) => s.replace(/CHECK \(status IN \('queued', 'sent', 'failed', 'suppressed'\)\)/, ""))).errors
       .some((e) => /table alert_deliveries: lost check status IN/.test(e)), "a 0011 without the status CHECK fails");
    ok(from10(variant((s) => s.replace("REFERENCES alert_rules(id) ON DELETE CASCADE", "REFERENCES alert_rules(id)"))).errors
       .some((e) => /table alert_deliveries: lost foreign key \(rule_id\) → alert_rules\(id\) ON DELETE CASCADE/.test(e)),
       "a 0011 that drops the rule cascade fails");
    ok(from10(variant((s) => s.replace("d.fired_at,", "CAST(d.fired_at / 1000 AS INTEGER) * 1000,"))).errors
       .some((e) => /row \(id="dlv_queued"\) column fired_at changed: 1767300000123 → 1767300000000/.test(e)),
       "a 0011 that truncates fired_at to seconds fails");
    ok(from10(variant((s) => s.replace("SELECT d.id, d.rule_id,", "SELECT 'x' || d.id, d.rule_id,"))).errors
       .some((e) => /table alert_deliveries: row \(id="dlv_sent"\) removed/.test(e)), "a 0011 that rewrites delivery ids fails, naming the id");

    // Behaviour of the rebuilt table, on the rows it copied.
    const db = new DatabaseSync(":memory:");
    db.exec("PRAGMA foreign_keys = ON;");
    for (const m of main.filter((x) => Number(x.name.slice(0, 4)) <= 11)) {
      if (m === m11) for (const s of SEED_STAGES.filter((x) => x.after === 10)) db.exec(readFileSync(path.join(FIXTURES, s.file), "utf8"));
      db.exec(m.sql);
    }
    const throws = (sql) => { try { db.exec(sql); return false; } catch { return true; } };
    const ins = (id, cols) => `INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES ('${id}', ${cols});`;
    const st = db.prepare("SELECT id, channel_id, fired_at, status FROM alert_deliveries ORDER BY id"); st.setReadBigInts(true);
    const rows = st.all();
    ok(rows.map((r) => r.id).join() === "dlv_failed,dlv_orphan,dlv_queued,dlv_sent,dlv_suppressed"
       && rows.find((r) => r.id === "dlv_queued").fired_at === 1767300000123n && rows.find((r) => r.id === "dlv_suppressed").status === "suppressed",
       "after 0011 every delivery id is present, with its ms timestamp as an INTEGER and its status");
    ok(throws(ins("dlv_x", "'rul_hf', 'chn_email', 'usr_pro', 1, 'delivered', '{}'")), "after 0011 the status CHECK still refuses an unknown status");
    ok(throws(ins("dlv_sent", "'rul_hf', 'chn_email', 'usr_pro', 1, 'sent', '{}'")), "after 0011 a duplicate delivery id is refused (primary key)");
    ok(throws("INSERT INTO alert_deliveries (id, rule_id, channel_id, user_id, fired_at, status, payload_json) VALUES ('dlv_y', 'rul_hf', NULL, NULL, 1, 'sent', '{}');"),
       "after 0011 user_id is still NOT NULL");
    ok(throws(ins("dlv_z", "'rul_hf', 'chn_nope', 'usr_pro', 1, 'sent', '{}'")), "after 0011 an unknown channel is refused (foreign key)");
    ok(!throws(ins("dlv_none", "'rul_hf', NULL, 'usr_pro', 1, 'suppressed', '{}'")), "after 0011 a suppression with no channel is recorded (channel_id NULL)");
    db.exec("DELETE FROM alert_channels WHERE id = 'chn_hook';");
    const failed = db.prepare("SELECT channel_id FROM alert_deliveries WHERE id = 'dlv_failed'").get();
    ok(failed && failed.channel_id === null, "after 0011 deleting a channel keeps its deliveries with channel_id NULL (ON DELETE SET NULL)");
    db.exec("DELETE FROM alert_rules WHERE id = 'rul_score';");
    const left = db.prepare("SELECT id FROM alert_deliveries ORDER BY id").all().map((r) => r.id).join();
    ok(left === "dlv_failed,dlv_none,dlv_orphan,dlv_sent", `after 0011 deleting a rule removes only its deliveries (ON DELETE CASCADE): ${left}`);
    ok(db.prepare("PRAGMA foreign_key_check").all().length === 0, "after 0011 and both deletes, foreign_key_check is clean");
    db.close();
  }

  console.log("production's previous schema, empty database, fixture document");
  {
    const all = loadDir(path.join(repoRoot, "migrations"));
    const populated = checkPopulatedUpgrade(all);
    const referenceSchema = populated.schema;
    const p = checkProductionUpgrade(all, { referenceSchema });
    ok(p.errors.length === 0 && p.prior.length === 14 && p.prior.at(-1) === "0015_account_identities.sql"
       && p.pending[0] === "0014_stripe_events.sql" && p.compared > 0,
       `from the recorded production state (0001–0013, 0015, stripe_events by hand) the pending list (0014 again, then 0016–) passes every check and ends at filename order's schema${p.errors.length ? ": " + p.errors.slice(0, 3).join("; ") : ""}`);
    const hand = all.find((m) => m.name === "0014_stripe_events.sql").sql.replace(/CHECK \(state IN \('processing', 'done'\)\)/, "");
    const drifted = checkProductionUpgrade(all, { referenceSchema, byHandSql: { "0014_stripe_events.sql": hand } });
    ok(drifted.errors.some((e) => /final schema differs from filename order: only in the first: table stripe_events/.test(e)),
       "a hand-made table that differs from its migration is kept by 0014's IF NOT EXISTS, and the final schema comparison names it");
    ok(checkProductionUpgrade(all, { previous: { ...PRODUCTION_PREVIOUS, ledger: [...PRODUCTION_PREVIOUS.ledger, 9999] } })
       .errors.some((e) => /production record names slot\(s\) with no file: 9999/.test(e)), "a production record naming a slot with no file fails");
    const empty = checkEmptyDatabase(all);
    ok(empty.errors.length === 0 && diffSchema(empty.schema, populated.schema).length === 0 && diffSchema(empty.schema, p.schema).length === 0,
       `every file applies to an empty database in filename order, and leaves the schema the populated and production-order runs leave${empty.errors.length ? ": " + empty.errors.join("; ") : ""}`);
    ok(checkEmptyDatabase([...all, { name: "0099_bad.sql", sql: "ALTER TABLE nope ADD COLUMN x;" }]).errors.some((e) => /0099_bad.sql: failed on an empty database/.test(e))
       && diffSchema(["table a on a: x"], ["table a on a: y", "index i on a: z"]).length === 3,
       "the empty-database case and the schema comparison can fail");
    const doc = readFileSync(path.join(repoRoot, DOC), "utf8");
    const missing = fixtureDocMissing(doc);
    ok(missing.length === 0, `${DOC} lists every seed stage with its version and the production record${missing.length ? ": missing " + missing.join("; ") : ""}`);
    ok(fixtureDocMissing(doc.replace(/populated-0027\.sql/g, "x.sql")).some((m) => /populated-0027.sql/.test(m)), "a seed stage missing from the document fails");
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
    const retiredIndex = { migrations: [{ slot: "0002", file: "0002_retired.sql", status: "retired" }] };
    ok(checkAllocation(retiredIndex, fl([])).errors.length === 0, "a retired allocation requires no file");
    for (const n of ["0002_retired.sql", "0002_reused.sql"]) {
      ok(checkAllocation(retiredIndex, fl([[n, "#123"]])).errors.some((e) => /retired slot occupied/.test(e)), `retired allocation rejects ${n}`);
    }
    const stale = checkAllocation(idx, fl([["0001_init.sql", "main"], ["0034_step_up.sql", "#360"], ["0034_risk_overrides.sql", "#364"]]));
    ok(stale.errors.some((e) => /index 0030: 0030_step_up.sql not carried.*found as 0034_step_up.sql/.test(e))
       && stale.errors.some((e) => /index 0034: also occupied by 0034_step_up.sql/.test(e))
       && stale.errors.some((e) => /0034_step_up.sql \(#360\) has no slot/.test(e)), "an unapplied renumber fails three ways");
    ok(checkAllocation(idx, fl([["0030_step_up.sql", "#360"], ["0034_risk_overrides.sql", "#364"]]))
       .errors.some((e) => /recorded on main but the base lacks it/.test(e)), "an index slot on main missing from the base fails");
  }
  console.log("candidate seed fixture composition");
  {
    const f = "populated-0010.sql", g = "populated-0021.sql", h = "populated-0010-extra.sql";
    const declare = files => `export const SEED_STAGES = [\n${files.map(file => `  { after: ${Number(file.slice(10, 14))}, file: "${file}" },`).join("\n")}\n];\n`;
    const refs = {
      base: { [f]: "baseline\n" }, one: { [f]: "edited\n", [g]: "new\n" },
      same: { [f]: "edited\n", [g]: "new\n" }, other: { [f]: "different\n" },
      stack: { [f]: "edited again\n", [g]: "new\n" }, removed: { [g]: "new\n" },
      revert: { [f]: "baseline\n", [g]: "new\n" }, dropStack: { [f]: "edited\n" },
      reversed: { [h]: "extra\n", [f]: "baseline\n" },
    };
    const read = (ref, file) => {
      if (file === "test/migrations-order.mjs") return declare(Object.keys(refs[ref]));
      const sql = refs[ref][path.basename(file)];
      if (sql === undefined) throw new Error("missing fixture");
      return sql;
    };
    const head = (sha, pr = 1, mergeBase = "base") => ({ sha, pr, mergeBase });
    const contains = (a, b) => a === "one" && ["stack", "revert", "dropStack"].includes(b);
    const compose = (...heads) => composeCandidateFixtures("base", heads, read, contains);
    const one = compose(head("one"));
    ok(one.errors.length === 0 && one.stages[0].sql === "edited\n" && one.stages[1].file === g && one.stages[1].ref === "one", "candidate fixture changes and new stages are applied from exact blobs");
    ok(compose(head("one"), head("same", 2)).errors.length === 0, "identical fixture copies in unrelated PRs are accepted");
    ok(compose(head("one"), head("other", 2)).errors.some(e => /conflicting seed fixture/.test(e)), "divergent fixture edits from separate PRs fail");
    const stack = compose(head("one"), head("stack", 2));
    ok(stack.errors.length === 0 && stack.stages[0].sql === "edited again\n", "a later stacked fixture edit is carried");
    ok(compose(head("one"), head("revert", 2)).stages[0].sql === "baseline\n", "a stacked reversion to the base fixture is not ignored");
    ok(compose(head("one"), head("dropStack", 2)).errors.some(e => /removes stacked seed stage/.test(e)), "a stacked removal of a new fixture fails");
    ok(compose(head("removed")).errors.some(e => /removes or moves seed stage/.test(e)), "candidate removal of an existing stage fails");
    ok(compose(head("reversed")).errors.some(e => /seed stage order conflict/.test(e)), "same-cutoff ordering conflict fails");
    const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
    ok(throws(() => parseCandidateSeedStages(declare([f, f])), /duplicate seed stage/), "duplicate fixture declarations fail");
    ok(throws(() => parseCandidateSeedStages(declare([f]).replace("after: 10", "after: 11")), /invalid literal seed stage/), "stage cutoff must agree with filename");
    ok(throws(() => parseCandidateSeedStages(declare([f]).replace(f, "../escape.sql")), /invalid literal seed stage/), "unsafe fixture paths fail");
    ok(throws(() => composeCandidateFixtures("base", [], (ref, file) => file.endsWith(".mjs") ? declare([f]) : (() => { throw new Error("missing fixture"); })(), contains), /seed fixtures at base: missing fixture/), "missing seed blobs fail with ref context");
    ok(JSON.stringify(parseCandidateSeedStages(readFileSync(fileURLToPath(import.meta.url), "utf8"))) === JSON.stringify(SEED_STAGES), "literal parser matches the actual declared stage list");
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
