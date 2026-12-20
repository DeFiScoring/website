/* Intel infrastructure-as-code and the isolated deploy workflow (#1073, INT-005).
 *   - the shipped config, migrations and deploy contract validate, and each
 *     way of pointing them at production (or out of tools/intel) is refused;
 *   - the deploy gate denies every unauthorized deploy with its reason:
 *     wrong event, wrong branch, missing or stale confirmation, placeholder
 *     ids, invalid config or migrations, missing credential or account;
 *   - the gate never prints a credential value; the shipped tree is refused
 *     today because nothing is provisioned;
 *   - `wrangler deploy --dry-run` succeeds offline with an empty token;
 *   - the workflow: pinned, read-only token, secrets only in the main-only
 *     dispatch deploy job behind the intel-production environment, the gate
 *     before every Cloudflare call, no input in shell text;
 *   - production workflows and wrangler.jsonc name nothing intel.
 * Synthetic values only, built at run time. No secrets; no network except
 * Wrangler's own (telemetry is switched off and the dry-run calls no API).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import * as yaml from "js-yaml";
import {
  DEPLOY_CONTRACT_VERSION, DEPLOY_REASONS, PLACEHOLDER_ID, PLACEHOLDER_PREFIX, parseJsonc, configDigest, confirmPhrase, productionIdentifiers,
  checkConfig, checkMigrations, createdObjects, deployDecision, validateDeployContract, separateAccountVerified, deployAccountVerified, INTEL_DEPLOY_PATHS, tokenizeSql,
} from "../tools/intel/lib/infra.mjs";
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
const CONFIG_TEXT = read(DEPLOY.config);
const CONFIG = parseJsonc(CONFIG_TEXT);
const PROD_CFG = parseJsonc(read("wrangler.jsonc"));
const PROD = productionIdentifiers(PROD_CFG);
const ctx = { identities: IDS, production: PROD, configPath: DEPLOY.config };
const clone = (x) => JSON.parse(JSON.stringify(x));
const rules = (r) => r.errors.map((e) => e.rule);
const refuses = (mut, rule) => { const c = clone(CONFIG); mut(c); return rules(checkConfig(c, ctx)).includes(rule); };

// ---------------------------------------------------------------- JSONC
check("jsonc: comments dropped, `//` inside a string kept, trailing commas accepted",
  JSON.stringify(parseJsonc('{\n // c\n "a": "http://x", /* b */ "b": [1,2,],\n}')) === JSON.stringify({ a: "http://x", b: [1, 2] }));
check("jsonc: an unterminated block comment throws", (() => { try { parseJsonc('{ /* x '); return false; } catch { return true; } })());
check("jsonc: the production wrangler.jsonc parses and yields its Worker name and ids",
  PROD.names.has("defiscoring") && PROD.ids.size >= 3 && [...PROD.ids].every((i) => /^[0-9a-f-]+$/.test(i)), { names: [...PROD.names].length, ids: PROD.ids.size });

// ---------------------------------------------------------------- shipped config
const shipped = checkConfig(CONFIG, ctx);
check("config: the shipped intel config passes", shipped.ok, shipped.errors);
check("config: every resource maps to an identity-contract resource class",
  shipped.resources.length >= 6 && shipped.resources.every((r) => r.class in IDS.resources), shipped.resources);
check("config: the D1 id is a placeholder and is reported as not provisioned; staging's apart from it",
  JSON.stringify(shipped.placeholders) === JSON.stringify(["d1:INTEL_DB"]) && CONFIG.d1_databases[0].database_id.startsWith(PLACEHOLDER_PREFIX)
  && JSON.stringify(shipped.envPlaceholders) === JSON.stringify(["intel-staging:d1:INTEL_DB"]), shipped);
check("config: no route (routes is empty), no workers.dev subdomain, no preview URLs, no assets; the account id is the intel placeholder",
  Array.isArray(CONFIG.routes) && CONFIG.routes.length === 0 && !("route" in CONFIG) && CONFIG.workers_dev === false && CONFIG.preview_urls === false
  && String(CONFIG.account_id).startsWith(PLACEHOLDER_PREFIX) && !("assets" in CONFIG));
check("config: the one env block is intel-staging, and it passes the same rules", JSON.stringify(Object.keys(CONFIG.env || {})) === JSON.stringify(["intel-staging"])
  && CONFIG.env["intel-staging"].vars.INTEL_INGEST_STATE === "stopped");
check("config: the kill switch ships stopped", CONFIG.vars.INTEL_INGEST_STATE === "stopped");
check("config: Worker name equals the deploy contract and every verifier secret's Worker", CONFIG.name === DEPLOY.worker
  && Object.values(IDS.identities).flatMap((i) => (i.credentials || []).map((c) => c.verifier)).filter((v) => v?.store === "cloudflare-worker-secret").every((v) => v.scope === CONFIG.name));
check("config: shares no name or id with production wrangler.jsonc", (() => {
  const vals = []; const walk = (v) => Array.isArray(v) ? v.forEach(walk) : v && typeof v === "object" ? Object.values(v).forEach(walk) : vals.push(String(v));
  walk(CONFIG); return vals.every((v) => !PROD.names.has(v) && !PROD.ids.has(v.toLowerCase()));
})());

