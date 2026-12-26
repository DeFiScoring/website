// Read-only schema readiness (#82): does a database's actual schema agree
// with the migrations its d1_migrations table says were applied, and which
// migrations are still pending?
//
//   node scripts/schema-readiness.mjs --sqlite <file.sqlite>        a local D1 / SQLite file, opened read-only
//   node scripts/schema-readiness.mjs --dump <dump.json>             a dump taken elsewhere (see DUMP_SQL)
//   [--json]  machine-readable output
//   [--emit-manifest <out> --database-id <id> [--taken-at <iso>]]
//            also write the #550 evidence manifest that
//            scripts/release-schema-gate.mjs --manifest evaluates: database id,
//            capture time, d1_migrations names in order, the sha256 of each
//            recorded file in THIS checkout (run it from the commit that was
//            migrated), the column rows and their fingerprint, and this
//            readiness state. Refused (exit 2) without --database-id, or when a
//            recorded name has no file here. Nothing is sent anywhere.
//
// States:
//   ready    every migration file is recorded, and the tables, columns,
//            indexes (with their uniqueness and key columns) and triggers
//            match what those migrations create
//   pending  the schema matches what is recorded; some files are not applied
//            yet (lists them, in order)
//   drift    the record and the schema disagree: a recorded migration whose
//            tables, columns, indexes or triggers are missing, objects that no
//            recorded migration creates (applied by hand, or recorded under
//            another name), a recorded name with no file, or a record
//            that cannot be replayed (a migration recorded before one it
//            needs, or after a name with no file that it needs; reported as
//            unreplayable-history, naming the migration and the SQLite
//            error). The #45 incident is this state. Never repaired here:
//            the report names the difference and nothing is written.
// Exit: 0 ready or pending, 1 drift, 2 cannot read the input.
//
// A dump taken without the `objects` query (an older dump) is still judged on
// tables and columns, but the result lists `unchecked` and says so: it is
// never reported as if indexes had been compared. Diagnostics name tables,
// columns, indexes, triggers and migration files only: the dump queries read
// sqlite_master and pragma table functions, never a row of user data.
//
// The expected schema is built by applying the recorded migrations, in
// their recorded order, to an empty in-memory SQLite database, so an
// out-of-order history (0023 applied before 0018) is compared as it
// actually happened. A record that cannot be replayed is drift, not a
// crash: the tables and columns are then not compared, because there is no
// expected schema to compare them with.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Read-only queries a D1 console or `wrangler d1 execute --json` can run, in
// this order, to produce a dump (no PRAGMA statement, no write). `objects`
// lists every index (including the automatic ones behind UNIQUE and PRIMARY
// KEY constraints) with its uniqueness, origin, partial flag and key columns,
// and every trigger by name. D1 refuses pragma_index_list() and
// pragma_table_info() on its own internal `_cf_*` tables (SQLITE_AUTH, code
// 7500, seen on production 2026-12-16 and 2026-12-25), and one refusal fails
// the whole query, so `columns` and `objects` skip them; they are INTERNAL
// below anyway.
export const DUMP_SQL = {
  migrations: "SELECT name FROM d1_migrations ORDER BY id",
  columns: "SELECT m.name AS tbl, p.name AS col, p.type AS type, p.\"notnull\" AS not_null, p.pk AS pk FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type = 'table' AND substr(m.name, 1, 4) <> '_cf_' ORDER BY m.name, p.cid",
  objects: "SELECT 'index' AS kind, m.name AS tbl, il.name AS name, il.\"unique\" AS uniq, il.origin AS origin, il.partial AS partial, (SELECT group_concat(ii.name, ',') FROM pragma_index_info(il.name) ii) AS cols FROM sqlite_master m JOIN pragma_index_list(m.name) il WHERE m.type = 'table' AND substr(m.name, 1, 4) <> '_cf_' UNION ALL SELECT 'trigger', tbl_name, name, NULL, NULL, NULL, NULL FROM sqlite_master WHERE type = 'trigger' AND substr(tbl_name, 1, 4) <> '_cf_' ORDER BY 1, 2, 3",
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

// rows of { kind, tbl, name, uniq, origin, partial, cols } →
// { "index tbl.name": "unique=1 origin=u partial=0 (a,b)", "trigger tbl.name": "" }
export function objectsFromRows(rows) {
  const out = {};
  for (const r of rows) {
    if (INTERNAL(r.tbl)) continue;
    out[`${r.kind} ${r.tbl}.${r.name}`] = r.kind === "index"
      ? `unique=${Number(r.uniq) ? 1 : 0} origin=${r.origin} partial=${Number(r.partial) ? 1 : 0} (${r.cols ?? ""})` : "";
  }
  return out;
}

export const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

// #550: order-independent fingerprint of a table and column dump, over the
// same rows shapeFromRows compares, so internal tables (d1_migrations,
// sqlite_*, _cf_*) never change it.
export function columnsSha256(rows) {
  const shape = shapeFromRows(rows);
  const canon = Object.keys(shape).sort().map((t) => [t, Object.keys(shape[t]).sort().map((c) => [c, shape[t][c]])]);
  return sha256(JSON.stringify(canon));
}
// The same for the index and trigger rows (DUMP_SQL.objects).
export function objectsSha256(rows) {
  const o = objectsFromRows(rows);
  return sha256(JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]])));
}

