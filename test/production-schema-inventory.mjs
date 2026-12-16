// Production schema inventory, compared to expectations (read-only evidence).
//
// test/fixtures/migrations/production-schema-2026-12-16.json is the schema of
// production D1 `defi_health`, read on 2026-12-16 with SELECT statements only
// (the D1 API reported rows_written 0 and changed_db false for every query):
// the d1_migrations names in order, and one row per column (table, column,
// type, not-null, pk). It holds no row data, no secrets and no identities.
//
// What it records: production's ledger has 14 rows (0001-0013, 0015). Its
// tables and columns are exactly what those migrations create, plus
// `stripe_events`, which matches 0014_stripe_events.sql column for column but
// was never recorded. That table was made by hand. It is evidence, not
// migration history: nothing here inserts a ledger row or treats the table's
// presence as 0014 having been applied. See
// docs/production-schema-inventory-2026-12-16.md.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readiness, parseDump, columnsSha256, expectedShape, shapeFromRows } from "../scripts/schema-readiness.mjs";
import { suggestFromDump } from "../scripts/release-schema-gate.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIXTURE = path.join(root, "test/fixtures/migrations/production-schema-2026-12-16.json");
const results = [];
const check = (name, ok, detail) => { results.push({ name, ok: !!ok }); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail)}`}`); };

const raw = JSON.parse(fs.readFileSync(FIXTURE, "utf8"));
const dump = parseDump(raw);
const files = fs.readdirSync(path.join(root, "migrations")).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();

// The fixture is schema only.
const allowed = new Set(["tbl", "col", "type", "not_null", "pk"]);
check("fixture: every column row carries only table, column, type, not-null and pk (no row data)",
  dump.columns.length > 0 && dump.columns.every((r) => Object.keys(r).every((k) => allowed.has(k))), null);
check("fixture: top level holds only source, migrations and columns", Object.keys(raw).sort().join() === "columns,migrations,source", Object.keys(raw));
check("fixture: the recorded ledger is 0001-0013 then 0015 (14 rows, 0014 absent)",
  dump.migrations.length === 14 && !dump.migrations.includes("0014_stripe_events.sql") && dump.migrations.at(-1) === "0015_account_identities.sql", dump.migrations);

// Compared with expectations by the same read-only checker deploys use.
const r = await readiness(root, dump);
check("readiness: production is drift, not ready and not pending", r.state === "drift", r.state);
check("readiness: the only mismatch is stripe_events, named with the migration that would have created it",
  r.drift.length === 1 && r.drift[0].kind === "unexpected-table" && /stripe_events exists but its migration 0014_stripe_events\.sql is not recorded/.test(r.drift[0].detail), r.drift);
check("readiness: no recorded migration is missing a table or column in production",
  !r.drift.some((d) => /missing|differs/.test(d.kind)), r.drift);
check("readiness: 0014 is flagged as colliding with the table that already exists (do not apply it as is)",
  JSON.stringify(r.collides["0014_stripe_events.sql"]) === JSON.stringify(["stripe_events"]), r.collides);
check("readiness: pending is every file not in the ledger, in order, starting with 0014",
  JSON.stringify(r.pending) === JSON.stringify(files.filter((f) => !dump.migrations.includes(f))) && r.pending[0] === "0014_stripe_events.sql", r.pending);

// Presence is not success: the hand-made table matches 0014 exactly, and is still not counted as applied.
const { shape: with0014 } = await expectedShape(root, [...dump.migrations.slice(0, 13), "0014_stripe_events.sql", dump.migrations[13]]);
const actual = shapeFromRows(dump.columns);
check("stripe_events in production matches 0014_stripe_events.sql column for column",
  JSON.stringify(actual.stripe_events) === JSON.stringify(with0014.stripe_events), { actual: actual.stripe_events, expected: with0014.stripe_events });
check("with 0014 recorded the same physical schema would be pending, not drift (so the gap is the ledger, not the schema)",
  (await readiness(root, { ...dump, migrations: [...dump.migrations.slice(0, 13), "0014_stripe_events.sql", dump.migrations[13]] })).state === "pending", null);