// ---------------------------------------------------------------- config negatives
const PROD_D1 = PROD_CFG.d1_databases[0];
const NEG = [
  ["Worker named defiscoring (production)", (c) => { c.name = "defiscoring"; }, "production-name"],
  ["D1 named defi_health (production)", (c) => { c.d1_databases[0].database_name = "defi_health"; }, "production-name"],
  ["the production D1 id", (c) => { c.d1_databases[0].database_id = PROD_D1.database_id; }, "production-id"],
  ["a production id anywhere (a var)", (c) => { c.vars.INTEL_X = PROD_D1.database_id; }, "production-id"],
  ["a production KV namespace binding", (c) => { c.kv_namespaces = [{ binding: "INTEL_KV", id: PROD_CFG.kv_namespaces[0].id }]; }, "key-not-allowed"],
  ["the production account id", (c) => { c.account_id = PROD_CFG.account_id; }, "production-id"],
  ["routes", (c) => { c.routes = [{ pattern: "intel.example.com/*", zone_name: "example.com" }]; }, "routes-not-empty"],
  ["routes given as an object", (c) => { c.routes = { pattern: "intel.example.com/*" }; }, "routes-not-empty"],
  ["a single route", (c) => { c.route = "intel.example.com/*"; }, "key-not-allowed"],
  ["a cron", (c) => { c.triggers = { crons: ["*/5 * * * *"] }; }, "crons-not-empty"],
  ["an env.production block", (c) => { c.env.production = {}; }, "env-not-intel"],
  ["an env.intel-production block (production is the top level)", (c) => { c.env["intel-production"] = {}; }, "env-not-intel"],
  ["env.intel-staging renaming the Worker", (c) => { c.env["intel-staging"].name = "defiscoring"; }, "key-not-allowed"],
  ["env.intel-staging pointing main at the production Worker", (c) => { c.env["intel-staging"].main = "../../../worker/index.js"; }, "key-not-allowed"],
  ["env.intel-staging with its own account", (c) => { c.env["intel-staging"].account_id = "0".repeat(32); }, "key-not-allowed"],
  ["env.intel-staging with workers_dev true", (c) => { c.env["intel-staging"].workers_dev = true; }, "workers-dev-not-false"],
  ["env.intel-staging with routes", (c) => { c.env["intel-staging"].routes = [{ pattern: "x.example.com/*" }]; }, "routes-not-empty"],
  ["env.intel-staging with its kill switch enabled", (c) => { c.env["intel-staging"].vars.INTEL_INGEST_STATE = "enabled"; }, "kill-switch-not-stopped"],
  ["env.intel-staging bound to the production D1 name", (c) => { c.env["intel-staging"].d1_databases[0].database_name = "defi_health"; }, "production-name"],
  ["env.intel-staging bound to the production D1 id", (c) => { c.env["intel-staging"].d1_databases[0].database_id = PROD_D1.database_id; }, "production-id"],
  ["env.intel-staging with a production KV namespace", (c) => { c.env["intel-staging"].kv_namespaces = [{ binding: "INTEL_KV", id: PROD_CFG.kv_namespaces[0].id }]; }, "key-not-allowed"],
  ["a service binding", (c) => { c.services = [{ binding: "INTEL_SITE", service: "defiscoring" }]; }, "key-not-allowed"],
  ["static assets", (c) => { c.assets = { directory: "./_site" }; }, "key-not-allowed"],
  ["a build command", (c) => { c.build = { command: "true" }; }, "key-not-allowed"],
  ["workers_dev true", (c) => { c.workers_dev = true; }, "workers-dev-not-false"],
  ["workers_dev omitted (Cloudflare defaults it on)", (c) => { delete c.workers_dev; }, "workers-dev-not-false"],
  ["preview_urls omitted", (c) => { delete c.preview_urls; }, "preview-urls-not-false"],
  ["a Worker name outside the intel- classes", (c) => { c.name = "intel-something"; }, "name-not-intel-class"],
  ["a bucket without the intel- prefix", (c) => { c.r2_buckets[0].bucket_name = "quarantine"; }, "name-not-intel-class"],
  ["a binding without INTEL_", (c) => { c.r2_buckets[0].binding = "BUCKET"; }, "binding-not-intel"],
  ["main pointing at the production Worker", (c) => { c.main = "../../../worker/index.js"; }, "main-outside-intel"],
  ["main escaping through ..", (c) => { c.main = "../../intel/../../worker/index.js"; }, "main-outside-intel"],
  ["migrations_dir pointing at production migrations/", (c) => { c.d1_databases[0].migrations_dir = "../../../migrations"; }, "migrations-outside-intel"],
  ["a preview database", (c) => { c.d1_databases[0].preview_database_id = randomUUID(); }, "preview-database-not-allowed"],
  ["a malformed D1 id", (c) => { c.d1_databases[0].database_id = "abc"; }, "d1-id-malformed"],
  ["a var without INTEL_", (c) => { c.vars.API_URL = "x"; }, "var-not-intel"],
  ["a secret-shaped var value", (c) => { c.vars.INTEL_NOTE = ["gh", "p_"].join("") + "A".repeat(36); }, "var-secret-shaped"],
  ["a private key in a var", (c) => { c.vars.INTEL_NOTE = ["-----BEGIN ", "PRIVATE KEY-----"].join(""); }, "var-secret-shaped"],
  ["a non-string var", (c) => { c.vars.INTEL_N = 3; }, "var-not-string"],
  ["the kill switch shipped enabled", (c) => { c.vars.INTEL_INGEST_STATE = "enabled"; }, "kill-switch-not-stopped"],
  ["the kill switch missing", (c) => { delete c.vars.INTEL_INGEST_STATE; }, "kill-switch-not-stopped"],
  ["a queue consumer without a dead-letter queue", (c) => { delete c.queues.consumers[0].dead_letter_queue; }, "consumer-without-dlq"],
  ["unbounded consumer retries", (c) => { c.queues.consumers[0].max_retries = 1000; }, "consumer-retries"],
];
for (const [what, mut, rule] of NEG) check(`config refuses ${what} (${rule})`, refuses(mut, rule), rules((() => { const c = clone(CONFIG); mut(c); return checkConfig(c, ctx); })()));
check("config: a non-object is refused", !checkConfig(null, ctx).ok && !checkConfig([], ctx).ok);

