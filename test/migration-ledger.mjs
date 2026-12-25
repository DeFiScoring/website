#!/usr/bin/env node
// The D1 migration ledger (d1_migrations) under rerun, failure and a missing
// row (#595). Two levels:
//
//   1. The real tool: `wrangler d1 migrations apply --local` through
//      scripts/workerd-harness.mjs (workerd's D1, the lockfile's wrangler),
//      into a temp directory. Full apply; rerun after a later chain is added
//      to the registry; a file that fails at its last statement, then the
//      corrected file; and "applied but not recorded" for 0017 and for 0008.
//   2. Every migration, at the node:sqlite level, on a populated fixture that
//      has evolved since the files first ran: delete the file's ledger row and
//      apply it again exactly as wrangler does (the file and the ledger INSERT
//      in one transaction). The outcome must be the one in EXPECTED below:
//      "refused" (an error; nothing written) or "replayed" (no error; every
//      pre-existing row and every table's row count unchanged). A file that
//      replays and writes is listed in NOT_REPLAY_SAFE with its issue.
//
// Offline: the harness sets CLOUDFLARE_CF_FETCH_ENABLED=false, and nothing
// here names a remote database. Usage: node test/migration-ledger.mjs
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { workdir, migrationsCli, d1ExecuteCli, setMigrationsDir, migrationFiles, WR_ENV } from "../scripts/workerd-harness.mjs";
import { SEED_STAGES, snapshot, compareRows } from "./migrations-order.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const FIXTURES = path.join(here, "fixtures", "migrations");
const FILES = migrationFiles().map((f) => path.basename(f));

// Outcome of "ledger row removed, tool rerun", per file on main. A file added
// later must be classified here: an unlisted file fails the check.
export const REFUSED = new Set([
  "0008_address_book.sql",        // ALTER TABLE wallet_connections ADD COLUMN tags: duplicate column
  "0009_admin.sql",               // ALTER TABLE users ADD COLUMN suspended_at: duplicate column
  "0010_alert_webhooks.sql",      // ALTER TABLE alert_channels ADD COLUMN secret: duplicate column
  "0015_account_identities.sql",  // CREATE UNIQUE INDEX idx_wallet_connections_owner: already exists
  "0028_admin_audit_durable.sql", // ALTER TABLE admin_audit_log ADD COLUMN reason: duplicate column
  "0030_step_up.sql",             // ALTER TABLE admin_audit_log ADD COLUMN step_up_json: duplicate column (#359)
  "0048_override_conditions.sql", // ALTER TABLE risk_overrides ADD COLUMN condition_code: duplicate column (#525)
  "0077_snapshot_selection_version.sql", // ALTER TABLE rank_snapshots ADD COLUMN selection_version: duplicate column (#169)
  "0038_endpoint_hosting.sql",    // ALTER TABLE provider_endpoints ADD COLUMN hosting: duplicate column
  "0047_risk_snapshot_integrity.sql", // ALTER TABLE risk_snapshot_pointer_events ADD COLUMN kind: duplicate column (#179)
]);
// Files that replay without error AND write rows on an evolved registry.
// 0017: owner decision of 2026-12-16 in #595 is A + C. The applied bytes stay
// as they are (#472, #575 pin them), the file is listed here as not safe to
// execute twice, and the retry procedure in docs/release-publisher.md § 7
// forbids executing a migration whose objects exist without its ledger row.
// From migration 0043 on, test/migration-seed-keys.mjs requires a seed that
// selects from a table to name that table's keys literally (option C).
export const NOT_REPLAY_SAFE = {
  "0017_provider_registry.sql": {
    issue: "#595",
    // per later chain: alchemy, moralis and etherscan endpoints (registered,
    // traffic 0), their seven capabilities, and three endpoint version rows
    // dated valid_from 0, before the chain existed
    writes: { provider_endpoint_capabilities: 7, provider_endpoints: 3, provider_registry_versions: 3 },
    drops: [],
  },
  // 0011 rebuilds alert_deliveries in its own shape. Since 0040 widened that
  // table (#623, #228), a second execution of 0011 drops 0040's eight columns
  // and every value in them, with no error and no row lost. Listed so the
  // retry procedure (release-publisher § 7) never reruns it.
  "0011_alert_deliveries_audit.sql": {
    issue: "#595, #623",
    writes: {},
    drops: ["alert_deliveries.attempt", "alert_deliveries.claimed_at", "alert_deliveries.event_id", "alert_deliveries.message_id",
      "alert_deliveries.next_at", "alert_deliveries.reason", "alert_deliveries.row_json", "alert_deliveries.until_at"],
  },
};
// "table T: column C was dropped or renamed …" notes → ["T.C", …], sorted.
const droppedColumns = (notes) => notes.map((n) => /^table (\S+): column (\S+) was dropped or renamed/.exec(n))
  .filter(Boolean).map((m) => `${m[1]}.${m[2]}`).sort();

