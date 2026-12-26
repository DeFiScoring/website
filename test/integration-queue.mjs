// Integration queue (#200): conflicts between open pull requests over slots,
// routes and runner lines. Pure cases first, then a temporary git repository.
//   node test/integration-queue.mjs
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { queue, readQueue, gitFacts, mergeConflicts } from "../scripts/integration-queue.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, total = 0;
const check = (name, ok, detail) => { total++; if (ok) pass++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail)}`}`); };
const codes = (r) => r.problems.map((p) => p.code).join();

const BASE = { migrations: { "0001_a.sql": "b1", "0003_c.sql": "b3" }, slots: ["0001", "0002", "0003"], routes: [{ route: "/api/v1/x", method: "GET", owner_issue: 1 }], tables: [{ name: "t_base", owner_issue: 1, migration: "0001" }], suites: ["one"], deferred: ["wait"], known: ["one", "wait", "helper"] };
const pr = (number, files = {}, over = {}) => ({
  number, changed: [...Object.keys(files).map((f) => `migrations/${f}`), ...(over.touch ?? [])],
  migrations: { ...BASE.migrations, ...files }, index: { slots: over.slots ?? Object.keys(files), routes: over.routes ?? [] }, suites: over.suites ?? [], deferred: over.deferred ?? [],
});

/* ---------- slots ---------- */
{
  const none = queue(BASE, []);
  check("no pull requests: the next free slot follows the base and its planned slots", none.ok && none.next_free_slot === "0004", none);
  const planned = queue({ ...BASE, slots: [...BASE.slots, "0009"] }, []);
  check("a slot planned in the base index is not free", planned.next_free_slot === "0010", planned.next_free_slot);
  const two = queue(BASE, [pr(10, { "0004_d.sql": "d" }), pr(11, { "0006_e.sql": "e" })]);
  check("slots in open pull requests are not free, and a gap is not offered", two.ok && two.next_free_slot === "0007", two);
  const stacked = queue(BASE, [pr(10, { "0004_d.sql": "d" }), pr(11, { "0004_d.sql": "d", "0005_e.sql": "e" })]);
  check("a stacked pull request with the same bytes is one request", stacked.ok && stacked.slots[0].files.length === 1 && stacked.slots[0].files[0].prs.join() === "10,11", stacked);
  const clash = queue(BASE, [pr(10, { "0004_d.sql": "d" }), pr(11, { "0004_other.sql": "o" })]);
  check("two files for one slot are a conflict that names both pull requests", codes(clash) === "slot-collision" && clash.problems[0].prs.join() === "10,11", clash.problems);
  const drift = queue(BASE, [pr(10, { "0004_d.sql": "d" }), pr(11, { "0004_d.sql": "changed" })]);
  check("one file name with different bytes is a conflict too", codes(drift) === "slot-collision", drift.problems);
  check("a planned slot may be filled below the newest one", queue(BASE, [pr(10, { "0002_b.sql": "b" })]).ok);
  check("a second file in a slot the base holds is refused", codes(queue(BASE, [pr(10, { "0003_z.sql": "z" })])) === "slot-taken");
  check("a migration missing from the pull request's own index is refused", codes(queue(BASE, [pr(10, { "0004_d.sql": "d" }, { slots: [] })])) === "slot-unrecorded");
  check("changing a migration on the base is refused", codes(queue(BASE, [pr(10, { "0001_a.sql": "edited" })])) === "base-edited");
  const removed = pr(10); removed.changed = ["migrations/0001_a.sql"]; delete removed.migrations["0001_a.sql"];
  check("removing a migration on the base is refused", codes(queue(BASE, [removed])) === "base-edited");
  const behind = pr(10); delete behind.migrations["0003_c.sql"];
  check("a branch that is only behind the base is not a removal", queue(BASE, [behind]).ok);
}

