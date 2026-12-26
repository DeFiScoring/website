/* Model decisions name a role, never a person (#185).
 *
 * migrations/0078 and 0082 make the database apply the library's rule. For every role
 * column of the model decision tables: without the guard a personal value is
 * stored (control); with it the write is refused, and a role is accepted. The
 * database and assertRole() must agree on every sample. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { D1 } from "./d1.mjs";
import { ROLE_PATTERN } from "../worker/lib/model-registry.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
const check = (name, ok, got) => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(got)}`}`); };

const SAMPLES = ["model_owner", "migration", "a", "r2_reviewer", "x".repeat(48),
  "x".repeat(49), "", " ", "Model_owner", "2nd_reviewer", "_owner", "model owner", "model-owner", "person@example.com", "Test Person", "réviewer", "owner\n", "owner;"];
const TABLE = /^(model_|class_gate_|risk_override)/;

const db = new D1(path.join(root, "migrations")).db;
for (const file of ["0078_role_name_guards.sql", "0082_validation_role_guard.sql"]) {
  const sql = readFileSync(path.join(root, "migrations", file), "utf8");
  check(`${file.slice(0, 4)} only adds triggers`, !/\b(ALTER|DROP|CREATE TABLE|DELETE FROM|UPDATE \w+ SET|INSERT INTO)\b/.test(sql.replace(/^--.*$/gm, "")));
}

// Placeholder rows: value rules and other triggers are off, so only the role guard is tested.
db.exec("PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON");
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name).filter((t) => TABLE.test(t));
let columns = 0;
for (const table of tables) {
  const cols = db.prepare(`PRAGMA table_xinfo(${table})`).all().filter((c) => c.hidden === 0);
  const roles = cols.map((c) => c.name).filter((c) => /_role$/.test(c));
  if (!roles.length || table === "model_version_reviews") continue; // has its own CHECK since 0045
  const guard = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(`${table}_role_name`)?.sql;
  check(`${table}: guarded`, !!guard);
  if (!guard) continue;
  for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?").all(table)) db.exec(`DROP TRIGGER ${t.name}`);
  let n = 100;
  const put = (role, value) => {
    n++;
    const row = cols.map((c) => (c.name === role ? value : roles.includes(c.name) ? "model_owner" : /INT/i.test(c.type) ? n : `v${n}`));
    try { db.prepare(`INSERT INTO ${table} (${cols.map((c) => c.name).join(",")}) VALUES (${cols.map(() => "?").join(",")})`).run(...row); return null; } catch (e) { return e.message; }
  };
  for (const role of roles) {
    columns++;
    const open = SAMPLES.map((s) => put(role, s));
    db.exec(guard);
    const got = SAMPLES.map((s) => put(role, s));
    const wrong = SAMPLES.filter((s, i) => (got[i] === null) !== ROLE_PATTERN.test(s) || (got[i] !== null && !got[i].includes("must be a role name")));
    check(`${table}.${role}: the database and the library accept the same names; without the guard all are stored`, open.every((e) => e === null) && !wrong.length, { wrong, open: open.filter(Boolean) });
    if (!cols.find((c) => c.name === role).notnull) check(`${table}.${role}: may still be empty`, put(role, null) === null);
    db.exec(`DROP TRIGGER ${table}_role_name`);
  }
}
check("every role column of the model decision tables was tested", columns === 16, columns);

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);