let passed = 0, failed = 0;
function check(cond, msg, detail) {
  if (cond) { passed++; console.log(`PASS  ${msg}`); }
  else { failed++; console.log(`FAIL  ${msg}${detail ? `\n      ${String(detail).split("\n").join("\n      ")}` : ""}`); }
  return cond;
}

// A later chain an operator might add after 0017 ran: paused, with its own
// version row, valid from 10000 (after the seed's valid_from 0).
const LATER_CHAIN = `INSERT INTO chains (id, family, expected_network_id, native_unit, status, created_at, updated_at)
  VALUES ('ledgertest', 'evm', 'eip155:990001', 'ETH', 'paused', 10000, 10000);
INSERT INTO provider_registry_versions (entity_type, entity_id, version, snapshot_json, actor_id, actor_label, reason, valid_from)
  VALUES ('chain', 'ledgertest', 1, '{"family":"evm","status":"paused"}', 'system:fixture', 'fixture', 'synthetic later chain (#595)', 10000);`;

function counts(db) {
  const out = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name").all()) {
    out[name] = Number(db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n);
  }
  return out;
}
function countDiff(a, b) {
  const d = {};
  for (const t of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) if ((a[t] ?? -1) !== (b[t] ?? -1)) d[t] = (b[t] ?? 0) - (a[t] ?? 0);
  return d;
}

// ── Level 2: every file, node:sqlite ───────────────────────────────────────
const LEDGER_DDL = "CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)";
function applyLikeWrangler(db, name) {
  const sql = fs.readFileSync(path.join(ROOT, "migrations", name), "utf8");
  db.exec("BEGIN");
  try {
    db.exec(sql);
    db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(name);
    db.exec("COMMIT");
    return null;
  } catch (e) {
    db.exec("ROLLBACK");
    return e.message;
  }
}
/** All migrations applied with their seed stages, a ledger, and a later chain. */
function evolvedDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(LEDGER_DDL);
  const stages = [...SEED_STAGES].sort((a, b) => a.after - b.after);
  for (const name of FILES) {
    const n = Number(name.slice(0, 4));
    while (stages.length && stages[0].after < n) db.exec(fs.readFileSync(path.join(FIXTURES, stages.shift().file), "utf8"));
    const err = applyLikeWrangler(db, name);
    if (err) throw new Error(`evolved fixture: ${name}: ${err}`);
  }
  for (const s of stages) db.exec(fs.readFileSync(path.join(FIXTURES, s.file), "utf8"));
  db.exec(LATER_CHAIN);
  return db;
}

function levelTwo() {
  console.log("── every migration: ledger row removed, file applied again (node:sqlite, evolved fixture)");
  const outcomes = {};
  for (const name of FILES) {
    const db = evolvedDb();
    db.prepare("DELETE FROM d1_migrations WHERE name = ?").run(name);
    const before = snapshot(db), c0 = counts(db);
    const err = applyLikeWrangler(db, name);
    const c1 = counts(db);
    const ledger = Number(db.prepare("SELECT COUNT(*) AS n FROM d1_migrations WHERE name = ?").get(name).n);
    const changed = compareRows(db, before, name, [], new Set());
    const grew = countDiff(c0, c1);
    delete grew.d1_migrations;
    db.close();
    const outcome = err ? "refused" : "replayed";
    outcomes[name] = { outcome, err, grew, changed };
    const expected = REFUSED.has(name) ? "refused" : "replayed";
    if (outcome === "refused") {
      check(expected === "refused" && ledger === 0 && !Object.keys(grew).length && !changed.length,
        `${name}: refused (${err.slice(0, 70)}); nothing written, no ledger row`,
        expected !== "refused" ? `expected replayed; add it to REFUSED with the reason if this is intended` : JSON.stringify({ ledger, grew, changed }));
      continue;
    }
    const exc = NOT_REPLAY_SAFE[name];
    if (exc) {
      const drops = droppedColumns(changed);
      const other = changed.filter((n) => !/was dropped or renamed/.test(n));
      check(expected === "replayed" && JSON.stringify(grew) === JSON.stringify(exc.writes)
        && JSON.stringify(drops) === JSON.stringify([...exc.drops].sort()) && !other.length && ledger === 1,
        `${name}: replayed without error and ${drops.length ? `drops ${drops.length} column(s) (${drops.join(", ")})` : `writes ${JSON.stringify(grew)}`} on the evolved fixture: listed as not safe to execute twice (${exc.issue})`,
        `expected writes ${JSON.stringify(exc.writes)} drops ${JSON.stringify(exc.drops)}, got ${JSON.stringify(grew)} ${JSON.stringify(drops)}; other ${other.join("; ")}`);
    } else {
      check(expected === "replayed" && !Object.keys(grew).length && !changed.length && ledger === 1,
        `${name}: replayed with every pre-existing row and count unchanged`,
        expected !== "replayed" ? `expected refused, but it applied again` : `wrote ${JSON.stringify(grew)} ${changed.join("; ")} — list it in NOT_REPLAY_SAFE with an issue, or make it idempotent`);
    }
  }
  for (const n of [...REFUSED, ...Object.keys(NOT_REPLAY_SAFE)]) check(FILES.includes(n), `expected-outcome entry ${n} names a migration on this tree`);
  return outcomes;
}

