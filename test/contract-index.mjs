// Contract index (#200, #560): the checker catches each failing fixture
// #200 names, a table rebuild keeps its owner, route facts come from the
// /api/v1 registry and what the dispatcher answers, migrations are compared
// with a base commit, and docs/contract-index.json agrees with this tree.
//
//   node test/contract-index.mjs
//   CONTRACT_INDEX_BASE=<ref> node test/contract-index.mjs
//
// The base comparison of this repository needs a base commit in the clone.
// With CONTRACT_INDEX_BASE set, a ref that does not resolve fails. Without
// it (or with it empty, which is what a workflow expression gives on a
// push), the commit this branch shares with origin/main is used when the
// clone has one; a clone with neither prints a NOTE and says so in the
// summary line. tests.yml fetches a pull request's base commit and passes
// it to `npm test`, and a check below fails if that wiring goes; pages.yml
// and deploy.yml pass none. The comparison itself is always exercised, on a
// temporary repository and on every migration file here.
//
// A table, route or runner line that landed while its entry still says
// planned or requested is printed as a NOTE and counted in the summary
// line; it does not fail (rules.promotion). Only migrations fail.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { baseFacts, checkAgainstBase, checkSlots, checkIndex, migrationFiles, readFacts, routeFacts, sha256, tablesByMigration } from "../scripts/contract-index.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fx = (f) => JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/contract-index", f), "utf8"));
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
// A throw inside a section is that section's failure; the rest and the
// summary still run.
async function section(name, fn) {
  try { await fn(); } catch (e) { check(`${name}: ran to the end`, false, String(e?.stack ?? e).split("\n").slice(0, 3)); }
}
const temp = (tag) => fs.mkdtempSync(path.join(os.tmpdir(), `contract-index-${tag}-`));
const codes = (r) => r.problems.map((p) => p.code);

// ---- fixtures ----
const base = fx("base.json");
const { facts: baseFixtureFacts, cases } = fx("cases.json");
const factsFor = (over = {}) => {
  const f = { ...baseFixtureFacts, ...over };
  const docs = new Set(f.docs);
  return { migrationFiles: f.migrationFiles, tables: f.tables, routes: f.routes, wired: f.wired, entry: f.entry, suites: f.suites, exists: (p) => docs.has(p) };
};

await section("fixtures", () => {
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
  check("fixture (#560): a planned migration that landed fails as migration-not-promoted, naming the file; its table is stale, not a second failure",
    !landed.ok && codes(landed).join() === "migration-not-promoted" && landed.problems[0].detail.startsWith("0003_registry.sql")
      && landed.stale.join() === "registry_assets: planned → implemented", landed);
  const promotedMigration = structuredClone(base);
  Object.assign(promotedMigration.migrations[2], { status: "main" });
  promotedMigration.tables[2].status = "implemented";
  const afterPromotion = checkIndex(promotedMigration, factsFor({ migrationFiles: ["0001_init.sql", "0002_jobs.sql", "0003_registry.sql"],
    tables: { "0001_init.sql": ["users"], "0002_jobs.sql": ["jobs"], "0003_registry.sql": ["registry_assets"] } }));
  check("fixture: once the entry is main and its table implemented it is clean", afterPromotion.ok && afterPromotion.stale.length === 0, afterPromotion);
  {
    const f = factsFor({ suites: ["flow", "jobs"], docs: [...baseFixtureFacts.docs, "test/jobs.mjs"] });
    const r = checkIndex(base, f);
    check("fixture: a requested runner line that reached test/run.mjs is stale (needs promoting), not a failure",
      r.ok && r.stale.join() === "jobs: requested → main (in test/run.mjs)", r);
    const promoted = structuredClone(base);
    promoted.registrations[0].status = "main";
    check("fixture: once promoted to main it is clean", checkIndex(promoted, f).ok && checkIndex(promoted, f).stale.length === 0);
  }
});

// ---- routes: one owner per method and path; status follows the registry, the dispatcher and the entry ----
await section("routes", () => {
  const two = structuredClone(base);
  two.routes.push({ route: "/api/v1/assets", method: "POST", owner_issue: 158, status: "planned" });
  check("routes: the same path with two methods is two routes, not a duplicate", checkIndex(two, factsFor()).ok, checkIndex(two, factsFor()).problems);
  two.routes.push({ route: "/api/v1/assets", method: "GET", owner_issue: 166, status: "planned" });
  check("routes: the same method and path claimed twice → route-duplicate-owner", codes(checkIndex(two, factsFor())).includes("route-duplicate-owner"));

  const assets = baseFixtureFacts.routes[0];
  const rating = { method: "GET", path: "/api/v1/ratings/{id}", handler: "handleV1Ratings", dispatched: "handleV1Ratings" };
  let r = checkIndex(base, factsFor({ routes: [assets, rating] }));
  check("routes: a planned route that is declared, answered and served is stale (needs promoting), not a failure",
    r.ok && r.stale.join() === "GET /api/v1/ratings/{id}: planned → implemented" && r.unserved_routes.length === 0, r);
  r = checkIndex(base, factsFor({ routes: [assets, { ...rating, dispatched: null, answer: "its own typed 404" }] }));
  check("routes: a planned route the registry declares but the dispatcher does not answer is neither stale nor a failure", r.ok && r.stale.length === 0, r);
  const planned = structuredClone(base);
  planned.routes[0].status = "planned";
  r = checkIndex(planned, factsFor({ routes: [assets, rating], wired: false, entry: "the entry does not call the dispatcher" }));
  check("routes: declared and answered behind an entry that does not call the dispatcher → planned stays planned, reported as not served with the reason",
    r.ok && r.stale.length === 0 && r.unserved_routes.join() === "GET /api/v1/assets,GET /api/v1/ratings/{id}" && r.entry === "the entry does not call the dispatcher", r);
  r = checkIndex(base, factsFor({ wired: false, entry: "the entry does not call the dispatcher" }));
  check("routes: marked implemented behind such an entry → route-not-served, with the reason in the detail",
    codes(r).join() === "route-not-served" && /the entry does not call the dispatcher/.test(r.problems[0].detail), r.problems);
});

