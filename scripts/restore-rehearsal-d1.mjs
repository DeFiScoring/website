// Restore rehearsal through Wrangler's local D1 (#531): the local-d1 target.
//
//   node scripts/restore-rehearsal.mjs --target local-d1 [--migrations] [--record docs/rehearsals/x.json]
//   node scripts/restore-rehearsal-d1.mjs --write-seed seed.sql   the fixture as SQL (for the owner's isolated steps)
//   node scripts/restore-rehearsal.mjs --dump restored.sql [--record x.json]
//                                         the checks on a D1 export file (rehearseDump, below)
//
// The in-memory rehearsal (scripts/restore-rehearsal.mjs) loads the fixture
// straight into node:sqlite. This target sends the same synthetic fixture
// through the D1 tooling a real restore uses, on the local simulator only:
//
//   1. seed     wrangler d1 execute <src> --local --file seed.sql
//   2. export   wrangler d1 export  <src> --local --output dump.sql
//   3. import   wrangler d1 execute <dst> --local --file dump.sql   (a fresh database)
//   4. verify   open the restored database file, compare every table with the
//               export manifest (d1_roundtrip_verified), then run the
//               corrective ledger and the post-restore checks on it.
//   (--migrations) also time `wrangler d1 migrations apply --local` of the
//               repository's migrations into a third, empty database.
//
// Every step is timed. Nothing here can reach an account or a deployed
// database, and the run makes no outbound connection:
// - every command names a placeholder database, the temporary config and
//   --local, and nothing that turns local off or names --remote (assertLocal);
// - the configuration names only placeholder database ids and no account;
// - the child gets no CLOUDFLARE_* / CF_* variables, and HOME, USERPROFILE and
//   XDG_CONFIG_HOME point into the temporary folder, so no stored login
//   (~/.wrangler or the XDG path) can be read;
// - Miniflare's download of request.cf data (cf.json from
//   workers.cloudflare.com) is switched off with CLOUDFLARE_CF_FETCH_ENABLED=false;
// - all state is in a temporary folder that is removed afterwards unless
//   `keep` is set.
// test/restore-rehearsal-d1.mjs runs it behind a proxy that refuses and
// counts every connection, and requires zero.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { preflight, rehearseRestored, tableHash } from "./restore-rehearsal.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Placeholder ids: Wrangler's local mode needs one per database, and these
// name no real database.
export const LOCAL_DATABASES = Object.freeze({
  src: { binding: "SRC", database_name: "rehearsal-src", database_id: "00000000-0000-4000-8000-000000000001" },
  dst: { binding: "DST", database_name: "rehearsal-dst", database_id: "00000000-0000-4000-8000-000000000002" },
  schema: { binding: "SCHEMA", database_name: "rehearsal-schema", database_id: "00000000-0000-4000-8000-000000000003" },
});

/** SQL literal for a fixture value. Only what the fixture format allows. */
export function sqlLiteral(v) {
  if (v === null) return "NULL";
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Error("non-finite number in fixture");
    return String(v);
  }
  if (typeof v === "string") return `'${v.replace(/'/g, "''")}'`;
  throw new Error(`unsupported fixture value type: ${typeof v}`);
}

/** The fixture as one SQL file: its schema statements, then every row. */
export function seedSql(fixture) {
  const out = fixture.schema.map((s) => `${s.trim().replace(/;$/, "")};`);
  for (const [t, rows] of Object.entries(fixture.rows)) {
    if (!/^[a-z_][a-z0-9_]*$/.test(t)) throw new Error(`unsupported table name: ${t}`);
    for (const r of rows) out.push(`INSERT INTO ${t} VALUES (${r.map(sqlLiteral).join(", ")});`);
  }
  return out.join("\n") + "\n";
}

export function wranglerConfig({ migrationsDir = path.join(root, "migrations") } = {}) {
  return {
    name: "restore-rehearsal-local",
    compatibility_date: "2026-01-01",
    d1_databases: [
      LOCAL_DATABASES.src,
      LOCAL_DATABASES.dst,
      { ...LOCAL_DATABASES.schema, migrations_dir: migrationsDir },
    ],
  };
}

export const CONFIG_FILE = "wrangler.json";
// The subcommands of `wrangler d1` the rehearsal runs.
const SUBCOMMANDS = Object.freeze([["execute"], ["export"], ["migrations", "apply"]]);

