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
