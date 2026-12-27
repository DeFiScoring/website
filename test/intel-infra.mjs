/* Intel infrastructure-as-code and the isolated deploy workflow (#1073, INT-005),
 * reconciled with INT-002/003 (one config, one inventory) and INT-019/021 (one
 * ei_ schema migrations directory).
 *   - the one config, tools/intel/infra/wrangler.jsonc, passes INT-003 and
 *     binds exactly the five owner-provisioned resources plus the unprovisioned
 *     release bucket, which keeps every deploy refused; each alias, extra,
 *     production or renamed resource, public URL, trigger or live ingestion
 *     switch is refused;
 *   - the canonical ei_ migrations pass the migration rules (abort-only
 *     triggers), every bypass is refused, and wrangler's local emulation
 *     applies them to an empty database and on top of the prior schema;
 *   - one config and one migrations directory: a second of either, or a
 *     contract, config or schema contract naming another, is refused;
 *   - the deploy gate denies every unauthorized deploy with its reason, keeps
 *     both the deployment hold and the account-boundary denial, never prints a
 *     credential or account value, and makes no network call;
 *   - `wrangler deploy --dry-run` succeeds offline with an empty token;
 *   - the workflow: pinned, read-only token, secrets only in the main-only
 *     dispatch deploy job behind the intel-production environment, the gate
 *     before every Cloudflare call, a deploy argv INT-003 allows;
 *   - production workflows and wrangler.jsonc name nothing intel.
 * Synthetic values only, built at run time. No secrets; no network except
 * Wrangler's own (telemetry is switched off and nothing calls the API).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import * as yaml from "js-yaml";
import {
  DEPLOY_CONTRACT_VERSION, DEPLOY_REASONS, parseJsonc, configDigest, confirmPhrase, checkProvisioned, provisionedMatches,
  checkMigrations, createdObjects, deployDecision, validateDeployContract, INTEL_DEPLOY_PATHS, INTEL_DEPLOY_ARGV, INTEL_PROVISIONED,
  INTEL_INGEST_STOPPED, tokenizeSql, separateAccountVerified, deployAccountVerified,
} from "../tools/intel/lib/infra.mjs";
import { validate, deployArgsProblems } from "../tools/intel/isolation.mjs";
import { runCheck } from "../scripts/intel-infra-check.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${!cond && detail !== undefined ? `  →  ${JSON.stringify(detail).slice(0, 600)}` : ""}`);
}
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const IDS = JSON.parse(read("tools/intel/contracts/identities.v1.json"));
const DEPLOY = JSON.parse(read("tools/intel/infra/deploy.v1.json"));
const D1SCHEMA = JSON.parse(read("tools/intel/contracts/d1-schema.v1.json"));
const CONFIG_TEXT = read(DEPLOY.config);
const CONFIG = parseJsonc(CONFIG_TEXT);
const INVENTORY = parseJsonc(read(DEPLOY.inventory));
const PROD_CFG = parseJsonc(read("wrangler.jsonc"));
const clone = (x) => JSON.parse(JSON.stringify(x));
const iso = (c, mode = "config") => validate(c, { inventory: INVENTORY, production: PROD_CFG, mode, configDir: path.posix.dirname(DEPLOY.config) });
const codes = (ps) => [...new Set(ps.map((p) => p.code))];
const prules = (c) => checkProvisioned(c).problems.map((p) => p.rule);
// The deployable shape: the shipped config without the unprovisioned release
// bucket. Synthetic; it is never written to the repository.
const DEPLOYABLE = clone(CONFIG);
// The release bucket was dropped from INT-002 (owner decision 2026-12-22); this
// config binds it again.
const REBOUND = clone(CONFIG);
REBOUND.r2_buckets.push({ binding: "INTEL_RELEASES", bucket_name: "intel-release-channel" });

// ---------------------------------------------------------------- JSONC
check("jsonc: comments dropped, `//` inside a string kept, trailing commas accepted",
  JSON.stringify(parseJsonc('{\n // c\n "a": "http://x", /* b */ "b": [1,2,],\n}')) === JSON.stringify({ a: "http://x", b: [1, 2] }));
check("jsonc: an unterminated block comment throws", (() => { try { parseJsonc('{ /* x '); return false; } catch { return true; } })());
check("jsonc: a __proto__ key is refused", (() => { try { parseJsonc('{"__proto__": {}}'); return false; } catch { return true; } })());
check("jsonc: the production wrangler.jsonc parses", PROD_CFG.name === "defiscoring" && /^[0-9a-f]{32}$/.test(PROD_CFG.account_id));

// ---------------------------------------------------------------- one config, one inventory
check("paths: the contract pins the INT-002 config, the INT-002 inventory and the INT-019 migrations directory",
  DEPLOY.config === "tools/intel/infra/wrangler.jsonc" && DEPLOY.inventory === "tools/intel/contracts/bindings.v1.json" && DEPLOY.migrations_dir === "tools/intel/infra/migrations"
  && DEPLOY.config === INTEL_DEPLOY_PATHS.config && DEPLOY.migrations_dir === INTEL_DEPLOY_PATHS.migrations_dir && DEPLOY.migrations_dir === D1SCHEMA.migrations_dir);
check("paths: the retired INT-005 duplicates are gone (wrangler.intel.jsonc, tools/intel/migrations/, worker/index.mjs)",
  ["tools/intel/infra/wrangler.intel.jsonc", "tools/intel/migrations", "tools/intel/worker/index.mjs"].every((p) => !fs.existsSync(path.join(root, p))));
check("config: the shipped config passes INT-003 in config mode", iso(CONFIG).length === 0, iso(CONFIG));
const pre = iso(CONFIG, "preflight");
check("config: the INT-003 preflight finds no placeholder at the deployed top level (shared account: no account_id; the D1 id is provisioned)",
  pre.length === 0, pre);
check("config: Worker intel-engine, the contract's worker and every verifier secret is scoped to a Worker the inventory names; the collectors' keys to both that check them",
  CONFIG.name === "intel-engine" && DEPLOY.worker === CONFIG.name && INVENTORY.worker.name === CONFIG.name
  && Object.values(IDS.identities).flatMap((i) => (i.credentials || []).map((c) => c.verifier)).filter((v) => v?.store === "cloudflare-worker-secret").every((v) => ["intel-engine", "intel-ingest", "intel-release"].includes(v.scope))
  && IDS.identities.collector.credentials.some((c) => c.verifier?.scope === "intel-ingest" && c.verifier.also === "intel-engine"));
check("config: the recorded D1 id is the provisioned one, in config, inventory, contract and code",
  CONFIG.d1_databases[0].database_id === INTEL_PROVISIONED.d1[0].id && INVENTORY.bindings.find((b) => b.type === "d1").id === INTEL_PROVISIONED.d1[0].id
  && DEPLOY.provisioned_resources.d1[0].id === INTEL_PROVISIONED.d1[0].id && provisionedMatches(DEPLOY.provisioned_resources));
check("config: no route, cron, workers.dev or preview URL; ingestion off (INTEL_INGEST_ENABLED 0, INTEL_INGEST_STATE stopped)",
  Array.isArray(CONFIG.routes) && CONFIG.routes.length === 0 && CONFIG.triggers.crons.length === 0 && CONFIG.workers_dev === false && CONFIG.preview_urls === false
  && Object.entries(INTEL_INGEST_STOPPED).every(([k, v]) => CONFIG.vars[k] === v && CONFIG.env["intel-staging"].vars[k] === v));
check("config: shared-account mode, and no account id anywhere in the repository's intel config, inventory or contract",
  !("account_id" in CONFIG) && !("account_id" in INVENTORY.account) && INVENTORY.account.mode === "shared" && DEPLOY.account_mode === "shared"
  && /^decided 2026-12-22\b.*\bshared\b/.test(INVENTORY.account.decision) && !JSON.stringify(DEPLOY).includes(PROD_CFG.account_id));
check("contract: the deployment hold is true", DEPLOY.deployment_hold === true);

// ---------------------------------------------------------------- provisioned allowlist
const shippedP = checkProvisioned(CONFIG);
check("allowlist: the shipped config binds exactly the provisioned resources, with ingestion stopped", shippedP.ok && shippedP.problems.length === 0 && shippedP.ingestionStopped, shippedP);
const reboundP = checkProvisioned(REBOUND);
check("allowlist: binding the dropped release bucket again is refused, for that bucket only",
  !reboundP.ok && JSON.stringify(reboundP.unprovisioned) === JSON.stringify(["intel-release-channel"]) && reboundP.problems.length === 1, reboundP);
check("allowlist: the five provisioned resources, and only they, pass", checkProvisioned(DEPLOYABLE).ok, checkProvisioned(DEPLOYABLE).problems);
check("allowlist: exactly intel-metadata-db, intel-quarantine, intel-artifact-store, intel-work-queue, intel-work-queue-dlq",
  JSON.stringify([...INTEL_PROVISIONED.d1.map((d) => d.name), ...INTEL_PROVISIONED.r2, ...INTEL_PROVISIONED.queues, ...INTEL_PROVISIONED.dead_letter_queues])
  === JSON.stringify(["intel-metadata-db", "intel-quarantine", "intel-artifact-store", "intel-work-queue", "intel-work-queue-dlq"]) && Object.isFrozen(INTEL_PROVISIONED.r2));
check("allowlist: no staging resource or release bucket is listed as provisioned",
  DEPLOY.not_provisioned.resources.includes("intel-release-channel") && DEPLOY.not_provisioned.resources.filter((r) => /-staging/.test(r)).length === 6);