/* ---------- routes, runner lines, shared files, unreadable heads ---------- */
{
  const idx = { touch: ["docs/contract-index.json"] }, R = (owner_issue, method) => [{ route: "/api/v1/new", method, owner_issue }];
  const same = queue(BASE, [pr(10, {}, { ...idx, routes: R(5, "GET") }), pr(11, {}, { ...idx, routes: R(5) })]);
  check("one new route with one owner in two pull requests is not a conflict", same.ok && same.routes.length === 1 && same.routes[0].prs.join() === "10,11", same);
  const owners = queue(BASE, [pr(10, {}, { ...idx, routes: R(5, "GET") }), pr(11, {}, { ...idx, routes: R(6, "GET") })]);
  check("one new route with two owners is a conflict", codes(owners) === "route-collision", owners.problems);
  check("another method on the same path is another route", queue(BASE, [pr(10, {}, { ...idx, routes: R(5, "GET") }), pr(11, {}, { ...idx, routes: R(6, "POST") })]).ok);
  check("a route the base has is not listed", queue(BASE, [pr(10, {}, { ...idx, routes: BASE.routes })]).routes.length === 0);

  const tm = { touch: ["test/manifest.json"] };
  const lines = queue(BASE, [pr(10, {}, { ...tm, deferred: ["new", "one", "helper", "wait"] }), pr(11, {}, { touch: ["test/run.mjs"], suites: ["one", "added"] })]);
  check("a new deferred suite waits for a line; one the base has settled does not", lines.waiting.map((w) => w.id).join() === "new,wait" && lines.waiting[1].prs.length === 0, lines.waiting);
  check("a runner line added by a pull request is listed", lines.runner.length === 1 && lines.runner[0].id === "added" && lines.runner[0].prs.join() === "11", lines.runner);
  const covered = queue(BASE, [pr(10, {}, { ...tm, deferred: ["new"] }), pr(11, {}, { touch: ["test/run.mjs"], suites: ["new"] })]);
  check("a suite whose line another pull request adds no longer waits", !covered.waiting.some((w) => w.id === "new"), covered.waiting);
  const shared = queue(BASE, [pr(10, {}, { touch: ["worker/index.js", "docs/other.md"] }), pr(12, {}, { touch: ["worker/index.js", ".github/workflows/x.yml"] })]).shared;
  check("shared files list every pull request that changes them, and nothing else", JSON.stringify(shared) === JSON.stringify([{ id: ".github/workflows/x.yml", prs: [12] }, { id: "worker/index.js", prs: [10, 12] }]), shared);
  const bad = queue(BASE, [{ number: 10, error: "not in this clone" }, pr(11, { "0004_d.sql": "d" })]);
  check("an unreadable head is a problem, and the others are still read", codes(bad) === "head-unreadable" && bad.next_free_slot === "0005", bad);
}