// ---------------------------------------------------------------- migrations
const migDir = path.join(root, DEPLOY.migrations_dir);
const MIGS = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).map((name) => ({ name, sql: fs.readFileSync(path.join(migDir, name), "utf8") }));
// The shipped migrations are INT-019's schema; their objects carry its table
// prefix (d1-schema.v1.json). The synthetic cases below keep the default intel_.
const SCHEMA = JSON.parse(read("tools/intel/contracts/d1-schema.v1.json"));
const PROD_MIGS = fs.readdirSync(path.join(root, "migrations")).filter((f) => f.endsWith(".sql")).map((name) => ({ name, sql: read(`migrations/${name}`) }));
const PROD_OBJECTS = createdObjects(PROD_MIGS);
const mig = checkMigrations(MIGS, { productionObjects: PROD_OBJECTS, tablePrefix: SCHEMA.table_prefix });
check(`migrations: the shipped intel migrations (INT-019, prefix ${SCHEMA.table_prefix}) pass`, mig.ok && mig.count >= 3, mig.errors);
check("migrations: the shipped schema's objects are refused under the default intel_ prefix (the prefix is enforced, not ignored)",
  checkMigrations(MIGS, { productionObjects: PROD_OBJECTS }).errors.some((e) => e.rule === "object-not-intel"));
check("migrations: a table prefix that is not lower-case letters ending in _ is a programming error",
  (() => { try { checkMigrations(MIGS, { tablePrefix: ".*" }); return false; } catch { return true; } })());
const migRefuses = (files, rule) => checkMigrations(files).errors.some((e) => e.rule === rule);
const ok1 = { name: "0001_a.sql", sql: "CREATE TABLE intel_a (id TEXT);" };
check("migrations: none at all is refused", migRefuses([], "no-migrations"));
check("migrations: a gap in numbering is refused", migRefuses([ok1, { name: "0003_c.sql", sql: "CREATE TABLE intel_c (id TEXT);" }], "migration-not-contiguous"));
check("migrations: a bad file name is refused", migRefuses([{ name: "init.sql", sql: ok1.sql }], "migration-name"));
check("migrations: a table without intel_ is refused", migRefuses([{ name: "0001_a.sql", sql: "CREATE TABLE users (id TEXT);" }], "object-not-intel"));
check("migrations: an index on a production table is refused", migRefuses([ok1, { name: "0002_b.sql", sql: "CREATE INDEX intel_i ON api_keys (id);" }], "object-not-intel"));
check("migrations: writing or dropping a non-intel table is refused",
  ["INSERT INTO api_keys VALUES (1);", "UPDATE users SET a = 1;", "DELETE FROM sessions;", "DROP TABLE IF EXISTS users;", "ALTER TABLE users ADD c TEXT;"]
    .every((sql) => migRefuses([ok1, { name: "0002_b.sql", sql: "CREATE TABLE intel_b (id TEXT);\n" + sql }], "object-not-intel")));
check("migrations: ATTACH, DETACH, PRAGMA and VACUUM are refused",
  ["ATTACH DATABASE 'x' AS y;", "DETACH y;", "PRAGMA foreign_keys = OFF;", "VACUUM;"].every((sql) => migRefuses([{ name: "0001_a.sql", sql: ok1.sql + "\n" + sql }], "forbidden-statement")));
check("migrations: comments are ignored; ON CONFLICT and intel_ references are accepted",
  checkMigrations([ok1, { name: "0002_b.sql", sql: "-- PRAGMA would be refused\n/* ATTACH */\nCREATE TABLE intel_b (id TEXT REFERENCES intel_a(id));\nINSERT INTO intel_b (id) VALUES ('x') ON CONFLICT (id) DO NOTHING;" }]).ok);
check("migrations: the production schema's own intel_ tables are known (intel_events, intel_daily_aggregates)",
  PROD_OBJECTS.has("intel_events") && PROD_OBJECTS.has("intel_daily_aggregates"), [...PROD_OBJECTS].filter((n) => n.startsWith("intel_")));
check("migrations: creating or writing a name the production schema uses is refused, even with the intel_ prefix",
  checkMigrations([{ name: "0001_a.sql", sql: "CREATE TABLE IF NOT EXISTS intel_events (id TEXT);" }], { productionObjects: PROD_OBJECTS }).errors.some((e) => e.rule === "production-object-name")
  && checkMigrations([ok1, { name: "0002_b.sql", sql: "CREATE TABLE intel_b (id TEXT);\nDELETE FROM intel_daily_aggregates;" }], { productionObjects: PROD_OBJECTS }).errors.some((e) => e.rule === "production-object-name"));