const PROD_D1 = PROD_CFG.d1_databases[0];
const PNEG = [
  ["another D1 id for intel-metadata-db", (c) => { c.d1_databases[0].database_id = randomUUID(); }, "d1-id-not-provisioned"],
  ["the production D1 id", (c) => { c.d1_databases[0].database_id = PROD_D1.database_id; }, "d1-id-not-provisioned"],
  ["the production D1 database", (c) => { c.d1_databases[0].database_name = PROD_D1.database_name; c.d1_databases[0].database_id = PROD_D1.database_id; }, "resource-not-provisioned"],
  ["an alias D1 name", (c) => { c.d1_databases[0].database_name = "intel-metadata-db-v2"; }, "resource-not-provisioned"],
  ["a second D1 database", (c) => { c.d1_databases.push({ binding: "INTEL_DB2", database_name: "intel-metadata-db", database_id: INTEL_PROVISIONED.d1[0].id, migrations_dir: "migrations" }); c.d1_databases[1].database_name = "intel-extra-db"; }, "resource-not-provisioned"],
  ["the unprovisioned release bucket", (c) => { c.r2_buckets.push({ binding: "INTEL_RELEASES", bucket_name: "intel-release-channel" }); }, "resource-not-provisioned"],
  ["a renamed bucket", (c) => { c.r2_buckets[1].bucket_name = "intel-artifacts"; }, "resource-not-provisioned"],
  ["…which also leaves a provisioned bucket unbound", (c) => { c.r2_buckets[1].bucket_name = "intel-artifacts"; }, "provisioned-resource-unbound"],
  ["a case alias of a bucket", (c) => { c.r2_buckets[0].bucket_name = "Intel-Quarantine"; }, "resource-not-provisioned"],
  ["a staging bucket at the top level", (c) => { c.r2_buckets[0].bucket_name = "intel-quarantine-staging"; }, "resource-not-provisioned"],
  ["a preview bucket", (c) => { c.r2_buckets[0].preview_bucket_name = "intel-quarantine"; }, "preview-bucket-not-allowed"],
  ["a preview database", (c) => { c.d1_databases[0].preview_database_id = randomUUID(); }, "preview-database-not-allowed"],
  ["a staging queue", (c) => { c.queues.producers[0].queue = "intel-work-queue-staging"; }, "resource-not-provisioned"],
  ["an alias dead-letter queue", (c) => { c.queues.consumers[0].dead_letter_queue = "intel-dlq"; }, "resource-not-provisioned"],
  ["the DLQ used as the work queue", (c) => { c.queues.producers[0].queue = "intel-work-queue-dlq"; }, "resource-not-provisioned"],
  ["a consumer without a dead-letter queue", (c) => { delete c.queues.consumers[0].dead_letter_queue; }, "consumer-without-dlq"],
  ["a production KV namespace", (c) => { c.kv_namespaces = [{ binding: "INTEL_KV", id: PROD_CFG.kv_namespaces[0].id }]; }, "binding-type-not-allowed"],
  ["a service binding to production", (c) => { c.services = [{ binding: "INTEL_SITE", service: "defiscoring" }]; }, "binding-type-not-allowed"],
  ["a Durable Object", (c) => { c.durable_objects = { bindings: [] }; }, "binding-type-not-allowed"],
  ["static assets", (c) => { c.assets = { directory: "./_site" }; }, "binding-type-not-allowed"],
  ["a route", (c) => { c.routes = [{ pattern: "intel.example.com/*", zone_name: "example.com" }]; }, "public-url"],
  ["a single route key", (c) => { c.route = "intel.example.com/*"; }, "public-url"],
  ["workers.dev on", (c) => { c.workers_dev = true; }, "public-url"],
  ["preview URLs omitted", (c) => { delete c.preview_urls; }, "public-url"],
  ["a cron", (c) => { c.triggers.crons = ["*/5 * * * *"]; }, "trigger-not-allowed"],
  ["ingestion enabled", (c) => { c.vars.INTEL_INGEST_ENABLED = "1"; }, "ingestion-not-stopped"],
  ["the kill switch enabled", (c) => { c.vars.INTEL_INGEST_STATE = "enabled"; }, "ingestion-not-stopped"],
  ["the kill switch missing", (c) => { delete c.vars.INTEL_INGEST_STATE; }, "ingestion-not-stopped"],
  ["the Worker renamed to production", (c) => { c.name = "defiscoring"; }, "worker-not-allowlisted"],
  ["the Worker renamed to the retired intel-ingest-endpoint", (c) => { c.name = "intel-ingest-endpoint"; }, "worker-not-allowlisted"],
];
for (const [what, mut, rule] of PNEG) { const c = clone(DEPLOYABLE); mut(c); check(`allowlist refuses ${what} (${rule})`, prules(c).includes(rule), prules(c)); }
check("allowlist: a non-object is refused", !checkProvisioned(null).ok && !checkProvisioned([]).ok);
// The same refusals from INT-003, independently of the allowlist.
const INEG = [
  ["the production account", (c) => { c.account_id = PROD_CFG.account_id; }, "wrong-account"],
  ["the production D1 id", (c) => { c.d1_databases[0].database_id = PROD_D1.database_id; }, "production-id"],
  ["the production Worker name", (c) => { c.name = "defiscoring"; }, "wrong-name"],
  ["an alias bucket", (c) => { c.r2_buckets[0].bucket_name = "intel-quarantine-2"; }, "binding-mismatch"],
  ["an extra bucket", (c) => { c.r2_buckets.push({ binding: "INTEL_X", bucket_name: "intel-x" }); }, "unexpected-binding"],
  ["a route", (c) => { c.routes = [{ pattern: "a.example/*" }]; }, "routes"],
];
for (const [what, mut, rule] of INEG) { const c = clone(CONFIG); mut(c); check(`INT-003 refuses ${what} (${rule})`, codes(iso(c)).includes(rule), codes(iso(c))); }

// ---------------------------------------------------------------- migrations
const migDir = path.join(root, DEPLOY.migrations_dir);
const MIGS = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).map((name) => ({ name, sql: fs.readFileSync(path.join(migDir, name), "utf8") }));
const PROD_MIGS = fs.readdirSync(path.join(root, "migrations")).filter((f) => f.endsWith(".sql")).map((name) => ({ name, sql: read(`migrations/${name}`) }));
const PROD_OBJECTS = createdObjects(PROD_MIGS);
const mig = checkMigrations(MIGS, { productionObjects: PROD_OBJECTS, prefix: D1SCHEMA.table_prefix });
check("migrations: the canonical ei_ schema (INT-019/021) passes, with its abort-only triggers", mig.ok && mig.count === 5 && D1SCHEMA.table_prefix === "ei_", mig.errors);
check("migrations: the schema's triggers are all abort-only guards (61 of them)",
  MIGS.reduce((n, m) => n + (m.sql.match(/CREATE TRIGGER/g) || []).length, 0) === 61 && MIGS.every((m) => !/AFTER\s+(INSERT|UPDATE|DELETE)/i.test(m.sql)));
check("migrations: non-SQL files in the directory (README.md) are ignored by the check, not migrated",
  fs.readdirSync(migDir).some((f) => !f.endsWith(".sql")) && runCheck(root).migrations === MIGS.length);
const migRefuses = (files, rule) => checkMigrations(files).errors.some((e) => e.rule === rule);
const ok1 = { name: "0001_a.sql", sql: "CREATE TABLE ei_a (id TEXT PRIMARY KEY, n INTEGER);" };
check("migrations: none at all is refused", migRefuses([], "no-migrations"));
check("migrations: a gap in numbering is refused", migRefuses([ok1, { name: "0003_c.sql", sql: "CREATE TABLE ei_c (id TEXT);" }], "migration-not-contiguous"));
check("migrations: a bad file name is refused", migRefuses([{ name: "init.sql", sql: ok1.sql }], "migration-name"));
check("migrations: the retired synthetic intel_ prefix is refused (one schema only)", migRefuses([{ name: "0001_a.sql", sql: "CREATE TABLE intel_metadata (id TEXT);" }], "object-not-intel"));
check("migrations: a table without ei_ is refused", migRefuses([{ name: "0001_a.sql", sql: "CREATE TABLE users (id TEXT);" }], "object-not-intel"));
check("migrations: an index named outside idx_ei_/ei_ is refused", migRefuses([ok1, { name: "0002_b.sql", sql: "CREATE INDEX intel_i ON ei_a (n);" }], "object-not-intel"));
check("migrations: an index on a production table is refused", migRefuses([ok1, { name: "0002_b.sql", sql: "CREATE INDEX idx_ei_i ON api_keys (id);" }], "object-not-intel"));
check("migrations: writing or dropping a non-ei_ table is refused",
  ["INSERT INTO api_keys VALUES (1);", "UPDATE users SET a = 1;", "DELETE FROM sessions;", "DROP TABLE IF EXISTS users;", "ALTER TABLE users ADD c TEXT;"]
    .every((sql) => migRefuses([ok1, { name: "0002_b.sql", sql: "CREATE TABLE ei_b (id TEXT);\n" + sql }], "object-not-intel")));
check("migrations: ATTACH, DETACH, PRAGMA and VACUUM are refused",
  ["ATTACH DATABASE 'x' AS y;", "DETACH y;", "PRAGMA foreign_keys = OFF;", "VACUUM;"].every((sql) => migRefuses([{ name: "0001_a.sql", sql: ok1.sql + "\n" + sql }], "forbidden-statement")));
check("migrations: comments are ignored; ON CONFLICT and ei_ references are accepted",
  checkMigrations([ok1, { name: "0002_b.sql", sql: "-- PRAGMA would be refused\n/* ATTACH */\nCREATE TABLE ei_b (id TEXT REFERENCES ei_a(id));\nINSERT INTO ei_b (id) VALUES ('x') ON CONFLICT (id) DO NOTHING;" }]).ok);
check("migrations: creating or writing a name the production schema uses is refused",
  checkMigrations([{ name: "0001_a.sql", sql: "CREATE TABLE IF NOT EXISTS ei_events (id TEXT);" }], { productionObjects: new Set(["ei_events"]) }).errors.some((e) => e.rule === "production-object-name"));
