// Seed statements in new migrations name their keys literally (#595, option C).
//
// The owner decision of 2026-12-16 (#595): migration 0017 stays as it is and is
// listed as not safe to execute twice (test/migration-ledger.mjs
// NOT_REPLAY_SAFE), and from the next migration on a seed statement that
// selects from a table operators or later migrations can extend must name the
// keys of that table literally. 0017's endpoint seed `SELECT … FROM chains
// WHERE family = 'evm'` is the case: run a second time after an operator adds a
// chain, it writes endpoints for that chain too.
//
// The rule, for every migration numbered above BASELINE:
//   an INSERT … SELECT whose FROM or JOIN reads a table (not a VALUES list or a
//   CTE) must restrict each such table by its primary key against literals:
//   `<pk> IN ('a', 'b', …)` or `<pk> = 'a'` (optionally qualified, `t.<pk>`).
//   A statement may instead carry `-- seed-keys: exempt #<issue> <reason>` on
//   the line before it; an exemption without an issue number is a failure.
// Primary keys come from the schema the earlier migrations build (node:sqlite).
//
//   DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/migration-seed-keys.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIG = path.join(root, "migrations");
/** Highest migration on main when the rule was decided; files up to it are not enforced. */
export const BASELINE = 42;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("PASS  " + name); } else { fail++; console.log("FAIL  " + name + "  →  " + JSON.stringify(detail)); }
}

/** Split SQL into statements on `;` outside strings and comments; keep the comment lines before each. */
export function statements(sql) {
  const out = [];
  let cur = "", i = 0, inStr = false;
  while (i < sql.length) {
    const ch = sql[i];
    if (inStr) {
      cur += ch;
      if (ch === "'" && sql[i + 1] === "'") { cur += "'"; i += 2; continue; }
      if (ch === "'") inStr = false;
      i++; continue;
    }
    if (ch === "'") { inStr = true; cur += ch; i++; continue; }
    if (ch === "-" && sql[i + 1] === "-") { const e = sql.indexOf("\n", i); const end = e < 0 ? sql.length : e; cur += sql.slice(i, end); i = end; continue; }
    if (ch === "/" && sql[i + 1] === "*") { const e = sql.indexOf("*/", i + 2); const end = e < 0 ? sql.length : e + 2; cur += sql.slice(i, end); i = end; continue; }
    if (ch === ";") { if (cur.trim()) out.push(cur.trim()); cur = ""; i++; continue; }
    cur += ch; i++;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const stripComments = (s) => s.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ");
const blankStrings = (s) => s.replace(/'(?:[^']|'')*'/g, "'_'");

/** Primary-key columns of each table in a schema. */
export function primaryKeys(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name);
  const pk = {};
  for (const t of tables) {
    const cols = db.prepare(`PRAGMA table_info("${t}")`).all().filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    pk[t] = cols.length ? cols : ["rowid"];
  }
  return pk;
}

/**
 * Problems for one statement, or [].
 *   pk: { table: [pk columns] } from the schema before this file.
 */