check("migrations: no shipped intel object shares a production name", [...createdObjects(MIGS)].every((n) => !PROD_OBJECTS.has(n)), [...createdObjects(MIGS)]);
check("migrations: an empty migration is refused", migRefuses([{ name: "0001_a.sql", sql: "-- nothing\n" }], "migration-empty"));
// Bypasses the independent review found in the regex checker, each refused now.
const BYPASS = [
  ["a comment marker inside a string hiding a DROP", "INSERT INTO intel_a (id) VALUES ('--');\nDROP TABLE users;", "object-not-intel"],
  ["a block-comment opener inside a string hiding an ATTACH", "INSERT INTO intel_a (id) VALUES ('/*');\nATTACH DATABASE 'x' AS y; -- */", "forbidden-statement"],
  ["a trigger on a production table", "CREATE TRIGGER intel_t AFTER INSERT ON users BEGIN DELETE FROM users; END;", "trigger-not-guard"],
  ["REPLACE INTO a production table", "REPLACE INTO users (id) VALUES ('x');", "object-not-intel"],
  ["INSERT OR REPLACE INTO a production table", "INSERT OR REPLACE INTO users (id) VALUES ('x');", "object-not-intel"],
  ["renaming an intel table to a production name", "ALTER TABLE intel_a RENAME TO users;", "forbidden-statement"],
  ["renaming an intel table to intel_events", "ALTER TABLE intel_a RENAME TO intel_events;", "forbidden-statement"],
  ["a quoted name with a space", 'CREATE TABLE "intel_a users" (id TEXT);', "object-not-intel"],
  ["a bracket-quoted production name", "DELETE FROM [users];", "object-not-intel"],
  ["a schema-qualified name", "CREATE TABLE main.intel_q (id TEXT);", "qualified-name"],
  ["a schema-qualified index target", "CREATE INDEX intel_i ON main.users (id);", "qualified-name"],
  ["copying another table with SELECT", "INSERT INTO intel_a SELECT * FROM users;", "forbidden-statement"],
  ["CREATE TABLE AS SELECT", "CREATE TABLE intel_c AS SELECT * FROM users;", "forbidden-statement"],
  ["a view", "CREATE VIEW intel_v AS SELECT 1;", "forbidden-statement"],
  ["a temporary table", "CREATE TEMP TABLE intel_t (id TEXT);", "forbidden-statement"],
  ["a virtual table", "CREATE VIRTUAL TABLE intel_f USING fts5(x);", "forbidden-statement"],
  ["a transaction", "BEGIN; CREATE TABLE intel_c (id TEXT); COMMIT;", "forbidden-statement"],
  ["an unknown statement form", "REINDEX intel_a;", "forbidden-statement"],
  ["an unlisted statement", "ANALYZE;", "forbidden-statement"],
  ["a statement that is not one of the allowed forms", "INSERT INTO intel_a DEFAULT VALUES; CREATE UNIQUE TABLE intel_x (id TEXT);", "statement-not-allowed"],
  ["an unterminated string", "CREATE TABLE intel_c (id TEXT DEFAULT 'x);", "sql-unreadable"],
  ["an unterminated comment", "CREATE TABLE intel_c (id TEXT); /* DROP TABLE users;", "sql-unreadable"],
  ["a reference to a production table", "CREATE TABLE intel_c (id TEXT REFERENCES users(id));", "object-not-intel"],
  ["an index on a quoted production table", 'CREATE INDEX intel_i ON "users" (id);', "object-not-intel"],
];
for (const [what, sql, rule] of BYPASS) {
  const r = checkMigrations([ok1, { name: "0002_b.sql", sql }]);
  check(`migrations: ${what} is refused (${rule})`, r.errors.some((e) => e.rule === rule), r.errors);
}
// Guard triggers (INT-019): only BEFORE INSERT/UPDATE/DELETE on a schema
// table, a WHEN over OLD/NEW and read-only subqueries of schema tables, and a
// body of exactly SELECT RAISE(ABORT, '...').
const guard = (sql) => checkMigrations([ok1, { name: "0002_b.sql", sql }]);
const G = "BEGIN SELECT RAISE(ABORT, 'no'); END;";
check("migrations: an abort-only guard trigger is accepted (BEFORE UPDATE, BEFORE DELETE, BEFORE INSERT with a WHEN subquery)",
  guard(`CREATE TRIGGER IF NOT EXISTS trg_intel_a_no_update BEFORE UPDATE ON intel_a ${G}\nCREATE TRIGGER trg_intel_a_no_delete BEFORE DELETE ON intel_a ${G}\n`
    + `CREATE TRIGGER trg_intel_a_seq BEFORE INSERT ON intel_a WHEN NEW.id <> COALESCE((SELECT MAX(id) FROM intel_a WHERE id = NEW.id), 0) OR (NEW.id IS NOT 'x') ${G}`).ok,
  guard(`CREATE TRIGGER trg_intel_a_seq BEFORE INSERT ON intel_a WHEN NEW.id <> COALESCE((SELECT MAX(id) FROM intel_a WHERE id = NEW.id), 0) ${G}`).errors);
const NOT_GUARD = [
  ["an AFTER trigger", `CREATE TRIGGER trg_intel_a AFTER INSERT ON intel_a ${G}`],
  ["an INSTEAD OF trigger", `CREATE TRIGGER trg_intel_a INSTEAD OF INSERT ON intel_a ${G}`],
  ["a body that writes", "CREATE TRIGGER trg_intel_a BEFORE INSERT ON intel_a BEGIN DELETE FROM intel_a; END;"],
  ["a body that aborts and then writes", "CREATE TRIGGER trg_intel_a BEFORE INSERT ON intel_a BEGIN SELECT RAISE(ABORT, 'x'); INSERT INTO intel_a VALUES ('y'); END;"],
  ["RAISE(IGNORE), which silently drops the change", "CREATE TRIGGER trg_intel_a BEFORE INSERT ON intel_a BEGIN SELECT RAISE(IGNORE); END;"],
  ["RAISE(FAIL)", "CREATE TRIGGER trg_intel_a BEFORE INSERT ON intel_a BEGIN SELECT RAISE(FAIL, 'x'); END;"],
  ["a guard on a production table", `CREATE TRIGGER trg_intel_a BEFORE DELETE ON users ${G}`],
  ["a trigger name without trg_<prefix>", `CREATE TRIGGER guard_a BEFORE DELETE ON intel_a ${G}`],
  ["a WHEN that reads a production table", `CREATE TRIGGER trg_intel_a BEFORE INSERT ON intel_a WHEN (SELECT 1 FROM users) IS NOT NULL ${G}`],
  ["a WHEN that reads through a join", `CREATE TRIGGER trg_intel_a BEFORE INSERT ON intel_a WHEN (SELECT 1 FROM intel_a JOIN users) ${G}`],
  ["a WHEN that reads a schema-qualified table", `CREATE TRIGGER trg_intel_a BEFORE INSERT ON intel_a WHEN (SELECT 1 FROM main.intel_a) ${G}`],
  ["a WHEN that calls another function", `CREATE TRIGGER trg_intel_a BEFORE INSERT ON intel_a WHEN load_extension('x') ${G}`],
  ["a WHEN with a common table expression", `CREATE TRIGGER trg_intel_a BEFORE INSERT ON intel_a WHEN (WITH x AS (SELECT 1) SELECT 1 FROM intel_a) ${G}`],
  ["a WHEN that writes", `CREATE TRIGGER trg_intel_a BEFORE INSERT ON intel_a WHEN (DELETE FROM intel_a) ${G}`],
  ["a WHEN with PRAGMA", `CREATE TRIGGER trg_intel_a BEFORE INSERT ON intel_a WHEN (PRAGMA foreign_keys) ${G}`],
];
for (const [what, sql] of NOT_GUARD) check(`migrations: ${what} is refused (trigger-not-guard)`, guard(sql).errors.some((e) => e.rule === "trigger-not-guard"), guard(sql).errors);
check("migrations: strings, quoted intel names and comments with keywords are read correctly",
  checkMigrations([ok1, { name: "0002_b.sql", sql: "/* SELECT * FROM users; */ CREATE TABLE \"intel_q\" (id TEXT DEFAULT 'DROP TABLE users; -- x', n REAL DEFAULT 1.5);\nINSERT INTO intel_q (id) VALUES ('it''s');\nALTER TABLE intel_q ADD COLUMN note TEXT;\nCREATE UNIQUE INDEX IF NOT EXISTS intel_q_id ON intel_q (id);" }]).ok,
  checkMigrations([ok1, { name: "0002_b.sql", sql: "/* SELECT * FROM users; */ CREATE TABLE \"intel_q\" (id TEXT DEFAULT 'DROP TABLE users; -- x', n REAL DEFAULT 1.5);" }]).errors);
