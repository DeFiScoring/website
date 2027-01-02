// Schema readiness (#82): ready / pending / drift against real SQLite
// databases built from this repository's migrations.
//
// Out-of-order histories are not written out by hand (#559). Which earlier
// files a migration needs is found by applying it without them, a history is
// then any order that keeps each file after the ones it needs, and each
// history is applied to an empty database before it is used. An order that
// breaks a prerequisite is a separate, negative case: no database can have
// it, so only the record can, and the check must name it as drift.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { readiness, dumpSqlite, dumpFrom, parseDump, summaryMarkdown, evidenceManifest, DUMP_SQL } from "../scripts/schema-readiness.mjs";
import { healthDbId } from "../scripts/release-schema-gate.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}

// One check per case. A throw is that case's FAIL, so the count stays the
// same, and the cases after it and the summary line still run.
async function attempt(name, fn) {
  let cond = false, detail;
  try { [cond, detail] = await fn(); } catch (e) { detail = `threw: ${e.message}`; }
  check(name, cond, detail);
}

const files = fs.readdirSync(path.join(root, "migrations")).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const sql = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(root, "migrations", f), "utf8")]));
const slot = (f) => f.slice(0, 4);
const bySlot = (s) => files.find((f) => slot(f) === s);

// null when the order applies to an empty database, else the first file
// SQLite refuses and its error.
function firstFailure(order) {
  const db = new DatabaseSync(":memory:");
  try {
    for (const f of order) { try { db.exec(sql[f]); } catch (e) { return { name: f, error: e.message }; } }
    return null;
  } finally {
    db.close();
  }
}
// file → the earlier files it cannot be applied without, including what
// those need. Found by leaving earlier files out, latest first: a whole block
// at once, and in halves when the file cannot be applied without the block, so
// the many files nothing needs cost a few databases, not one each. A file that
// something kept outside the block needs is not tried. Then the earlier files
// that cannot be applied after it are added (below).
function prerequisites() {
  const needs = {};
  for (const f of files) {
    let kept = files.slice(0, files.indexOf(f));
    const leaveOut = (block) => {
      const out = new Set(block.filter((e) => !kept.some((x) => !block.includes(x) && needs[x].includes(e))));
      if (!out.size) return;
      const without = kept.filter((x) => !out.has(x));
      if (!firstFailure([...without, f])) kept = without;
      const rest = block.filter((e) => kept.includes(e));
      if (block.length === 1 || !rest.length) return;
      const half = Math.floor(rest.length / 2);
      leaveOut(rest.slice(half));
      if (half) leaveOut(rest.slice(0, half).filter((e) => kept.includes(e)));
    };
    if (kept.length) leaveOut(kept);
    needs[f] = kept;
  }
  // An earlier file can also be needed first because it cannot be applied
  // after this one: 0015 rebuilds users, which SQLite refuses once 0031's
  // triggers on role_assignments name users. Applied after the file (and
  // after what both need), such an earlier file fails; it is then a
  // prerequisite too.
  for (const f of files) {
    for (const e of files.slice(0, files.indexOf(f))) {
      if (needs[f].includes(e)) continue;
      const base = files.filter((x) => x !== e && x !== f && (needs[f].includes(x) || needs[e].includes(x)));
      if (firstFailure([...base, f, e])?.name === e) needs[f].push(e);
    }
    needs[f].sort();
  }
  return needs;
}
// An order in which every file follows what it needs. Among the files that
// could go next, the lowest rank goes first; ties go in filename order.
function validHistory(needs, rank) {
  const out = [], left = new Set(files);
  while (left.size) {
    const next = [...left].filter((f) => needs[f].every((p) => !left.has(p))).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1))[0];
    out.push(next);
    left.delete(next);
  }
  return out;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "schema-readiness-"));