/**
 * Refuse any Wrangler command that is not one of the rehearsal's own: a d1
 * execute, export or migrations apply, on a placeholder database (the first
 * argument after the command), with exactly one --local, no --remote, no
 * negated or valued form of either, and the temporary config file.
 */
export function assertLocal(args) {
  const a = args.map(String);
  const sub = a[0] === "d1" ? SUBCOMMANDS.find((c) => c.every((w, i) => a[i + 1] === w)) : null;
  if (!sub) throw new Error("only the rehearsal's own D1 subcommands (execute, export, migrations apply) are run");
  const names = Object.values(LOCAL_DATABASES).map((d) => d.database_name);
  if (!names.includes(a[sub.length + 1])) throw new Error("only the rehearsal's placeholder databases are named");
  if (a.some((x) => /^--(no-)?remote\b|^--preview\b/.test(x))) throw new Error("--remote and --preview are never run");
  if (a.some((x) => /^--(no-)?local./.test(x) || x === "--no-local")) throw new Error("--local takes no value and is never negated");
  if (a.filter((x) => x === "--local").length !== 1) throw new Error("every wrangler command must carry --local once");
  const ci = a.findIndex((x) => x === "-c" || x === "--config" || x.startsWith("--config="));
  if (ci < 0 || a[ci] !== "-c" || a[ci + 1] !== CONFIG_FILE || a.filter((x) => x === "-c" || x.startsWith("--config")).length !== 1) {
    throw new Error(`the temporary ${CONFIG_FILE} is the only configuration used`);
  }
  if (a.some((x) => x === "--persist-to" || x.startsWith("--persist-to=") || x === "--cwd" || x.startsWith("--cwd="))) throw new Error("state stays in the temporary folder");
  return true;
}

/** The child's environment: no Cloudflare credentials, no stored login, no telemetry, no cf.json download, no npm update check. */
export function childEnv(env, home) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!/^(CLOUDFLARE_|CF_|WRANGLER_)/i.test(k)) out[k] = v;
  return {
    ...out,
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, "config"),
    WRANGLER_SEND_METRICS: "false", CLOUDFLARE_CF_FETCH_ENABLED: "false", CI: "1",
    // Wrangler asks npm for its latest version before it prints its banner.
    WRANGLER_HIDE_BANNER: "true",
  };
}

function defaultWrangler() {
  const bin = path.join(root, "node_modules", "wrangler", "bin", "wrangler.js");
  return fs.existsSync(bin) ? bin : null;
}

export function wranglerVersion(bin = defaultWrangler()) {
  if (!bin) return null;
  try { return JSON.parse(fs.readFileSync(path.join(path.dirname(bin), "..", "package.json"), "utf8")).version; } catch { return null; }
}

function d1Files(dir) {
  const d = path.join(dir, ".wrangler", "state", "v3", "d1", "miniflare-D1DatabaseObject");
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite").map((f) => path.join(d, f)) : [];
}

// Tables the local simulator adds; not part of the dump.
const SIMULATOR_TABLE = /^(_cf_|sqlite_)/;
function dumpTables(db) {
  return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name).filter((n) => !SIMULATOR_TABLE.test(n));
}

/**
 * Every table of the restored database against the export manifest: same
 * tables, row counts and hashes. Names tables and kinds, never row values.
 */
export function roundtripCheck(db, exp, name = "d1_roundtrip_verified") {
  const problems = [];
  const have = dumpTables(db);
  for (const [t, m] of Object.entries(exp.tables || {})) {
    if (!have.includes(t)) { problems.push({ kind: "table_missing", table: t }); continue; }
    const rows = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
    if (rows !== m.rows) problems.push({ kind: "table_row_count_mismatch", table: t, expected: m.rows, actual: rows });
    else if (tableHash(db, t) !== m.sha256) problems.push({ kind: "table_hash_mismatch", table: t });
  }
  for (const t of have) if (!(exp.tables || {})[t]) problems.push({ kind: "table_unlisted", table: t });
  const triggers = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger'").get().n;
  return { name, ok: problems.length === 0, ...(problems.length ? { detail: { problems } } : {}), triggers };
}

/**
 * rehearseLocalD1({ fixture, manifest, exportManifest, expect, migrations, wrangler, keep, clock, run })
 * → the outcome of rehearse(), with target "local-d1", the check
 * d1_roundtrip_verified first, and `d1: { wrangler, steps_ms, ... }`.
 * Refusals are the same as rehearse() (preflight runs first, before any
 * process is started). `run(args, opts)` is injectable for tests.
 */
