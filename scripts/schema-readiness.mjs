// Read-only schema readiness (#82): does a database's actual schema agree
// with the migrations its d1_migrations table says were applied, and which
// migrations are still pending?
//
//   node scripts/schema-readiness.mjs --sqlite <file.sqlite>        a local D1 / SQLite file, opened read-only
//   node scripts/schema-readiness.mjs --dump <dump.json>             a dump taken elsewhere (see DUMP_SQL)
//   [--json]  machine-readable output
//
// States:
//   ready    every migration file is recorded, and the tables and columns
//            match what those migrations create
//   pending  the schema matches what is recorded; some files are not applied
//            yet (lists them, in order)
//   drift    the record and the schema disagree: a recorded migration whose
//            tables or columns are missing, tables or columns that no
//            recorded migration creates (applied by hand, or recorded under
//            another name), or a recorded name with no file. The #45
//            incident is this state. Never repaired here: the report names
//            the difference and nothing is written.
// Exit: 0 ready or pending, 1 drift, 2 cannot read the input.
//
// The expected schema is built by applying the recorded migrations, in
// their recorded order, to an empty in-memory SQLite database, so an
// out-of-order history (0023 applied before 0018) is compared as it
// actually happened.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// One read-only query a D1 console or `wrangler d1 execute --json` can run
// to produce a dump (no PRAGMA statement, no write):
export const DUMP_SQL = {
  migrations: "SELECT name FROM d1_migrations ORDER BY id",
  columns: "SELECT m.name AS tbl, p.name AS col, p.type AS type, p.\"notnull\" AS not_null, p.pk AS pk FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table' ORDER BY m.name, p.cid",
};
const INTERNAL = (t) => t === "d1_migrations" || t.startsWith("sqlite_") || t.startsWith("_cf_");

// rows of { tbl, col, type, not_null, pk } → { table: { col: "TYPE|notnull|pk" } }
export function shapeFromRows(rows) {
  const out = {};
  for (const r of rows) {
    if (INTERNAL(r.tbl)) continue;
    (out[r.tbl] ??= {})[r.col] = `${String(r.type ?? "").toUpperCase()}|${Number(r.not_null ?? r.notnull) ? 1 : 0}|${Number(r.pk) ? 1 : 0}`;
  }
  return out;
}

export async function openDb() {
  const { DatabaseSync } = await import("node:sqlite");
  return DatabaseSync;
}

export async function dumpSqlite(file) {
  const DatabaseSync = await openDb();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'").get();
    const migrations = hasTable ? db.prepare(DUMP_SQL.migrations).all().map((r) => r.name) : [];
    return { migrations, columns: db.prepare(DUMP_SQL.columns).all().map((r) => ({ ...r })) };
  } finally {
    db.close();
  }
}

// Accepts our own dump ({ migrations, columns }) or the array wrangler
// `d1 execute --json` prints for the two DUMP_SQL queries run in order.
export function parseDump(json) {
  const j = typeof json === "string" ? JSON.parse(json) : json;
  if (Array.isArray(j)) {
    const [m, c] = j.map((x) => x?.results ?? []);
    return { migrations: m.map((r) => r.name), columns: c };
  }
  return { migrations: j.migrations ?? [], columns: j.columns ?? [] };
}

export async function expectedShape(root, applied) {
  const DatabaseSync = await openDb();
  const db = new DatabaseSync(":memory:");
  try {
    for (const name of applied) db.exec(fs.readFileSync(path.join(root, "migrations", name), "utf8"));
    return shapeFromRows(db.prepare(DUMP_SQL.columns).all());
  } finally {
    db.close();
  }
}

// Which migration (in file order) first creates each table, for naming the
// likely cause of an unexpected table.
export async function creators(root, files) {
  const DatabaseSync = await openDb();
  const db = new DatabaseSync(":memory:");
  const by = {};
  try {
    for (const f of files) {
      db.exec(fs.readFileSync(path.join(root, "migrations", f), "utf8"));
      for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) by[name] ??= f;
    }
  } finally {
    db.close();
  }
  return by;
}

export async function readiness(root, dump) {
  const files = fs.readdirSync(path.join(root, "migrations")).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
  const recorded = dump.migrations;
  const unknown = recorded.filter((n) => !files.includes(n));
  const applied = recorded.filter((n) => files.includes(n));
  const pending = files.filter((f) => !recorded.includes(f));
  const expected = await expectedShape(root, applied);
  const actual = shapeFromRows(dump.columns);
  const madeBy = await creators(root, files);
  const drift = [];
  for (const n of unknown) drift.push({ kind: "recorded-without-file", detail: `${n} is in d1_migrations but not in migrations/ (renamed or removed after it was applied)` });
  for (const [t, cols] of Object.entries(expected)) {
    if (!actual[t]) { drift.push({ kind: "missing-table", detail: `${t} (created by a recorded migration) does not exist` }); continue; }
    for (const [c, sig] of Object.entries(cols)) {
      if (!(c in actual[t])) drift.push({ kind: "missing-column", detail: `${t}.${c}` });
      else if (actual[t][c] !== sig) drift.push({ kind: "column-differs", detail: `${t}.${c}: expected ${sig}, found ${actual[t][c]}` });
    }
    for (const c of Object.keys(actual[t])) if (!(c in cols)) drift.push({ kind: "unexpected-column", detail: `${t}.${c}` });
  }
  for (const t of Object.keys(actual)) {
    if (!expected[t]) {
      const by = madeBy[t];
      drift.push({ kind: "unexpected-table", detail: by ? `${t} exists but its migration ${by} is not recorded as applied` : `${t} is not created by any migration` });
    }
  }
  // A pending file that creates a table the database already has would fail
  // (or, with IF NOT EXISTS, silently skip its own definition) if applied:
  // the usual sign of a migration recorded under an older name.
  const collides = {};
  for (const [t, f] of Object.entries(madeBy)) {
    if (pending.includes(f) && actual[t]) (collides[f] ??= []).push(t);
  }
  const state = drift.length ? "drift" : pending.length ? "pending" : "ready";
  return { state, recorded: recorded.length, pending, collides, drift };
}

export function summaryMarkdown(r) {
  const head = { ready: "✅ schema ready", pending: "🟡 migrations pending", drift: "❌ schema drift" }[r.state];
  return [`### ${head}`, "",
    `${r.recorded} migration(s) recorded in d1_migrations.`,
    ...(r.pending.length ? ["", "Pending, in order (apply with `npm run migrate:remote`):", ...r.pending.map((f) => `- \`${f}\`${r.collides?.[f] ? ` — do not apply yet: it creates ${r.collides[f].sort().map((t) => `\`${t}\``).join(", ")}, which already exist${r.collides[f].length > 1 ? "" : "s"}` : ""}`)] : []),
    ...(r.drift.length ? ["", "Record and schema disagree. Nothing was changed; resolve by hand:", ...r.drift.map((d) => `- **${d.kind}**: ${d.detail}`)] : []),
  ].join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null; };
  let dump;
  try {
    if (arg("--sqlite")) dump = await dumpSqlite(arg("--sqlite"));
    else if (arg("--dump")) dump = parseDump(fs.readFileSync(arg("--dump"), "utf8"));
    else throw new Error("give --sqlite <file> or --dump <file>");
  } catch (e) {
    console.error(`schema-readiness: ${e.message}`);
    process.exit(2);
  }
  const r = await readiness(root, dump);
  console.log(process.argv.includes("--json") ? JSON.stringify(r, null, 2) : summaryMarkdown(r));
  process.exitCode = r.state === "drift" ? 1 : 0;
}
