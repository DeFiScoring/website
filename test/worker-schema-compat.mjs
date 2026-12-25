// Old and new Worker code against two schema states (#82, items 10 and 11 of
// the data and migration track).
//
// The contract (docs/release-publisher.md §6 "D1 compatibility"): a rollback
// changes the Worker, not D1, so migrations are expand-only and the previous
// Worker must keep serving on the upgraded schema. The deploy gate (§7,
// scripts/release-schema-gate.mjs) makes "migrate first, then deploy" the
// normal order, so the new Worker on the pre-upgrade schema happens only in
// the window the gate does not cover (report-only, or a rollback of D1 that
// is never done here); there each route must answer as it does on the
// upgraded schema, or be listed in NEEDS_MIGRATION with the migration it
// needs and a non-5xx answer.
//
// For each step OLD → this tree:
//   old Worker = worker/ at OLD (git archive into a temp dir; the real code,
//                not paraphrased SQL)
//   old schema = migrations/ at OLD, populated with linked rows
//   new schema = the same populated database after this tree's later files
// Checks, per route a signed-in user or an admin reads:
//   10  old Worker on new schema answers exactly as old Worker on old schema
//   11  new Worker on old schema answers as new Worker on new schema, except
//       for listed routes, which must still answer below 500
//
//   node test/worker-schema-compat.mjs [--old <rev>]...
// Default steps: the commit before the newest migration file arrived (the
// immediately previous schema), and the commit before 0040/0041 (the last
// step that added tables a route reads). Both are read along the first-parent
// history: a commit inside a merged branch, such as one from before its
// migration was renamed, is a schema no database ever had. Needs git history.
// No network.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { MIGRATION, NEEDS_MIGRATION, ROUTES, call, currentMigrations, database, root } from "./lib/schema-compat.mjs";

const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", maxBuffer: 256 << 20 });
const results = [];
function check(name, ok, detail) {
  results.push(!!ok);
  console.log((ok ? "PASS  " : "FAIL  ") + name + (ok ? "" : "  →  " + JSON.stringify(detail).slice(0, 1500)));
}
globalThis.fetch = async () => { throw new Error("network disabled in test"); };

const ARCHIVE = [".", ":(exclude)assets/images", ":(exclude)assets/type", ":(exclude)assets/media", ":(exclude)assets/revolution", ":(exclude)prototype", ":(exclude)test"];
const migrationsAt = (rev) => git("ls-tree", "--name-only", `${rev}:migrations`).split("\n").filter((f) => MIGRATION.test(f)).sort();

// The previous schema states: the first parent of the commit that brought in the
// newest migration file, and of the one that brought in 0040/0041.
function defaultSteps() {
  const newest = currentMigrations().pop();
  const added = (f) => git("log", "-1", "--format=%H", "--first-parent", "-m", "--no-renames", "--diff-filter=A", "--", `migrations/${f}`).trim();
  const portfolios = currentMigrations().find((f) => f.startsWith("0041_"));
  return [...new Set([`${added(newest)}^`, `${added(portfolios)}^`])];
}

const steps = process.argv.includes("--old")
  ? process.argv.flatMap((a, i) => (process.argv[i - 1] === "--old" ? [a] : []))
  : defaultSteps();
const current = currentMigrations();
const newWorker = (await import("../worker/index.js")).default;
const { signSessionToken: newSign } = await import("../worker/lib/auth.js");
const tmp = mkdtempSync(path.join(tmpdir(), "worker-compat-"));
try {
  for (const rev of steps) {
    const sha = git("rev-parse", "--short=12", rev).trim();
    const dir = path.join(tmp, sha);
    mkdirSync(dir, { recursive: true });
    // The Worker also imports from assets/js and docs/data-contracts, and that
    // set grows: take the whole tree without the bulky folders no module reads.
    execFileSync("sh", ["-c", `set -e; git archive -o "${dir}.tar" ${sha} -- ${ARCHIVE.map((p) => `'${p}'`).join(" ")}; tar -xf "${dir}.tar" -C "${dir}"; rm "${dir}.tar"`], { cwd: root });
    symlinkSync(path.join(root, "node_modules"), path.join(dir, "node_modules"));
    const oldFiles = migrationsAt(sha);
    const later = current.filter((f) => !oldFiles.includes(f));
    const removed = oldFiles.filter((f) => !current.includes(f));
    console.log(`\nstep ${sha}: old schema ${oldFiles.length} files (to ${oldFiles.at(-1)}), upgrade applies ${later.join(", ") || "nothing"}`);
    check(`${sha}: every migration of the old schema is still in this tree (expand-only history)`, !removed.length, removed);
    const oldWorker = (await import(pathToFileURL(path.join(dir, "worker/index.js")).href)).default;
    const { signSessionToken: oldSign } = await import(pathToFileURL(path.join(dir, "worker/lib/auth.js")).href);
    const oldMig = path.join(dir, "migrations");
    // Negative control: a contract-breaking upgrade (a column the old Worker
    // reads renamed, as a rebuild could do by mistake) must be caught.
    {
      const bad = database(oldMig, later);
      bad.db.exec("ALTER TABLE watched_wallets RENAME COLUMN label TO nickname");
      const oo = await call(oldWorker, oldSign, database(oldMig), "user", "/api/watched-wallets");
      const ob = await call(oldWorker, oldSign, bad, "user", "/api/watched-wallets");
      check(`${sha} control: an upgrade that renames a column the old Worker reads changes its answer (the comparison can fail)`,
        oo.status === 200 && (ob.status !== oo.status || ob.body !== oo.body), { before: oo, after: ob });
    }
    for (const [who, route, seen] of ROUTES) {
      const oo = await call(oldWorker, oldSign, database(oldMig), who, route);
      const on = await call(oldWorker, oldSign, database(oldMig, later), who, route);
      check(`${sha} item 10: old Worker on the upgraded schema answers ${who} ${route} as on its own schema (${oo.status})`,
        oo.status === 200 && oo.body.includes(seen) && oo.status === on.status && oo.body === on.body, { before: oo, after: on });
      const nn = await call(newWorker, newSign, database(oldMig, later), who, route);
      const no = await call(newWorker, newSign, database(oldMig), who, route);
      const same = nn.status === no.status && nn.body === no.body;
      const listed = NEEDS_MIGRATION[route] && later.length > 0;
      check(`${sha} item 11: new Worker on the pre-upgrade schema answers ${who} ${route} ${same ? `as on the upgraded schema (${nn.status})` : `below 500 (${no.status}; ${NEEDS_MIGRATION[route] ?? "not listed"})`}`,
        nn.status === 200 && nn.body.includes(seen) && (same || (listed && typeof no.status === "number" && no.status < 500)), { upgraded: nn, pre: no });
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

const failed = results.filter((r) => !r).length;
console.log(`\n${results.length - failed}/${results.length} worker-schema-compat checks passed`);
process.exit(failed ? 1 : 0);
