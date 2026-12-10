// Schema readiness (#82): ready / pending / drift against real SQLite
// databases built from this repository's migrations. Standalone; not in
// test/run.mjs while #200 holds that file's integration.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { readiness, dumpSqlite, parseDump, summaryMarkdown, DUMP_SQL } from "../scripts/schema-readiness.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}

const files = fs.readdirSync(path.join(root, "migrations")).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "schema-readiness-"));
let n = 0;
// A database the way wrangler leaves it: the applied files' SQL, and their
// names in d1_migrations (wrangler's table shape).
function makeDb({ apply = files, record = apply, after = "" } = {}) {
  const file = path.join(tmp, `db${n++}.sqlite`);
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)");
  for (const f of apply) db.exec(fs.readFileSync(path.join(root, "migrations", f), "utf8"));
  const ins = db.prepare("INSERT INTO d1_migrations (name) VALUES (?)");
  for (const f of record) ins.run(f);
  if (after) db.exec(after);
  db.close();
  return file;
}
const run = async (opts) => readiness(root, await dumpSqlite(makeDb(opts)));
const kinds = (r) => r.drift.map((d) => d.kind);

try {
  let r = await run();
  check("ready: every file applied and recorded", r.state === "ready" && r.pending.length === 0 && r.drift.length === 0, r);

  const upTo = (slot) => files.filter((f) => f.slice(0, 4) <= slot);
  r = await run({ apply: upTo("0014") });
  check("pending: schema matches the record; the unapplied files are listed in order",
    r.state === "pending" && r.drift.length === 0 && r.pending[0].startsWith("0015_") && r.pending.length === files.length - upTo("0014").length && Object.keys(r.collides).length === 0, r);

  r = await run({ apply: upTo("0014"), record: upTo("0009") });
  check("drift (#45): tables exist that no recorded migration creates, naming the unrecorded migration",
    r.state === "drift" && r.drift.some((d) => d.kind === "unexpected-table" && /0012_watched_wallets\.sql is not recorded/.test(d.detail)), r.drift.slice(0, 3));

  r = await run({ apply: upTo("0009"), record: upTo("0014") });
  check("drift: a recorded migration whose tables are missing", r.state === "drift" && r.drift.some((d) => d.kind === "missing-table" && /^watched_wallets/.test(d.detail)), r.drift.slice(0, 3));

  r = await run({ apply: upTo("0014"), record: [...upTo("0013"), "0014_stripe_events_v2.sql"] });
  check("drift: a recorded name with no file (renamed after it was applied)",
    r.state === "drift" && kinds(r).includes("recorded-without-file"), r.drift);
  check("drift: the renamed file is still pending and flagged as colliding with the tables it already made (the 0034→0030 step-up rename)",
    r.pending.includes("0014_stripe_events.sql") && (r.collides["0014_stripe_events.sql"] ?? []).length > 0 &&
    /0014_stripe_events\.sql` — do not apply yet: it creates/.test(summaryMarkdown(r)), { pending: r.pending, collides: r.collides });

  r = await run({ after: "ALTER TABLE watched_wallets ADD COLUMN hand_added TEXT" });
  check("drift: a column added by hand", r.state === "drift" && r.drift.some((d) => d.kind === "unexpected-column" && d.detail === "watched_wallets.hand_added"), r.drift);

  r = await run({ after: "ALTER TABLE api_keys DROP COLUMN prefix" });
  check("drift: a column missing", r.state === "drift" && r.drift.some((d) => d.kind === "missing-column" && d.detail === "api_keys.prefix"), r.drift);

  // Out-of-order history as production may have it: 0023 recorded before 0018+.
  const late = files.filter((f) => f.slice(0, 4) >= "0018" && f.slice(0, 4) < "0023");
  const order = [...files.filter((f) => !late.includes(f) && f.slice(0, 4) !== "0023"), ...files.filter((f) => f.startsWith("0023_")), ...late];
  r = await run({ apply: order, record: order });
  check("ready: an out-of-order history (0023 before 0018–0022) is compared as applied", r.state === "ready", r);

  // Read-only: the database file is byte-identical after a check.
  const f = makeDb({ apply: upTo("0014") });
  const sum = () => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex");
  const before = sum();
  await readiness(root, await dumpSqlite(f));
  check("read-only: checking a database leaves its file unchanged (opened readOnly, nothing repaired)", sum() === before);

  // wrangler `d1 execute --json` output for the two DUMP_SQL queries.
  const local = await dumpSqlite(makeDb());
  const wr = JSON.stringify([{ results: local.migrations.map((name) => ({ name })), success: true }, { results: local.columns, success: true }]);
  r = await readiness(root, parseDump(wr));
  check("dump: wrangler --json output of the two DUMP_SQL queries is accepted", r.state === "ready", r);
  check("dump: the queries are read-only (SELECT only, no PRAGMA statement)",
    Object.values(DUMP_SQL).every((q) => /^SELECT /.test(q) && !/\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE)\b/i.test(q)));

  const md = summaryMarkdown(await run({ apply: upTo("0014"), record: upTo("0009") }));
  check("summary: drift says nothing was changed and names each difference", /schema drift/.test(md) && /Nothing was changed/.test(md) && /unexpected-table/.test(md), md);

  // CLI exit codes.
  const cli = (args) => spawnSync(process.execPath, ["--no-warnings", path.join(root, "scripts/schema-readiness.mjs"), ...args], { encoding: "utf8" });
  check("cli: ready → 0", cli(["--sqlite", makeDb()]).status === 0);
  check("cli: pending → 0", cli(["--sqlite", makeDb({ apply: upTo("0014") })]).status === 0);
  check("cli: drift → 1", cli(["--sqlite", makeDb({ apply: upTo("0014"), record: upTo("0009") })]).status === 1);
  check("cli: no input → 2", cli([]).status === 2);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} schema-readiness checks passed`);
process.exitCode = passed === results.length ? 0 : 1;