// Owner decision 2026-12-16: record 0014 by hand. d1_migrations gives it the next id, so it is recorded AFTER 0015.
const afterInsert = { ...dump, migrations: [...dump.migrations, "0014_stripe_events.sql"] };
const ri = await readiness(root, afterInsert);
check("after the owner's ledger insert (0014 recorded after 0015) the same schema reads pending with no drift, 0016 first",
  ri.state === "pending" && ri.drift.length === 0 && ri.pending[0] === "0016_job_state.sql" && !ri.pending.includes("0014_stripe_events.sql"), ri);
check("the runbook's INSERT is guarded (WHERE NOT EXISTS) so re-running it records 0014 once",
  /INSERT INTO d1_migrations \(name\) SELECT '0014_stripe_events\.sql' WHERE NOT EXISTS/.test(fs.readFileSync(path.join(root, "docs/production-schema-inventory-2026-12-16.md"), "utf8")), null);

// Indexes and triggers (a separate read-only query, kept in its own fixture
// so the column fixture above stays the readiness dump). D1 refuses
// pragma_index_list() on its internal _cf_KV table, so the query skips _cf_*.
const OBJECTS_SQL = "SELECT 'index' AS kind, m.name AS tbl, il.name AS name, il.\"unique\" AS uniq, il.origin AS origin, il.partial AS partial, (SELECT group_concat(ii.name, ',') FROM pragma_index_info(il.name) ii) AS cols FROM sqlite_master m JOIN pragma_index_list(m.name) il WHERE m.type = 'table' AND substr(m.name, 1, 4) <> '_cf_' UNION ALL SELECT 'trigger', tbl_name, name, NULL, NULL, NULL, NULL FROM sqlite_master WHERE type = 'trigger' AND substr(tbl_name, 1, 4) <> '_cf_' ORDER BY 1, 2, 3";
const prodObjects = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/migrations/production-objects-2026-12-16.json"), "utf8")).objects
  .filter((o) => o.tbl !== "d1_migrations");
{
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  for (const f of [...dump.migrations.slice(0, 13), "0014_stripe_events.sql", dump.migrations[13]]) db.exec(fs.readFileSync(path.join(root, "migrations", f), "utf8"));
  const local = db.prepare(OBJECTS_SQL).all().map((r) => ({ ...r }));
  db.close();
  const key = (o) => JSON.stringify([o.kind, o.tbl, o.name, o.uniq, o.origin, o.partial, o.cols]);
  const a = prodObjects.map(key).sort(), b = local.map(key).sort();
  const onlyProd = a.filter((k) => !b.includes(k)), onlyLocal = b.filter((k) => !a.includes(k));
  check("objects fixture: schema only (kind, table, name, unique, origin, partial, key columns)",
    prodObjects.every((o) => Object.keys(o).sort().join() === "cols,kind,name,origin,partial,tbl,uniq"), null);
  check("indexes and triggers in production equal the recorded migrations plus 0014 (59 indexes incl. automatic ones, 1 trigger)",
    onlyProd.length === 0 && onlyLocal.length === 0 && prodObjects.filter((o) => o.kind === "trigger").length === 1, { onlyProd, onlyLocal });
}

// The deploy gate's suggestion from this record attests only what is recorded.
const sug = suggestFromDump(raw, files);
check("release gate: the attestation suggested for this record is 0001-0013,0015 (0014 not attested)",
  sug.ok && sug.attestation === "0001-0013,0015", sug);

// Fingerprint, for comparing a later read-only inventory with this one.
const fp = columnsSha256(dump.columns);
check("fingerprint of the production column inventory is recorded in the evidence doc",
  fs.readFileSync(path.join(root, "docs/production-schema-inventory-2026-12-16.md"), "utf8").includes(fp), fp);

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
console.log(`suite-result ${JSON.stringify({ suite: "production-schema-inventory", passed: results.length - failed, failed, total: results.length })}`);
process.exit(failed ? 1 : 0);