export async function openDb() {
  const { DatabaseSync } = await import("node:sqlite");
  return DatabaseSync;
}

// The dump from any handle with prepare(sql).get()/.all() (node:sqlite).
// Only SELECTs are prepared: test/schema-readiness.mjs runs it through a
// handle that throws on any other statement.
export function dumpFrom(db) {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations'").get();
  const migrations = hasTable ? db.prepare(DUMP_SQL.migrations).all().map((r) => r.name) : [];
  return { migrations, columns: db.prepare(DUMP_SQL.columns).all().map((r) => ({ ...r })),
    objects: db.prepare(DUMP_SQL.objects).all().map((r) => ({ ...r })) };
}

export async function dumpSqlite(file) {
  const DatabaseSync = await openDb();
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return dumpFrom(db);
  } finally {
    db.close();
  }
}

// Accepts our own dump ({ migrations, columns }) or the array wrangler
// `d1 execute --json` prints for the DUMP_SQL queries run in order (two
// results from an older dump: then `objects` is absent, not empty).
export function parseDump(json) {
  const j = typeof json === "string" ? JSON.parse(json) : json;
  if (Array.isArray(j)) {
    const [m, c, o] = j.map((x) => x?.results ?? []);
    return { migrations: m.map((r) => r.name), columns: c, ...(j.length > 2 ? { objects: o } : {}) };
  }
  return { migrations: j.migrations ?? [], columns: j.columns ?? [], ...(Array.isArray(j.objects) ? { objects: j.objects } : {}) };
}