check("tokenizer: a doubled quote stays inside the string", JSON.stringify(tokenizeSql("'a''b' x").map((t) => t.kind)) === JSON.stringify(["string", "word"]));
check("createdObjects reads quoted and qualified names", JSON.stringify([...createdObjects([{ name: "x.sql", sql: 'CREATE TABLE IF NOT EXISTS "intel_events" (x); CREATE INDEX main.idx ON t (x);' }])].sort()) === JSON.stringify(["idx", "intel_events"]));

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

// ---------------------------------------------------------------- deploy decision
// Provision the top level (intel-production) only: staging's placeholder is
// not this deploy's.
const PROVISIONED_TEXT = CONFIG_TEXT.replace(`"${CONFIG.d1_databases[0].database_id}"`, `"${randomUUID()}"`);
const provisioned = checkConfig(parseJsonc(PROVISIONED_TEXT), ctx);
const SHA = "0123456789abcdef0123456789abcdef01234567";
const OTHER_SHA = "fedcba9876543210fedcba9876543210fedcba98";
// `good` is the only allowed case: the hold cleared by a (hypothetical)
// reviewed change and the account verified separate. The shipped contract
// keeps the hold, so nothing in this tree can reach the allowed branch.
const good = () => ({
  contract: { ...DEPLOY, deployment_hold: false }, event: "workflow_dispatch", ref: "refs/heads/main", commit: SHA, confirm: confirmPhrase(DEPLOY.worker, PROVISIONED_TEXT, SHA),
  configPath: DEPLOY.config, configText: PROVISIONED_TEXT, configCheck: provisioned, migrationsCheck: mig, credentialPresent: true, accountPresent: true, accountIsolationVerified: true,
});
check("contract: deployment_hold ships true (fail closed)", DEPLOY.deployment_hold === true);
check("decision: a provisioned config, main, dispatch, exact confirmation, credential and account → allowed",
  provisioned.ok && provisioned.placeholders.length === 0 && deployDecision(good()).allowed === true, deployDecision(good()));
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
  ["a confirmation typed for another commit", { confirm: confirmPhrase(DEPLOY.worker, PROVISIONED_TEXT, OTHER_SHA) }, "confirm-mismatch"],
  ["the old phrase without a commit", { confirm: `deploy ${DEPLOY.worker} ${configDigest(PROVISIONED_TEXT)}` }, "confirm-mismatch"],
  ["no commit", { commit: undefined }, "commit-unknown"],
  ["a short commit", { commit: SHA.slice(0, 12), confirm: confirmPhrase(DEPLOY.worker, PROVISIONED_TEXT, SHA.slice(0, 12)) }, "commit-unknown"],
  ["an upper-case commit", { commit: SHA.toUpperCase(), confirm: confirmPhrase(DEPLOY.worker, PROVISIONED_TEXT, SHA.toUpperCase()) }, "commit-unknown"],
  ["a config path other than the pinned one", { configPath: "tools/intel/infra/other.jsonc" }, "config-path-mismatch"],
  ["no config path", { configPath: undefined }, "config-path-mismatch"],
  ["a contract naming another config, even matching the path given", { contract: { ...DEPLOY, deployment_hold: false, config: "tools/intel/infra/benign.jsonc" }, configPath: "tools/intel/infra/benign.jsonc" }, "config-path-mismatch"],
  ["a bare `yes`", { confirm: "yes" }, "confirm-mismatch"],
  ["a confirmation in different case", { confirm: confirmPhrase(DEPLOY.worker, PROVISIONED_TEXT, SHA).toUpperCase() }, "confirm-mismatch"],
  ["the shipped config (placeholder id)", { configText: CONFIG_TEXT, confirm: confirmPhrase(DEPLOY.worker, CONFIG_TEXT, SHA), configCheck: shipped }, "placeholders-present"],
  ["an invalid config", { configCheck: { ok: false, placeholders: [] } }, "config-invalid"],
  ["invalid migrations", { migrationsCheck: { ok: false } }, "migrations-invalid"],
  ["no credential", { credentialPresent: false }, "credential-missing"],
  ["a truthy non-boolean credential flag", { credentialPresent: "yes" }, "credential-missing"],
  ["no account", { accountPresent: false }, "account-missing"],
  ["the shipped deployment hold", { contract: DEPLOY }, "deployment-held"],
  ["a missing deployment hold", { contract: { ...DEPLOY, deployment_hold: undefined } }, "deployment-held"],
  ["a hold given as the string \"false\"", { contract: { ...DEPLOY, deployment_hold: "false" } }, "deployment-held"],
  ["a hold given as 0", { contract: { ...DEPLOY, deployment_hold: 0 } }, "deployment-held"],
  ["an unverified account boundary", { accountIsolationVerified: false }, "account-isolation-unverified"],
  ["a truthy non-boolean account flag", { accountIsolationVerified: "yes" }, "account-isolation-unverified"],
];
for (const [what, over, reason] of DENY) {
  const d = deployDecision({ ...good(), ...over });
  check(`decision: ${what} → denied (${reason})`, d.allowed === false && d.reasons.includes(reason), d);
}
check("decision: no input, a missing contract or missing checks → denied",
  !deployDecision(null).allowed && !deployDecision({}).allowed && !deployDecision({ ...good(), contract: undefined }).allowed
  && !deployDecision({ ...good(), configCheck: undefined }).allowed);
