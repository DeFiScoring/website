#!/usr/bin/env node
// Applies the pending migrations to a local D1 that starts from production's
// recorded state, and optionally a second batch on top (#82, #1723).
//
//   node scripts/migration-rehearsal-d1.mjs [--batch <dir>] [--keep]
//
// --batch names a folder with a complete migrations/ of a later tree: every
// file of this tree, byte for byte, and the new ones. To make one:
//   node scripts/migration-candidates.mjs <PR@sha ...> --write-dir <dir>
//
// Steps: 0001-0013 and 0015 recorded, 0014's table made by hand and not
// recorded (test/fixtures/migrations/production-schema-2026-12-16.json), rows
// of the synthetic fixtures, the hand-written ledger row of runbook A step 3,
// then `wrangler d1 migrations apply`. After each batch: every file recorded,
// integrity and foreign keys clean, every earlier row unchanged in its earlier
// columns, readiness `ready`.
//
// Local simulator only: a placeholder database, --local on every command, no
// credentials and no stored login (childEnv). It says nothing about a remote
// D1, which has its own parser and limits. Takes about a minute.
// Exit 0: every check passed. Exit 1: a check or a command failed.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { childEnv } from "./restore-rehearsal-d1.mjs";
import { dumpSqlite, readiness } from "./schema-readiness.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2), bi = argv.indexOf("--batch");
const batchDir = bi >= 0 ? path.resolve(argv[bi + 1] ?? "") : null, keep = argv.includes("--keep");
const DB = "migration-rehearsal-local", CONFIG = "wrangler.json";
const MIGRATIONS = path.join(root, "migrations"), FIXTURES = path.join(root, "test/fixtures/migrations");
const list = (d) => fs.readdirSync(d).filter((f) => f.endsWith(".sql")).sort();

const work = fs.mkdtempSync(path.join(os.tmpdir(), "migration-rehearsal-")), live = path.join(work, "migrations");
let failures = 0;
const check = (name, ok, detail) => { if (!ok) failures++; console.log(`${ok ? "ok  " : "FAIL"}  ${name}${ok || !detail ? "" : `: ${detail}`}`); };