// ---- route facts are read from the registry module and the dispatcher's answers, not from string literals (#560) ----
// A small Worker tree: the registry declares four routes, the dispatcher
// answers two of them, and other files hold the kinds of string the old
// scanner reported as endpoints.
function workerTree({ wired }) {
  const dir = temp("routes");
  const put = (rel, src) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), src); };
  put("package.json", JSON.stringify({ type: "module" }));
  put("worker/handlers/v1/index.js", `
const json = (status, code) => new Response(JSON.stringify({ data: { error: { code } } }), { status, headers: { "content-type": "application/json" } });
export const V1_ROUTES = Object.freeze([
  { method: "GET", path: "/api/v1/things", handler: "things" },
  { method: "GET", path: "/api/v1/things/{id}", handler: "things" },
  { method: "POST", path: "/api/v1/things", handler: "things" },
  { method: "GET", path: "/api/v1/ghost", handler: "ghost" },
]);
export async function handleV1(request, env, opts = {}) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/v1/')) return null;
  if (/^\\/api\\/v1\\/things(\\/[^/]+)?$/.test(url.pathname)) {
    if (opts.onRoute) opts.onRoute("things");
    return request.method === "GET" ? json(503, "registry_unavailable") : json(405, "method_not_allowed");
  }
  return json(404, "not_found");
}
`);
  put("worker/lib/links.js", `
//   GET /api/v1/documented/{id}
export const LINKS = { entity: '/api/v1/entities/', asset: "/api/v1/assets/" };
export const isV1 = (p) => p.startsWith('/api/v1/');
`);
  put("worker/index.js", wired
    ? `import { handleV1 } from "./handlers/v1/index.js";
export default { async fetch(request, env) { return (await handleV1(request, env, {})) ?? new Response("Not found", { status: 404 }); } };
`
    : `const PREFIX = '/api/v1/';
export default { async fetch(request) { return new Response(new URL(request.url).pathname.startsWith(PREFIX) ? "Not found" : "ok", { status: 404 }); } };
`);
  return dir;
}
const treeIndex = (status) => ({
  routes: [
    { route: "/api/v1/things", method: "GET", owner_issue: 1, status },
    { route: "/api/v1/ghost", method: "GET", owner_issue: 1, status },
    { route: "/api/v1/things", method: "POST", owner_issue: 1, status: "planned" },
  ],
});
const treeFacts = (rf) => ({ migrationFiles: [], tables: {}, suites: null, exists: () => true, ...rf });

await section("route facts", async () => {
  const wiredDir = workerTree({ wired: true }), bareDir = workerTree({ wired: false });
  try {
    const rf = await routeFacts(wiredDir);
    const got = rf.routes.map((x) => `${x.method} ${x.path} → ${x.dispatched}`);
    check("route facts: exactly the registry's method and path pairs, each with the handler the dispatcher reported",
      got.join("; ") === "GET /api/v1/things → things; GET /api/v1/things/{id} → things; POST /api/v1/things → null; GET /api/v1/ghost → null", got);
    check("route facts: string prefixes ('/api/v1/', '/api/v1/entities/', \"/api/v1/assets/\") and a route named only in a comment are not facts",
      !rf.routes.some((x) => ["/api/v1", "/api/v1/entities", "/api/v1/assets", "/api/v1/documented/{id}"].includes(x.path)), rf.routes);
    check("route facts: a declared method the handler refuses (405) and a declared path with the typed 404 are both not dispatched, with the answer kept",
      /^405 from things/.test(rf.routes[2].answer) && rf.routes[3].answer === "its own typed 404", rf.routes);
    check("route facts: an entry that hands /api/v1 to the dispatcher is seen as wired", rf.wired === true, rf.entry);

    let r = checkIndex(treeIndex("implemented"), treeFacts(rf));
    const detail = (code) => r.problems.filter((p) => p.code === code).map((p) => p.detail);
    check("tree: a V1_ROUTES path missing from the index → route-unlisted, and only that path",
      detail("route-unlisted").length === 1 && detail("route-unlisted")[0].startsWith("GET /api/v1/things/{id} "), r.problems);
    check("tree: an implemented index route the dispatcher answers with its typed 404 → route-not-dispatched, naming the answer",
      detail("route-not-dispatched").length === 1 && /^GET \/api\/v1\/ghost .*its own typed 404/.test(detail("route-not-dispatched")[0]), r.problems);
    check("tree: no prefix literal is reported", !r.problems.some((p) => /\/api\/v1( |$)|entities|documented/.test(p.detail)), r.problems);

    const bare = await routeFacts(bareDir);
    check("route facts: an entry that answers /api/v1 itself is seen as not wired, with what it answered",
      bare.wired === false && /worker\/index\.js answers an unowned \/api\/v1 path with 404 text\/plain/.test(bare.entry), bare.entry);
    r = checkIndex(treeIndex("implemented"), treeFacts(bare));
    check("tree: the same implemented route behind that entry → route-not-served",
      r.problems.some((p) => p.code === "route-not-served" && p.detail.startsWith("GET /api/v1/things ")), r.problems);
    r = checkIndex(treeIndex("planned"), treeFacts(bare));
    check("tree: with every entry planned the unwired tree has no route failure but the unlisted path, and lists the answered routes as not served",
      codes(r).join() === "route-unlisted" && r.unserved_routes.join() === "GET /api/v1/things,GET /api/v1/things/{id}", r);

    const none = temp("noroutes");
    try {
      const empty = await routeFacts(none);
      r = checkIndex(treeIndex("implemented"), treeFacts(empty));
      check("route facts: a tree with no registry has no routes, so every implemented index route is route-missing (not a pass)",
        empty.routes.length === 0 && codes(r).filter((c) => c === "route-missing").length === 2, r.problems);
    } finally { fs.rmSync(none, { recursive: true, force: true }); }
  } finally {
    fs.rmSync(wiredDir, { recursive: true, force: true });
    fs.rmSync(bareDir, { recursive: true, force: true });
  }
});