check("decision: a fork-style run (pull_request on a branch, no credential) lists every reason",
  JSON.stringify(deployDecision({ ...good(), event: "pull_request", ref: "refs/pull/9/merge", confirm: "", credentialPresent: false, accountPresent: false }).reasons)
  === JSON.stringify(["wrong-event", "wrong-ref", "confirm-missing", "credential-missing", "account-missing"]), deployDecision({ ...good(), event: "pull_request", ref: "refs/pull/9/merge", confirm: "", credentialPresent: false, accountPresent: false }).reasons);
check("decision: every reason is a declared reason", DENY.every(([, , r]) => DEPLOY_REASONS.includes(r)));
check("deploy contract: a missing or non-boolean deployment_hold is refused",
  dcRefuses((d) => { delete d.deployment_hold; }, "deployment-hold") && dcRefuses((d) => { d.deployment_hold = "true"; }, "deployment-hold"));

// Account isolation (ported from #1212; config account_id handling added for
// the unified config). Synthetic ids only; the production id comes from the
// repository's own wrangler.jsonc and is never printed.
const PROD_ACCT = PROD_CFG.account_id;
const OTHER_ACCT = (PROD_ACCT.toLowerCase().startsWith("a") ? "b" : "a").repeat(32);
const THIRD_ACCT = (PROD_ACCT.toLowerCase().startsWith("c") ? "d" : "c").repeat(32);
check("account: the production account, a case lookalike, absent and malformed ids fail closed",
  !separateAccountVerified(PROD_ACCT, PROD_ACCT) && !separateAccountVerified(PROD_ACCT.toUpperCase(), PROD_ACCT)
  && !separateAccountVerified(undefined, PROD_ACCT) && !separateAccountVerified("synthetic-account", PROD_ACCT)
  && !separateAccountVerified(OTHER_ACCT, undefined) && !separateAccountVerified(OTHER_ACCT + "0", PROD_ACCT));
check("account: a well-formed separate account passes the preliminary check", separateAccountVerified(OTHER_ACCT, PROD_ACCT));
check("account: a placeholder or absent config account_id defers to the environment",
  deployAccountVerified({ envAccount: OTHER_ACCT, configAccount: CONFIG.account_id, productionAccount: PROD_ACCT }) && CONFIG.account_id.startsWith("UNPROVISIONED-")
  && deployAccountVerified({ envAccount: OTHER_ACCT, configAccount: undefined, productionAccount: PROD_ACCT }));
check("account: a config account_id that differs from the environment's is refused",
  !deployAccountVerified({ envAccount: OTHER_ACCT, configAccount: THIRD_ACCT, productionAccount: PROD_ACCT }));
check("account: a config account_id equal to production is refused even if the environment is separate",
  !deployAccountVerified({ envAccount: OTHER_ACCT, configAccount: PROD_ACCT, productionAccount: PROD_ACCT }));
check("account: the production account in the environment is refused whatever the config says",
  !deployAccountVerified({ envAccount: PROD_ACCT, configAccount: undefined, productionAccount: PROD_ACCT })
  && !deployAccountVerified({ envAccount: PROD_ACCT, configAccount: "UNPROVISIONED-intel-account", productionAccount: PROD_ACCT }));
check("account: matching separate ids in config and environment pass (case-insensitive)",
  deployAccountVerified({ envAccount: OTHER_ACCT.toUpperCase(), configAccount: OTHER_ACCT, productionAccount: PROD_ACCT }));

