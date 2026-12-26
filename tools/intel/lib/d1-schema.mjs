// tools/intel/lib/d1-schema.mjs — INT-019 (#1087).
// Reads the intelligence D1 migrations and describes the resulting schema,
// so tools/intel/contracts/d1-schema.v1.json is generated, not hand-written,
// and test/intel-d1-schema.mjs can detect drift between the two.
//
//   node tools/intel/lib/d1-schema.mjs           # print the contract
//   node tools/intel/lib/d1-schema.mjs --write   # rewrite the contract file
//   node tools/intel/lib/d1-schema.mjs --check   # exit 1 if it is stale
//
// Offline: node:sqlite in memory, no network, no Cloudflare account.
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATIONS_DIR = path.resolve(here, "..", "infra", "migrations"); // migrations_dir of tools/intel/infra/wrangler.jsonc (INT-002, #1070)
export const CONTRACT_PATH = path.resolve(here, "..", "contracts", "d1-schema.v1.json");
export const TABLE_PREFIX = "ei_";

export function migrationFiles(dir = MIGRATIONS_DIR) {
  return readdirSync(dir).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
}

/** A fresh in-memory database with the first `upto` migrations applied. */
export function openSchema({ dir = MIGRATIONS_DIR, upto } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  for (const f of migrationFiles(dir).slice(0, upto ?? Infinity)) db.exec(readFileSync(path.join(dir, f), "utf8"));
  return db;
}

export function describeTables(db) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND substr(name, 1, 3) = ? ORDER BY name").all(TABLE_PREFIX).map((r) => r.name);
  const tables = {};
  for (const t of names) {
    const il = db.prepare(`PRAGMA index_list(${t})`).all();
    tables[t] = {
      columns: db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name),
      foreign_keys: db.prepare(`PRAGMA foreign_key_list(${t})`).all().map((k) => `${k.from} -> ${k.table}.${k.to}`),
      unique: il.filter((i) => i.unique && i.origin !== "pk").map((i) => db.prepare(`PRAGMA index_info(${i.name})`).all().map((c) => c.name).join(",")).sort(),
      indexes: il.filter((i) => i.origin === "c").map((i) => i.name).sort(),
      triggers: db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name=? ORDER BY name").all(t).map((r) => r.name),
    };
  }
  return tables;
}

export function buildContract(dir = MIGRATIONS_DIR) {
  const files = migrationFiles(dir);
  const migrations = files.map((f, i) => ({
    version: i + 1, file: f,
    sha256: createHash("sha256").update(readFileSync(path.join(dir, f))).digest("hex"),
  }));
  return {
    schema: "intel.d1-schema",
    interface: "intel.d1-schema",
    version: 1,
    status: "provisional",
    issue: "#1087",
    database: "INTEL_DB: a separate D1 database for engineering intelligence; never HEALTH_DB",
    migrations_dir: "tools/intel/infra/migrations",
    table_prefix: TABLE_PREFIX,
    current_schema_version: migrations.length,
    migrations,
    identities: {
      collector: "holds no database grant; its signed requests are recorded by the Worker",
      processor: "the Worker: writes the 0004 pipeline state, ei_artifacts and ei_provenance; stages ei_evidence; proposes ei_candidates",
      reviewer: "records ei_admission_decisions (never the proposer)",
      release: "signs ei_releases built from admitted candidates",
    },
    tables: describeTables(openSchema({ dir })),
  };
}

export const serialize = (c) => JSON.stringify(c, null, 2) + "\n";

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = serialize(buildContract());
  if (process.argv.includes("--write")) { writeFileSync(CONTRACT_PATH, out); console.log(`wrote ${path.relative(process.cwd(), CONTRACT_PATH)}`); }
  else if (process.argv.includes("--check")) {
    const ok = readFileSync(CONTRACT_PATH, "utf8") === out;
    console.log(ok ? "d1-schema contract is current" : "d1-schema contract is STALE: run node tools/intel/lib/d1-schema.mjs --write");
    process.exit(ok ? 0 : 1);
  } else process.stdout.write(out);
}