// ---- carriers (#200, S03-027/028): recorded PR must be open and carry the file ----
await section("carriers", () => {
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
});

// ---- S03-030: the committed index carries no secret or private infrastructure identifier ----
await section("leaks", () => {
  const raw = fs.readFileSync(path.join(root, "docs/contract-index.json"), "utf8");
  const leaks = [
    ["32-hex account or zone id", /\b[0-9a-f]{32}\b/],
    ["workers.dev / pages.dev hostname", /[a-z0-9-]+\.(workers|pages)\.dev/i],
    ["e-mail address", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
    ["bearer or API token", /\b(Bearer\s+[A-Za-z0-9._-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|sk_(live|test)_[A-Za-z0-9]{10,})/],
    ["D1 / KV binding id (uuid)", /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/],
  ].filter(([, re]) => re.test(raw.replace(/"(previous_)?sha256": "[0-9a-f]{64}"/g, "")));
  check("repo: docs/contract-index.json names no account id, private hostname, e-mail, token or binding id", leaks.length === 0, leaks.map(([n]) => n));
  check("fixtures: every failing fixture #200 names is present", cases.filter((c) => c.issue200).length >= 5);
});

// ---- facts: a table rebuilt through a temporary copy keeps its first owner ----
await section("table facts", async () => {
  const tmp = temp("tables");
  try {
    fs.mkdirSync(path.join(tmp, "migrations"));
    fs.writeFileSync(path.join(tmp, "migrations/0001_init.sql"), "CREATE TABLE sessions (id TEXT PRIMARY KEY);\nCREATE TABLE gone (id INTEGER);");
    fs.writeFileSync(path.join(tmp, "migrations/0002_rebuild.sql"),
      "CREATE TABLE m0002_sessions (id TEXT PRIMARY KEY, user_id INTEGER);\nINSERT INTO m0002_sessions (id) SELECT id FROM sessions;\nDROP TABLE sessions;\nALTER TABLE m0002_sessions RENAME TO sessions;\nDROP TABLE gone;\nCREATE TABLE identities (id INTEGER);");
    const t = await tablesByMigration(tmp);
    check("facts: a rebuild (temp table, drop, rename) leaves the table with its first migration; drops and temp names vanish",
      t["0001_init.sql"].join() === "sessions" && t["0002_rebuild.sql"].join() === "identities", t);
    // #560: a file whose prerequisite was removed is named, not a crash.
    fs.writeFileSync(path.join(tmp, "migrations/0003_needs_gone.sql"), "ALTER TABLE gone ADD COLUMN x TEXT;");
    fs.writeFileSync(path.join(tmp, "migrations/0004_later.sql"), "CREATE TABLE later (id TEXT);");
    const errs = [];
    const t2 = await tablesByMigration(tmp, undefined, (e) => errs.push(e));
    check("facts (#560): a file that fails after its predecessors is reported with its error; it and later files get no tables",
      errs.length === 1 && errs[0].file === "0003_needs_gone.sql" && /no such table: gone/.test(errs[0].message)
      && t2["0004_later.sql"].length === 0 && t2["0001_init.sql"].join() === "sessions", { errs, t2 });
    let threw = false;
    try { await tablesByMigration(tmp); } catch { threw = true; }
    check("facts: without an error callback the failure still throws (callers that expect a full replay)", threw);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- historical migrations are immutable (#82) ----
await section("checksums", () => {
  const withSums = structuredClone(base);
  withSums.migrations[0].sha256 = "a".repeat(64);
  withSums.migrations[1].sha256 = "b".repeat(64);
  const sumFacts = (over) => ({ ...factsFor(), checksums: { "0001_init.sql": "a".repeat(64), "0002_jobs.sql": "b".repeat(64), ...over } });
  check("checksum: recorded and unchanged → clean", checkIndex(withSums, sumFacts()).ok);
  const edited = checkIndex(withSums, sumFacts({ "0002_jobs.sql": "c".repeat(64) }));
  check("checksum (#82): an edited historical migration fails, naming the file", !edited.ok && edited.problems.some((p) => p.code === "migration-modified" && p.detail.startsWith("0002_jobs.sql")), edited.problems);
  const unrecorded = checkIndex(base, sumFacts());
  check("checksum (#560): a main migration with no recorded sha256 fails as migration-no-checksum, once per file",
    !unrecorded.ok && codes(unrecorded).join() === "migration-no-checksum,migration-no-checksum" && unrecorded.problems[0].detail.startsWith("0001_init.sql"), unrecorded);
});

// ---- migrations against a base commit (#560) ----
const sums = (dir) => Object.fromEntries(migrationFiles(dir).map((f) => [f, sha256(fs.readFileSync(path.join(dir, "migrations", f)))]));

await section("base comparison (pure)", () => {
  const at = { ref: "base", commit: "0".repeat(40), migrations: { "0001_init.sql": "a".repeat(64), "0002_jobs.sql": "b".repeat(64) } };
  const now = (o) => ({ checksums: o });
  let r = checkAgainstBase(now({ ...at.migrations }), at);
  check("base: every base file present with its bytes → clean, nothing added", r.ok && r.unchanged === 2 && r.added.length === 0, r);
  r = checkAgainstBase(now({ ...at.migrations, "0003_new.sql": "d".repeat(64) }), at);
  check("base: a new file in a higher slot passes and is listed as added", r.ok && r.added.join() === "0003_new.sql", r);
  r = checkAgainstBase(now({ "0000_early.sql": "d".repeat(64), ...at.migrations }), at);
  check("base: a new file in a free lower slot is an addition too (the index allocates such slots; checkIndex holds it to them)", r.ok && r.added.join() === "0000_early.sql", r);
  r = checkAgainstBase(now({ ...at.migrations }), { ref: "nope", error: "nope names no commit in this clone" });
  check("base: an unresolved base is base-unresolved, never a pass", !r.ok && codes(r).join() === "base-unresolved" && /nope names no commit/.test(r.problems[0].detail), r);
  r = checkAgainstBase(now({ ...at.migrations }), undefined);
  check("base: no base at all is base-unresolved too", !r.ok && codes(r).join() === "base-unresolved", r);
});

// A temporary repository: three migrations committed (slot 0003 left free),
// then one change at a time in the working tree, compared with that commit.
await section("base comparison (git)", () => {
  const repo = temp("base");
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "contract-index test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_NAME: "contract-index test", GIT_COMMITTER_EMAIL: "test@example.invalid", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
  const git = (...a) => execFileSync("git", a, { cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const m = (f) => path.join(repo, "migrations", f);
  const SQL = { "0001_init.sql": "CREATE TABLE users (id INTEGER PRIMARY KEY);\n", "0002_jobs.sql": "CREATE TABLE jobs (id INTEGER PRIMARY KEY);\n", "0004_late.sql": "CREATE TABLE late (id INTEGER PRIMARY KEY);\n" };
  try {
    git("init", "-q", "-b", "main");
    fs.mkdirSync(path.join(repo, "migrations"));
    for (const [f, sql] of Object.entries(SQL)) fs.writeFileSync(m(f), sql);
    git("add", "migrations");
    git("commit", "-q", "-m", "base");
    const baseCommit = git("rev-parse", "HEAD");
    const reset = () => { git("checkout", "-q", baseCommit, "--", "migrations"); git("clean", "-fdq", "migrations"); };
    const compare = (ref = baseCommit) => checkAgainstBase({ checksums: sums(repo) }, baseFacts(repo, ref));
    const only = (r, code, file) => !r.ok && codes(r).join() === code && r.problems[0].detail.startsWith(file);

    const at = baseFacts(repo, "HEAD");
    check("base facts: the commit's migrations with the sha256 of their committed bytes",
      at.commit === baseCommit && Object.keys(at.migrations).join() === Object.keys(SQL).join() && at.migrations["0002_jobs.sql"] === sha256(SQL["0002_jobs.sql"]), at);
    let r = compare();
    check("git: an untouched tree is clean against its base", r.ok && r.unchanged === 3 && r.added.length === 0, r);

    fs.appendFileSync(m("0002_jobs.sql"), "-- harmless-looking edit\n");
    r = compare();
    check("git: a one-line edit to a base migration → migration-modified-since-base, naming the file", only(r, "migration-modified-since-base", "0002_jobs.sql"), r);
    // The hole the recorded checksum leaves: the same change rewrites it.
    const idx = { migrations: Object.keys(SQL).map((f) => ({ slot: f.slice(0, 4), file: f, status: "main", owner_issue: "legacy", sha256: sha256(fs.readFileSync(m(f))) })) };
    const own = checkIndex(idx, { migrationFiles: migrationFiles(repo), checksums: sums(repo), tables: {}, routes: [], suites: null, exists: () => true });
    check("git: with the recorded sha256 rewritten in the same change the index check passes, and the base comparison still fails",
      own.ok && only(compare(), "migration-modified-since-base", "0002_jobs.sql"), { index: own.problems, base: compare().problems });
    reset();

    fs.renameSync(m("0002_jobs.sql"), m("0002_work.sql"));
    r = compare();
    check("git: a base migration renamed within its slot → migration-renamed-since-base", only(r, "migration-renamed-since-base", "0002_jobs.sql") && /0002_work\.sql/.test(r.problems[0].detail) && r.added.length === 0, r);
    reset();

    fs.renameSync(m("0002_jobs.sql"), m("0005_jobs.sql"));
    r = compare();
    check("git: a base migration moved to another slot → migration-reordered-since-base", only(r, "migration-reordered-since-base", "0002_jobs.sql") && /0005_jobs\.sql.*slot 0002/.test(r.problems[0].detail), r);
    reset();

    fs.renameSync(m("0001_init.sql"), m("0002_init.sql"));
    fs.renameSync(m("0002_jobs.sql"), m("0001_jobs.sql"));
    r = compare();
    check("git: two base migrations swapping slots → both reported as reordered", codes(r).join() === "migration-reordered-since-base,migration-reordered-since-base", r);
    reset();

    fs.rmSync(m("0004_late.sql"));
    r = compare();
    check("git: a base migration removed → migration-removed-since-base", only(r, "migration-removed-since-base", "0004_late.sql"), r);
    reset();

    fs.rmSync(m("0002_jobs.sql"));
    fs.writeFileSync(m("0002_other.sql"), "CREATE TABLE other (id INTEGER PRIMARY KEY);\n");
    r = compare();
    check("git: a base migration replaced in its slot by other bytes → removed, naming what holds the slot now", only(r, "migration-removed-since-base", "0002_jobs.sql") && /slot 0002 now holds 0002_other\.sql/.test(r.problems[0].detail), r);
    reset();

    fs.writeFileSync(m("0005_new.sql"), "CREATE TABLE fresh (id INTEGER PRIMARY KEY);\n");
    r = compare();
    check("git: a new file with a higher slot passes and is listed as added", r.ok && r.unchanged === 3 && r.added.join() === "0005_new.sql", r);
    fs.writeFileSync(m("0003_gap.sql"), "CREATE TABLE gap (id INTEGER PRIMARY KEY);\n");
    r = compare();
    check("git: a new file in the free slot below 0004 passes too", r.ok && r.added.join() === "0003_gap.sql,0005_new.sql", r);
    reset();

    // A slot on the base, before the file (#1726).
    {
      const planned = [{ slot: "0005", file: "0005_new.sql", pr: 12 }], c = (...x) => checkSlots(...x).map((p) => p.code).join();
      check("slots: a new migration planned on the base for this pull request passes, and so does adding none", c(["0005_new.sql"], planned, 12) === "" && c([], null, NaN) === "");
      check("slots: a new migration without a planned entry fails and names who holds the slot", c(["0005_mine.sql"], planned, 12) === "migration-not-planned" && /0005_new\.sql \(#12\)/.test(checkSlots(["0005_mine.sql"], planned, 12)[0].detail) && c(["0006_x.sql"], [], 12) === "migration-not-planned");
      check("slots: an entry that names another pull request, or none, fails", c(["0005_new.sql"], planned, 13) === "migration-planned-for-another" && c(["0005_new.sql"], [{ ...planned[0], pr: undefined }], 12) === "migration-planned-for-another");
      check("slots: an unreadable index or pull request number fails", c(["0005_new.sql"], null, 12) === "slots-unreadable" && c(["0005_new.sql"], planned, NaN) === "slots-unreadable" && c(["0005_new.sql"], planned, 0) === "slots-unreadable");
      check("base facts: a base without an index has no slots, not an empty list", baseFacts(repo, baseCommit).planned === null, baseFacts(repo, baseCommit).planned);
      const own = JSON.parse(fs.readFileSync(path.join(root, "docs/contract-index.json"), "utf8")).migrations.filter((x) => x.status === "planned");
      check("slots: every planned entry of this checkout names a pull request and a file of its own slot", own.every((x) => Number.isInteger(x.pr) && x.file.startsWith(`${x.slot}_`)) && new Set(own.map((x) => x.slot)).size === own.length, own);
    }

    // The comparison is with the named commit, whatever HEAD is now.
    fs.appendFileSync(m("0001_init.sql"), "-- committed edit\n");
    git("commit", "-q", "-am", "edit a shipped migration");
    check("git: an edit that is already committed is clean against its own commit and modified against the base before it",
      compare("HEAD").ok && only(compare("HEAD~1"), "migration-modified-since-base", "0001_init.sql") && only(compare(baseCommit), "migration-modified-since-base", "0001_init.sql"),
      { head: compare("HEAD").problems, parent: compare("HEAD~1").problems });
    check("base facts: mergeBase names the commit HEAD shares with the ref", baseFacts(repo, baseCommit, { mergeBase: true }).commit === baseCommit);

    // As under a git hook: the environment names another repository. The
    // facts are still those of the repository asked about.
    const hookEnv = { GIT_DIR: path.join(root, ".git"), GIT_WORK_TREE: root, GIT_INDEX_FILE: path.join(root, ".git", "index") };
    const before = Object.fromEntries(Object.keys(hookEnv).map((k) => [k, process.env[k]]));
    Object.assign(process.env, hookEnv);
    let hooked;
    try { hooked = baseFacts(repo, baseCommit); }
    finally { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
    check("base facts: GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE naming another repository do not change which repository is read",
      hooked.commit === baseCommit && Object.keys(hooked.migrations ?? {}).join() === "0001_init.sql,0002_jobs.sql,0004_late.sql", hooked);

    for (const ref of ["no-such-ref", "--upload-pack=x", "", "HEAD~9"]) {
      r = compare(ref);
      check(`git: base ${JSON.stringify(ref)} does not resolve → base-unresolved, not a skip`, !r.ok && codes(r).join() === "base-unresolved" && r.commit === null, r);
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---- the repository ----
let baseNote = "not run";
let staleNote = "not read";
await section("repository", async () => {
  const index = JSON.parse(fs.readFileSync(path.join(root, "docs/contract-index.json"), "utf8"));
  const facts = await readFacts(root);
  const repo = checkIndex(index, facts);
  check("repo: docs/contract-index.json agrees with migrations/, worker/ and the contract docs", repo.ok, repo.problems);
  {
    // #560: an early migration removed from a candidate (0007, which later
    // files alter) is named three ways, never a crash or a cascade of
    // table-missing for every table after it.
    const tmp = temp("removed");
    try {
      fs.mkdirSync(path.join(tmp, "migrations"));
      const kept = facts.migrationFiles.filter((f) => !f.startsWith("0007_"));
      for (const f of kept) fs.copyFileSync(path.join(root, "migrations", f), path.join(tmp, "migrations", f));
      let replayError = null;
      const tables = await tablesByMigration(tmp, kept, (e) => { replayError = e; });
      const removed = checkIndex(index, { ...facts, migrationFiles: kept,
        checksums: Object.fromEntries(kept.map((f) => [f, facts.checksums[f]])), tables, replayError });
      const codes = removed.problems.map((p) => p.code);
      const base = checkAgainstBase({ ...facts, migrationFiles: kept, checksums: Object.fromEntries(kept.map((f) => [f, facts.checksums[f]])) },
        { ref: "fixture", commit: "fixture", migrations: facts.checksums });
      check("repo (#560): removing 0007 from a candidate is named (migration-missing, migration-unreplayable, migration-removed-since-base) without a table-missing cascade",
        codes.includes("migration-missing") && codes.includes("migration-unreplayable") && !codes.includes("table-missing")
        && base.problems.some((p) => p.code === "migration-removed-since-base" && /0007_alerts/.test(p.detail)), { codes, base: base.problems });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
  // Stale tables, routes and runner lines are listed, not failed
  // (rules.promotion): a SUITES line applied by the integrator, or a table
  // whose migration lands, does not turn `npm test` red on its own.
  staleNote = String(repo.stale.length);
  if (repo.stale.length) console.log(`NOTE  repo: ${repo.stale.length} landed, index needs promoting (listed, not failed): ${repo.stale.join("; ")}`);
  {
    const behind = structuredClone(index);
    behind.registrations.find((r) => r.file === "test/run.mjs" && r.entry === "contract-index").status = "requested";
    behind.tables.find((t) => t.name === "observation_attempts").status = "planned";
    const r = checkIndex(behind, facts);
    const mine = r.stale.filter((x) => !repo.stale.includes(x));
    check("repo (rules.promotion): with a landed runner line and a landed table set back to requested and planned, the index still agrees and lists exactly those two as stale",
      r.ok === repo.ok && r.problems.length === repo.problems.length && mine.join() === "observation_attempts: planned → implemented,contract-index: requested → main (in test/run.mjs)", { problems: r.problems, stale: mine });
    behind.migrations.find((m) => m.file === "0020_risk_lineage.sql").status = "planned";
    check("repo (#560): the same done to a landed migration is a failure, migration-not-promoted",
      codes(checkIndex(behind, facts)).filter((c) => !codes(repo).includes(c)).join() === "migration-not-promoted", checkIndex(behind, facts).problems);
  }
  check("repo: every migration on disk is listed as main", facts.migrationFiles.every((f) => index.migrations.some((m) => m.file === f && m.status === "main")),
    facts.migrationFiles.filter((f) => !index.migrations.some((m) => m.file === f && m.status === "main")));
  check("repo: 0023 (already on main ahead of 0018–0022) is preserved, not renumbered",
    index.migrations.some((m) => m.slot === "0023" && m.status === "main" && m.file === "0023_rank_snapshots.sql"));
  const planned = index.migrations.filter((m) => m.status === "planned");
  check("repo: each planned slot names its PR and owning issue, and none of them is in migrations/",
    planned.every((m) => Number.isInteger(m.pr) && Number.isInteger(m.owner_issue) && !facts.migrationFiles.includes(m.file)), planned.filter((m) => !m.pr || facts.migrationFiles.includes(m.file)));
  check("repo: the final #200 allocation is recorded (0030 step_up, 0032 evidence_objects, 0034 risk_overrides, 0035 endpoint_enrollment, 0036 correction_requests)",
    ["0030_step_up.sql", "0032_evidence_objects.sql", "0034_risk_overrides.sql", "0035_endpoint_enrollment.sql", "0036_correction_requests.sql"].every((f) => index.migrations.some((m) => m.file === f)));
  const unrecorded = facts.migrationFiles.filter((f) => index.migrations.find((m) => m.file === f)?.sha256 !== facts.checksums[f]);
  check(`repo: each of the ${facts.migrationFiles.length} migrations on disk has a recorded sha256 that matches its bytes (#82)`, facts.migrationFiles.length > 0 && unrecorded.length === 0, unrecorded);
  for (const t of ["observation_attempts", "observation_dead_letters"]) {
    const entries = index.tables.filter((x) => x.name === t);
    check(`repo (#560): ${t} has one entry with one owning issue, under the migration that creates it`,
      entries.length === 1 && Number.isInteger(entries[0].owner_issue) && facts.tables[`${entries[0].migration}_risk_lineage.sql`]?.includes(t), entries);
  }

  // One line appended to each migration in turn. Recorded checksum: caught
  // for every file. Recorded checksum rewritten in the same change: the
  // index check no longer sees it; the comparison with the base does.
  const asBase = { ref: "this tree", commit: "0".repeat(40), migrations: { ...facts.checksums } };
  const missedBySum = [], missedByBase = [], hiddenBySum = [];
  for (const f of facts.migrationFiles) {
    const edited = sha256(Buffer.concat([fs.readFileSync(path.join(root, "migrations", f)), Buffer.from("\n-- harmless-looking edit\n")]));
    const after = { ...facts, checksums: { ...facts.checksums, [f]: edited } };
    const named = (r, code) => r.problems.filter((p) => p.code === code).map((p) => p.detail.split(" ")[0]).join() === f;
    if (!named(checkIndex(index, after), "migration-modified")) missedBySum.push(f);
    const rewritten = structuredClone(index);
    rewritten.migrations.find((m) => m.file === f).sha256 = edited;
    if (checkIndex(rewritten, after).ok) hiddenBySum.push(f);
    if (!named(checkAgainstBase(after, asBase), "migration-modified-since-base")) missedByBase.push(f);
  }
  const n = facts.migrationFiles.length;
  check(`repo (#82, #560): a one-line edit to any of the ${n} migrations on disk is caught by its recorded sha256, 0018–0037 included`, n > 0 && missedBySum.length === 0, missedBySum);
  check(`repo (#560): with the recorded sha256 rewritten in the same change the index check passes for all ${n}, which is why the base is compared`, hiddenBySum.length === n, facts.migrationFiles.filter((f) => !hiddenBySum.includes(f)));
  check(`repo (#560): the comparison with the base catches that edit for all ${n}`, n > 0 && missedByBase.length === 0, missedByBase);
  {
    const tmp2 = temp("sum");
    try {
      fs.cpSync(path.join(root, "migrations"), path.join(tmp2, "migrations"), { recursive: true });
      fs.appendFileSync(path.join(tmp2, "migrations/0020_risk_lineage.sql"), "\n-- harmless-looking edit\n");
      const onDisk = await readFacts(tmp2);
      // Only the migrations are copied; routes, runner and files come from the real tree.
      const r = checkIndex(index, { ...facts, migrationFiles: onDisk.migrationFiles, checksums: onDisk.checksums, tables: onDisk.tables });
      check("repo (#82): the same edit made to a copy of the files (0020, unrecorded before #560) is caught from disk, as the only problem",
        codes(r).join() === "migration-modified" && /^0020_risk_lineage/.test(r.problems[0].detail), r.problems);
      check("repo (#560): and against the base", codes(checkAgainstBase(onDisk, asBase)).join() === "migration-modified-since-base");
    } finally { fs.rmSync(tmp2, { recursive: true, force: true }); }
  }
  check("repo: shared integration files each have one integrator", index.shared_files.every((s) => s.integrator) && new Set(index.shared_files.map((s) => s.path)).size === index.shared_files.length);

  // Routes: the facts are the registry's, and the index lists every one.
  const { V1_ROUTES } = await import("../worker/handlers/v1/index.js");
  const declared = facts.routes.map((r) => `${r.method} ${r.path}`);
  check(`repo: route facts are the ${V1_ROUTES.length} method and path pairs of V1_ROUTES, each answered by its handler in the dispatcher`,
    V1_ROUTES.length > 0 && declared.join() === V1_ROUTES.map((r) => `${r.method} ${r.path}`).join() && facts.routes.every((r) => r.dispatched === r.handler),
    facts.routes.filter((r) => r.dispatched !== r.handler));
  check("repo: no /api/v1 route is declared that the index omits", !codes(repo).includes("route-unlisted"), declared);
  check("repo (#560): the prefixes '/api/v1' and '/api/v1/entities' are not route facts", !facts.routes.some((r) => r.path === "/api/v1" || r.path === "/api/v1/entities"), declared);
  const implemented = index.routes.filter((r) => r.status === "implemented").map((r) => `${r.method} ${r.route}`);
  if (facts.wired) {
    check("repo: worker/index.js hands /api/v1 to the dispatcher, and every declared route is implemented in the index",
      repo.unserved_routes.length === 0 && declared.every((k) => implemented.includes(k)), { declared, implemented });
  } else {
    check(`repo: worker/index.js does not hand /api/v1 to the dispatcher, so the ${declared.length} declared routes are reported as not served and none is marked implemented`,
      repo.unserved_routes.join() === declared.join() && implemented.length === 0 && /worker\/index\.js/.test(repo.entry ?? ""), { unserved: repo.unserved_routes, implemented, entry: repo.entry });
  }

  // This checkout against a base commit.
  // An empty value is no base: github.event.pull_request.base.sha is empty on a push.
  const asked = process.env.CONTRACT_INDEX_BASE || undefined;
  const at = asked !== undefined ? baseFacts(root, asked) : baseFacts(root, "origin/main", { mergeBase: true });
  if (asked !== undefined || !at.error) {
    let r = checkAgainstBase(facts, at);
    // A checkout of the base itself (a push to main) has only uncommitted
    // changes to differ by; say so instead of reporting a comparison.
    const own = at.commit && at.commit === baseFacts(root, "HEAD").commit;
    let how = asked !== undefined ? `CONTRACT_INDEX_BASE=${asked}` : "the commit shared with origin/main";
    // github.event.pull_request.base.sha can stay on an older main after that
    // branch has moved. A migration that already has the same bytes on
    // origin/main landed there; it is not an edit on this branch (#359, 0017).
    if (asked !== undefined && !at.error) {
      const main = baseFacts(root, "origin/main");
      if (!main.error && main.migrations && main.commit !== at.commit) {
        const kept = r.problems.filter((p) => {
          if (p.code !== "migration-modified-since-base") return true;
          const file = p.detail.split(" ")[0];
          return !(file && facts.checksums?.[file] && facts.checksums[file] === main.migrations[file]);
        });
        if (kept.length !== r.problems.length) {
          r = { ...r, problems: kept, ok: kept.length === 0 };
          how += "; files that match origin/main are not edits";
        }
      }
    }
    check(`repo (#560): migrations/ against ${how}${own ? " (this checkout's own commit)" : ""}: every file the base has keeps its bytes, name and slot`, r.ok, r.problems);
    // The pull request's own number, from tests.yml. The base commit in the
    // event can be older than main, so a file or a slot that main has by now counts.
    if (process.env.CONTRACT_INDEX_PR) {
      const main = baseFacts(root, "origin/main"), later = main.error ? {} : main.migrations;
      const p = checkSlots(r.added.filter((f) => later[f] !== facts.checksums?.[f]), main.planned ?? at.planned, Number(process.env.CONTRACT_INDEX_PR));
      check(`repo (#1726): each migration that #${process.env.CONTRACT_INDEX_PR} adds has its slot on main`, p.length === 0, p);
    }
    baseNote = !r.commit ? "base did not resolve"
      : `${r.commit.slice(0, 12)}${own ? ", this checkout's own commit, so only uncommitted changes are compared" : ""}; ${r.unchanged} unchanged, ${r.added.length} added`;
  } else {
    console.log(`NOTE  repo: migrations/ was not compared with a base: CONTRACT_INDEX_BASE is not set and ${at.error}`);
  }
});

// ---- the workflow that supplies the base (#560) ----
// A one-commit checkout has no base to compare with, and the suite above
// then only prints a NOTE. tests.yml is where pull requests are gated: its
// job fetches the pull request's base commit and passes it to `npm test`, so
// there an unresolved base fails. Text checks, in the style of test/dryrun.mjs.
function baseWiring(yml) {
  const EXPR = "${{ github.event.pull_request.base.sha }}";
  const job = yml.split(/^  (?=[a-z][a-z0-9-]*:\s*$)/m).find((j) => /^\s+run: npm test\s*$/m.test(j)) ?? "";
  const steps = job.split(/^      - /m).slice(1);
  const fetchAt = steps.findIndex((st) => /^\s+if: .*github\.event_name == 'pull_request'/m.test(st) && st.includes(`BASE_SHA: ${EXPR}`)
    && /git fetch [^\n]*--depth=1 origin "\$BASE_SHA"/.test(st) && /\[ -n "\$BASE_SHA" \] \|\| \{[^\n]*exit 1/.test(st));
  const testAt = steps.findIndex((st) => /^\s+run: npm test\s*$/m.test(st));
  return { fetches: fetchAt > -1, before: fetchAt > -1 && fetchAt < testAt, passes: testAt > -1 && steps[testAt].includes(`CONTRACT_INDEX_BASE: ${EXPR}`),
    number: testAt > -1 && steps[testAt].includes("CONTRACT_INDEX_PR: ${{ github.event.pull_request.number }}") };
}
await section("workflow", () => {
  const yml = fs.readFileSync(path.join(root, ".github/workflows/tests.yml"), "utf8");
  const w = baseWiring(yml);
  check("tests.yml (#560): on a pull request the job that runs npm test first fetches the base commit by its SHA, and fails if the event names none", w.fetches && w.before, w);
  check("tests.yml (#560): the npm test step receives that SHA as CONTRACT_INDEX_BASE", w.passes, w);
  check("tests.yml (#1726): it also receives the pull request's number, and the check fails on the workflow without it", w.number && !baseWiring(yml.replace(/^ +CONTRACT_INDEX_PR: [^\n]*\n/m, "")).number, w);
  const without = (re) => baseWiring(yml.replace(re, ""));
  check("tests.yml: the wiring checks fail on the workflow without the fetch, and without the variable",
    !without(/^ +git fetch [^\n]*\$BASE_SHA"\n/m).fetches && !without(/^ +CONTRACT_INDEX_BASE: [^\n]*\n/m).passes && yml.replace(/^ +CONTRACT_INDEX_BASE: [^\n]*\n/m, "") !== yml);
});

// ---- the command line ----
await section("command line", () => {
  // CONTRACT_INDEX_BASE from the caller's environment is dropped, so each
  // run states its own base.
  const cli = (args, extra = {}) => {
    const env = { ...process.env, ...extra };
    for (const k of ["CONTRACT_INDEX_BASE", "CONTRACT_INDEX_PR"]) if (!(k in extra)) delete env[k];
    const r = spawnSync(process.execPath, ["--no-warnings", path.join(root, "scripts/contract-index.mjs"), ...args], { cwd: root, encoding: "utf8", env });
    return { status: r.status, out: r.stdout, err: r.stderr };
  };
  let r = cli([]);
  check("cli: this checkout → exit 0, no problem line, and it says the base was not compared", r.status === 0 && !/^✗/m.test(r.out) && /migrations not compared with a base/.test(r.out) && /contract index agrees with the tree/.test(r.out), r);
  r = cli([], { CONTRACT_INDEX_BASE: "" });
  check("cli: an empty CONTRACT_INDEX_BASE is no base (exit 0, says the base was not compared), not a ref that fails to resolve",
    r.status === 0 && !/base-unresolved/.test(r.out) && /migrations not compared with a base/.test(r.out), r);
  r = cli(["--base", "no-such-ref"]);
  check("cli: --base with a ref that does not resolve → exit 1 with base-unresolved, no stack trace", r.status === 1 && /^✗ base-unresolved: .*no-such-ref/m.test(r.out) && !/\n\s+at /.test(r.out + r.err), r);
  r = cli(["--base"]);
  check("cli: --base with no value → exit 1 with base-unresolved", r.status === 1 && /^✗ base-unresolved: /m.test(r.out), r);
  r = cli([], { CONTRACT_INDEX_BASE: "no-such-ref" });
  check("cli: a pull request number changes nothing when no migration is added", (() => { const x = cli(["--base", "HEAD"], { CONTRACT_INDEX_PR: "1" }); return x.status === 0 && !/^✗/m.test(x.out); })());
  check("cli: CONTRACT_INDEX_BASE is read when --base is absent", r.status === 1 && /^✗ base-unresolved: .*no-such-ref/m.test(r.out), r);
});

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} contract-index checks passed (base comparison of this checkout: ${baseNote}; stale entries listed, not failed: ${staleNote})`);
process.exitCode = passed === results.length ? 0 : 1;
