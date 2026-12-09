#!/usr/bin/env node
// Apply main's migrations plus those of pinned candidate PR heads, the way a
// merge of all of them would, and run test/migrations-order.mjs's checks on
// the result (#82, #200). Read-only: it fetches refs and reads blobs; it never
// checks out, rebases or pushes anything.
//
//   node scripts/migration-candidates.mjs 256@2131f337 273@ebe1f30c 274@0020f539 280@20e7be05
//
// Each argument is PR[@sha-prefix]. With a pin, the fetched head must start
// with it, so the evidence names exactly what was tested. Migration files a
// PR adds or changes relative to main are taken from its head. When two PRs
// carry the same file name (a stack: #279 edits #276's 0019), the later
// argument wins; list a stack bottom-up. Two different names with the same
// numeric prefix are both kept, because that is what a merge would produce.
//
// Options: --base <ref> (default origin/main), --json (machine-readable).
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkOrdering, checkPopulatedUpgrade, loadDir } from "../test/migrations-order.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (...a) => execFileSync("git", a, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 << 20 }).trim();

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const bi = argv.indexOf("--base");
const baseRef = bi >= 0 ? argv[bi + 1] : "origin/main";
const specs = argv.filter((a, i) => !a.startsWith("--") && !(bi >= 0 && i === bi + 1));
if (!specs.length) {
  console.error("usage: node scripts/migration-candidates.mjs PR[@sha] ... [--base ref] [--json]");
  process.exit(2);
}

git("fetch", "-q", "origin", "main");
const baseSha = git("rev-parse", baseRef);
const files = new Map(); // name -> {sql, from}
for (const name of git("ls-tree", "--name-only", `${baseSha}:migrations`).split("\n").filter(Boolean)) {
  files.set(name, { sql: git("show", `${baseSha}:migrations/${name}`), from: "main" });
}

const heads = [];
const errors = [];
for (const spec of specs) {
  const [pr, pin] = spec.replace(/^#/, "").split("@");
  git("fetch", "-q", "origin", `pull/${pr}/head`);
  const sha = git("rev-parse", "FETCH_HEAD");
  if (pin && !sha.startsWith(pin)) {
    errors.push(`#${pr}: pinned ${pin} but head is ${sha.slice(0, 8)}; re-pin after reviewing the new head`);
  }
  const mb = git("merge-base", baseSha, sha);
  const changed = git("diff", "--name-only", "--diff-filter=AM", mb, sha, "--", "migrations/")
    .split("\n").filter(Boolean).map((p) => path.basename(p));
  const removed = git("diff", "--name-only", "--diff-filter=DR", mb, sha, "--", "migrations/")
    .split("\n").filter(Boolean);
  for (const r of removed) errors.push(`#${pr}: deletes or renames ${r} (historical migrations are immutable)`);
  for (const name of changed) {
    const prev = files.get(name);
    const sql = git("show", `${sha}:migrations/${name}`);
    if (prev && prev.from === "main") {
      // A stack on an older base carries main's own migrations; only a
      // different body is an edit to history.
      if (prev.sql !== sql) errors.push(`#${pr}: edits ${name}, which is already on main`);
      continue;
    }
    files.set(name, { sql, from: `#${pr}` });
  }
  heads.push({ pr: Number(pr), sha, mergeBase: mb, migrations: changed.filter((n) => files.get(n)?.from === `#${pr}`) });
}

const dir = mkdtempSync(path.join(tmpdir(), "migcand-"));
try {
  for (const [name, f] of files) writeFileSync(path.join(dir, name), f.sql);
  const migs = loadDir(dir);
  const ord = checkOrdering(migs.map((m) => m.name));
  const up = checkPopulatedUpgrade(migs);
  const report = {
    base: baseSha, heads,
    order: migs.map((m) => `${m.name} (${files.get(m.name).from})`),
    ordering_errors: ord.errors, pin_errors: errors,
    upgrade: up.steps.filter((s) => Number(s.name.slice(0, 4)) > 14), upgrade_errors: up.errors, tables: up.tables,
  };
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`base ${baseSha.slice(0, 8)}`);
    for (const h of heads) console.log(`  #${h.pr} @ ${h.sha.slice(0, 8)} (merge-base ${h.mergeBase.slice(0, 8)}): ${h.migrations.join(", ") || "no migrations"}`);
    console.log("apply order:");
    for (const o of report.order.filter((o) => Number(o.slice(0, 4)) > 14)) console.log(`  ${o}`);
    console.log("ordering:"); for (const e of ord.errors) console.log(`  ✗ ${e}`); if (!ord.errors.length) console.log("  ✓ unique, contiguous");
    for (const e of errors) console.log(`  ✗ ${e}`);
    console.log(`populated upgrade (${up.tables} tables at the end):`);
    for (const s of report.upgrade) console.log(`  ${s.ok ? "✓" : "✗"} ${s.name}${s.notes.length ? "\n      " + s.notes.join("\n      ") : ""}`);
    const unattributed = up.errors.filter((e) => !report.upgrade.some((s) => e.startsWith(s.name + ":")));
    for (const e of unattributed) console.log(`  ✗ ${e}`);
  }
  process.exitCode = ord.errors.length || errors.length || up.errors.length ? 1 : 0;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