// ---------------------------------------------------------------- scripts
const node = (args, env = {}) => spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, ...env } });
const chk = node(["scripts/intel-infra-check.mjs"]);
check("intel-infra-check: exits 0 on this tree and lists the placeholder", chk.status === 0 && /not provisioned.*d1:INTEL_DB/.test(chk.stdout), chk.stdout + chk.stderr);
const phrase = node(["scripts/intel-infra-check.mjs", "--confirm-phrase", "--commit", SHA]).stdout.trim();
check("intel-infra-check --confirm-phrase --commit prints the phrase for the current config bytes at that commit", phrase === confirmPhrase(DEPLOY.worker, CONFIG_TEXT, SHA), phrase);
const head = spawnSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
check("intel-infra-check --confirm-phrase defaults to git HEAD", node(["scripts/intel-infra-check.mjs", "--confirm-phrase"]).stdout.trim() === confirmPhrase(DEPLOY.worker, CONFIG_TEXT, head));
check("intel-infra-check --confirm-phrase refuses a short commit (2)", node(["scripts/intel-infra-check.mjs", "--confirm-phrase", "--commit", SHA.slice(0, 7)]).status === 2);
check("intel-infra-check: an unknown argument is a usage error (2)", node(["scripts/intel-infra-check.mjs", "--deploy"]).status === 2);
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "intel-infra-"));
  try {
    for (const rel of ["tools/intel/contracts/identities.v1.json", "tools/intel/contracts/d1-schema.v1.json", "tools/intel/infra/deploy.v1.json", "wrangler.jsonc", ...MIGS.map((m) => `${DEPLOY.migrations_dir}/${m.name}`)]) {
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true }); fs.copyFileSync(path.join(root, rel), path.join(tmp, rel));
    }
    fs.mkdirSync(path.join(tmp, "tools/intel/infra"), { recursive: true });
    fs.writeFileSync(path.join(tmp, DEPLOY.config), CONFIG_TEXT.replace('"intel-ingest-endpoint"', '"defiscoring"'));
    const bad = node(["scripts/intel-infra-check.mjs", "--root", tmp]);
    check("intel-infra-check: a copy whose Worker is renamed to defiscoring exits 1 and names the rule", bad.status === 1 && /production-name/.test(bad.stdout), bad.stdout);
    fs.writeFileSync(path.join(tmp, DEPLOY.config), CONFIG_TEXT);
    const BAD = `${String(MIGS.length + 1).padStart(4, "0")}_bad.sql`;
    fs.writeFileSync(path.join(tmp, DEPLOY.migrations_dir, BAD), "CREATE TABLE users (id TEXT);");
    const badMig = node(["scripts/intel-infra-check.mjs", "--root", tmp]);
    check("intel-infra-check: a non-intel table in a new migration exits 1", badMig.status === 1 && /object-not-intel/.test(badMig.stdout), badMig.stdout);
    check("runCheck separates config errors from migration errors", (() => { const r = runCheck(tmp); return r.configErrors.length === 0 && r.migrationErrors.length > 0; })());
    fs.rmSync(path.join(tmp, DEPLOY.migrations_dir, BAD));
    // The review's exploit: point the contract at a benign file while the
    // deployed path holds something else. The contract no longer validates.
    const dep = JSON.parse(fs.readFileSync(path.join(tmp, "tools/intel/infra/deploy.v1.json"), "utf8"));
    fs.writeFileSync(path.join(tmp, "tools/intel/infra/benign.jsonc"), CONFIG_TEXT);
    fs.writeFileSync(path.join(tmp, "tools/intel/infra/deploy.v1.json"), JSON.stringify({ ...dep, config: "tools/intel/infra/benign.jsonc" }));
    const repointed = runCheck(tmp);
    check("runCheck: a deploy contract pointing at another config file is refused (config-not-pinned)",
      !repointed.ok && repointed.configErrors.some((e) => e.rule === "config-not-pinned"), repointed.configErrors);
    fs.writeFileSync(path.join(tmp, "tools/intel/infra/deploy.v1.json"), JSON.stringify(dep));
    fs.rmSync(path.join(tmp, "tools/intel/infra/benign.jsonc"));
    check("runCheck: the restored copy passes", runCheck(tmp).ok, runCheck(tmp).errors);
    fs.symlinkSync(path.join(root, "migrations"), path.join(tmp, "tools/intel/prod"));
    const linked = runCheck(tmp);
    check("runCheck: a symlink under tools/intel is refused (symlink-in-intel)", !linked.ok && linked.configErrors.some((e) => e.rule === "symlink-in-intel"), linked.configErrors);
    fs.rmSync(path.join(tmp, "tools/intel/prod"));
    fs.writeFileSync(path.join(tmp, "tools/intel/infra/.dev.vars"), "INTEL_X=1\n");
    check("runCheck: a .dev.vars beside the config is refused", runCheck(tmp).configErrors.some((e) => e.rule === "env-file-beside-config"));
    fs.rmSync(path.join(tmp, "tools/intel/infra/.dev.vars"));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
