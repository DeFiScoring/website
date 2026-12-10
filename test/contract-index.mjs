// Contract index (#200): the checker catches each failing fixture #200
// names, a table rebuild keeps its owner, and docs/contract-index.json
// agrees with this tree. Standalone (not in test/run.mjs while #200 holds
// that file's integration).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkIndex, readFacts, tablesByMigration } from "../scripts/contract-index.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fx = (f) => JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/contract-index", f), "utf8"));
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}

// ---- fixtures ----
const base = fx("base.json");
const { facts: baseFacts, cases } = fx("cases.json");
const factsFor = (over = {}) => {
  const f = { ...baseFacts, ...over };
  const docs = new Set(f.docs);
  return { migrationFiles: f.migrationFiles, tables: f.tables, routes: f.routes, exists: (p) => docs.has(p) };
};
const codes = (r) => r.problems.map((p) => p.code);

const ok = checkIndex(base, factsFor());
check("fixture: the base index is clean, with its open overlap reported, not failed", ok.ok && ok.open_overlaps.join() === "source registry", ok);

for (const c of cases) {
  const idx = structuredClone(base);
  for (const [k, v] of Object.entries(c.push ?? {})) idx[k].push(v);
  const r = checkIndex(idx, factsFor(c.facts));
  check(`fixture${c.issue200 ? " (#200)" : ""}: ${c.name} → ${c.expect}`, !r.ok && codes(r).includes(c.expect), r.problems);
}
const landed = checkIndex(base, factsFor({ migrationFiles: ["0001_init.sql", "0002_jobs.sql", "0003_registry.sql"],
  tables: { "0001_init.sql": ["users"], "0002_jobs.sql": ["jobs"], "0003_registry.sql": ["registry_assets"] } }));
check("fixture: a planned migration landing as allocated is stale (needs promoting), not a failure",
  landed.ok && landed.stale.join() === "0003_registry.sql: planned → main,registry_assets: planned → implemented", landed);
check("fixtures: every failing fixture #200 names is present", cases.filter((c) => c.issue200).length >= 5);

// ---- facts: a table rebuilt through a temporary copy keeps its first owner ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "contract-index-"));
try {
  fs.mkdirSync(path.join(tmp, "migrations"));
  fs.writeFileSync(path.join(tmp, "migrations/0001_init.sql"), "CREATE TABLE sessions (id TEXT PRIMARY KEY);\nCREATE TABLE gone (id INTEGER);");
  fs.writeFileSync(path.join(tmp, "migrations/0002_rebuild.sql"),
    "CREATE TABLE m0002_sessions (id TEXT PRIMARY KEY, user_id INTEGER);\nINSERT INTO m0002_sessions (id) SELECT id FROM sessions;\nDROP TABLE sessions;\nALTER TABLE m0002_sessions RENAME TO sessions;\nDROP TABLE gone;\nCREATE TABLE identities (id INTEGER);");
  const t = await tablesByMigration(tmp);
  check("facts: a rebuild (temp table, drop, rename) leaves the table with its first migration; drops and temp names vanish",
    t["0001_init.sql"].join() === "sessions" && t["0002_rebuild.sql"].join() === "identities", t);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// ---- the repository ----
const index = JSON.parse(fs.readFileSync(path.join(root, "docs/contract-index.json"), "utf8"));
const facts = await readFacts(root);
const repo = checkIndex(index, facts);
check("repo: docs/contract-index.json agrees with migrations/, worker/ and the contract docs", repo.ok, repo.problems);
check("repo: every migration on disk is listed as main", facts.migrationFiles.every((f) => index.migrations.some((m) => m.file === f && m.status === "main")));
check("repo: 0023 (already on main ahead of 0018–0022) is preserved, not renumbered",
  index.migrations.some((m) => m.slot === "0023" && m.status === "main" && m.file === "0023_rank_snapshots.sql"));
const planned = index.migrations.filter((m) => m.status === "planned");
check("repo: each planned slot names its PR and owning issue", planned.every((m) => Number.isInteger(m.pr) && Number.isInteger(m.owner_issue)), planned.filter((m) => !m.pr));
check("repo: the #200 duplicate rulings are recorded (0030 step_up, 0032 endpoint_enrollment; overrides → 0034, evidence → 0035)",
  ["0030_step_up.sql", "0032_endpoint_enrollment.sql", "0034_risk_overrides.sql", "0035_evidence_objects.sql"].every((f) => index.migrations.some((m) => m.file === f)));
check("repo: shared integration files each have one integrator", index.shared_files.every((s) => s.integrator) && new Set(index.shared_files.map((s) => s.path)).size === index.shared_files.length);
check("repo: no /api/v1 route is exposed that the index omits", !codes(repo).includes("route-unlisted"), facts.routes);

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} contract-index checks passed`);
process.exitCode = passed === results.length ? 0 : 1;