function wrangler(...args) {
  const r = spawnSync(process.execPath, [path.join(root, "node_modules/wrangler/bin/wrangler.js"), "d1", ...args, "--local", "-c", CONFIG], { cwd: work, env: childEnv(process.env, work), encoding: "utf8", timeout: 300000 });
  if (r.status !== 0) throw new Error(`wrangler d1 ${args.slice(0, 2).join(" ")} failed: ${String(r.stderr || r.stdout).trim().split("\n").slice(-6).join(" ").slice(0, 600)}`);
  return r.stdout;
}
const apply = () => wrangler("migrations", "apply", DB);
const put = (from, files) => { for (const f of files) fs.copyFileSync(path.join(from, f), path.join(live, f)); };
const dbFile = () => { const d = path.join(work, ".wrangler/state/v3/d1/miniflare-D1DatabaseObject"); return path.join(d, fs.readdirSync(d).find((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite")); };
// The seeds go in with foreign keys off: one row is a delivery whose channel is gone, which production's old schema allowed.
const seed = (f) => { const d = new DatabaseSync(dbFile(), { enableForeignKeyConstraints: false }); d.exec(fs.readFileSync(path.join(FIXTURES, f), "utf8")); d.close(); };

/** Row count and hash per table. With `earlier`, only its tables and its columns. */
function snapshot(earlier) {
  const db = new DatabaseSync(dbFile(), { readOnly: true }), tables = {};
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'").all()) {
    if (earlier && !earlier.tables[name]) continue;
    const columns = earlier?.tables[name].columns ?? db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name);
    const q = db.prepare(`SELECT ${columns.map((c) => `"${c}"`).join(", ")} FROM "${name}"`);
    q.setReadBigInts(true);
    const rows = q.all().map((r) => JSON.stringify(r, (_, v) => (typeof v === "bigint" ? `${v}n` : v))).sort();
    tables[name] = { columns, rows: rows.length, hash: crypto.createHash("sha256").update(rows.join("\n")).digest("hex") };
  }
  const out = { tables, foreignKeys: db.prepare("PRAGMA foreign_key_check").all().length, integrity: db.prepare("PRAGMA integrity_check").get().integrity_check, recorded: db.prepare("SELECT COUNT(*) AS n FROM d1_migrations").get().n };
  db.close();
  return out;
}

async function batch(label, before, files, tree) {
  const t = Date.now();
  apply();
  const now = snapshot(before), changed = Object.keys(before.tables).filter((n) => now.tables[n]?.hash !== before.tables[n].hash);
  console.log(`${label}: ${files} files, ${((Date.now() - t) / 1000).toFixed(0)} s`);
  check(`${label}: ${now.recorded} of ${files} files recorded`, now.recorded === files);
  check(`${label}: integrity and foreign keys are clean`, now.integrity === "ok" && now.foreignKeys === 0, `${now.integrity}, ${now.foreignKeys} broken`);
  check(`${label}: every earlier row is unchanged`, changed.length === 0, changed.join(", "));
  const r = await readiness(tree, await dumpSqlite(dbFile()));
  check(`${label}: readiness is ready`, r.state === "ready", r.state);
}

try {
  if (bi >= 0 && !fs.existsSync(batchDir)) throw new Error("--batch needs a folder");
  const main = list(MIGRATIONS);
  if (batchDir) {
    const odd = main.filter((f) => !fs.existsSync(path.join(batchDir, f)) || !fs.readFileSync(path.join(batchDir, f)).equals(fs.readFileSync(path.join(MIGRATIONS, f))));
    if (odd.length) throw new Error(`the batch folder lacks or changes files of this tree: ${odd.slice(0, 5).join(", ")}`);
  }
  fs.mkdirSync(live);
  fs.writeFileSync(path.join(work, CONFIG), JSON.stringify({ name: "migration-rehearsal", compatibility_date: "2026-01-01", d1_databases: [{ binding: "DB", database_name: DB, database_id: "00000000-0000-4000-8000-000000000009", migrations_dir: live }] }));
  const recorded = JSON.parse(fs.readFileSync(path.join(FIXTURES, "production-schema-2026-12-16.json"), "utf8")).migrations;
  put(MIGRATIONS, recorded.filter((f) => f < "0011"));
  apply();
  seed("populated-0010.sql"); seed("populated-0010-values.sql");
  put(MIGRATIONS, recorded);
  apply();
  wrangler("execute", DB, "--file", path.join(MIGRATIONS, "0014_stripe_events.sql"));
  seed("populated-0014.sql");
  const start = snapshot(), filled = Object.values(start.tables).filter((t) => t.rows);
  console.log(`start: ${start.recorded} files recorded, ${filled.length} of ${Object.keys(start.tables).length} tables hold ${filled.reduce((a, t) => a + t.rows, 0)} made-up rows`);
  check("start: the ledger is production's, without 0014", start.recorded === recorded.length && !recorded.includes("0014_stripe_events.sql"));
  wrangler("execute", DB, "--command", "INSERT INTO d1_migrations (name) SELECT '0014_stripe_events.sql' WHERE NOT EXISTS (SELECT 1 FROM d1_migrations WHERE name = '0014_stripe_events.sql')");
  put(MIGRATIONS, main);
  await batch("first batch", start, main.length, root);
  if (batchDir) {
    const all = list(batchDir), tree = path.join(work, "tree"), before = snapshot();
    fs.cpSync(batchDir, path.join(tree, "migrations"), { recursive: true });
    put(batchDir, all);
    await batch(`second batch (+${all.length - main.length})`, before, all.length, tree);
  }
  check("a second apply finds nothing to do", /No migrations to apply/i.test(apply()));
} catch (e) {
  check("the rehearsal ran to its end", false, e.message);
} finally {
  if (keep) console.log(`kept: ${work}`); else fs.rmSync(work, { recursive: true, force: true });
}
console.log(failures ? `${failures} check(s) failed` : "every check passed");
process.exit(failures ? 1 : 0);