const TOKEN = ["synthetic", "deploy", "token", randomUUID()].join("-");
const gateEnv = { GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main", GITHUB_SHA: SHA, INTEL_DEPLOY_CONFIG: DEPLOY.config, INTEL_DEPLOY_CONFIRM: phrase, CLOUDFLARE_API_TOKEN: TOKEN, CLOUDFLARE_ACCOUNT_ID: OTHER_ACCT };
const gate = node(["scripts/intel-deploy-gate.mjs"], gateEnv);
check("intel-deploy-gate: the shipped tree is DENIED today even with every other condition met (placeholders-present, deployment-held)",
  gate.status === 1 && /DENIED \(placeholders-present, deployment-held\)/.test(gate.stdout), gate.stdout);
const gateProd = node(["scripts/intel-deploy-gate.mjs"], { ...gateEnv, CLOUDFLARE_ACCOUNT_ID: PROD_ACCT });
check("intel-deploy-gate: the production account is independently DENIED (account-isolation-unverified), without printing it",
  gateProd.status === 1 && /account-isolation-unverified/.test(gateProd.stdout) && !(gateProd.stdout + gateProd.stderr).toLowerCase().includes(PROD_ACCT.toLowerCase()), gateProd.stdout);
const gateOther = node(["scripts/intel-deploy-gate.mjs"], { ...gateEnv, INTEL_DEPLOY_CONFIG: "wrangler.jsonc" });
check("intel-deploy-gate: a config path other than the contract's is DENIED (config-path-mismatch)",
  gateOther.status === 1 && /config-path-mismatch/.test(gateOther.stdout), gateOther.stdout);
const gateSha = node(["scripts/intel-deploy-gate.mjs"], { ...gateEnv, GITHUB_SHA: OTHER_SHA });
check("intel-deploy-gate: a phrase typed for another commit is DENIED (confirm-mismatch)", gateSha.status === 1 && /confirm-mismatch/.test(gateSha.stdout), gateSha.stdout);
check("intel-deploy-gate: never prints the credential or account value", !(gate.stdout + gate.stderr).includes(TOKEN) && !(gate.stdout + gate.stderr).includes(OTHER_ACCT));
const gatePr = node(["scripts/intel-deploy-gate.mjs"], { ...gateEnv, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge", CLOUDFLARE_API_TOKEN: "" });
check("intel-deploy-gate: a pull request without a credential is DENIED with its reasons",
  gatePr.status === 1 && /DENIED \(wrong-event, wrong-ref, placeholders-present, credential-missing, deployment-held\)/.test(gatePr.stdout), gatePr.stdout);
const gateNone = node(["scripts/intel-deploy-gate.mjs"]);
check("intel-deploy-gate: an empty environment is DENIED", gateNone.status === 1 && /DENIED/.test(gateNone.stdout), gateNone.stdout);

// ---------------------------------------------------------------- dry-run
{
  const wrangler = path.join(root, "node_modules/.bin/wrangler");
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "intel-dry-"));
  try {
    const r = spawnSync(wrangler, ["deploy", "--dry-run", "--config", DEPLOY.config, "--outdir", out], {
      cwd: root, encoding: "utf8", timeout: 120000,
      env: { ...process.env, CLOUDFLARE_API_TOKEN: "", CLOUDFLARE_ACCOUNT_ID: "", WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
    });
    const text = `${r.stdout}${r.stderr}`;
    check("dry-run: `wrangler deploy --dry-run` of the intel config succeeds with an empty token",
      r.status === 0 && /--dry-run: exiting now/.test(text), { status: r.status, error: r.error?.message, tail: text.slice(-600) });
    check("dry-run: the bundle has the intel bindings and the stopped kill switch, nothing else",
      ["INTEL_DB", "INTEL_QUARANTINE", "INTEL_EVIDENCE", "INTEL_RELEASES", "INTEL_PROCESSING", 'INTEL_INGEST_STATE ("stopped")'].every((b) => text.includes(b))
      && !/HEALTH_DB|PROFILE_CACHE|DEFI_CACHE|ASSETS|defi_health/.test(text), text.slice(-800));
    check("dry-run: wrote a bundle", fs.existsSync(path.join(out, "index.js")));
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
}

// ---------------------------------------------------------------- the deployed Worker
// The config's main (INT-002's inert Worker, tools/intel/worker/index.js).
{
  check("the deployed Worker is the config's main, inside tools/intel/worker", CONFIG.main === "../worker/index.js");
  const mod = await import("../tools/intel/worker/index.js");
  const res = await mod.default.fetch(new Request("https://intel.invalid/ingest", { method: "POST", body: "x" }), {});
  check("worker: ingestion is refused with 503 until it is implemented", res.status === 503 && res.headers.get("cache-control") === "no-store");
  let retried = false, acked = false;
  await mod.default.queue({ messages: [{ body: { kind: "work" }, ack: () => { acked = true; }, retry: () => { retried = true; } }] }, {});
  check("worker: queued work is retried, never acknowledged", retried && !acked);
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
check("workflow: INTEL_DEPLOY_CONFIG is set at job level in both jobs to the pinned config path, and no step overrides it",
  [V, D].every((j) => j.env?.INTEL_DEPLOY_CONFIG === DEPLOY.config && DEPLOY.config === INTEL_DEPLOY_PATHS.config && j.steps.every((s) => s.env?.INTEL_DEPLOY_CONFIG === undefined)));
check("workflow: validate runs the infra check, the isolation check, the secret scan and the infra, isolation and resources tests",
  ["scripts/intel-infra-check.mjs", "scripts/intel-isolation-check.mjs", "scripts/intel-secret-scan.mjs", "test/intel-infra.mjs", "test/intel-isolation.mjs", "test/intel-resources.mjs"].every((f) => V.steps.some((s) => (s.run || "").includes(f))));
check("workflow: deploy needs validate and runs only on a dispatch from main",
  D.needs === "validate" && String(D.if).trim() === "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'");
check(`workflow: deploy runs in the \`${DEPLOY.environment}\` environment (owner approval)`, (D.environment?.name ?? D.environment) === DEPLOY.environment);
const steps = D.steps;
const gateIdx = steps.findIndex((s) => /scripts\/intel-deploy-gate\.mjs/.test(s.run || ""));
// INT-003's preflight checks the very command the deploy step runs.
const preIdx = steps.findIndex((s) => /scripts\/intel-isolation-check\.mjs --preflight -- deploy /.test(s.run || ""));
const depIdx = steps.findIndex((s) => /wrangler deploy (?!--dry-run)/.test(s.run || ""));
const argsOf = (run, marker) => String(run).slice(String(run).indexOf(marker) + marker.length).trim();
check("workflow: the INT-003 isolation preflight runs after the gate and before the deploy, holds no secret, and checks exactly the deploy step's arguments",
  gateIdx >= 0 && preIdx > gateIdx && depIdx > preIdx && !JSON.stringify(steps[preIdx]).includes("secrets.")
  && argsOf(steps[preIdx].run, "-- deploy ") === argsOf(steps[depIdx].run, "wrangler deploy ")
  && argsOf(steps[depIdx].run, "wrangler deploy ") === '--config "$INTEL_DEPLOY_CONFIG" --message "$INTEL_DEPLOY_MESSAGE"',
  { pre: steps[preIdx]?.run, dep: steps[depIdx]?.run });
check("workflow: INTEL_DEPLOY_MESSAGE is set once, at deploy-job level, and no step overrides it",
  typeof D.env?.INTEL_DEPLOY_MESSAGE === "string" && steps.every((s) => s.env?.INTEL_DEPLOY_MESSAGE === undefined));
const firstWrangler = steps.findIndex((s) => /wrangler/.test(s.run || ""));
check("workflow: the deploy gate runs before any Wrangler command", gateIdx >= 0 && firstWrangler > gateIdx, { gateIdx, firstWrangler });
check("workflow: no secret before the gate step", steps.slice(0, gateIdx).every((s) => !JSON.stringify(s).includes("secrets.")));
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
const DEPLOY_PLUMBING = new RegExp([path.basename(WF_PATH), DEPLOY.environment, DEPLOY.credential.name, ...DEPLOY.variables.map((v) => v.name), "INTEL_DEPLOY_", "tools/intel/infra", "tools/intel/migrations", "intel-deploy-gate", "intel-infra-check", DEPLOY.worker].map((x) => x.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")).join("|"));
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
  DEPLOY_REASONS.every((r) => doc.includes(`\`${r}\``)) && doc.includes("--confirm-phrase") && doc.includes("wrangler deploy --dry-run") && doc.includes(DEPLOY.credential.name));

const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