/* ---------- a real repository ---------- */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "integration-queue-"));
  try {
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    const git = (...a) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const put = (f, t) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); };
    const index = (...files) => put("docs/contract-index.json", JSON.stringify({ migrations: files.map((file) => ({ slot: file.slice(0, 4), file })), routes: [] }));
    const commit = (branch, fn) => { git("checkout", "-q", "-b", branch, "base"); fn(); git("add", "-A"); git("commit", "-qm", branch); return git("rev-parse", "HEAD"); };
    git("init", "-q", "-b", "base");
    put("migrations/0001_a.sql", "SELECT 1;\n"); index("0001_a.sql");
    put("test/manifest.json", JSON.stringify({ entries: [{ id: "wait", lane: "deferred" }] })); put("test/run.mjs", 'const SUITES = [\n  ["one", "x"],\n];\n');
    git("add", "-A"); git("commit", "-qm", "base");
    const a = commit("a", () => { put("migrations/0002_b.sql", "SELECT 2;\n"); index("0001_a.sql", "0002_b.sql"); });
    const b = commit("b", () => { put("migrations/0002_c.sql", "SELECT 3;\n"); index("0001_a.sql", "0002_c.sql"); });
    const c = commit("c", () => { put("test/run.mjs", 'const SUITES = [\n  ["one", "x"],\n  ["wait", "y"],\n];\n'); });
    const moved = commit("moved", () => { git("mv", "migrations/0001_a.sql", "migrations/0005_a.sql"); index("0005_a.sql"); });
    const r = readQueue(dir, [{ number: 1, state: "open", head: a }, { number: 2, state: "open", head: b }, { number: 3, state: "open", head: c }, { number: 4, state: "closed", head: moved }], "base");
    check("git: the collision between two branches is found, and a closed pull request is not read", codes(r) === "slot-collision" && r.next_free_slot === "0003", r);
    check("git: a runner line is read from the branch", r.runner.map((x) => x.id).join() === "wait" && r.waiting.length === 0, r);
    check("git: moving a base migration to another slot is refused", codes(readQueue(dir, [{ number: 4, head: moved }], "base")) === "base-edited");
    check("git: an absent head and an option-like head are named problems", ["f".repeat(40), "--output=x"].every((head) => codes(readQueue(dir, [{ number: 9, head }], "base")) === "head-unreadable"));
    let threw = null; try { readQueue(dir, [], "absent"); } catch (e) { threw = e.message; }
    check("git: a base that does not resolve stops the report", /base absent/.test(threw ?? ""), threw);
    const broken = commit("broken", () => put("docs/contract-index.json", "{"));
    check("git: a head whose index does not parse is a problem, not an empty index", gitFacts(dir, broken, "base").error === "a JSON file does not parse");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/* ---------- names, tables and owners ---------- */
{
  const index = (number, index, was = {}) => ({ ...pr(number, {}, { touch: ["docs/contract-index.json"] }), index: { slots: [], routes: [], tables: [], ...index }, was });
  const table = (owner_issue, migration = "0004", name = "t_new") => ({ tables: [{ name, owner_issue, migration }] });
  check("one new table with one owner and migration in two pull requests is not a conflict", queue(BASE, [index(10, table(5)), index(11, table(5))]).ok);
  const owners = queue(BASE, [index(10, table(5)), index(11, table(6))]);
  check("one new table with two owners is a conflict that names both", codes(owners) === "table-collision" && owners.problems[0].prs.join() === "10,11", owners.problems);
  check("one new table created by two migrations is a conflict", codes(queue(BASE, [index(10, table(5)), index(11, table(5, "0005"))])) === "table-collision");
  const base1 = { routes: [{ route: "/api/v1/x", method: "GET", owner_issue: 1 }], tables: [{ name: "t_base", owner_issue: 1 }] };
  const taken = queue(BASE, [index(10, { routes: [{ route: "/api/v1/x", owner_issue: 9 }], ...table(9, "0001", "t_base") }, base1)]);
  check("changing the owner of a route or table on the base is refused", codes(taken) === "owner-changed,owner-changed", taken.problems);
  const old = { routes: [{ route: "/api/v1/x", owner_issue: 7 }], tables: [{ name: "t_base", owner_issue: 7 }] };
  check("an older branch that still carries a former owner is not a change", queue(BASE, [index(10, old, old)]).ok);
  const odd = { ...pr(10), changed: ["migrations/0004-Bad.sql"], misnamed: ["0004-Bad.sql"] };
  check("a migration with a malformed name is refused, not skipped", codes(queue(BASE, [odd])) === "slot-name");
  check("a malformed name the pull request did not add is not its problem", queue(BASE, [{ ...pr(10), misnamed: ["0004-Bad.sql"] }]).ok);
}
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "integration-queue-merge-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" }, stdio: ["ignore", "pipe", "ignore"] }).trim();
  const branch = (name, from, files) => { git("checkout", "-qB", name, from); for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); } git("add", "-A"); git("commit", "-qm", name); return git("rev-parse", "HEAD"); };
  const INDEX = JSON.stringify({ migrations: [], routes: [], tables: [] });
  try {
    git("init", "-q"); git("commit", "-q", "--allow-empty", "-m", "root");
    const start = branch("start", "HEAD", { "a.txt": "1\n2\n3\n", "b.txt": "1\n", "docs/contract-index.json": INDEX, "migrations/0001_a.sql": "SELECT 1;\n" });
    const x = branch("x", start, { "a.txt": "x\n2\n3\n" }), y = branch("y", start, { "a.txt": "y\n2\n3\n" });
    const far = branch("far", start, { "a.txt": "1\n2\nfar\n" }), stack = branch("stack", x, { "a.txt": "x\n2\nstack\n" });
    const stale = branch("stale", start, { "b.txt": "stale\n" }), stale2 = branch("stale2", start, { "b.txt": "stale2\n" });
    const odd = branch("odd", start, { "migrations/2_bad.sql": "SELECT 2;\n" });
    git("branch", "-f", "base", branch("next", start, { "b.txt": "next\n" }));
    const list = (...h) => h.map((head, i) => ({ number: i + 1, state: "open", head })), before = git("status", "--porcelain") + git("for-each-ref");
    const told = (...h) => JSON.stringify(mergeConflicts(dir, list(...h), "base"));
    check("merges: two branches that change one line differently are named with the file", told(x, y) === '[{"prs":[1,2],"files":["a.txt"]}]', told(x, y));
    check("merges: different lines of one file, and a stack, need nothing", told(x, far) === "[]" && told(x, stack) === "[]", [told(x, far), told(x, stack)]);
    check("merges: a branch that conflicts with the base is named once, not in every pair", told(stale, stale2) === '[{"prs":[1],"files":["b.txt"]},{"prs":[2],"files":["b.txt"]}]', told(stale, stale2));
    check("merges: a closed pull request is not read, and no branch or file changes", mergeConflicts(dir, [{ number: 1, state: "closed", head: x }, { number: 2, state: "open", head: y }], "base").length === 0 && before === git("status", "--porcelain") + git("for-each-ref"));
    check("git: a malformed migration name is read from the branch", codes(readQueue(dir, list(odd), "base")) === "slot-name");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/* ---------- the command, on this checkout ---------- */
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "integration-queue-cli-"));
  try {
    const f = path.join(tmp, "prs.json"); fs.writeFileSync(f, "[]");
    const run = (...a) => spawnSync(process.execPath, ["--no-warnings", "scripts/integration-queue.mjs", ...a], { cwd: root, encoding: "utf8" });
    const ok = run(f, "--base", "HEAD", "--json"), out = JSON.parse(ok.stdout || "{}");
    const top = Math.max(...fs.readdirSync(path.join(root, "migrations")).filter((x) => /^\d{4}_/.test(x)).map((x) => Number(x.slice(0, 4))));
    check("command: exit 0 with no pull requests, and the next slot is above every migration here", ok.status === 0 && Number(out.next_free_slot) > top, [ok.status, out.next_free_slot, ok.stderr]);
    fs.writeFileSync(f, JSON.stringify([{ number: 7, state: "open", head: "f".repeat(40) }]));
    const bad = run(f, "--base", "HEAD");
    check("command: exit 1 and a named conflict", bad.status === 1 && bad.stdout.includes("head-unreadable: #7"), bad.stdout.slice(-200));
    check("command: exit 2 without a list", run().status === 2);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

console.log(`\n${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;