let n = 0;
// A database the way wrangler leaves it: the applied files' SQL, and their
// names in d1_migrations (wrangler's table shape).
function makeDb({ apply = files, record = apply, after = "" } = {}) {
  const file = path.join(tmp, `db${n++}.sqlite`);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA synchronous = OFF"); // throwaway files: no fsync per statement
    db.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)");
    for (const f of apply) db.exec(sql[f]);
    const ins = db.prepare("INSERT INTO d1_migrations (name) VALUES (?)");
    for (const f of record) ins.run(f);
    if (after) db.exec(after);
  } finally {
    db.close();
  }
  return file;
}
const run = async (opts) => readiness(root, await dumpSqlite(makeDb(opts)));
const kinds = (r) => r.drift.map((d) => d.kind);

const upTo = (s) => files.filter((f) => slot(f) <= s);
const swap = (list, from, to) => list.map((f) => (f === from ? to : f));
const has = (r, kind, text) => r.drift.some((d) => d.kind === kind && d.detail.includes(text));
const cli = (args) => spawnSync(process.execPath, ["--no-warnings", path.join(root, "scripts/schema-readiness.mjs"), ...args], { encoding: "utf8" });

try {
  await attempt("ready: every file applied and recorded", async () => {
    const r = await run();
    return [r.state === "ready" && r.pending.length === 0 && r.drift.length === 0, r];
  });

  await attempt("pending: schema matches the record; the unapplied files are listed in order", async () => {
    const r = await run({ apply: upTo("0014") });
    return [r.state === "pending" && r.drift.length === 0 && r.pending[0].startsWith("0015_") && r.pending.length === files.length - upTo("0014").length && Object.keys(r.collides).length === 0, r];
  });

  await attempt("drift (#45): tables exist that no recorded migration creates, naming the unrecorded migration", async () => {
    const r = await run({ apply: upTo("0014"), record: upTo("0009") });
    return [r.state === "drift" && r.drift.some((d) => d.kind === "unexpected-table" && /0012_watched_wallets\.sql is not recorded/.test(d.detail)), r.drift.slice(0, 3)];
  });

  await attempt("drift: a recorded migration whose tables are missing", async () => {
    const r = await run({ apply: upTo("0009"), record: upTo("0014") });
    return [r.state === "drift" && r.drift.some((d) => d.kind === "missing-table" && /^watched_wallets/.test(d.detail)), r.drift.slice(0, 3)];
  });

  const renamed14 = () => run({ apply: upTo("0014"), record: [...upTo("0013"), "0014_stripe_events_v2.sql"] });
  await attempt("drift: a recorded name with no file (renamed after it was applied)", async () => {
    const r = await renamed14();
    return [r.state === "drift" && kinds(r).includes("recorded-without-file"), r.drift];
  });
  await attempt("drift: the renamed file is still pending and flagged as colliding with the tables it already made (the 0034→0030 step-up rename)", async () => {
    const r = await renamed14();
    return [r.pending.includes("0014_stripe_events.sql") && (r.collides["0014_stripe_events.sql"] ?? []).length > 0 &&
      /0014_stripe_events\.sql` — do not apply yet: it creates/.test(summaryMarkdown(r)), { pending: r.pending, collides: r.collides }];
  });

  await attempt("drift: a column added by hand", async () => {
    const r = await run({ after: "ALTER TABLE watched_wallets ADD COLUMN hand_added TEXT" });
    return [r.state === "drift" && r.drift.some((d) => d.kind === "unexpected-column" && d.detail === "watched_wallets.hand_added"), r.drift];
  });

  await attempt("drift: a column missing", async () => {
    const r = await run({ after: "ALTER TABLE api_keys DROP COLUMN prefix" });
    return [r.state === "drift" && r.drift.some((d) => d.kind === "missing-column" && d.detail === "api_keys.prefix"), r.drift];
  });

  // Out-of-order histories, as production may have them: a later slot
  // recorded before earlier ones that landed after it.
  const M18 = bySlot("0018"), M19 = bySlot("0019"), M23 = bySlot("0023"), M25 = bySlot("0025");
  let needs = {};
  await attempt("prerequisites: filename order applies; what each file needs is found by applying it without earlier files (0025 needs 0019)", async () => {
    const bad = firstFailure(files);
    needs = prerequisites();
    return [bad === null && files.every((f) => Array.isArray(needs[f])) && needs[M25].includes(M19) && !needs[M23].includes(M18),
      { bad, needs: Object.fromEntries(Object.entries(needs).filter(([, v]) => v.length).map(([f, v]) => [slot(f), v.map(slot).join(" ")])) }];
  });
  const first = ["0023", "0028", "0038"];
  const histories = [
    ["0018–0022 held back until nothing else can go", (f) => (slot(f) >= "0018" && slot(f) <= "0022" ? 1 : 0),
      (o) => o.indexOf(M23) < o.indexOf(M18)],
    ["0023, 0028 and 0038 ahead of the rest of 0018+", (f) => (slot(f) >= "0018" && !first.includes(slot(f)) ? 1 : 0),
      (o) => first.every((s) => o.indexOf(bySlot(s)) < o.indexOf(M18))],
    ["the latest file first wherever its prerequisites allow", (f) => -files.indexOf(f),
      (o) => o[0] === files.findLast((f) => needs[f].length === 0)],
  ];
  for (const [label, rank, shaped] of histories) {
    let order = null;
    await attempt(`history (${label}): generated from the prerequisites, and it applies to an empty database`, async () => {
      const o = validHistory(needs, rank);
      const bad = firstFailure(o);
      if (!bad) order = o;
      return [bad === null && o.length === files.length && new Set(o).size === files.length && o.join() !== files.join() && shaped(o), { order: o.map(slot).join(" "), bad }];
    });
    await attempt(`ready: that history (${label}) is compared as applied`, async () => {
      if (!order) throw new Error("no history that applies");
      const r = await run({ apply: order, record: order });
      return [r.state === "ready", r];
    });
  }

  // An order that breaks a prerequisite. No database can be built this way
  // (0025 re-creates a trigger on a table 0019 creates), so it can only be
  // a wrong record over a database built in a valid order.
  const impossible = files.filter((f) => f !== M25);
  impossible.splice(impossible.indexOf(M19), 0, M25);
  await attempt("impossible order (0025 before 0019): SQLite refuses 0025, naming the table it lacks", async () => {
    const bad = firstFailure(impossible);
    return [bad?.name === M25 && /no such table: main\.model_transitions/.test(bad.error), bad];
  });
  await attempt("drift: a record in that order is unreplayable-history, naming the migration and the missing table, and is the only entry", async () => {
    const r = await run({ record: impossible });
    return [r.state === "drift" && r.drift.length === 1 && r.drift[0].kind === "unreplayable-history" &&
      r.drift[0].detail.startsWith(`${M25} cannot be applied after the migrations recorded before it: no such table: main.model_transitions`) &&
      /\*\*unreplayable-history\*\*/.test(summaryMarkdown(r)), r.drift.slice(0, 3)];
  });
  await attempt("cli: that record → 1, the report on stdout, nothing on stderr (no stack trace)", async () => {
    const out = cli(["--sqlite", makeDb({ record: impossible })]);
    return [out.status === 1 && /schema drift/.test(out.stdout) && out.stdout.includes(`**unreplayable-history**: ${M25}`) && /model_transitions/.test(out.stdout) && out.stderr === "",
      { status: out.status, stdout: out.stdout, stderr: out.stderr.slice(0, 300) }];
  });

  // The record faults again, in the 0018+ range (the cases above stop at 0014).
  // The example is a file that creates one table and that no later file needs:
  // with a needed one missing, the replay stops there instead (the 0019 case below).
  const needed = new Set(Object.values(needs).flat());
  const tablesOf = (f) => [...sql[f].matchAll(/^CREATE TABLE (?:IF NOT EXISTS )?(\w+)/gm)].map((m) => m[1]);
  const LEAF = files.find((f) => slot(f) >= "0018" && !needed.has(f) && tablesOf(f).length === 1);
  const LEAF_TABLE = LEAF ? tablesOf(LEAF)[0] : null;
  await attempt("the example for the 0018+ cases exists: one table, needed by no later file", async () => [!!LEAF && needs[M25].includes(M19), LEAF]);
  await attempt("drift (0018+): a migration missing from the record, later ones recorded: its table is unexpected, naming the file, and it is pending but must not be applied", async () => {
    const r = await run({ record: files.filter((f) => f !== LEAF) });
    return [r.state === "drift" && has(r, "unexpected-table", `${LEAF_TABLE} exists but its migration ${LEAF} is not recorded`) &&
      r.pending.join() === LEAF && (r.collides[LEAF] ?? []).includes(LEAF_TABLE), { drift: r.drift, pending: r.pending, collides: r.collides }];
  });
  await attempt("drift (0018+): a recorded migration that was never applied: its table is missing", async () => {
    const r = await run({ apply: files.filter((f) => f !== LEAF), record: files });
    return [r.state === "drift" && r.drift.length === 1 && has(r, "missing-table", `${LEAF_TABLE} (created by a recorded migration)`) && r.pending.length === 0, r];
  });
  await attempt("drift (0018+): a recorded migration whose file is gone: the name has no file and its table has no migration", async () => {
    const gone = "0022_withdrawn_example.sql";
    const record = [...files];
    record.splice(record.indexOf(M23), 0, gone);
    const r = await run({ record, after: "CREATE TABLE withdrawn_example (id TEXT PRIMARY KEY)" });
    return [r.state === "drift" && r.drift.length === 2 && has(r, "recorded-without-file", `${gone} is in d1_migrations but not in migrations/`) &&
      has(r, "unexpected-table", "withdrawn_example is not created by any migration") && r.pending.length === 0, r];
  });
  await attempt("drift (0018+): a renamed migration that no later one needs: the old name has no file, the file is pending and collides with its own tables", async () => {
    const old = LEAF.replace(/\.sql$/, "_v2.sql");
    const r = await run({ record: swap(files, LEAF, old) });
    return [r.state === "drift" && has(r, "recorded-without-file", `${old} is in d1_migrations`) && !kinds(r).includes("unreplayable-history") &&
      r.pending.join() === LEAF && (r.collides[LEAF] ?? []).includes(LEAF_TABLE) && summaryMarkdown(r).includes(`\`${LEAF}\` — do not apply yet: it creates`),
      { drift: r.drift.slice(0, 3), pending: r.pending, collides: r.collides }];
  });
  await attempt("drift (0018+): a renamed migration that a later one needs (0019): the replay stops at 0025 and the report says which recorded name has no file", async () => {
    const old = M19.replace(/\.sql$/, "_v2.sql");
    const r = await run({ record: swap(files, M19, old) });
    return [r.state === "drift" && r.drift.length === 2 && has(r, "recorded-without-file", `${old} is in d1_migrations`) &&
      has(r, "unreplayable-history", `${M25} cannot be applied`) && has(r, "unreplayable-history", `recorded before it without a file: ${old}`) &&
      r.pending.join() === M19 && (r.collides[M19] ?? []).includes("model_transitions"), { drift: r.drift, pending: r.pending, collides: r.collides }];
  });

  // Read-only: the database file is byte-identical after a check.
  await attempt("read-only: checking a database leaves its file unchanged (opened readOnly, nothing repaired)", async () => {
    const f = makeDb({ apply: upTo("0014") });
    const sum = () => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
    const before = sum();
    await readiness(root, await dumpSqlite(f));
    return [sum() === before];
  });

  // wrangler `d1 execute --json` output for the DUMP_SQL queries.
  await attempt("dump: wrangler --json output of the two older DUMP_SQL queries is accepted, and says indexes and triggers were not compared", async () => {
    const local = await dumpSqlite(makeDb());
    const wr = JSON.stringify([{ results: local.migrations.map((name) => ({ name })), success: true }, { results: local.columns, success: true }]);
    const r = await readiness(root, parseDump(wr));
    return [r.state === "ready" && r.unchecked.length === 1 && /indexes and triggers/.test(r.unchecked[0]) && /Not compared/.test(summaryMarkdown(r)), r];
  });
  await attempt("dump: wrangler --json output of all three DUMP_SQL queries is accepted and compares indexes and triggers", async () => {
    const local = await dumpSqlite(makeDb());
    const wr = JSON.stringify([{ results: local.migrations.map((name) => ({ name })) }, { results: local.columns }, { results: local.objects }]);
    const r = await readiness(root, parseDump(wr));
    return [r.state === "ready" && r.unchecked.length === 0 && local.objects.some((o) => o.kind === "index") && local.objects.some((o) => o.kind === "trigger"), r];
  });

  // ---- item 17: indexes and triggers, not only tables and columns ----
  await attempt("drift: a unique index a recorded migration creates is missing (idx_admin_audit_chain_seq), though every table and column is present", async () => {
    const r = await run({ after: "DROP INDEX idx_admin_audit_chain_seq" });
    return [r.state === "drift" && r.drift.length === 1 && has(r, "missing-index", "admin_audit_log.idx_admin_audit_chain_seq"), r.drift];
  });
  await attempt("drift: the same index recreated without UNIQUE → index-differs, naming expected and found", async () => {
    const r = await run({ after: "DROP INDEX idx_admin_audit_chain_seq; CREATE INDEX idx_admin_audit_chain_seq ON admin_audit_log (chain_seq)" });
    return [r.state === "drift" && has(r, "index-differs", "unique=1") && has(r, "index-differs", "found unique=0"), r.drift];
  });
  await attempt("drift: an index on other columns under the expected name → index-differs", async () => {
    const r = await run({ after: "DROP INDEX idx_admin_audit_chain_seq; CREATE UNIQUE INDEX idx_admin_audit_chain_seq ON admin_audit_log (id, chain_seq)" });
    return [r.state === "drift" && has(r, "index-differs", "(id,chain_seq)"), r.drift];
  });
  await attempt("drift: an index created by hand → unexpected-index", async () => {
    const r = await run({ after: "CREATE INDEX hand_idx ON watched_wallets (label)" });
    return [r.state === "drift" && r.drift.length === 1 && has(r, "unexpected-index", "watched_wallets.hand_idx"), r.drift];
  });
  await attempt("drift: a guard trigger a recorded migration creates is missing (trg_admin_audit_no_delete)", async () => {
    const r = await run({ after: "DROP TRIGGER trg_admin_audit_no_delete" });
    return [r.state === "drift" && r.drift.length === 1 && has(r, "missing-trigger", "admin_audit_log.trg_admin_audit_no_delete"), r.drift];
  });
  await attempt("drift: a trigger created by hand → unexpected-trigger", async () => {
    const r = await run({ after: "CREATE TRIGGER hand_trg AFTER INSERT ON watched_wallets BEGIN SELECT 1; END" });
    return [r.state === "drift" && has(r, "unexpected-trigger", "watched_wallets.hand_trg"), r.drift];
  });
  await attempt("drift: a table rebuilt without its composite PRIMARY KEY → its automatic index is missing, named", async () => {
    // api_key_usage's PRIMARY KEY (key_id, day) is enforced by an automatic index.
    const r = await run({ after: "PRAGMA foreign_keys = OFF; CREATE TABLE t_copy AS SELECT * FROM api_key_usage; DROP TABLE api_key_usage; " +
      "CREATE TABLE api_key_usage (key_id TEXT NOT NULL, day TEXT NOT NULL, requests INTEGER NOT NULL DEFAULT 0); DROP TABLE t_copy;" });
    return [r.state === "drift" && has(r, "missing-index", "api_key_usage.sqlite_autoindex_api_key_usage_1"), r.drift];
  });

  // ---- item 35 / 18: success is never inferred from table presence alone ----
  await attempt("ledger + schema together: every table, column, index and trigger present but nothing recorded → drift, not ready", async () => {
    const r = await run({ record: [] });
    return [r.state === "drift" && r.drift.every((d) => d.kind === "unexpected-table") && r.pending.length === files.length, { state: r.state, kinds: [...new Set(kinds(r))] }];
  });
  await attempt("ledger + schema together: every file recorded but one migration's objects absent → drift naming them (recorded success is not believed)", async () => {
    const r = await run({ apply: files.filter((f) => !f.startsWith("0028_")), record: files });
    return [r.state === "drift" && has(r, "missing-column", "admin_audit_log.") && r.pending.length === 0, r.drift.slice(0, 4)];
  });

  // ---- item 19: diagnostics name objects, never row data or secrets ----
  await attempt("diagnostics: a populated drifted database's dump, report and summary contain no row value (secrets seeded in rows are absent)", async () => {
    const SECRET = "sk_live_SECRET_ROW_VALUE_9f1c";
    const f = makeDb({ after:
      `INSERT INTO users (id, primary_wallet, email, created_at, last_login_at) VALUES ('u1', '0x${"1".repeat(40)}', '${SECRET}@example.test', 1, 1);
       INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at) VALUES ('k1', 'u1', '${SECRET}', 'dsk_x', '${SECRET}', 1);
       INSERT INTO alert_channels (id, user_id, kind, destination, secret, created_at) VALUES ('c1', 'u1', 'webhook', 'https://hook.example/${SECRET}', '${SECRET}', 1);
       ALTER TABLE users ADD COLUMN ${"hand_col"} TEXT DEFAULT '${SECRET}';` });
    const dump = await dumpSqlite(f);
    const r = await readiness(root, dump);
    const text = JSON.stringify(dump) + JSON.stringify(r) + summaryMarkdown(r);
    return [r.state === "drift" && has(r, "unexpected-column", "users.hand_col") && !text.includes(SECRET) && !text.includes("u1") && !text.includes("dsk_x"), { leaked: text.includes(SECRET), drift: r.drift.slice(0, 3) }];
  });

  // ---- item 20: readiness never writes or repairs ----
  await attempt("read-only: the dump runs through a handle that throws on any statement other than SELECT, and on exec()", async () => {
    const f = makeDb({ apply: upTo("0014"), record: upTo("0009") });
    const raw = new DatabaseSync(f, { readOnly: true });
    const seen = [];
    const guard = {
      prepare(q) { seen.push(q); if (!/^\s*SELECT\b/i.test(q)) throw new Error(`write attempted: ${q}`); return raw.prepare(q); },
      exec(q) { throw new Error(`exec attempted: ${q}`); },
    };
    try {
      const r = await readiness(root, dumpFrom(guard));
      return [r.state === "drift" && seen.length === 4 && seen.every((q) => /^SELECT /.test(q)), { seen: seen.length, state: r.state }];
    } finally { raw.close(); }
  });
  await attempt("read-only: a drifted database is byte-identical after the CLI checks it (exit 1, nothing repaired)", async () => {
    const f = makeDb({ apply: upTo("0014"), record: upTo("0009"), after: "DROP INDEX IF EXISTS idx_health_wallet_time" });
    const sum = () => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
    const before = sum();
    const c = cli(["--sqlite", f, "--json"]);
    return [c.status === 1 && sum() === before && JSON.parse(c.stdout).state === "drift", c.stderr];
  });
  await attempt("read-only: the deploy gate (--manifest) leaves the candidate tree and the evidence byte-identical, and refuses drift with exit 1", async () => {
    const cand = fs.mkdtempSync(path.join(tmp, "cand-"));
    fs.cpSync(path.join(root, "migrations"), path.join(cand, "migrations"), { recursive: true });
    fs.copyFileSync(path.join(root, "wrangler.jsonc"), path.join(cand, "wrangler.jsonc"));
    const dump = await dumpSqlite(makeDb({ after: "DROP INDEX idx_admin_audit_chain_seq" }));
    const m = await evidenceManifest(root, dump, { databaseId: healthDbId(path.join(root, "wrangler.jsonc")), takenAt: "2026-12-14T09:00:00Z", state: "drift" });
    fs.writeFileSync(path.join(cand, "evidence.json"), JSON.stringify(m));
    const treeSum = () => { const h = crypto.createHash("sha256"); for (const e of fs.readdirSync(cand, { recursive: true }).sort()) { const p = path.join(cand, e); if (fs.statSync(p).isFile()) h.update(e).update(fs.readFileSync(p)); } return h.digest("hex"); };
    const before = treeSum();
    const c = spawnSync(process.execPath, ["--no-warnings", path.join(root, "scripts/release-schema-gate.mjs"), "--manifest", path.join(cand, "evidence.json"), "--candidate-root", cand,
      "--max-age-hours", "24", "--now", "2026-12-14T10:00:00Z"], { encoding: "utf8", env: { PATH: process.env.PATH } });
    return [c.status === 1 && /\(drift\)/.test(c.stdout) && /missing-index: admin_audit_log\.idx_admin_audit_chain_seq/.test(c.stdout) && treeSum() === before, c.stdout.slice(0, 600)];
  });

  // ---- item 22: nothing that ships with a deploy repairs the schema ----
  await attempt("no repair at runtime: no Worker module executes DDL or writes d1_migrations (DDL text only in a listed, unexecuted constant)", async () => {
    // file → why its DDL text is not executed at runtime.
    const LISTED = {
      "worker/lib/control-events-d1.js": "CONTROL_EVENTS_SCHEMA: exported for tests; the store is not constructed by the Worker until its migration slot lands (#200)",
      // Durable Object storage, not the D1 database. wrangler.jsonc does not bind it, so a deploy does not run it (#858).
      "worker/do/payer-ledger-do.js": "ctx.storage.sql creates the object's own ledger table; it never writes d1_migrations",
      // The same for the credit ledger of the Chain History API: only worker/do/history-ledger-do.js runs it, and nothing binds that (#1882).
      "worker/lib/history/credit-ledger.js": "ctx.storage.sql creates the object's own ledger tables; it never writes d1_migrations",
      // Also Durable Object storage and also not bound by wrangler.jsonc (#755).
      "worker/do/recovery-control-do.js": "ctx.storage.sql creates the object's own control and journal tables; it never writes d1_migrations",
      "worker/lib/cohorts-d1.js": "COHORTS_SCHEMA: exported for tests and kept in step with migrations/0061_cohorts.sql; the Worker does not execute it",
      "worker/lib/source-probe-results-d1.js": "PROBE_RESULTS_SCHEMA: exported for tests and kept in step with migrations/0062_source_probe_results.sql; the Worker does not execute it",
    };
    const DDL = /\b(CREATE\s+(UNIQUE\s+)?(TABLE|INDEX|TRIGGER|VIEW)|DROP\s+(TABLE|INDEX|TRIGGER|VIEW)|ALTER\s+TABLE)\b|\b(INSERT|UPDATE|DELETE|REPLACE)\b[^;`'"]*\bd1_migrations\b/i;
    const bad = [];
    const walk = (d) => { for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
      const rel = path.join(d, e.name);
      if (e.isDirectory()) walk(rel);
      else if (/\.(js|mjs)$/.test(e.name)) {
        const code = fs.readFileSync(path.join(root, rel), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
        if (DDL.test(code) && !LISTED[rel]) bad.push(rel);
      } } };
    walk("worker");
    // A listed constant is never passed to exec/prepare/batch inside worker/.
    // Comments are stripped first: a migration note that names the constant is not a runtime use.
    const strip = (code) => code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const listedConstants = [
      ["worker/lib/control-events-d1.js", "CONTROL_EVENTS_SCHEMA"],
      ["worker/lib/cohorts-d1.js", "COHORTS_SCHEMA"],
      ["worker/lib/source-probe-results-d1.js", "PROBE_RESULTS_SCHEMA"],
    ];
    const users = [];
    const executed = [];
    const walk2 = (d) => { for (const e of fs.readdirSync(path.join(root, d), { withFileTypes: true })) {
      const rel = path.join(d, e.name);
      if (e.isDirectory()) walk2(rel);
      else if (/\.(js|mjs)$/.test(e.name)) {
        const code = strip(fs.readFileSync(path.join(root, rel), "utf8"));
        for (const [owner, name] of listedConstants) {
          if (rel !== owner && new RegExp(`\\b${name}\\b`).test(code)) users.push(`${rel}:${name}`);
          if (new RegExp(`(exec|prepare|batch)\\s*\\(\\s*${name}`).test(code)) executed.push(`${rel}:${name}`);
        }
      }
    } };
    walk2("worker");
    return [bad.length === 0 && users.length === 0 && executed.length === 0, { bad, users, executed }];
  });
  await attempt("dump: the queries are read-only (SELECT only, no PRAGMA statement)", async () =>
    [Object.values(DUMP_SQL).every((q) => /^SELECT /.test(q) && !/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\b/i.test(q))]);

  // D1 refuses pragma_index_list() on its internal _cf_KV table with
  // SQLITE_AUTH (production, 2026-12-16), which fails the whole objects
  // query: the query must never call it for a _cf_* table.
  await attempt("dump: the objects query skips D1's internal _cf_* tables (D1 refuses pragma_index_list on them)", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB); CREATE TABLE t (id TEXT PRIMARY KEY); CREATE TRIGGER _cf_trg AFTER INSERT ON _cf_KV BEGIN SELECT 1; END;");
    const rows = db.prepare(DUMP_SQL.objects).all();
    db.close();
    const guarded = /pragma_index_list\(m\.name\)[^]*substr\(m\.name, 1, 4\) <> '_cf_'/.test(DUMP_SQL.objects);
    return [guarded && rows.length === 1 && rows[0].tbl === "t", { guarded, rows }];
  });

  // The same refusal hits pragma_table_info() in the columns query
  // (production, 2026-12-25): without the guard no evidence can be taken.
  await attempt("dump: the columns query skips D1's internal _cf_* tables (D1 refuses pragma_table_info on them)", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB); CREATE TABLE t (id TEXT PRIMARY KEY);");
    const rows = db.prepare(DUMP_SQL.columns).all();
    db.close();
    return [rows.length === 1 && rows[0].tbl === "t", rows];
  });

  await attempt("summary: drift says nothing was changed and names each difference", async () => {
    const md = summaryMarkdown(await run({ apply: upTo("0014"), record: upTo("0009") }));
    return [/schema drift/.test(md) && /Nothing was changed/.test(md) && /unexpected-table/.test(md), md];
  });

  // CLI exit codes.
  await attempt("cli: ready → 0", async () => [cli(["--sqlite", makeDb()]).status === 0]);
  await attempt("cli: pending → 0", async () => [cli(["--sqlite", makeDb({ apply: upTo("0014") })]).status === 0]);
  await attempt("cli: drift → 1", async () => [cli(["--sqlite", makeDb({ apply: upTo("0014"), record: upTo("0009") })]).status === 1]);
  await attempt("cli: no input → 2", async () => [cli([]).status === 2]);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} schema-readiness checks passed`);
process.exitCode = passed === results.length ? 0 : 1;