// ── Level 1: the real tool ─────────────────────────────────────────────────
function stateDb(wd) {
  const dir = path.join(wd.dir, "state", "v3", "d1", "miniflare-D1DatabaseObject");
  const f = fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => x.endsWith(".sqlite") && x !== "metadata.sqlite") : [];
  if (f.length !== 1) throw new Error(`expected one local D1 file under ${dir}, found ${f.length}`);
  return path.join(dir, f[0]);
}
function readState(wd, fn) {
  const db = new DatabaseSync(stateDb(wd), { readOnly: true });
  try { return fn(db); } finally { db.close(); }
}
const ledgerNames = (db) => db.prepare("SELECT name FROM d1_migrations ORDER BY id").all().map((r) => r.name);
const fullSnapshot = (db) => ({ counts: counts(db), rows: snapshot(db) });

function levelOne() {
  console.log("── the real tool: wrangler d1 migrations apply --local");
  check(WR_ENV.CLOUDFLARE_CF_FETCH_ENABLED === "false", "harness disables Miniflare's cf.json fetch (no outbound request)");
  const wd = workdir();
  try {
    // (a) full apply
    const a = migrationsCli(wd);
    check(a.ok && JSON.stringify(a.applied) === JSON.stringify(FILES), `full apply: ${a.applied.length}/${FILES.length} files applied in order (${a.ms} ms)`, a.error);
    const ledger = readState(wd, ledgerNames);
    check(JSON.stringify(ledger) === JSON.stringify(FILES), "ledger lists exactly the migration files, in order", `ledger: ${ledger.join(", ")}`);

    // (b) a later chain, then rerun: nothing applied, nothing changed
    const ins = d1ExecuteCli(wd, { command: LATER_CHAIN.replace(/\n/g, " ") });
    check(ins.ok, "a synthetic paused chain and its version row are added after 0017", ins.out.slice(-400));
    const s0 = readState(wd, fullSnapshot);
    const b = migrationsCli(wd);
    const s1 = readState(wd, (db) => ({ ...fullSnapshot(db), changed: compareRows(db, s0.rows, "rerun", [], new Set()) }));
    check(b.ok && b.applied.length === 0, "rerun with the ledger intact applies nothing", b.error || b.applied.join(", "));
    check(!Object.keys(countDiff(s0.counts, s1.counts)).length && !s1.changed.length,
      "rerun changes no row in any table, the later chain included", JSON.stringify(countDiff(s0.counts, s1.counts)) + " " + s1.changed.join("; "));

    // (c) a file that fails at its last statement, then the corrected file
    const next = `${String(Number(FILES[FILES.length - 1].slice(0, 4)) + 1).padStart(4, "0")}_ledger_probe.sql`;
    const staged = path.join(wd.dir, "migrations-probe");
    fs.mkdirSync(staged);
    for (const f of FILES) fs.copyFileSync(path.join(ROOT, "migrations", f), path.join(staged, f));
    const good = "CREATE TABLE ledger_probe (id TEXT PRIMARY KEY, note TEXT NOT NULL);\nINSERT INTO ledger_probe (id, note) VALUES ('p1', 'first');\nINSERT INTO chains (id, family, expected_network_id, native_unit, status, created_at, updated_at) VALUES ('probe', 'evm', 'eip155:990002', 'ETH', 'paused', 20000, 20000);\nINSERT INTO provider_registry_versions (entity_type, entity_id, version, snapshot_json, actor_id, actor_label, reason, valid_from) VALUES ('chain', 'probe', 1, '{}', 'system:fixture', 'fixture', 'probe chain (#595)', 20000);\n";
    fs.writeFileSync(path.join(staged, next), good + "INSERT INTO ledger_probe_missing (id) VALUES ('x');\n");
    setMigrationsDir(wd, staged);
    const c = migrationsCli(wd);
    check(!c.ok && c.failedAt === next, `a migration failing at its last statement fails at ${next}`, c.error || "it applied");
    const s2 = readState(wd, (db) => ({ ...fullSnapshot(db), ledger: ledgerNames(db),
      probe: !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'ledger_probe'").get(),
      chain: !!db.prepare("SELECT 1 FROM chains WHERE id = 'probe'").get() }));
    check(!s2.probe && !s2.chain && !s2.ledger.includes(next) && !Object.keys(countDiff(s1.counts, s2.counts)).length,
      "the failed file leaves no table, no row and no ledger entry", JSON.stringify({ probe: s2.probe, chain: s2.chain, diff: countDiff(s1.counts, s2.counts) }));
    fs.writeFileSync(path.join(staged, next), good);
    const d = migrationsCli(wd);
    check(d.ok && JSON.stringify(d.applied) === JSON.stringify([next]), "the corrected file applies, alone", d.error || d.applied.join(", "));
    const e = migrationsCli(wd);
    const s3 = readState(wd, (db) => ({ n: Number(db.prepare("SELECT COUNT(*) AS n FROM d1_migrations WHERE name = ?").get(next).n),
      rows: Number(db.prepare("SELECT COUNT(*) AS n FROM ledger_probe").get().n) }));
    check(e.ok && e.applied.length === 0 && s3.n === 1 && s3.rows === 1, "…exactly once: one ledger row, one probe row after another rerun", JSON.stringify(s3));
    setMigrationsDir(wd, path.join(ROOT, "migrations"));

    // (d) applied but not recorded, through the real tool: 0017 replays and
    //     writes for the later chains; 0008 is refused and writes nothing.
    for (const name of ["0017_provider_registry.sql", "0008_address_book.sql"]) {
      const del = d1ExecuteCli(wd, { command: `DELETE FROM d1_migrations WHERE name = '${name}'` });
      const t0 = readState(wd, fullSnapshot);
      const r = migrationsCli(wd);
      const t1 = readState(wd, (db) => ({ ...fullSnapshot(db), ledger: ledgerNames(db).includes(name),
        changed: compareRows(db, t0.rows, name, [], new Set()) }));
      const grew = countDiff(t0.counts, t1.counts); delete grew.d1_migrations;
      if (REFUSED.has(name)) {
        check(del.ok && !r.ok && r.failedAt === name && !t1.ledger && !Object.keys(grew).length && !t1.changed.length,
          `${name}, ledger row removed: the tool refuses it (${(r.error || "").slice(0, 60)}) and writes nothing`, JSON.stringify({ r, grew }));
      } else {
        // Both later chains (ledgertest, probe) gain the per-chain writes.
        const scaled = Object.fromEntries(Object.entries(NOT_REPLAY_SAFE[name].writes).map(([k, v]) => [k, v * 2]));
        check(del.ok && r.ok && JSON.stringify(r.applied) === JSON.stringify([name]) && t1.ledger
          && JSON.stringify(grew) === JSON.stringify(scaled) && !t1.changed.length,
          `${name}, ledger row removed: the tool replays it without error and writes ${JSON.stringify(grew)} for the two later chains (${NOT_REPLAY_SAFE[name].issue}, listed)`,
          JSON.stringify({ applied: r.applied, error: r.error, grew, changed: t1.changed }));
      }
    }
  } finally {
    fs.rmSync(wd.dir, { recursive: true, force: true });
  }
}

const t = Date.now();
levelTwo();
levelOne();
console.log(`\n${passed}/${passed + failed} migration-ledger checks passed (${((Date.now() - t) / 1000).toFixed(1)} s)`);
process.exitCode = failed ? 1 : 0;
