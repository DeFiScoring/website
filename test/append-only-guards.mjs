/* Stored evidence, model and snapshot rows cannot be replaced (#179, #187, #251).
 *
 * SQLite deletes a conflicting row for INSERT OR REPLACE without firing the
 * delete trigger, so "refuses UPDATE and DELETE" did not mean append-only.
 * migrations/0067 closes that. For every guarded table and every unique key:
 * without the guard the stored row is lost (control); with it the row stays,
 * and a row with new keys is still accepted. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { D1 } from "./d1.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
const check = (name, ok, got) => { results.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(got)}`}`); };

const ABORTS = ["model_families", "model_versions", "model_transitions", "model_gate_artifacts", "class_gate_events",
  "observations", "observation_attempts", "observation_dead_letters", "model_evaluations", "evaluation_inputs", "dimension_values",
  "risk_snapshot_items", "risk_snapshot_pointer_events", "rank_snapshots", "inclusion_decisions",
  "model_change_reviews", "model_shadow_runs", "model_canary_plans", "model_guardrail_events", "model_promotions", "model_rollbacks",
  "risk_overrides", "risk_override_audit", "risk_override_events", "coverage_metrics", "model_version_reviews", "model_governance_cutover"];
const KEEPS = ["risk_snapshots", "features", "feature_inputs", "evidence_objects", "model_monitoring_indicators"];
// Not reachable by an insert: model_versions_registers_draft (0019) refuses state 'active'.
const SKIPPED_INDEXES = new Set(["model_versions_one_active"]);

const db = new D1(path.join(root, "migrations")).db;
const sql0067 = readFileSync(path.join(root, "migrations/0067_append_only_replace_guards.sql"), "utf8");
const guarded = [...new Set([...sql0067.matchAll(/BEFORE INSERT ON (\w+)/g)].map((m) => m[1]))].sort();
check("this suite covers every table 0067 guards", JSON.stringify(guarded) === JSON.stringify([...ABORTS, ...KEEPS].sort()), guarded);
check("0067 only adds triggers", !/\b(ALTER|DROP|CREATE TABLE|DELETE FROM|UPDATE \w+ SET|INSERT INTO)\b/.test(sql0067.replace(/^--.*$/gm, "")));

// Rows below are placeholders, so value rules are off; keys and triggers are what is tested.
db.exec("PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON");
const isInt = (c) => /INT/i.test(c.type);
const valueOf = (c, n) => (isInt(c) ? n : `v${n}`);
for (const table of guarded) {
  const cols = db.prepare(`PRAGMA table_xinfo(${table})`).all().filter((c) => c.hidden === 0);
  const names = cols.map((c) => c.name);
  const keys = [["primary key", cols.filter((c) => c.pk).map((c) => c.name)]];
  for (const ix of db.prepare(`PRAGMA index_list(${table})`).all()) {
    if (!ix.unique || ix.origin === "pk" || SKIPPED_INDEXES.has(ix.name)) continue;
    keys.push([ix.partial ? ix.name : "unique key", db.prepare(`PRAGMA index_info(${ix.name})`).all().map((c) => c.name)]);
  }
  if (!keys[0][1].length) keys.shift(); // risk_override_audit is keyed by a unique column only
  const triggers = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND sql LIKE '%BEFORE INSERT ON%'").all(table);
  const mine = triggers.filter((t) => sql0067.includes(`${t.name} `));
  // Other insert rules would refuse a placeholder row and hide whether the guard works.
  for (const t of triggers) db.exec(`DROP TRIGGER ${t.name}`);
  const row = (n) => Object.fromEntries(cols.map((c) => [c.name, c.name === "superseded_at" ? null : valueOf(c, n)]));
  const put = (verb, r) => db.prepare(`${verb} INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...names.map((c) => r[c]));
  const stored = (r) => {
    const pk = keys[0][1];
    const got = db.prepare(`SELECT ${names.join(",")} FROM ${table} WHERE ${pk.map((c) => `${c} = ?`).join(" AND ")}`).get(...pk.map((c) => r[c]));
    return !!got && names.every((c) => got[c] === r[c]);
  };
  let n = 100;
  for (const [label, key] of keys) {
    const clash = (r, m) => ({ ...row(m), ...Object.fromEntries(key.map((c) => [c, r[c]])) });
    const lost = row(n++);
    put("INSERT", lost); put("INSERT OR REPLACE", clash(lost, n++));
    const control = !stored(lost);
    for (const t of mine) db.exec(t.sql);
    const kept = row(n++);
    put("INSERT", kept); // also shows that a row with new keys is accepted
    let refusal = null;
    try { put("INSERT OR REPLACE", clash(kept, n++)); } catch (e) { refusal = e.message; }
    const quiet = KEEPS.includes(table) && label === "primary key";
    check(`${table}: OR REPLACE on the ${label} (${key.join(", ")}) leaves the stored row; without the guard it is lost`,
      control && stored(kept) && (quiet ? refusal === null : refusal?.startsWith(`UNIQUE constraint failed: ${table}`) && /append-only/.test(refusal)), { control, stored: stored(kept), refusal });
    if (quiet) {
      const again = put("INSERT OR IGNORE", clash(kept, n++));
      check(`${table}: a repeated write still succeeds, changes nothing and reports 0 changes`, stored(kept) && Number(again.changes) === 0, again);
    }
    for (const t of mine) db.exec(`DROP TRIGGER ${t.name}`);
  }
}

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
if (passed !== results.length) process.exit(1);