check("migrations: no shipped intel object shares a production name", [...createdObjects(MIGS)].every((n) => !PROD_OBJECTS.has(n)), [...createdObjects(MIGS)].filter((n) => PROD_OBJECTS.has(n)));
check("migrations: an empty migration is refused", migRefuses([{ name: "0001_a.sql", sql: "-- nothing\n" }], "migration-empty"));
// Triggers: allowed only as BEFORE … BEGIN SELECT RAISE(ABORT|FAIL|ROLLBACK, '…'); END on an ei_ table.
const trg = (sql) => checkMigrations([ok1, { name: "0002_b.sql", sql }]);
const T_OK = [
  ["a plain immutability guard", "CREATE TRIGGER trg_ei_a_no_update BEFORE UPDATE ON ei_a BEGIN SELECT RAISE(ABORT, 'immutable'); END;"],
  ["IF NOT EXISTS, FOR EACH ROW, a WHEN reading an ei_ table with a qualified column", "CREATE TRIGGER IF NOT EXISTS trg_ei_a_x BEFORE INSERT ON ei_a FOR EACH ROW WHEN NEW.n < 0 OR EXISTS (SELECT 1 FROM ei_a WHERE ei_a.id = NEW.id) BEGIN SELECT RAISE(FAIL, 'x'); END;"],
  ["a WHEN with an aggregate subquery and ROLLBACK", "CREATE TRIGGER trg_ei_a_y BEFORE DELETE ON ei_a WHEN (SELECT COUNT(*) FROM ei_a) > 3 BEGIN SELECT RAISE(ROLLBACK, 'x'); END;"],
];
for (const [what, sql] of T_OK) check(`trigger: ${what} is accepted`, trg(sql).ok, trg(sql).errors);
const T_NO = [
  ["an AFTER trigger", "CREATE TRIGGER trg_ei_a_w AFTER INSERT ON ei_a BEGIN SELECT RAISE(ABORT, 'x'); END;", "forbidden-statement"],
  ["an INSTEAD OF trigger", "CREATE TRIGGER trg_ei_a_w INSTEAD OF INSERT ON ei_a BEGIN SELECT RAISE(ABORT, 'x'); END;", "forbidden-statement"],
  ["a body that writes", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a BEGIN DELETE FROM ei_a; END;", "forbidden-statement"],
  ["a body that writes after the RAISE", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a BEGIN SELECT RAISE(ABORT, 'x'); DELETE FROM ei_a; END;", "forbidden-statement"],
  ["a body that inserts into production", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a BEGIN INSERT INTO users VALUES (1); END;", "forbidden-statement"],
  ["RAISE(IGNORE), which silently drops a write", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a BEGIN SELECT RAISE(IGNORE); END;", "forbidden-statement"],
  ["a trigger on a production table", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON users BEGIN SELECT RAISE(ABORT, 'x'); END;", "object-not-intel"],
  ["a WHEN reading a production table", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a WHEN EXISTS (SELECT 1 FROM users) BEGIN SELECT RAISE(ABORT, 'x'); END;", "object-not-intel"],
  ["a WHEN reading a production table through a comma join", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a WHEN EXISTS (SELECT 1 FROM ei_a, users) BEGIN SELECT RAISE(ABORT, 'x'); END;", "object-not-intel"],
  ["…through an aliased comma join", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a WHEN EXISTS (SELECT 1 FROM ei_a AS a, users u) BEGIN SELECT RAISE(ABORT, 'x'); END;", "object-not-intel"],
  ["…through a JOIN", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a WHEN EXISTS (SELECT 1 FROM ei_a LEFT JOIN users ON 1) BEGIN SELECT RAISE(ABORT, 'x'); END;", "object-not-intel"],
  ["a WHEN with a schema-qualified table", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a WHEN EXISTS (SELECT 1 FROM main.ei_a) BEGIN SELECT RAISE(ABORT, 'x'); END;", "forbidden-statement"],
  ["a WHEN with a table-valued function", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a WHEN EXISTS (SELECT 1 FROM pragma_table_info('users')) BEGIN SELECT RAISE(ABORT, 'x'); END;", "forbidden-statement"],
  ["a WHEN with a CTE", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a WHEN EXISTS (WITH x AS (SELECT 1) SELECT * FROM x) BEGIN SELECT RAISE(ABORT, 'x'); END;", "forbidden-statement"],
  ["a WHEN calling load_extension", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a WHEN load_extension('x') BEGIN SELECT RAISE(ABORT, 'x'); END;", "forbidden-statement"],
  ["a trigger name outside trg_ei_", "CREATE TRIGGER ei_a_w BEFORE INSERT ON ei_a BEGIN SELECT RAISE(ABORT, 'x'); END;", "object-not-intel"],
  ["a temporary trigger", "CREATE TEMP TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a BEGIN SELECT RAISE(ABORT, 'x'); END;", "forbidden-statement"],
  ["UPDATE OF (not a recognised form)", "CREATE TRIGGER trg_ei_a_w BEFORE UPDATE OF n ON ei_a BEGIN SELECT RAISE(ABORT, 'x'); END;", "forbidden-statement"],
  ["a trigger with no END", "CREATE TRIGGER trg_ei_a_w BEFORE INSERT ON ei_a BEGIN SELECT RAISE(ABORT, 'x');", "forbidden-statement"],
];
for (const [what, sql, rule] of T_NO) check(`trigger: ${what} is refused (${rule})`, trg(sql).errors.some((e) => e.rule === rule), trg(sql).errors);
// Bypasses the independent review found in the regex checker, each refused now.
const BYPASS = [
  ["a comment marker inside a string hiding a DROP", "INSERT INTO ei_a (id) VALUES ('--');\nDROP TABLE users;", "object-not-intel"],
  ["a block-comment opener inside a string hiding an ATTACH", "INSERT INTO ei_a (id) VALUES ('/*');\nATTACH DATABASE 'x' AS y; -- */", "forbidden-statement"],
  ["a trigger on a production table", "CREATE TRIGGER ei_t AFTER INSERT ON users BEGIN DELETE FROM users; END;", "forbidden-statement"],
  ["REPLACE INTO a production table", "REPLACE INTO users (id) VALUES ('x');", "object-not-intel"],
  ["INSERT OR REPLACE INTO a production table", "INSERT OR REPLACE INTO users (id) VALUES ('x');", "object-not-intel"],
  ["renaming an intel table to a production name", "ALTER TABLE ei_a RENAME TO users;", "forbidden-statement"],
  ["renaming an intel table to ei_events", "ALTER TABLE ei_a RENAME TO ei_events;", "forbidden-statement"],
  ["a quoted name with a space", 'CREATE TABLE "ei_a users" (id TEXT);', "object-not-intel"],
  ["a bracket-quoted production name", "DELETE FROM [users];", "object-not-intel"],
  ["a schema-qualified name", "CREATE TABLE main.ei_q (id TEXT);", "qualified-name"],
  ["a schema-qualified index target", "CREATE INDEX idx_ei_i ON main.users (id);", "qualified-name"],
  ["copying another table with SELECT", "INSERT INTO ei_a SELECT * FROM users;", "forbidden-statement"],
  ["CREATE TABLE AS SELECT", "CREATE TABLE ei_c AS SELECT * FROM users;", "forbidden-statement"],
  ["a view", "CREATE VIEW ei_v AS SELECT 1;", "forbidden-statement"],
  ["a temporary table", "CREATE TEMP TABLE ei_t (id TEXT);", "forbidden-statement"],
  ["a virtual table", "CREATE VIRTUAL TABLE ei_f USING fts5(x);", "forbidden-statement"],
  ["a transaction", "BEGIN; CREATE TABLE ei_c (id TEXT); COMMIT;", "forbidden-statement"],
  ["an unknown statement form", "REINDEX ei_a;", "forbidden-statement"],
  ["an unlisted statement", "ANALYZE;", "forbidden-statement"],
  ["a statement that is not one of the allowed forms", "INSERT INTO ei_a DEFAULT VALUES; CREATE UNIQUE TABLE ei_x (id TEXT);", "statement-not-allowed"],
  ["an unterminated string", "CREATE TABLE ei_c (id TEXT DEFAULT 'x);", "sql-unreadable"],
  ["an unterminated comment", "CREATE TABLE ei_c (id TEXT); /* DROP TABLE users;", "sql-unreadable"],
  ["a reference to a production table", "CREATE TABLE ei_c (id TEXT REFERENCES users(id));", "object-not-intel"],
  ["an index on a quoted production table", 'CREATE INDEX idx_ei_i ON "users" (id);', "object-not-intel"],
];
for (const [what, sql, rule] of BYPASS) {
  const r = checkMigrations([ok1, { name: "0002_b.sql", sql }]);
  check(`migrations: ${what} is refused (${rule})`, r.errors.some((e) => e.rule === rule), r.errors);
}
check("migrations: a trigger is refused for the word TRIGGER itself, not only its BEGIN body",
  checkMigrations([ok1, { name: "0002_b.sql", sql: "CREATE TRIGGER ei_t AFTER INSERT ON users BEGIN DELETE FROM users; END;" }]).errors.some((e) => /TRIGGER/.test(e.detail)));
check("migrations: strings, quoted intel names and comments with keywords are read correctly",
  checkMigrations([ok1, { name: "0002_b.sql", sql: "/* SELECT * FROM users; */ CREATE TABLE \"ei_q\" (id TEXT DEFAULT 'DROP TABLE users; -- x', n REAL DEFAULT 1.5);\nINSERT INTO ei_q (id) VALUES ('it''s');\nALTER TABLE ei_q ADD COLUMN note TEXT;\nCREATE UNIQUE INDEX IF NOT EXISTS idx_ei_q_id ON ei_q (id);" }]).ok,
  checkMigrations([ok1, { name: "0002_b.sql", sql: "/* SELECT * FROM users; */ CREATE TABLE \"ei_q\" (id TEXT DEFAULT 'DROP TABLE users; -- x', n REAL DEFAULT 1.5);" }]).errors);
check("tokenizer: a doubled quote stays inside the string", JSON.stringify(tokenizeSql("'a''b' x").map((t) => t.kind)) === JSON.stringify(["string", "word"]));
check("createdObjects reads quoted and qualified names", JSON.stringify([...createdObjects([{ name: "x.sql", sql: 'CREATE TABLE IF NOT EXISTS "ei_events" (x); CREATE INDEX main.idx ON t (x);' }])].sort()) === JSON.stringify(["ei_events", "idx"]));


// ---------------------------------------------------------------- local emulation: apply the schema
// wrangler's local D1 (Miniflare) only: --local --persist-to a temporary
// directory, a synthetic config naming a synthetic database id. Applied to an
// empty database, and on top of the prior schema (0001-0002, then 0003).
const WRANGLER = path.join(root, "node_modules/.bin/wrangler");
// No credential, no telemetry, and no Miniflare cf.json download: offline.
const wenv = { ...process.env, CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true", CLOUDFLARE_CF_FETCH_ENABLED: "false", CI: "1" };
check("local emulation: no credential, telemetry off, Miniflare's cf.json fetch off", wenv.CLOUDFLARE_API_TOKEN === "" && wenv.WRANGLER_SEND_METRICS === "false" && wenv.CLOUDFLARE_CF_FETCH_ENABLED === "false");
function localApply(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "intel-d1-local-"));
  fs.mkdirSync(path.join(dir, "migrations"));
  fs.writeFileSync(path.join(dir, "wrangler.jsonc"), JSON.stringify({ name: "intel-migration-rehearsal", compatibility_date: "2025-04-01", d1_databases: [{ binding: "INTEL_DB", database_name: "intel-metadata-db", database_id: randomUUID(), migrations_dir: "migrations" }] }));
  const apply = (names) => {
    for (const n of names) fs.copyFileSync(path.join(migDir, n), path.join(dir, "migrations", n));
    return spawnSync(WRANGLER, ["d1", "migrations", "apply", "intel-metadata-db", "--local", "--persist-to", path.join(dir, "state"), "--config", path.join(dir, "wrangler.jsonc")], { cwd: dir, encoding: "utf8", timeout: 180000, env: wenv });
  };
  const runs = files.map((names) => apply(names));
  // Miniflare keeps each D1 database as <sha256>.sqlite (plus its WAL) under
  // v3/d1/miniflare-D1DatabaseObject; metadata.sqlite is its own bookkeeping.
  const d1dir = path.join(dir, "state", "v3", "d1", "miniflare-D1DatabaseObject");
  const dbs = fs.existsSync(d1dir) ? fs.readdirSync(d1dir).filter((f) => /^[0-9a-f]{64}\.sqlite$/.test(f)) : [];
  const sqlite = dbs.length === 1 ? path.join(d1dir, dbs[0]) : null;
  return { dir, runs, sqlite };
}
const names = MIGS.map((m) => m.name).sort();
const empty = localApply([names]);
const prior = localApply([names.slice(0, 3), names.slice(3)]);
try {
  check("local D1: the canonical migrations apply to an empty database", empty.runs.every((r) => r.status === 0) && !!empty.sqlite, empty.runs.map((r) => (r.stdout + r.stderr).slice(-400)));
  check("local D1: 0004 applies on top of the prior schema (0001-0003 already applied)", prior.runs.every((r) => r.status === 0) && !!prior.sqlite, prior.runs.map((r) => (r.stdout + r.stderr).slice(-400)));
  const schemaOf = (f) => { const db = new DatabaseSync(f, { readOnly: true }); try { return db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY type, name").all().map((r) => `${r.type} ${r.name} ${r.sql}`); } finally { db.close(); } };
  if (empty.sqlite && prior.sqlite) {
    const a = schemaOf(empty.sqlite), b = schemaOf(prior.sqlite);
    check("local D1: both paths end in the same schema", a.length > 0 && JSON.stringify(a) === JSON.stringify(b));
    const db = new DatabaseSync(empty.sqlite);
    try {
      db.exec("PRAGMA foreign_keys = ON");
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'").all().map((r) => r.name);
      check("local D1: 30 tables, all ei_", tables.length === 30 && tables.every((t) => t.startsWith("ei_")), tables);
      check("local D1: 61 triggers, all trg_ei_", db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all().every((r) => r.name.startsWith("trg_ei_")) && db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger'").get().n === 61);
      check("local D1: five schema versions recorded", db.prepare("SELECT COUNT(*) AS n FROM ei_schema_versions").get().n === 5);
      const refused = (sql) => { try { db.exec(sql); return false; } catch { return true; } };
      const digest = "ab".repeat(32);
      const row = `INSERT INTO ei_artifacts (digest, bucket, object_key, size_bytes, media_type, stored_at) VALUES ('${digest}', 'evidence', 'sha256/${digest}', 3, 'text/plain', 1)`;
      check("local D1: a well-formed synthetic artifact row is accepted", !refused(row));
      check("local D1: artifacts are immutable (UPDATE and DELETE abort through the trg_ei_ guards)",
        refused("UPDATE ei_artifacts SET size_bytes = 4") && refused("DELETE FROM ei_artifacts") && db.prepare("SELECT size_bytes FROM ei_artifacts").get().size_bytes === 3);
      check("local D1: uniqueness holds (the same artifact twice is refused)", refused(row));
      check("local D1: CHECK constraints hold (an object key not derived from the digest is refused)",
        refused(`INSERT INTO ei_artifacts (digest, bucket, object_key, size_bytes, media_type, stored_at) VALUES ('${"cd".repeat(32)}', 'evidence', 'other', 3, 'text/plain', 1)`));
      check("local D1: foreign keys hold (the database refuses a dangling reference)", db.prepare("PRAGMA foreign_key_check").all().length === 0);
      const fkTables = tables.filter((t) => db.prepare(`PRAGMA foreign_key_list(${t})`).all().length > 0);
      check("local D1: the schema declares foreign keys", fkTables.length >= 3, fkTables);
      const uniques = tables.flatMap((t) => db.prepare(`PRAGMA index_list(${t})`).all().filter((i) => i.unique).map((i) => `${t}.${i.name}`));
      check("local D1: the schema declares unique keys", uniques.length >= 10, uniques.length);
      check("local D1: no production table or object exists in the intel database", tables.every((t) => !PROD_OBJECTS.has(t)));
    } finally { db.close(); }
  }
} finally { for (const r of [empty, prior]) fs.rmSync(r.dir, { recursive: true, force: true }); }

// ---------------------------------------------------------------- deploy contract
const dc = validateDeployContract(DEPLOY, IDS);
check(`deploy contract v${DEPLOY_CONTRACT_VERSION}: validates against the identity contract`, dc.ok, dc.errors);
const dcRefuses = (mut, rule) => { const d = clone(DEPLOY); mut(d); return validateDeployContract(d, IDS).errors.some((e) => e.rule === rule); };
check("deploy contract: a production environment is refused", dcRefuses((d) => { d.environment = "production"; }, "environment-not-intel") && dcRefuses((d) => { d.environment = "production"; }, "production-environment"));
check("deploy contract: the production deploy token is refused", dcRefuses((d) => { d.credential.name = "CLOUDFLARE_API_TOKEN"; }, "credential-name"));
check("deploy contract: reusing an identity's credential is refused (the deploy token is not a runtime identity)",
  dcRefuses((d) => { d.credential.name = "INTEL_RELEASE_SIGNING_KEY"; }, "credential-shared-with-identity")
  && dcRefuses((d) => { d.credential.name = "INTEL_COLLECTOR_VERIFY_KEYS"; }, "credential-shared-with-identity"));
check("deploy contract: a value field is refused", dcRefuses((d) => { d.credential.value = "x"; }, "credential-value-field"));
check("deploy contract: a credential held outside the deploy environment is refused", dcRefuses((d) => { d.credential.holder = "intel-staging"; }, "credential-store"));
check("deploy contract: rotation beyond the identity contract's maximum is refused", dcRefuses((d) => { d.credential.rotation_days = IDS.max_rotation_days + 1; }, "credential-rotation"));
check("deploy contract: a push or pull_request trigger, or another branch, is refused",
  dcRefuses((d) => { d.allowed_event = "push"; }, "allowed-event") && dcRefuses((d) => { d.allowed_event = "pull_request"; }, "allowed-event")
  && dcRefuses((d) => { d.allowed_ref = "refs/heads/dev"; }, "allowed-ref"));
check("deploy contract: a variable marked secret, or without INTEL_, is refused",
  dcRefuses((d) => { d.variables[0].secret = true; }, "variable") && dcRefuses((d) => { d.variables[0].name = "ACCOUNT"; }, "variable"));
check("deploy contract: a missing or non-boolean deployment_hold is refused",
  dcRefuses((d) => { delete d.deployment_hold; }, "deployment-hold") && dcRefuses((d) => { d.deployment_hold = "false"; }, "deployment-hold") && dcRefuses((d) => { d.deployment_hold = 0; }, "deployment-hold"));
check("deploy contract: the retired config, migrations directory or Worker is refused",
  dcRefuses((d) => { d.config = "tools/intel/infra/wrangler.intel.jsonc"; }, "config-not-pinned") && dcRefuses((d) => { d.migrations_dir = "tools/intel/migrations"; }, "migrations-dir-not-pinned")
  && dcRefuses((d) => { d.worker = "intel-ingest-endpoint"; }, "worker-not-pinned") && dcRefuses((d) => { d.inventory = "tools/intel/contracts/other.json"; }, "inventory-not-pinned"));
check("deploy contract: widening, aliasing or re-pointing the provisioned list is refused",
  [(d) => d.provisioned_resources.r2.push("intel-release-channel"), (d) => { d.provisioned_resources.queues = ["intel-work-queue-2"]; }, (d) => { d.provisioned_resources.d1[0].id = randomUUID(); },
    (d) => { d.provisioned_resources.d1[0].id = PROD_D1.database_id; }, (d) => { d.provisioned_resources.kv = ["intel-kv"]; }, (d) => { delete d.provisioned_resources; }, (d) => { d.provisioned_resources.d1[0].extra = 1; }]
    .every((m) => dcRefuses(m, "provisioned-resources-not-pinned")));
check("deploy contract: a provisioned resource listed as unprovisioned is refused", dcRefuses((d) => { d.not_provisioned.resources.push("intel-quarantine"); }, "not-provisioned-overlaps"));
check("deploy contract: the credential note states that the account-level token reaches production and that the risk is accepted with the shared-account decision",
  /RISK IS ACCEPTED WITH THAT DECISION/.test(DEPLOY.credential.purpose) && /can change production resources/.test(DEPLOY.credential.purpose) && /governs only this workflow/.test(DEPLOY.credential.purpose));
check("deploy contract: account_mode must be separate or shared",
  dcRefuses((d) => { delete d.account_mode; }, "account-mode") && dcRefuses((d) => { d.account_mode = "production"; }, "account-mode") && dcRefuses((d) => { d.account_mode = "Shared"; }, "account-mode"));

// ---------------------------------------------------------------- deploy decision
const PROVISIONED_TEXT = CONFIG_TEXT;
const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";
const deployable = checkProvisioned(DEPLOYABLE);
const good = () => ({
  contract: { ...DEPLOY, deployment_hold: false }, event: "workflow_dispatch", ref: "refs/heads/main", commit: SHA, confirm: confirmPhrase(DEPLOY.worker, PROVISIONED_TEXT, SHA),
  configPath: DEPLOY.config, configText: PROVISIONED_TEXT, configCheck: { ok: true, placeholders: [] }, migrationsCheck: mig, provisionedCheck: deployable, deployArgsOk: true,
  credentialPresent: true, accountPresent: true, accountIsolationVerified: true, inventoryAccountMode: DEPLOY.account_mode,
});
check("decision: only with every condition met (a synthetic hold-false contract, a verified account for the recorded mode) → allowed", deployDecision(good()).allowed === true, deployDecision(good()));
check("decision: the confirmation is `deploy <worker> <sha256 of the config bytes> <commit>`",
  confirmPhrase(DEPLOY.worker, "x", SHA) === `deploy ${DEPLOY.worker} ${configDigest("x")} ${SHA}` && /^[0-9a-f]{64}$/.test(configDigest("x")));
const DENY = [
  ["a push", { event: "push" }, "wrong-event"],
  ["a pull request", { event: "pull_request" }, "wrong-event"],
  ["pull_request_target", { event: "pull_request_target" }, "wrong-event"],
  ["a schedule", { event: "schedule" }, "wrong-event"],
  ["a feature branch", { ref: "refs/heads/feature" }, "wrong-ref"],
  ["a tag", { ref: "refs/tags/v1" }, "wrong-ref"],
  ["a pull request merge ref", { ref: "refs/pull/1/merge" }, "wrong-ref"],
  ["no confirmation", { confirm: "" }, "confirm-missing"],
  ["a confirmation of other config bytes", { confirm: confirmPhrase(DEPLOY.worker, PROVISIONED_TEXT + " ", SHA) }, "confirm-mismatch"],
  ["a confirmation naming another Worker", { confirm: confirmPhrase("defiscoring", PROVISIONED_TEXT, SHA) }, "confirm-mismatch"],
  ["a confirmation naming the retired Worker", { confirm: confirmPhrase("intel-ingest-endpoint", PROVISIONED_TEXT, SHA) }, "confirm-mismatch"],
  ["a stale confirmation typed for another commit", { confirm: confirmPhrase(DEPLOY.worker, PROVISIONED_TEXT, OTHER_SHA) }, "confirm-mismatch"],
  ["the old phrase without a commit", { confirm: `deploy ${DEPLOY.worker} ${configDigest(PROVISIONED_TEXT)}` }, "confirm-mismatch"],
  ["no commit", { commit: undefined }, "commit-unknown"],
  ["a short commit", { commit: SHA.slice(0, 12), confirm: confirmPhrase(DEPLOY.worker, PROVISIONED_TEXT, SHA.slice(0, 12)) }, "commit-unknown"],
  ["an upper-case commit", { commit: SHA.toUpperCase(), confirm: confirmPhrase(DEPLOY.worker, PROVISIONED_TEXT, SHA.toUpperCase()) }, "commit-unknown"],
  ["a config path other than the pinned one", { configPath: "tools/intel/infra/other.jsonc" }, "config-path-mismatch"],
  ["the retired config path", { configPath: "tools/intel/infra/wrangler.intel.jsonc" }, "config-path-mismatch"],
  ["the production config path", { configPath: "wrangler.jsonc" }, "config-path-mismatch"],
  ["no config path", { configPath: undefined }, "config-path-mismatch"],
  ["a contract naming another config, even matching the path given", { contract: { ...DEPLOY, deployment_hold: false, config: "tools/intel/infra/benign.jsonc" }, configPath: "tools/intel/infra/benign.jsonc" }, "config-path-mismatch"],
  ["a bare `yes`", { confirm: "yes" }, "confirm-mismatch"],
  ["a confirmation in different case", { confirm: confirmPhrase(DEPLOY.worker, PROVISIONED_TEXT, SHA).toUpperCase() }, "confirm-mismatch"],
  ["a placeholder (the account)", { configCheck: { ok: true, placeholders: ["account_id"] } }, "placeholders-present"],
  ["the shipped deployment hold", { contract: DEPLOY }, "deployment-held"],
  ["a missing deployment hold", { contract: { ...DEPLOY, deployment_hold: undefined } }, "deployment-held"],
  ["a non-boolean deployment hold", { contract: { ...DEPLOY, deployment_hold: "false" } }, "deployment-held"],
  ["an unverified account boundary (the production account)", { accountIsolationVerified: false }, "account-isolation-unverified"],
  ["a truthy non-boolean account check", { accountIsolationVerified: "true" }, "account-isolation-unverified"],
  ["an inventory recording the other account mode", { inventoryAccountMode: "separate" }, "account-mode-mismatch"],
  ["no inventory account mode", { inventoryAccountMode: undefined }, "account-mode-mismatch"],
  ["a contract without an account mode", { contract: { ...DEPLOY, deployment_hold: false, account_mode: undefined }, inventoryAccountMode: undefined }, "account-mode-mismatch"],
  ["an unknown account mode recorded in both", { contract: { ...DEPLOY, deployment_hold: false, account_mode: "any" }, inventoryAccountMode: "any" }, "account-mode-mismatch"],
  ["an invalid config", { configCheck: { ok: false, placeholders: [] } }, "config-invalid"],
  ["invalid migrations", { migrationsCheck: { ok: false } }, "migrations-invalid"],
  ["a config that binds the dropped release bucket", { provisionedCheck: reboundP }, "resources-not-provisioned"],
  ["no allowlist check", { provisionedCheck: undefined }, "resources-not-provisioned"],
  ["ingestion switched on", { provisionedCheck: checkProvisioned({ ...clone(DEPLOYABLE), vars: { ...DEPLOYABLE.vars, INTEL_INGEST_STATE: "enabled" } }) }, "ingestion-not-stopped"],
  ["a deploy command line INT-003 refuses", { deployArgsOk: false }, "deploy-args-invalid"],
  ["no credential", { credentialPresent: false }, "credential-missing"],
  ["a truthy non-boolean credential flag", { credentialPresent: "yes" }, "credential-missing"],
  ["no account", { accountPresent: false }, "account-missing"],
];
for (const [what, over, reason] of DENY) {
  const d = deployDecision({ ...good(), ...over });
  check(`decision: ${what} → denied (${reason})`, d.allowed === false && d.reasons.includes(reason), d);
}
check("decision: the hold and the account-boundary denial are independent: each alone denies",
  JSON.stringify(deployDecision({ ...good(), contract: DEPLOY }).reasons) === JSON.stringify(["deployment-held"])
  && JSON.stringify(deployDecision({ ...good(), accountIsolationVerified: false }).reasons) === JSON.stringify(["account-isolation-unverified"]));
check("decision: no input, a missing contract or missing checks → denied",
  !deployDecision(null).allowed && !deployDecision({}).allowed && !deployDecision({ ...good(), contract: undefined }).allowed
  && !deployDecision({ ...good(), configCheck: undefined }).allowed && !deployDecision({ ...good(), migrationsCheck: undefined }).allowed);
check("decision: every reason is a declared reason", DENY.every(([, , r]) => DEPLOY_REASONS.includes(r)) && DEPLOY_REASONS.every((r) => DENY.some(([, , x]) => x === r)));
check("account check (separate): the production account, a case lookalike, absent and malformed values fail closed",
  !separateAccountVerified(PROD_CFG.account_id, PROD_CFG.account_id) && !separateAccountVerified(PROD_CFG.account_id.toUpperCase(), PROD_CFG.account_id) && !separateAccountVerified(undefined, PROD_CFG.account_id)
  && !separateAccountVerified("synthetic-account", PROD_CFG.account_id) && !separateAccountVerified(` ${PROD_CFG.account_id}`, PROD_CFG.account_id) && !separateAccountVerified("a".repeat(32), undefined));
const otherAccount = (PROD_CFG.account_id.toLowerCase() === "a".repeat(32) ? "b" : "a").repeat(32);
const PROD_ACCT = PROD_CFG.account_id;
check("account check (separate): a syntactically valid distinct account passes", separateAccountVerified(otherAccount, PROD_ACCT)
  && deployAccountVerified({ mode: "separate", envAccount: otherAccount, configAccount: undefined, productionAccount: PROD_ACCT })
  && !deployAccountVerified({ mode: "separate", envAccount: PROD_ACCT, configAccount: undefined, productionAccount: PROD_ACCT }));
// Shared mode (owner decision 2026-12-22): exactly the production account in
// the environment, and no account_id in the config.
const SH = { mode: "shared", productionAccount: PROD_ACCT };
check("account check (shared): the production account in the environment, with no config account_id, passes (any letter case)",
  deployAccountVerified({ ...SH, envAccount: PROD_ACCT, configAccount: undefined }) && deployAccountVerified({ ...SH, envAccount: PROD_ACCT.toUpperCase(), configAccount: undefined }));
check("account check (shared): any other well-formed account in the environment is refused",
  !deployAccountVerified({ ...SH, envAccount: otherAccount, configAccount: undefined }));
check("account check (shared): absent, empty, malformed or padded environment accounts are refused",
  [undefined, null, "", "synthetic-account", PROD_ACCT + "0", ` ${PROD_ACCT}`, `${PROD_ACCT}\n`, PROD_ACCT.slice(1)].every((e) => !deployAccountVerified({ ...SH, envAccount: e, configAccount: undefined })));
check("account check (shared): any account_id in the config is refused, even the production one, a placeholder, null or empty",
  [PROD_ACCT, otherAccount, "UNPROVISIONED-intel-account", null, ""].every((c) => !deployAccountVerified({ ...SH, envAccount: PROD_ACCT, configAccount: c })));
check("account check (shared): an unreadable production account refuses",
  !deployAccountVerified({ ...SH, envAccount: PROD_ACCT, configAccount: undefined, productionAccount: undefined })
  && !deployAccountVerified({ ...SH, envAccount: "", configAccount: undefined, productionAccount: "" }));
check("account check: an unknown or missing mode refuses whatever the accounts",
  [undefined, "", "any", "SHARED", "Separate"].every((mode) => !deployAccountVerified({ mode, envAccount: PROD_ACCT, configAccount: undefined, productionAccount: PROD_ACCT })
    && !deployAccountVerified({ mode, envAccount: otherAccount, configAccount: undefined, productionAccount: PROD_ACCT })));
check("deploy argv: the workflow's deploy command passes INT-003's allowlist; with --message, a route or another config it does not",
  deployArgsProblems(INTEL_DEPLOY_ARGV, { inventory: INVENTORY, configPath: DEPLOY.config }).length === 0
  && deployArgsProblems([...INTEL_DEPLOY_ARGV, "--message", "x"], { inventory: INVENTORY, configPath: DEPLOY.config }).length > 0
  && deployArgsProblems([...INTEL_DEPLOY_ARGV, "--route", "a.example/*"], { inventory: INVENTORY, configPath: DEPLOY.config }).length > 0
  && deployArgsProblems(["wrangler", "deploy", "--config", "tools/intel/infra/wrangler.intel.jsonc"], { inventory: INVENTORY, configPath: DEPLOY.config }).length > 0);

// ---------------------------------------------------------------- scripts
const node = (args, env = {}, pre = []) => spawnSync(process.execPath, [...pre, ...args], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
const chk = node(["scripts/intel-infra-check.mjs"]);
check("intel-infra-check: exits 0 with nothing outside the provisioned allowlist (no release bucket, no account placeholder in shared mode)",
  chk.status === 0 && /0 error\(s\)/.test(chk.stdout) && !/account_id|intel-release-channel|outside the provisioned allowlist/.test(chk.stdout), chk.stdout + chk.stderr);
const phrase = node(["scripts/intel-infra-check.mjs", "--confirm-phrase", "--commit", SHA]).stdout.trim();
check("intel-infra-check --confirm-phrase --commit prints the phrase for the current config bytes at that commit", phrase === confirmPhrase(DEPLOY.worker, CONFIG_TEXT, SHA), phrase);
const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
check("intel-infra-check --confirm-phrase defaults to git HEAD", node(["scripts/intel-infra-check.mjs", "--confirm-phrase"]).stdout.trim() === confirmPhrase(DEPLOY.worker, CONFIG_TEXT, head));
check("intel-infra-check --confirm-phrase refuses a short commit (2)", node(["scripts/intel-infra-check.mjs", "--confirm-phrase", "--commit", SHA.slice(0, 7)]).status === 2);
check("intel-infra-check: an unknown argument is a usage error (2)", node(["scripts/intel-infra-check.mjs", "--deploy"]).status === 2);
{
  const INGEST = "tools/intel/infra/wrangler.ingest.jsonc";
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-infra-"));
  const put = (rel, text) => { fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true }); fs.writeFileSync(path.join(tmp, rel), text); };
  const cp = (rel) => put(rel, read(rel));
  try {
    for (const rel of ["tools/intel/contracts/identities.v1.json", "tools/intel/contracts/d1-schema.v1.json", DEPLOY.inventory, "tools/intel/infra/deploy.v1.json", "wrangler.jsonc", DEPLOY.config, INGEST, ...MIGS.map((m) => `${DEPLOY.migrations_dir}/${m.name}`)]) cp(rel);
    check("runCheck: a copy of the intel files passes", runCheck(tmp).ok, runCheck(tmp).errors);
    const without = (rule) => runCheck(tmp).configErrors.some((e) => e.rule === rule);
    put(INGEST, read(INGEST).replace('"producers": [', '"consumers": [{ "queue": "intel-work-queue", "max_retries": 3, "dead_letter_queue": "intel-dead-letter" }],\n    "producers": ['));
    check("runCheck: an ingest config with more than its two bindings is refused", !runCheck(tmp).ok, runCheck(tmp).configErrors);
    put(INGEST, read(INGEST).replace('"name": "intel-ingest"', '"name": "intel-other"'));
    check("runCheck: an ingest config under another Worker's name is refused", without("worker-name-differs-from-inventory"));
    put(INGEST, read(INGEST));
    const ids = "tools/intel/contracts/identities.v1.json";
    for (const [name, change] of [["the reviewers' tokens on the ingest Worker", (x) => { x.identities.reviewer.credentials[0].verifier.scope = "intel-ingest"; }], ["the reviewers' tokens on both", (x) => { x.identities.reviewer.credentials[0].verifier.also = "intel-ingest"; }], ["the collectors' keys missing from the processor", (x) => { delete x.identities.collector.credentials[0].verifier.also; }]]) {
      const x = JSON.parse(read(ids)); change(x); put(ids, JSON.stringify(x));
      check(`runCheck: ${name}: refused`, without("verifier-on-wrong-worker"), runCheck(tmp).errors);
    }
    put(ids, read(ids));
    put("tools/intel/infra/wrangler.third.jsonc", read(INGEST));
    check("runCheck: a config the inventory does not name is refused", without("second-intel-config"));
    fs.rmSync(path.join(tmp, "tools/intel/infra/wrangler.third.jsonc"));
    check("deploy gate: the ingest config is accepted by no deploy path", deployArgsProblems(["wrangler", "deploy", "--config", INGEST], { inventory: INVENTORY, configPath: DEPLOY.config }).length > 0
      && node(["scripts/intel-deploy-gate.mjs", "--config", INGEST]).status !== 0 && DEPLOY.not_deployable.configs.includes(INGEST) && !JSON.stringify(INTEL_DEPLOY_ARGV).includes("ingest"));
    put(DEPLOY.config, CONFIG_TEXT.replace('"name": "intel-engine"', '"name": "defiscoring"'));
    const bad = node(["scripts/intel-infra-check.mjs", "--root", tmp]);
    check("intel-infra-check: a copy whose Worker is renamed to defiscoring exits 1 and names the rule", bad.status === 1 && /wrong-name|production-id/.test(bad.stdout), bad.stdout);
    put(DEPLOY.config, CONFIG_TEXT.replace('"name": "intel-engine",', `"name": "intel-engine",\n  "account_id": "${PROD_CFG.account_id}",`));
    const wrongAcct = runCheck(tmp);
    check("runCheck: the production account in the config is refused (wrong-account), without printing it",
      !wrongAcct.ok && wrongAcct.configErrors.some((e) => e.rule === "wrong-account") && !node(["scripts/intel-infra-check.mjs", "--root", tmp]).stdout.includes(PROD_CFG.account_id), wrongAcct.configErrors.map((e) => e.rule));
    put(DEPLOY.config, CONFIG_TEXT);
    put(`${DEPLOY.migrations_dir}/0004_bad.sql`, "CREATE TABLE users (id TEXT);");
    const badMig = node(["scripts/intel-infra-check.mjs", "--root", tmp]);
    check("intel-infra-check: a non-ei_ table in a new migration exits 1", badMig.status === 1 && /object-not-intel/.test(badMig.stdout), badMig.stdout);
    check("runCheck separates config errors from migration errors", (() => { const r = runCheck(tmp); return r.configErrors.length === 0 && r.migrationErrors.length > 0; })());
    fs.rmSync(path.join(tmp, DEPLOY.migrations_dir, "0004_bad.sql"));
    // One config and one migrations directory.
    put("tools/intel/infra/wrangler.intel.jsonc", "{}");
    check("runCheck: a second intel wrangler config is refused (second-intel-config)", runCheck(tmp).configErrors.some((e) => e.rule === "second-intel-config"));
    fs.rmSync(path.join(tmp, "tools/intel/infra/wrangler.intel.jsonc"));
    put("tools/intel/migrations/0001_intel_metadata.sql", "CREATE TABLE intel_metadata (id TEXT);");
    check("runCheck: a second migrations directory is refused (second-migrations-dir)", runCheck(tmp).configErrors.some((e) => e.rule === "second-migrations-dir"));
    fs.rmSync(path.join(tmp, "tools/intel/migrations"), { recursive: true });
    put(DEPLOY.config, CONFIG_TEXT.replace(/"migrations_dir": "migrations"/g, '"migrations_dir": "../migrations"'));
    check("runCheck: a config pointing D1 at another migrations directory is refused", runCheck(tmp).configErrors.some((e) => e.rule === "migrations-dir-differs-from-contract"), runCheck(tmp).configErrors);
    put(DEPLOY.config, CONFIG_TEXT);
    const s = JSON.parse(read("tools/intel/contracts/d1-schema.v1.json"));
    put("tools/intel/contracts/d1-schema.v1.json", JSON.stringify({ ...s, migrations_dir: "tools/intel/migrations" }));
    check("runCheck: a schema contract naming another migrations directory is refused", runCheck(tmp).configErrors.some((e) => e.rule === "migrations-dir-differs-from-schema-contract"));
    cp("tools/intel/contracts/d1-schema.v1.json");
    // The review's exploit: point the contract at a benign file while the
    // deployed path holds something else. The contract no longer validates.
    const dep = JSON.parse(read("tools/intel/infra/deploy.v1.json"));
    put("tools/intel/infra/benign.jsonc", CONFIG_TEXT);
    put("tools/intel/infra/deploy.v1.json", JSON.stringify({ ...dep, config: "tools/intel/infra/benign.jsonc" }));
    const repointed = runCheck(tmp);
    check("runCheck: a deploy contract pointing at another config file is refused (config-not-pinned)",
      !repointed.ok && repointed.configErrors.some((e) => e.rule === "config-not-pinned"), repointed.configErrors);
    put("tools/intel/infra/deploy.v1.json", JSON.stringify(dep));
    fs.rmSync(path.join(tmp, "tools/intel/infra/benign.jsonc"));
    check("runCheck: the restored copy passes", runCheck(tmp).ok, runCheck(tmp).errors);
    fs.symlinkSync(path.join(root, "migrations"), path.join(tmp, "tools/intel/prod"));
    const linked = runCheck(tmp);
    check("runCheck: a symlink under tools/intel is refused (symlink-in-intel)", !linked.ok && linked.configErrors.some((e) => e.rule === "symlink-in-intel"), linked.configErrors);
    fs.rmSync(path.join(tmp, "tools/intel/prod"));
    put("tools/intel/infra/.dev.vars", "INTEL_X=1\n");
    check("runCheck: a .dev.vars beside the config is refused", runCheck(tmp).configErrors.some((e) => e.rule === "env-file-beside-config"));
    fs.rmSync(path.join(tmp, "tools/intel/infra/.dev.vars"));
    for (const [f, rule] of [[".env", "env-file-at-root"], [".env.local", "env-file-at-root"], [".dev.vars.x", "env-file-at-root"], ["tools/intel/infra/.env", "env-file-beside-config"], ["tools/intel/infra/.env.local", "env-file-beside-config"]]) {
      put(f, "WRANGLER_CI_OVERRIDE_NAME=defiscoring\n");
      const r = runCheck(tmp);
      check(`runCheck: ${f} is refused (${rule})`, !r.ok && r.configErrors.some((e) => e.rule === rule && e.detail === f), r.errors);
      fs.rmSync(path.join(tmp, f));
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
// Network tripwire: any socket, DNS lookup or fetch during the gate is
// recorded and refused. The gate must make no remote call.
const NET_GUARD = "data:text/javascript," + encodeURIComponent(`
import net from "node:net"; import dns from "node:dns"; import tls from "node:tls";
const trip = (what) => { process.stderr.write("NETWORK-CALL " + what + "\\n"); throw new Error("network refused"); };
net.Socket.prototype.connect = function () { trip("socket"); };
tls.connect = () => trip("tls"); dns.lookup = () => trip("dns"); globalThis.fetch = async () => trip("fetch");`);
const TOKEN = ["synthetic", "deploy", "token", randomUUID()].join("-");
const gateEnv = { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main", GITHUB_SHA: SHA, INTEL_DEPLOY_CONFIG: DEPLOY.config, INTEL_DEPLOY_CONFIRM: phrase, CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: PROD_ACCT };
const gateRun = (env) => node(["scripts/intel-deploy-gate.mjs"], env, ["--import", NET_GUARD]);
const gate = gateRun(gateEnv);
check("intel-deploy-gate: the shipped tree is DENIED for the shared (production) account with every other condition met, by the deployment hold alone",
  gate.status === 1 && /DENIED \(deployment-held\)/.test(gate.stdout), gate.stdout + gate.stderr);
const gateShared = gateRun({ ...gateEnv, CLOUDFLARE_ACCOUNT_ID: otherAccount });
check("intel-deploy-gate: in shared mode any other account is also denied by the account check",
  gateShared.status === 1 && /DENIED \(deployment-held, account-isolation-unverified\)/.test(gateShared.stdout), gateShared.stdout);
check("intel-deploy-gate: neither the credential nor either account id is ever printed",
  [gate, gateShared].every((g) => ![TOKEN, otherAccount, PROD_CFG.account_id].some((v) => (g.stdout + g.stderr).includes(v))));
{
  // The gate reads the account mode from the tree it runs in. In a copy whose
  // contract records "separate" while the inventory records "shared", every
  // account is refused (account-mode-mismatch); the separate-mode account
  // rule then refuses the production account and not another one.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-gate-"));
  try {
    for (const rel of ["scripts/intel-deploy-gate.mjs", "scripts/intel-infra-check.mjs", "tools/intel/lib/infra.mjs", "tools/intel/lib/env-files.mjs", "tools/intel/isolation.mjs",
      "tools/intel/contracts/identities.v1.json", "tools/intel/contracts/d1-schema.v1.json", DEPLOY.inventory, "tools/intel/infra/deploy.v1.json", DEPLOY.config, "tools/intel/infra/wrangler.ingest.jsonc", "wrangler.jsonc",
      ...MIGS.map((m) => `${DEPLOY.migrations_dir}/${m.name}`)]) {
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true }); fs.copyFileSync(path.join(root, rel), path.join(tmp, rel));
    }
    fs.mkdirSync(path.join(tmp, "migrations"), { recursive: true });
    const run = (acct) => spawnSync(process.execPath, ["--import", NET_GUARD, path.join(tmp, "scripts/intel-deploy-gate.mjs")], { cwd: tmp, encoding: "utf8", env: { PATH: process.env.PATH, ...gateEnv, CLOUDFLARE_ACCOUNT_ID: acct } });
    const base = run(PROD_ACCT);
    check("intel-deploy-gate (tree copy): the copy is denied like the tree (deployment-held)", /DENIED \(deployment-held\)/.test(base.stdout), base.stdout + base.stderr);
    const dep = JSON.parse(read("tools/intel/infra/deploy.v1.json"));
    fs.writeFileSync(path.join(tmp, "tools/intel/infra/deploy.v1.json"), JSON.stringify({ ...dep, account_mode: "separate" }));
    const sepProd = run(PROD_ACCT), sepOther = run(otherAccount);
    check("intel-deploy-gate (tree copy): a contract recording separate against a shared inventory is DENIED (account-mode-mismatch) for any account",
      [sepProd, sepOther].every((g) => /account-mode-mismatch/.test(g.stdout)), sepProd.stdout + sepOther.stdout);
    check("intel-deploy-gate (tree copy): with the contract recording separate, the production account is DENIED (account-isolation-unverified) and another account is not",
      /account-isolation-unverified/.test(sepProd.stdout) && !/account-isolation-unverified/.test(sepOther.stdout), sepProd.stdout + sepOther.stdout);
    fs.writeFileSync(path.join(tmp, "tools/intel/infra/deploy.v1.json"), JSON.stringify(dep));
    fs.writeFileSync(path.join(tmp, DEPLOY.config), CONFIG_TEXT.replace('"name": "intel-engine",', `"name": "intel-engine",\n  "account_id": "${PROD_ACCT}",`));
    const withAcct = run(PROD_ACCT);
    check("intel-deploy-gate (tree copy): in shared mode a config that names an account_id, even the production one, is DENIED (account-isolation-unverified)",
      /account-isolation-unverified/.test(withAcct.stdout), withAcct.stdout);
    fs.writeFileSync(path.join(tmp, DEPLOY.config), JSON.stringify(REBOUND));
    const rebound = run(PROD_ACCT);
    check("intel-deploy-gate (tree copy): a config that binds the release bucket again is DENIED (resources-not-provisioned), besides the hold",
      rebound.status === 1 && /resources-not-provisioned/.test(rebound.stdout) && /deployment-held/.test(rebound.stdout), rebound.stdout);
    fs.writeFileSync(path.join(tmp, DEPLOY.config), CONFIG_TEXT);
    check("intel-deploy-gate (tree copy): never prints either account id", [base, sepProd, sepOther, withAcct].every((g) => ![PROD_ACCT, otherAccount].some((v) => (g.stdout + g.stderr).toLowerCase().includes(v.toLowerCase()))));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
const gateOther = gateRun({ ...gateEnv, INTEL_DEPLOY_CONFIG: "wrangler.jsonc" });
check("intel-deploy-gate: a config path other than the contract's is DENIED (config-path-mismatch)", gateOther.status === 1 && /config-path-mismatch/.test(gateOther.stdout), gateOther.stdout);
const gateRetired = gateRun({ ...gateEnv, INTEL_DEPLOY_CONFIG: "tools/intel/infra/wrangler.intel.jsonc" });
check("intel-deploy-gate: the retired config path is DENIED", gateRetired.status === 1 && /config-path-mismatch/.test(gateRetired.stdout), gateRetired.stdout);
const gateSha = gateRun({ ...gateEnv, GITHUB_SHA: OTHER_SHA });
check("intel-deploy-gate: a phrase typed for another commit is DENIED (confirm-mismatch)", gateSha.status === 1 && /confirm-mismatch/.test(gateSha.stdout), gateSha.stdout);
const gatePr = gateRun({ ...gateEnv, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge", CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "" });
check("intel-deploy-gate: a pull request without credentials is DENIED with its reasons",
  gatePr.status === 1 && /wrong-event, wrong-ref, .*credential-missing, account-missing, .*deployment-held, account-isolation-unverified/.test(gatePr.stdout), gatePr.stdout);
const gateNone = gateRun({});
check("intel-deploy-gate: an empty environment is DENIED", gateNone.status === 1 && /DENIED/.test(gateNone.stdout), gateNone.stdout);
const allGates = [gate, gateShared, gateOther, gateRetired, gateSha, gatePr, gateNone];
check("intel-deploy-gate: makes no network call (socket, TLS, DNS or fetch) in any run", allGates.every((g) => !/NETWORK-CALL/.test(g.stderr)) && (() => {
  const probe = spawnSync(process.execPath, ["--import", NET_GUARD, "-e", "fetch('https://x.invalid').catch(()=>{})"], { encoding: "utf8" });
  return /NETWORK-CALL fetch/.test(probe.stderr);
})(), allGates.map((g) => g.stderr).join(""));
check("gate and check sources load no network module",
  ["scripts/intel-deploy-gate.mjs", "scripts/intel-infra-check.mjs", "tools/intel/lib/infra.mjs"].every((f) => !/node:(net|tls|dns|http|https)\b|\bfetch\(/.test(read(f))));

// ---------------------------------------------------------------- dry-run
{
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "intel-dry-"));
  try {
    const r = spawnSync(WRANGLER, ["deploy", "--dry-run", "--config", DEPLOY.config, "--outdir", out], { cwd: root, encoding: "utf8", timeout: 120000, env: wenv });
    const text = `${r.stdout}${r.stderr}`;
    check("dry-run: `wrangler deploy --dry-run` of the one intel config succeeds with an empty token",
      r.status === 0 && /--dry-run: exiting now/.test(text), { status: r.status, error: r.error?.message, tail: text.slice(-600) });
    check("dry-run: the bundle has the INT-002 bindings and both ingestion switches off, nothing production",
      ["INTEL_DB", "INTEL_QUARANTINE", "INTEL_EVIDENCE", "INTEL_PROCESSING", 'INTEL_INGEST_ENABLED ("0")', 'INTEL_INGEST_STATE ("stopped")'].every((b) => text.includes(b))
      && !/INTEL_RELEASES|HEALTH_DB|PROFILE_CACHE|DEFI_CACHE|ASSETS|defi_health/.test(text), text.slice(-1200));
    check("dry-run: wrote a bundle", fs.readdirSync(out).some((f) => f.endsWith(".js")));
    // Why env-files.mjs refuses them: Wrangler itself reads these from the directory it runs in.
    const dir = path.join(out, "cwd"); fs.mkdirSync(dir);
    const planted = (file, text) => {
      fs.writeFileSync(path.join(dir, file), text);
      const p = spawnSync(WRANGLER, ["deploy", "--dry-run", "--config", path.join(root, DEPLOY.config), "--outdir", path.join(out, "planted")], { cwd: dir, encoding: "utf8", timeout: 120000, env: wenv });
      fs.rmSync(path.join(dir, file));
      return `${p.stdout}${p.stderr}`;
    };
    check("wrangler: a .env in the directory it runs in renames the Worker", /Overriding using the CI provided Worker name/.test(planted(".env", "WRANGLER_CI_OVERRIDE_NAME=synthetic-other\n")));
    check("wrangler: a .env.local there selects another environment", /intel-metadata-db-staging/.test(planted(".env.local", "CLOUDFLARE_ENV=intel-staging\n")));
    const toml = planted("wrangler.toml", 'name = "synthetic-other"\n[vars]\nSYNTHETIC = "1"\n');
    check("wrangler: with --config, a wrangler.toml there takes no part", /--dry-run: exiting now/.test(toml) && toml.includes("intel-metadata-db") && !/SYNTHETIC|synthetic-other/.test(toml), toml.slice(-600));
    // Not a deploy path: this only shows that Wrangler can build the ingest Worker.
    const i = spawnSync(WRANGLER, ["deploy", "--dry-run", "--config", "tools/intel/infra/wrangler.ingest.jsonc", "--outdir", path.join(out, "ingest")], { cwd: root, encoding: "utf8", timeout: 120000, env: wenv });
    const itext = `${i.stdout}${i.stderr}`;
    check("dry-run: the ingest Worker builds with its two bindings only, switched off",
      i.status === 0 && ["INTEL_QUARANTINE", "INTEL_PROCESSING", 'INTEL_INGEST_ENABLED ("0")', 'INTEL_INGEST_STATE ("stopped")'].every((b) => itext.includes(b)) && !/INTEL_DB|INTEL_EVIDENCE|INTEL_RELEASES|HEALTH_DB/.test(itext), itext.slice(-1200));
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------- the Worker it deploys
{
  const mod = await import("../tools/intel/worker/index.js");
  const res = await mod.default.fetch(new Request("https://intel.invalid/ingest", { method: "POST", body: "x" }), { INTEL_INGEST_ENABLED: "0", INTEL_INGEST_STATE: "stopped" });
  check("worker: /ingest is refused with 503 while the switches are off", res.status === 503 && res.headers.get("cache-control") === "no-store");
  let retried = 0, acked = 0;
  await mod.default.queue({ messages: [{ body: { kind: "work", id: "x" }, retry: () => { retried++; }, ack: () => { acked++; } }] }, {});
  check("worker: without its bindings the processor puts a message back, never acknowledges it", retried === 1 && acked === 0);
}

// ---------------------------------------------------------------- workflow
const WF_PATH = DEPLOY.workflow;
const WF_TEXT = read(WF_PATH);
const WF = yaml.load(WF_TEXT);
const triggers = Object.keys(WF.on || {});
const DEP_PATHS = ["wrangler.jsonc", "migrations/**", "package.json", "package-lock.json", ".node-version"];
check("workflow: triggers are pull_request (path-filtered to intel files and what they depend on) and workflow_dispatch only",
  JSON.stringify(triggers.sort()) === JSON.stringify(["pull_request", "workflow_dispatch"])
  && WF.on.pull_request.paths.every((p) => /intel/.test(p) || DEP_PATHS.includes(p)) && DEP_PATHS.every((p) => WF.on.pull_request.paths.includes(p)), WF.on.pull_request.paths);
check("workflow: read-only token at workflow and job level", JSON.stringify(WF.permissions) === JSON.stringify({ contents: "read" })
  && Object.values(WF.jobs).every((j) => j.permissions === undefined || JSON.stringify(j.permissions) === JSON.stringify({ contents: "read" })));
check("workflow: deploys never cancel one another", WF.concurrency?.["cancel-in-progress"] === false);
const uses = Object.values(WF.jobs).flatMap((j) => j.steps.filter((s) => s.uses).map((s) => s.uses));
check("workflow: every action is pinned to a full commit SHA", uses.length >= 4 && uses.every((u) => /@[0-9a-f]{40}$/.test(u)), uses);
check("workflow: every checkout drops its credentials", Object.values(WF.jobs).every((j) => j.steps.filter((s) => /checkout@/.test(s.uses || "")).every((s) => s.with?.["persist-credentials"] === false)));
const V = WF.jobs.validate, D = WF.jobs[DEPLOY.deploy_job];
check("workflow: validate holds no secret, no environment, and runs the dry-run with an empty token",
  !JSON.stringify(V).includes("secrets.") && !V.environment && V.env?.CLOUDFLARE_API_TOKEN === ""
  && V.steps.some((s) => /wrangler deploy --dry-run --config "\$INTEL_DEPLOY_CONFIG"/.test(s.run || "")));
// The gate checks one file and wrangler deploys one file: the same one.
const wranglerRuns = Object.values(WF.jobs).flatMap((j) => j.steps.filter((s) => /\bwrangler\b/.test(s.run || "")).map((s) => ({ job: j, run: s.run })));
check("workflow: every wrangler command takes --config \"$INTEL_DEPLOY_CONFIG\" and nothing else as its config",
  wranglerRuns.length === 2 && wranglerRuns.every(({ run }) => (run.match(/--config\b/g) || []).length === 1 && /--config "\$INTEL_DEPLOY_CONFIG"( |$)/.test(run) && !/\s-c\s/.test(run)), wranglerRuns.map((w) => w.run));
const argvOf = (run) => run.trim().replace(/^npx --no-install /, "").replace(/"\$INTEL_DEPLOY_CONFIG"/g, DEPLOY.config).replace(/"\$RUNNER_TEMP\/intel-dry-run"/g, "/tmp/out").split(/\s+/);
const deployRun = D.steps.find((s) => /wrangler deploy/.test(s.run || "") && !/--dry-run/.test(s.run || ""))?.run || "";
check("workflow: the deploy step runs exactly INTEL_DEPLOY_ARGV (no --message), which INT-003 allows",
  JSON.stringify(argvOf(deployRun)) === JSON.stringify(INTEL_DEPLOY_ARGV) && !/--message/.test(WF_TEXT.split("jobs:")[1]), deployRun);
check("workflow: every wrangler command line passes INT-003's deploy allowlist",
  wranglerRuns.every(({ run }) => deployArgsProblems(argvOf(run), { inventory: INVENTORY, configPath: DEPLOY.config }).length === 0), wranglerRuns.map(({ run }) => deployArgsProblems(argvOf(run), { inventory: INVENTORY, configPath: DEPLOY.config })));
check("workflow: INTEL_DEPLOY_CONFIG is set at job level in both jobs to the pinned config path, and no step overrides it",
  [V, D].every((j) => j.env?.INTEL_DEPLOY_CONFIG === DEPLOY.config && DEPLOY.config === INTEL_DEPLOY_PATHS.config && j.steps.every((s) => s.env?.INTEL_DEPLOY_CONFIG === undefined)));
check("workflow: validate runs the infra check, the secret scan and this test",
  ["scripts/intel-infra-check.mjs", "scripts/intel-secret-scan.mjs", "test/intel-infra.mjs"].every((f) => V.steps.some((s) => (s.run || "").includes(f))));
check("workflow: deploy needs validate and runs only on a dispatch from main",
  D.needs === "validate" && String(D.if).trim() === "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'");
check(`workflow: deploy runs in the \`${DEPLOY.environment}\` environment (owner approval)`, (D.environment?.name ?? D.environment) === DEPLOY.environment);
const steps = D.steps;
const gateIdx = steps.findIndex((s) => /scripts\/intel-deploy-gate\.mjs/.test(s.run || ""));
const firstWrangler = steps.findIndex((s) => /wrangler/.test(s.run || ""));
check("workflow: the deploy gate runs before any Wrangler command", gateIdx >= 0 && firstWrangler > gateIdx, { gateIdx, firstWrangler });
check("workflow: no secret before the gate step", steps.slice(0, gateIdx).every((s) => !JSON.stringify(s).includes("secrets.")));
// INT-003's preflight checks the very command the deploy step runs, after the
// gate and before it, with the account variable and no secret.
const preIdx = steps.findIndex((s) => /scripts\/intel-isolation-check\.mjs --preflight --account-from-env -- deploy /.test(s.run || ""));
const depIdx = steps.findIndex((s) => s.run === deployRun);
check("workflow: INT-003's isolation preflight runs after the gate and before the deploy, holds no secret, and checks exactly the deploy step's arguments",
  preIdx > gateIdx && depIdx > preIdx && !JSON.stringify(steps[preIdx]).includes("secrets.")
  && steps[preIdx].env?.CLOUDFLARE_ACCOUNT_ID === `\${{ vars.${DEPLOY.variables[0].name} }}`
  && steps[preIdx].run.split(" -- ")[1].trim() === deployRun.trim().replace(/^npx --no-install wrangler /, ""),
  { pre: steps[preIdx]?.run, dep: deployRun });
// A step whose failure is ignored is no gate. The deploy job's steps are held
// to their exact commands and keys, and nothing may soften or skip one.
const softened = (wf) => {
  const out = [], v = wf.jobs.validate, d = wf.jobs[DEPLOY.deploy_job];
  const only = (o, keys, at) => { for (const k of Object.keys(o || {})) if (!keys.includes(k)) out.push(`${at}: ${k}`); };
  only(wf, ["name", "on", "permissions", "concurrency", "jobs"], "workflow");
  only(d, ["name", "needs", "if", "runs-on", "timeout-minutes", "environment", "permissions", "env", "steps"], "deploy");
  only(v, ["name", "runs-on", "timeout-minutes", "env", "steps"], "validate");
  for (const [at, j] of [["deploy", d], ["validate", v]]) for (const s of j.steps) only(s, s.uses ? ["uses", "with", "name"] : ["name", "env", "run"], `${at} step ${s.name ?? s.uses}`);
  const runs = ["npm ci", "node scripts/intel-deploy-gate.mjs", 'node scripts/intel-isolation-check.mjs --preflight --account-from-env -- deploy --config "$INTEL_DEPLOY_CONFIG"', 'npx --no-install wrangler deploy --config "$INTEL_DEPLOY_CONFIG"'];
  if (JSON.stringify(d.steps.filter((s) => s.run).map((s) => s.run.trim())) !== JSON.stringify(runs)) out.push("deploy: other commands");
  for (const s of v.steps) if (/\|\||;|&(?!&)|\bset \+e\b|\bif\b|\btrue\b/.test(s.run || "")) out.push(`validate step ${s.name}: ignores a failure`);
  return out;
};
check("workflow: no gate, check or test may fail without stopping the deploy", softened(WF).length === 0, softened(WF));
{
  const step = (wf, job, re) => wf.jobs[job].steps.find((s) => re.test(s.run || ""));
  const GATE = /intel-deploy-gate/, PRE = /--preflight/;
  const MUTANTS = [
    ["the gate followed by || true", (w) => { step(w, "deploy", GATE).run += " || true"; }],
    ["the gate followed by ; true", (w) => { step(w, "deploy", GATE).run += "; true"; }],
    ["the gate piped", (w) => { step(w, "deploy", GATE).run += " | cat"; }],
    ["set +e before the gate", (w) => { step(w, "deploy", GATE).run = `set +e\n${step(w, "deploy", GATE).run}\ntrue`; }],
    ["continue-on-error on the gate", (w) => { step(w, "deploy", GATE)["continue-on-error"] = true; }],
    ["the gate skipped by a condition", (w) => { step(w, "deploy", GATE).if = "false"; }],
    ["another shell for the gate", (w) => { step(w, "deploy", GATE).shell = "bash {0} || true"; }],
    ["the preflight followed by || true", (w) => { step(w, "deploy", PRE).run += " || true"; }],
    ["continue-on-error on the preflight", (w) => { step(w, "deploy", PRE)["continue-on-error"] = true; }],
    ["if: always() on the deploy step", (w) => { step(w, "deploy", /wrangler deploy/).if = "always()"; }],
    ["if: failure() on the deploy step", (w) => { step(w, "deploy", /wrangler deploy/).if = "failure()"; }],
    ["a step that writes the environment after the preflight", (w) => { const s = w.jobs.deploy.steps; s.splice(s.length - 1, 0, { run: 'echo CLOUDFLARE_ENV=x >> "$GITHUB_ENV"' }); }],
    ["continue-on-error on validate", (w) => { w.jobs.validate["continue-on-error"] = true; }],
    ["a validate step that ignores its failure", (w) => { step(w, "validate", /intel-infra-check/).run += " || true"; }],
    ["a default shell for every step", (w) => { w.defaults = { run: { shell: "bash {0} || true" } }; }],
  ];
  for (const [name, change] of MUTANTS) { const w = yaml.load(WF_TEXT); change(w); check(`workflow: ${name} is noticed`, softened(w).length > 0); }
}
check("workflow: validate runs INT-003's isolation check and the isolation and resource tests",
  ["scripts/intel-isolation-check.mjs", "test/intel-isolation.mjs", "test/intel-resources.mjs"].every((f) => V.steps.some((s) => (s.run || "").includes(f))));
check("workflow: secrets appear only in step env, never in job env, `with:` or run text",
  !JSON.stringify(D.env || {}).includes("secrets.") && steps.every((s) => !JSON.stringify(s.with || {}).includes("secrets.") && !String(s.run || "").includes("secrets.")));
check("workflow: no `${{ … }}` expression is interpolated into any shell text (the confirm input goes through env)",
  Object.values(WF.jobs).every((j) => j.steps.every((s) => !/\$\{\{/.test(String(s.run || "")))));
const secretNames = [...new Set([...WF_TEXT.matchAll(/secrets\.([A-Za-z_]+)/g)].map((m) => m[1]))];
const varNames = [...new Set([...WF_TEXT.matchAll(/vars\.([A-Za-z_]+)/g)].map((m) => m[1]))];
check("workflow: the only secret is the deploy contract's credential; the only variables are its variables",
  JSON.stringify(secretNames) === JSON.stringify([DEPLOY.credential.name]) && JSON.stringify(varNames.sort()) === JSON.stringify(DEPLOY.variables.map((v) => v.name).sort()), { secretNames, varNames });
// Built from parts so this line is not itself a remote-D1 command to
// test/toolchain.mjs's repository scan.
const REMOTE_D1 = new RegExp(["d1\\s+(migrations\\s+apply|execute)[^\\n]*", "--", "remote"].join(""));
check("workflow: no remote D1 write and no `wrangler secret put` (owner-run, as for production)",
  !REMOTE_D1.test(WF_TEXT) && !/secret\s+put/.test(WF_TEXT));
check("workflow: names no production Worker, database, environment or secret",
  !/\bdefiscoring\b(?!-)|defi_health|\bCLOUDFLARE_API_TOKEN\s*:\s*\$\{\{\s*secrets\.CLOUDFLARE_API_TOKEN|CLOUDFLARE_PAGES_API_TOKEN|ATTEST_HEARTBEAT_URL|environment:\s*(production|pages-)/.test(WF_TEXT));

// ---------------------------------------------------------------- production untouched
const wfDir = path.join(root, ".github/workflows");
// Other intel work (CI intelligence records, #1076) may appear in production
// workflows by owner decision; the deploy plumbing of this change may not.
const prodWorkflows = fs.readdirSync(wfDir).filter((f) => /\.ya?ml$/.test(f) && f !== path.basename(WF_PATH));
const DEPLOY_PLUMBING = new RegExp([path.basename(WF_PATH), DEPLOY.environment, DEPLOY.credential.name, ...DEPLOY.variables.map((v) => v.name), "INTEL_DEPLOY_", "tools/intel/infra", "intel-deploy-gate", "intel-infra-check", DEPLOY.worker].map((x) => x.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join("|"));
const plumbed = prodWorkflows.filter((f) => DEPLOY_PLUMBING.test(fs.readFileSync(path.join(wfDir, f), "utf8")));
check("production workflows: none names the intel deploy workflow, environment, credential, config, migrations, gate or Worker", plumbed.length === 0, plumbed);
check("production wrangler.jsonc names no intel resource (intel-*, INTEL_*, tools/intel)", !/intel-|INTEL_|tools\/intel/.test(read("wrangler.jsonc")));
check("deploy contract: the workflow and job it names exist", fs.existsSync(path.join(root, WF_PATH)) && !!D);
const pub = JSON.parse(read("docs/publishers.json")).publishers.find((r) => r.workflow === WF_PATH);
check("docs/publishers.json lists the intel deploy job as isolated, serving no hostname",
  pub?.role === "isolated" && Array.isArray(pub.serves) && pub.serves.length === 0 && JSON.stringify(pub.jobs) === JSON.stringify([DEPLOY.deploy_job]), pub);

// ---------------------------------------------------------------- isolation
const intelFiles = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? intelFiles(`${dir}/${e.name}`) : [`${dir}/${e.name}`]);
// This change's code: the infra library and the Worker it deploys. Other intel
// modules under tools/intel belong to other issues and carry their own checks.
const code = [...intelFiles("tools/intel/worker"), "tools/intel/lib/infra.mjs"].filter((f) => /\.m?js$/.test(f));
const imports = code.flatMap((f) => [...read(f).matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)]
  .map((m) => m[1].startsWith(".") ? path.posix.normalize(path.posix.join(path.posix.dirname(f), m[1])) : m[1]));
check("isolation: the infra library and the intel Worker import only node: built-ins and files inside tools/intel (never worker/)",
  code.length >= 2 && imports.every((i) => i.startsWith("node:") || i.startsWith("tools/intel/")), imports);
// Every other way to load code: require, createRequire, an import whose
// specifier is not a plain string literal (template, variable, concatenation).
const otherLoads = code.flatMap((f) => {
  const t = read(f);
  return [
    ...[...t.matchAll(/\b(?:require|createRequire)\s*\(/g)].map(() => `${f}: require`),
    ...[...t.matchAll(/\bimport\s*\(\s*(?!["'][^"'`$]+["']\s*\))/g)].map(() => `${f}: dynamic import without a literal`),
    ...[...t.matchAll(/\bfrom\s*`/g)].map(() => `${f}: template specifier`),
  ];
});
check("isolation: neither loads code by require, createRequire or a non-literal import", otherLoads.length === 0, otherLoads);
const links = (function walk(dir) { return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => e.isSymbolicLink() ? [`${dir}/${e.name}`] : e.isDirectory() ? walk(`${dir}/${e.name}`) : []); })("tools/intel");
check("isolation: tools/intel holds no symlink", links.length === 0, links);
check("isolation: the Jekyll build excludes tools/ and the publish manifest does not list it",
  /^\s*-\s*tools\s*$/m.test(read("_config.yml")) && !JSON.parse(read("scripts/publish-manifest.json")).top_level.includes("tools"));
const doc = read("docs/intel/infrastructure.md");
check("docs/intel/infrastructure.md names the gate reasons, the confirmation, the owner actions and the dry-run command",
  DEPLOY_REASONS.every((r) => doc.includes(`\`${r}\``)) && doc.includes("--confirm-phrase") && doc.includes("wrangler deploy --dry-run") && doc.includes(DEPLOY.credential.name)
  && !doc.includes("wrangler.intel.jsonc") && !/intel-ingest-endpoint/.test(doc));

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