// { shape, failed }. failed is null, or { name, error } for the first
// recorded migration SQLite refuses after the ones recorded before it; the
// replay stops there, so shape is then partial and not to be compared.
export async function expectedShape(root, applied) {
  const DatabaseSync = await openDb();
  const db = new DatabaseSync(":memory:");
  let failed = null;
  try {
    for (const name of applied) {
      const sql = fs.readFileSync(path.join(root, "migrations", name), "utf8");
      try { db.exec(sql); } catch (e) { failed = { name, error: e.message }; break; }
    }
    return { shape: shapeFromRows(db.prepare(DUMP_SQL.columns).all()), objects: objectsFromRows(db.prepare(DUMP_SQL.objects).all()), failed };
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
      // Only names a likely cause: a file that does not apply in file order
      // ends the naming there, it never turns a report into a crash.
      try { db.exec(fs.readFileSync(path.join(root, "migrations", f), "utf8")); } catch { break; }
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
  const { shape, objects: expObjects, failed } = await expectedShape(root, applied);
  const actual = shapeFromRows(dump.columns);
  const madeBy = await creators(root, files);
  const drift = [];
  for (const n of unknown) drift.push({ kind: "recorded-without-file", detail: `${n} is in d1_migrations but not in migrations/ (renamed or removed after it was applied)` });
  // The record cannot be replayed: say which migration stops it and why.
  // Comparing against the partial replay would list every later table as
  // unexpected and bury that one line.
  if (failed) {
    const fileless = recorded.slice(0, recorded.indexOf(failed.name)).filter((n) => unknown.includes(n));
    drift.push({ kind: "unreplayable-history", detail: `${failed.name} cannot be applied after the migrations recorded before it: ${failed.error}` +
      (fileless.length ? ` (recorded before it without a file: ${fileless.join(", ")})` : "") + "; tables and columns were not compared" });
  }
  const expected = failed ? {} : shape;
  for (const [t, cols] of Object.entries(expected)) {
    if (!actual[t]) { drift.push({ kind: "missing-table", detail: `${t} (created by a recorded migration) does not exist` }); continue; }
    for (const [c, sig] of Object.entries(cols)) {
      if (!(c in actual[t])) drift.push({ kind: "missing-column", detail: `${t}.${c}` });
      else if (actual[t][c] !== sig) drift.push({ kind: "column-differs", detail: `${t}.${c}: expected ${sig}, found ${actual[t][c]}` });
    }
    for (const c of Object.keys(actual[t])) if (!(c in cols)) drift.push({ kind: "unexpected-column", detail: `${t}.${c}` });
  }
  for (const t of failed ? [] : Object.keys(actual)) {
    if (!expected[t]) {
      const by = madeBy[t];
      drift.push({ kind: "unexpected-table", detail: by ? `${t} exists but its migration ${by} is not recorded as applied` : `${t} is not created by any migration` });
    }
  }
  // Indexes and triggers: a table can be present with all its columns while
  // a unique index or a guard trigger is missing, which is not ready.
  const unchecked = [];
  if (!Array.isArray(dump.objects)) unchecked.push("indexes and triggers (the dump has no DUMP_SQL.objects rows)");
  else if (!failed) {
    const act = objectsFromRows(dump.objects);
    const tableMissing = (k) => !actual[k.split(" ")[1].split(".")[0]];
    for (const [k, sig] of Object.entries(expObjects)) {
      const [kind, name] = k.split(" ");
      if (!(k in act)) { if (!tableMissing(k)) drift.push({ kind: `missing-${kind}`, detail: `${name} (created by a recorded migration) does not exist` }); }
      else if (act[k] !== sig) drift.push({ kind: `${kind}-differs`, detail: `${name}: expected ${sig}, found ${act[k]}` });
    }
    for (const k of Object.keys(act)) {
      const [kind, name] = k.split(" ");
      if (!(k in expObjects) && expected[name.split(".")[0]]) drift.push({ kind: `unexpected-${kind}`, detail: `${name} is not created by any recorded migration` });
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
  return { state, recorded: recorded.length, pending, collides, drift, unchecked };
}

// The #550 evidence manifest for a dump; release-schema-gate.mjs --manifest
// evaluates it with the same columnsSha256.
export async function evidenceManifest(root, dump, { databaseId, takenAt, state }) {
  if (!databaseId) throw new Error("--emit-manifest needs --database-id (the HEALTH_DB id the dump was read from)");
  if (!Number.isFinite(Date.parse(takenAt))) throw new Error(`--taken-at ${JSON.stringify(takenAt)} is not a time`);
  const files = {};
  for (const n of dump.migrations) {
    const f = path.join(root, "migrations", n);
    if (!fs.existsSync(f)) throw new Error(`d1_migrations records ${n}, which this checkout has no file for: emit the manifest from the commit that was migrated`);
    files[n] = sha256(fs.readFileSync(f));
  }
  if (!Array.isArray(dump.objects)) throw new Error("the dump has no DUMP_SQL.objects rows (indexes and triggers): take it again with all three DUMP_SQL queries");
  const columns = dump.columns.map((c) => ({ tbl: c.tbl, col: c.col, type: c.type, not_null: Number(c.not_null ?? c.notnull) ? 1 : 0, pk: Number(c.pk) ? 1 : 0 }));
  const objects = dump.objects.map((o) => ({ kind: o.kind, tbl: o.tbl, name: o.name, uniq: o.uniq ?? null, origin: o.origin ?? null, partial: o.partial ?? null, cols: o.cols ?? null }));
  return { schema: 1, database_id: databaseId, taken_at: new Date(takenAt).toISOString(), migrations: [...dump.migrations], files,
    columns, columns_sha256: columnsSha256(columns), objects, objects_sha256: objectsSha256(objects), readiness: state };
}

export function summaryMarkdown(r) {
  const head = { ready: "✅ schema ready", pending: "🟡 migrations pending", drift: "❌ schema drift" }[r.state];
  return [`### ${head}`, "",
    `${r.recorded} migration(s) recorded in d1_migrations.`,
    ...(r.pending.length ? ["", "Pending, in order (apply with `npm run migrate:remote`):", ...r.pending.map((f) => `- \`${f}\`${r.collides?.[f] ? ` — do not apply yet: it creates ${r.collides[f].sort().map((t) => `\`${t}\``).join(", ")}, which already exist${r.collides[f].length > 1 ? "" : "s"}` : ""}`)] : []),
    ...(r.drift.length ? ["", "Record and schema disagree. Nothing was changed; resolve by hand:", ...r.drift.map((d) => `- **${d.kind}**: ${d.detail}`)] : []),
    ...(r.unchecked?.length ? ["", "Not compared (so not part of this result):", ...r.unchecked.map((u) => `- ${u}`)] : []),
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
  if (arg("--emit-manifest")) {
    try {
      const m = await evidenceManifest(root, dump, { databaseId: arg("--database-id"), takenAt: arg("--taken-at") || new Date().toISOString(), state: r.state });
      fs.writeFileSync(arg("--emit-manifest"), JSON.stringify(m, null, 2) + "\n");
      console.error(`schema-readiness: wrote ${arg("--emit-manifest")} (readiness ${r.state}, ${m.migrations.length} recorded)`);
    } catch (e) {
      console.error(`schema-readiness: ${e.message}`);
      process.exit(2);
    }
  }
  console.log(process.argv.includes("--json") ? JSON.stringify(r, null, 2) : summaryMarkdown(r));
  process.exitCode = r.state === "drift" ? 1 : 0;
}