export function seedProblems(stmt, pk) {
  const lines = stmt.split("\n");
  const exempt = lines.find((l) => /--\s*seed-keys:\s*exempt/i.test(l));
  const code = stripComments(stmt);
  if (!/^\s*INSERT\b/i.test(code) || !/\bSELECT\b/i.test(code)) return [];
  if (exempt) return /#\d+/.test(exempt) ? [] : ["exemption without an issue number"];
  const shape = blankStrings(code).replace(/\s+/g, " ");
  const ctes = [...shape.matchAll(/\b(\w+)\s+AS\s*\(/gi)].map((m) => m[1].toLowerCase());
  const reads = [...shape.matchAll(/\b(?:FROM|JOIN)\s+("?)(\w+)\1(?:\s+(?:AS\s+)?(\w+))?/gi)]
    .map((m) => ({ table: m[2], alias: m[3] && !/^(WHERE|JOIN|ON|LEFT|INNER|CROSS|GROUP|ORDER|LIMIT|UNION|USING)$/i.test(m[3]) ? m[3] : null }))
    .filter((r) => !/^VALUES$/i.test(r.table) && !ctes.includes(r.table.toLowerCase()));
  const problems = [];
  const flat = code.replace(/\s+/g, " ");
  for (const r of reads) {
    const cols = pk[r.table];
    if (!cols) { problems.push(`reads ${r.table}, which no earlier migration creates`); continue; }
    const lit = "(?:'(?:[^']|'')*'|-?\\d+)";
    const ok = cols.every((c) => {
      const q = `(?:\\b(?:${r.alias ? r.alias + "|" : ""}${r.table})\\.)?${c}\\b`;
      return new RegExp(`${q}\\s+IN\\s*\\(\\s*${lit}(?:\\s*,\\s*${lit})*\\s*\\)`, "i").test(flat)
        || new RegExp(`${q}\\s*=\\s*${lit}`, "i").test(flat);
    });
    if (!ok) problems.push(`selects from ${r.table} without naming its key (${cols.join(", ")}) literally`);
  }
  return problems;
}

/** Apply files in order; return { file → problems } for files above `baseline`. */
export function scan(files, readFile, baseline = BASELINE) {
  const db = new DatabaseSync(":memory:");
  const out = {};
  for (const f of files) {
    const sql = readFile(f);
    const n = Number(f.slice(0, 4));
    if (n > baseline) {
      const pk = primaryKeys(db);
      const probs = statements(sql).flatMap((s) => seedProblems(s, pk).map((p) => `${p}: ${stripComments(s).replace(/\s+/g, " ").trim().slice(0, 90)}`));
      if (probs.length) out[f] = probs;
    }
    db.exec(sql);
  }
  return out;
}

// ── self-tests on 0017's own seeds and on synthetic statements ──
const files = fs.readdirSync(MIG).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
const read = (f) => fs.readFileSync(path.join(MIG, f), "utf8");
{
  const db = new DatabaseSync(":memory:");
  for (const f of files.filter((f) => f < "0017")) db.exec(read(f));
  const before0017 = primaryKeys(db);
  const s0017 = statements(read("0017_provider_registry.sql"));
  const db17 = new DatabaseSync(":memory:");
  for (const f of files.filter((f) => f <= "0017_provider_registry.sql")) db17.exec(read(f));
  const pk17 = primaryKeys(db17);
  const pk = { ...before0017, ...pk17 };
  const endpointSeeds = s0017.filter((s) => /INSERT OR IGNORE INTO provider_endpoints\b/.test(s) && /FROM chains/.test(s));
  check("self-test: 0017's three endpoint seeds (FROM chains WHERE family = 'evm') are caught", endpointSeeds.length === 3 && endpointSeeds.every((s) => seedProblems(s, pk).length === 1),
    endpointSeeds.map((s) => seedProblems(s, pk)));
  const capSeed = s0017.find((s) => /INTO provider_endpoint_capabilities/.test(s));
  check("self-test: 0017's capability seed (FROM provider_endpoints JOIN VALUES) is caught on provider_endpoints, not on the VALUES list",
    capSeed && seedProblems(capSeed, pk).length === 1 && /provider_endpoints/.test(seedProblems(capSeed, pk)[0]));
  const fixed = "INSERT OR IGNORE INTO provider_endpoints (id, provider_id, chain_id, priority, created_at, updated_at)\n  SELECT 'alchemy:' || id, 'alchemy', id, 10, 0, 0 FROM chains WHERE id IN ('ethereum', 'base', 'arbitrum')";
  check("self-test: the same seed naming its chain ids literally passes", seedProblems(fixed, pk).length === 0, seedProblems(fixed, pk));
  check("self-test: a qualified single key (c.id = 'base') passes", seedProblems("INSERT INTO provider_endpoints (id) SELECT 'x:' || c.id FROM chains c WHERE c.id = 'base'", pk).length === 0);
  check("self-test: a key list that contains a column, not only literals, is caught",
    seedProblems("INSERT INTO provider_endpoints (id) SELECT 'x:' || id FROM chains WHERE id IN ('base', family)", pk).length === 1);
  check("self-test: a plain VALUES insert is not a seed-from-table", seedProblems("INSERT INTO chains (id) VALUES ('x')", pk).length === 0);
  check("self-test: SELECT from a VALUES list only passes", seedProblems("INSERT INTO chains (id, family) SELECT column1, column2 FROM (VALUES ('a', 'evm'))", pk).length === 0);
  check("self-test: SELECT from a CTE built from VALUES passes", seedProblems("INSERT INTO chains (id) WITH v AS (VALUES ('a')) SELECT column1 FROM v", pk).length === 0);
  check("self-test: an exemption naming an issue passes",
    seedProblems("-- seed-keys: exempt #595 backfill over every existing row is intended\nINSERT INTO provider_endpoints (id) SELECT 'x:' || id FROM chains", pk).length === 0);
  check("self-test: an exemption without an issue number fails",
    JSON.stringify(seedProblems("-- seed-keys: exempt because\nINSERT INTO provider_endpoints (id) SELECT 'x:' || id FROM chains", pk)) === '["exemption without an issue number"]');
  check("self-test: a ; inside a string does not split a statement", statements("INSERT INTO t VALUES ('a;b');\nSELECT 1;").length === 2);
  check("self-test: a composite primary key needs every key column named",
    seedProblems("INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) SELECT endpoint_id, capability, 'x' FROM provider_endpoint_capabilities WHERE endpoint_id IN ('a:b')", pk).length === 1
    && seedProblems("INSERT INTO provider_endpoint_capabilities (endpoint_id, capability, state) SELECT endpoint_id, capability, 'x' FROM provider_endpoint_capabilities WHERE endpoint_id IN ('a:b') AND capability = 'latest_block'", pk).length === 0);
  const sim = scan([...files, "0099_fixture_seed.sql"], (f) => (f === "0099_fixture_seed.sql"
    ? "INSERT OR IGNORE INTO provider_endpoints (id, provider_id, chain_id, priority, created_at, updated_at) SELECT 'alchemy:' || id, 'alchemy', id, 10, 0, 0 FROM chains WHERE family = 'evm';" : read(f)));
  check("self-test: a new migration repeating 0017's pattern is caught by the scan, and only it", JSON.stringify(Object.keys(sim)) === '["0099_fixture_seed.sql"]', sim);
}

// ── the rule on main ──
{
  check(`every migration file is numbered (${files.length} files)`, files.every((f) => /^\d{4}_/.test(f)));
  const found = scan(files, read);
  check(`no migration above ${String(BASELINE).padStart(4, "0")} seeds from a table without literal keys`, Object.keys(found).length === 0, found);
  const ledger = fs.readFileSync(path.join(root, "test/migration-ledger.mjs"), "utf8");
  check("0017 stays listed as not safe to execute twice (option A)", /"0017_provider_registry\.sql":\s*\{\s*issue: "#595"/.test(ledger));
  check(`files up to the baseline are not enforced: 0017 is grandfathered (rule starts after ${BASELINE})`, files.includes("0017_provider_registry.sql") && !("0017_provider_registry.sql" in found));
}

console.log(`\n${pass}/${pass + fail} migration-seed-keys checks passed`);
console.log("suite-result " + JSON.stringify({ suite: "migration-seed-keys", passed: pass, failed: fail, total: pass + fail }));
process.exit(fail ? 1 : 0);