export async function rehearseLocalD1({
  fixture, manifest, exportManifest: exp, expect = {}, migrations = false,
  wrangler = defaultWrangler(), keep = false, clock = () => performance.now(), run,
} = {}) {
  const target = "local-d1";
  const refused = preflight({ fixture, exportManifest: exp, expect, target });
  if (refused) return refused;
  if (!wrangler && !run) return { status: "refused", reason: "wrangler_not_installed", target };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "restore-d1-"));
  const env = childEnv(process.env, dir);
  const exec = run ?? ((args) => spawnSync(process.execPath, [wrangler, ...args], { cwd: dir, env, encoding: "utf8", timeout: 180000 }));
  const steps_ms = {};
  const r3 = (x) => Math.round(x * 1000) / 1000;
  const step = (name, args) => {
    assertLocal(args);
    const t = clock();
    const res = exec(args, { cwd: dir, env });
    steps_ms[name] = r3(clock() - t);
    if (res.status !== 0) {
      // Wrangler's own output can quote the SQL it ran: keep only the last line of stderr.
      const last = String(res.stderr || res.stdout || "").trim().split("\n").filter(Boolean).pop() ?? "";
      throw Object.assign(new Error(`wrangler ${name} failed`), { step: name, code: res.status, last: last.slice(0, 200) });
    }
    return res;
  };
  let dbs = [];
  try {
    fs.writeFileSync(path.join(dir, CONFIG_FILE), JSON.stringify(wranglerConfig(), null, 2));
    fs.writeFileSync(path.join(dir, "seed.sql"), seedSql(fixture));
    // Migrations are timed on their own, outside the restore and the class laps.
    let migrationsInfo;
    if (migrations) {
      const known = new Set(d1Files(dir));
      step("migrations", ["d1", "migrations", "apply", LOCAL_DATABASES.schema.database_name, "--local", "-c", CONFIG_FILE]);
      const made = d1Files(dir).filter((f) => !known.has(f));
      const files = fs.readdirSync(path.join(root, "migrations")).filter((f) => f.endsWith(".sql")).length;
      let applied = null;
      if (made.length === 1) {
        const m = new DatabaseSync(made[0], { readOnly: true });
        applied = m.prepare("SELECT COUNT(*) AS n FROM d1_migrations").get().n;
        m.close();
      }
      migrationsInfo = { files, applied };
      if (applied !== files) return { status: "failed", reason: "migrations_not_all_applied", target, d1: { steps_ms, migrations: migrationsInfo } };
    }
    const t0 = clock();
    step("seed", ["d1", "execute", LOCAL_DATABASES.src.database_name, "--local", "--file", "seed.sql", "-c", CONFIG_FILE]);
    step("export", ["d1", "export", LOCAL_DATABASES.src.database_name, "--local", "--output", "dump.sql", "-c", CONFIG_FILE]);
    if (!fs.existsSync(path.join(dir, "dump.sql"))) return { status: "failed", reason: "export_wrote_no_dump", target, d1: { steps_ms } };
    const existing = new Set(d1Files(dir));
    step("import", ["d1", "execute", LOCAL_DATABASES.dst.database_name, "--local", "--file", "dump.sql", "-c", CONFIG_FILE]);
    const created = d1Files(dir).filter((f) => !existing.has(f));
    if (created.length !== 1) return { status: "failed", reason: "restored_database_not_found", target, d1: { steps_ms } };
    // Work on copies, so the simulator's state is what Wrangler left.
    const copy = (name) => {
      const src = new DatabaseSync(created[0], { readOnly: true });
      const out = path.join(dir, name);
      src.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
      src.close();
      const db = new DatabaseSync(out);
      db.exec("PRAGMA foreign_keys = ON");
      dbs.push(db);
      return db;
    };
    const db = copy("restored.sqlite");
    const before = copy("before.sqlite");
    // The round-trip comparison is timed on its own, not charged to a data class.
    const tr = clock();
    const roundtrip = roundtripCheck(db, exp);
    const { triggers, ...roundtripResult } = roundtrip;
    steps_ms.roundtrip_check = r3(clock() - tr);
    const tLoaded = clock();
    const dumpBytes = fs.statSync(path.join(dir, "dump.sql")).size;
    const d1 = { wrangler: wranglerVersion(wrangler), steps_ms, dump_bytes: dumpBytes, triggers_restored: triggers, ...(migrationsInfo ? { migrations: migrationsInfo } : {}) };
    try {
      return rehearseRestored({
        db, before, fixture, manifest, target, clock, t0, tLoaded,
        extraChecks: [roundtripResult],
        extra: { d1 },
      });
    } catch (e) {
      // A restore that lost what the checks read (a table, a column) is a
      // failure of the restore, reported by kind only, never a crash or a pass.
      return { status: "failed", reason: "post_restore_checks_errored", target, checks: [roundtripResult], failed: roundtripResult.ok ? [] : ["d1_roundtrip_verified"], error: String(e?.code ?? "error"), d1 };
    }
  } catch (e) {
    if (!e.step) throw e;
    return { status: "failed", reason: "wrangler_step_failed", target, step: e.step, exit: e.code, last: e.last, d1: { steps_ms } };
  } finally {
    for (const db of dbs) { try { db.close(); } catch { /* closed */ } }
    if (!keep) fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---- the checks on a D1 export file (#531) ----
//
// A `.sql` file written by `wrangler d1 export` (from the isolated D1 in the
// owner's steps, or from the local simulator) is checked against the
// fixture, the export manifest and the post-restore checks. The file comes
// from outside the repository, and none of it is ever run as SQL:
// - D1 writes one statement per line (newlines in values are encoded with
//   replace(..., char(10))). Each non-empty line must be the export's
//   foreign-key pragma, one of the fixture's own schema statements (text for
//   text, whitespace aside), or an INSERT in D1's exact form:
//   INSERT INTO "<t>" ("<c>",...) VALUES(<v>,...); where each value is NULL,
//   a number, a string literal, X'<hex>', or replace() of a string with
//   '\n'/char(10) or '\r'/char(13). Anything else is refused before anything
//   is loaded.
// - The schema run is the fixture's trusted statement, never the line; rows
//   are inserted with bound parameters from the parsed values.
// - temp_store is memory; nothing is written to disk.
// - The file is read as bytes (size and SHA-256 are of the bytes), must be
//   valid UTF-8, and over MAX_DUMP_BYTES is refused before it is read.
// Diagnostics give line numbers and kinds, never the line's text.
export const MAX_DUMP_BYTES = 64 * 1024 * 1024;
const PRAGMA_LINE = /^PRAGMA defer_foreign_keys=TRUE;$/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const norm = (sql) => sql.trim().replace(/;\s*$/, "").replace(/\s+/g, " ");

class Reject extends Error { constructor(kind) { super(kind); this.kind = kind; } }

/** Parse one INSERT line in D1's export form into { table, columns, values }. Throws Reject. */
export function parseInsert(line) {
  let i = 0;
  const eat = (lit) => { if (!line.startsWith(lit, i)) throw new Reject("insert_form"); i += lit.length; };
  const quotedIdent = () => {
    eat('"');
    const j = line.indexOf('"', i);
    if (j < 0) throw new Reject("insert_form");
    const id = line.slice(i, j);
    if (!IDENT.test(id)) throw new Reject("insert_form");
    i = j + 1;
    return id;
  };
  const string = () => {
    eat("'");
    let out = "";
    for (;;) {
      const j = line.indexOf("'", i);
      if (j < 0) throw new Reject("unterminated_literal");
      out += line.slice(i, j);
      i = j + 1;
      if (line[i] === "'") { out += "'"; i++; } else return out;
    }
  };
  const stringExpr = () => {
    if (!line.startsWith("replace(", i)) return string();
    i += "replace(".length;
    const inner = stringExpr();
    if (line.startsWith(",'\\n',char(10))", i)) { i += ",'\\n',char(10))".length; return inner.split("\\n").join("\n"); }
    if (line.startsWith(",'\\r',char(13))", i)) { i += ",'\\r',char(13))".length; return inner.split("\\r").join("\r"); }
    throw new Reject("insert_value");
  };
  const value = () => {
    if (line.startsWith("NULL", i)) { i += 4; return null; }
    if (line[i] === "'" || line.startsWith("replace(", i)) return stringExpr();
    if (line.startsWith("X'", i)) {
      i += 2;
      const j = line.indexOf("'", i);
      const hex = j < 0 ? "" : line.slice(i, j);
      if (j < 0 || hex.length % 2 || !/^[0-9A-Fa-f]*$/.test(hex)) throw new Reject("insert_value");
      i = j + 1;
      return Buffer.from(hex, "hex");
    }
    const m = /^-?\d+(\.\d+)?([eE][+-]?\d+)?/.exec(line.slice(i, i + 40));
    if (!m) throw new Reject("insert_value");
    i += m[0].length;
    return m[1] || m[2] ? Number(m[0]) : BigInt(m[0]); // BigInt binds as INTEGER, a JS number as REAL
  };
  eat("INSERT INTO ");
  const table = quotedIdent();
  eat(" (");
  const columns = [quotedIdent()];
  while (line[i] === ",") { i++; columns.push(quotedIdent()); }
  eat(") VALUES(");
  const values = [value()];
  while (line[i] === ",") { i++; values.push(value()); }
  eat(");");
  if (i !== line.length) throw new Reject("one_statement_per_line");
  if (values.length !== columns.length) throw new Reject("insert_form");
  return { table, columns, values };
}

/**
 * Check a D1 export against the fixture's schema, line by line.
 * Returns { ok, ops: [{ line, schema } | { line, table, columns, values }], problems: [{ line, kind }] }.
 */
export function checkDumpLines(sql, fixture) {
  const schema = new Map(fixture.schema.map((st) => [norm(st), st]));
  const problems = [];
  const ops = [];
  sql.split("\n").forEach((raw, i) => {
    const line = raw.replace(/\r$/, "").trim();
    if (!line) return;
    const n = i + 1;
    if (PRAGMA_LINE.test(line)) return;
    if (/^CREATE\s/i.test(line)) {
      const trusted = schema.get(norm(line));
      if (trusted) ops.push({ line: n, schema: trusted });
      else problems.push({ line: n, kind: "schema_statement_unknown" });
      return;
    }
    if (line.startsWith("INSERT INTO ")) {
      try { ops.push({ line: n, ...parseInsert(line) }); } catch (e) { if (!(e instanceof Reject)) throw e; problems.push({ line: n, kind: e.kind }); }
      return;
    }
    problems.push({ line: n, kind: "statement_not_allowed" });
  });
  return { ok: problems.length === 0, ops, problems };
}

/** Load checked operations into a fresh in-memory database. Throws { line, code } where SQLite refuses one. */
export function loadDump(ops) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA temp_store = MEMORY");
  db.exec("PRAGMA foreign_keys = OFF");
  for (const op of ops) {
    try {
      if (op.schema) db.exec(op.schema);
      else db.prepare(`INSERT INTO "${op.table}" (${op.columns.map((c) => `"${c}"`).join(", ")}) VALUES (${op.values.map(() => "?").join(", ")})`).run(...op.values);
    } catch (e) {
      db.close();
      throw Object.assign(new Error("dump operation refused"), { line: op.line, code: e.code ?? "error" });
    }
  }
  db.exec("PRAGMA foreign_keys = ON");
  return db;
}

/**
 * rehearseDump({ fixture, manifest, exportManifest, expect, sql | file, clock })
 * → the outcome of rehearse() with target "dump": the check
 * dump_matches_manifest first (every fixture schema statement present, and
 * every table against the export manifest), then the corrective ledger and the
 * post-restore checks on the database loaded from the file. Refusals as for
 * the other targets, then dump_missing, dump_too_large, dump_not_utf8 and
 * dump_rejected (line numbers and kinds); a row SQLite refuses gives failed
 * dump_load_failed; an error in the checks gives failed
 * post_restore_checks_errored. Never throws on file content.
 */
export function rehearseDump({ fixture, manifest, exportManifest: exp, expect = {}, sql, file, clock = () => performance.now() }) {
  const target = "dump";
  const refused = preflight({ fixture, exportManifest: exp, expect, target });
  if (refused) return refused;
  let bytes;
  if (sql === undefined) {
    if (!file || !fs.existsSync(file)) return { status: "refused", reason: "dump_missing", target };
    if (fs.statSync(file).size > MAX_DUMP_BYTES) return { status: "refused", reason: "dump_too_large", target, max_bytes: MAX_DUMP_BYTES };
    bytes = fs.readFileSync(file);
  } else bytes = Buffer.from(sql, "utf8");
  if (bytes.length > MAX_DUMP_BYTES) return { status: "refused", reason: "dump_too_large", target, max_bytes: MAX_DUMP_BYTES };
  const info = { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  try { sql = new TextDecoder("utf-8", { fatal: true }).decode(bytes); } catch { return { status: "refused", reason: "dump_not_utf8", target, dump: info }; }
  let checked;
  try { checked = checkDumpLines(sql, fixture); } catch { return { status: "refused", reason: "dump_rejected", target, problems: [{ kind: "unreadable" }], dump: info }; }
  if (!checked.ok) return { status: "refused", reason: "dump_rejected", target, problems: checked.problems.slice(0, 50), dump: info };
  const t0 = clock();
  let db, before;
  try {
    db = loadDump(checked.ops);
    before = loadDump(checked.ops);
  } catch (e) {
    try { db?.close(); } catch { /* closed */ }
    return { status: "failed", reason: "dump_load_failed", target, line: e.line, code: e.code, dump: info };
  }
  try {
    const tr = clock();
    const { triggers, ...check } = roundtripCheck(db, exp, "dump_matches_manifest");
    // Every schema statement of the fixture (tables, triggers, indexes) must be in the file.
    const present = new Set(checked.ops.filter((o) => o.schema).map((o) => o.schema));
    const missing = fixture.schema.map((st, idx) => (present.has(st) ? null : idx)).filter((x) => x !== null);
    if (missing.length) {
      check.ok = false;
      check.detail = { problems: [...(check.detail?.problems ?? []), ...missing.map((idx) => ({ kind: "schema_statement_missing", schema_index: idx }))] };
    }
    const check_ms = Math.round((clock() - tr) * 1000) / 1000;
    const tLoaded = clock();
    try {
      return rehearseRestored({
        db, before, fixture, manifest, target, clock, t0, tLoaded, extraChecks: [check],
        extra: { dump: { ...info, statements: checked.ops.length, triggers_restored: triggers, check_ms } },
      });
    } catch (e) {
      return { status: "failed", reason: "post_restore_checks_errored", target, checks: [check], failed: check.ok ? [] : ["dump_matches_manifest"], error: String(e?.code ?? "error"), dump: info };
    }
  } catch (e) {
    return { status: "failed", reason: "post_restore_checks_errored", target, checks: [], failed: [], error: String(e?.code ?? "error"), dump: info };
  } finally {
    db.close(); before.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opt = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
  const dumpFile = opt("--dump", null);
  const target = opt("--target", dumpFile ? "dump" : "local-d1");
  if (target === "dump" && !dumpFile) { console.log(JSON.stringify({ status: "refused", reason: "dump_needs_file", target }, null, 2)); process.exit(1); }
  if (target !== (dumpFile ? "dump" : "local-d1")) { console.log(JSON.stringify({ status: "refused", reason: dumpFile ? "dump_target_only" : "local_d1_only", target }, null, 2)); process.exit(1); }
  const fxPath = opt("--fixture", path.join(root, "test/fixtures/restore-rehearsal/fixture.json"));
  const fixture = JSON.parse(fs.readFileSync(fxPath, "utf8"));
  const seedOut = opt("--write-seed", null);
  if (seedOut) {
    // The synthetic fixture as one SQL file, for the owner's isolated-D1 steps (docs/architecture/recovery.md).
    fs.writeFileSync(seedOut, seedSql(fixture));
    console.log(`wrote ${seedOut}`);
    process.exit(0);
  }
  const expPath = opt("--export-manifest", path.join(root, "test/fixtures/restore-rehearsal/export-manifest.json"));
  const exp = fs.existsSync(expPath) ? JSON.parse(fs.readFileSync(expPath, "utf8")) : null;
  // Trusted immutable-table hashes from the committed export manifest, as in the in-memory form.
  const manifest = exp ? Object.fromEntries(fixture.immutable_tables.map((t) => [t, exp.tables?.[t]?.sha256])) : {};
  const out = dumpFile
    ? rehearseDump({ fixture, manifest, exportManifest: exp, file: dumpFile })
    : await rehearseLocalD1({ fixture, manifest, exportManifest: exp, migrations: process.argv.includes("--migrations") });
  const record = opt("--record", null);
  // The dump's own path is not recorded (it may name a folder on the owner's machine); its size and sha256 are.
  if (record) fs.writeFileSync(record, JSON.stringify({ rehearsed_on: new Date().toISOString().slice(0, 10), fixture: path.relative(root, fxPath), ...out }, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
  process.exit(out.status === "passed" ? 0 : 1);
}
