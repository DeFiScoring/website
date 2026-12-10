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
  return { migrationFiles: f.migrationFiles, tables: f.tables, routes: f.routes, suites: f.suites, exists: (p) => docs.has(p) };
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
  landed.ok && landed.stale.join() === "0003_registry.sql: planned → main (record its sha256),registry_assets: planned → implemented", landed);
{
  const f = factsFor({ suites: ["flow", "jobs"], docs: [...baseFacts.docs, "test/jobs.mjs"] });
  const r = checkIndex(base, f);
  check("fixture: a requested runner line that reached test/run.mjs is stale (needs promoting), not a failure",
    r.ok && r.stale.join() === "jobs: requested → main (in test/run.mjs)", r);
  const promoted = structuredClone(base);
  promoted.registrations[0].status = "main";
  check("fixture: once promoted to main it is clean", checkIndex(promoted, f).ok && checkIndex(promoted, f).stale.length === 0);
}
// ---- routes: one owner per method and path ----
{
  const two = structuredClone(base);
  two.routes.push({ route: "/api/v1/assets", method: "POST", owner_issue: 158, status: "planned" });
  two.routes[0].method = "GET";
  check("routes: the same path with two methods is two routes, not a duplicate", checkIndex(two, factsFor()).ok, checkIndex(two, factsFor()).problems);
  two.routes.push({ route: "/api/v1/assets", method: "GET", owner_issue: 166, status: "planned" });
  check("routes: the same method and path claimed twice → route-duplicate-owner", codes(checkIndex(two, factsFor())).includes("route-duplicate-owner"));
  const r = checkIndex(base, factsFor({ routes: ["/api/v1/assets", "/api/v1/ratings/{id}"] }));
  check("routes: a planned route that appears in worker/ is stale (needs promoting), not a failure",
    r.ok && r.stale.some((x) => /ratings\/\{id\}: planned → implemented/.test(x)), r);
}

// ---- carriers (#200, S03-027/028): recorded PR must be open and carry the file ----
{
  const withCarriers = (carriers, prState) => ({ ...factsFor(), carriers, prState });
  let r = checkIndex(base, withCarriers({ "0003_registry.sql": { open: [266, 349], merged: [] } }, { 266: "open", 349: "open" }));
  check("carriers: the recorded PR is open and carries the planned file → clean", r.ok, r.problems);
  r = checkIndex(base, withCarriers({ "0003_registry.sql": { open: [349], merged: [] } }, { 266: "closed", 349: "open" }));
  check("carriers: the recorded PR no longer carries the file → migration-carrier-stale, naming the open carrier",
    codes(r).includes("migration-carrier-stale") && /#349/.test(r.problems[0].detail), r.problems);
  r = checkIndex(base, withCarriers({ "0003_registry.sql": { open: [349], merged: [] } }, { 266: "merged", 349: "open" }));
  check("carriers: a PR merged into an intermediate branch while the file is not on main → migration-carrier-merged-not-main",
    codes(r).includes("migration-carrier-merged-not-main") && /not into main/.test(r.problems[0].detail), r.problems);
  r = checkIndex(base, withCarriers({}, { 266: "closed" }));
  check("carriers: no open PR carries a planned file → stale, and says so", /no open PR carries it/.test(r.problems[0]?.detail ?? ""), r.problems);
  check("carriers: without PR facts the check is skipped (CI needs no GitHub access)", checkIndex(base, factsFor()).ok);
}

// ---- S03-030: the committed index carries no secret or private infrastructure identifier ----
{
  const raw = fs.readFileSync(path.join(root, "docs/contract-index.json"), "utf8");
  const leaks = [
    ["32-hex account or zone id", /\b[0-9a-f]{32}\b/],
    ["workers.dev / pages.dev hostname", /[a-z0-9-]+\.(workers|pages)\.dev/i],
    ["e-mail address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
    ["bearer or API token", /\b(Bearer\s+[A-Za-z0-9._-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|sk_(live|test)_[A-Za-z0-9]{10,})/],
    ["D1 / KV binding id (uuid)", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/],
  ].filter(([, re]) => re.test(raw.replace(/"sha256": "[0-9a-f]{64}"/g, "")));
  check("repo: docs/contract-index.json names no account id, private hostname, e-mail, token or binding id", leaks.length === 0, leaks.map(([n]) => n));
}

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

// ---- historical migrations are immutable (#82) ----
const withSums = structuredClone(base);
withSums.migrations[0].sha256 = "a".repeat(64);
withSums.migrations[1].sha256 = "b".repeat(64);
const sumFacts = (over) => ({ ...factsFor(), checksums: { "0001_init.sql": "a".repeat(64), "0002_jobs.sql": "b".repeat(64), ...over } });
check("checksum: recorded and unchanged → clean", checkIndex(withSums, sumFacts()).ok);
const edited = checkIndex(withSums, sumFacts({ "0002_jobs.sql": "c".repeat(64) }));
check("checksum (#82): an edited historical migration fails, naming the file", !edited.ok && edited.problems.some((p) => p.code === "migration-modified" && p.detail.startsWith("0002_jobs.sql")), edited.problems);
const unrecorded = checkIndex(base, sumFacts());
check("checksum: a main migration with no recorded sha256 is stale, not failed", unrecorded.ok && unrecorded.stale.some((x) => /0001_init\.sql: record its sha256/.test(x)), unrecorded);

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
check("repo: the final #200 allocation is recorded (0030 step_up, 0032 evidence_objects, 0034 risk_overrides, 0035 endpoint_enrollment, 0036 correction_requests)",
  ["0030_step_up.sql", "0032_evidence_objects.sql", "0034_risk_overrides.sql", "0035_endpoint_enrollment.sql", "0036_correction_requests.sql"].every((f) => index.migrations.some((m) => m.file === f)));
check("repo: every migration on main has a recorded sha256 that matches its bytes (#82)",
  index.migrations.filter((m) => m.status === "main").every((m) => m.sha256 && m.sha256 === facts.checksums[m.file]));
{
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "contract-index-sum-"));
  try {
    fs.cpSync(path.join(root, "migrations"), path.join(tmp2, "migrations"), { recursive: true });
    fs.mkdirSync(path.join(tmp2, "worker"));
    fs.appendFileSync(path.join(tmp2, "migrations/0016_job_state.sql"), "\n-- harmless-looking edit\n");
    const r = checkIndex(index, { ...(await readFacts(tmp2)), exists: facts.exists });
    check("repo (#82): a one-line edit to a shipped migration (0016) is caught", !r.ok && r.problems.some((p) => p.code === "migration-modified" && /0016_job_state/.test(p.detail)), r.problems);
  } finally { fs.rmSync(tmp2, { recursive: true, force: true }); }
}
check("repo: shared integration files each have one integrator", index.shared_files.every((s) => s.integrator) && new Set(index.shared_files.map((s) => s.path)).size === index.shared_files.length);
check("repo: no /api/v1 route is exposed that the index omits", !codes(repo).includes("route-unlisted"), facts.routes);

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} contract-index checks passed`);
process.exitCode = passed === results.length ? 0 : 1;
