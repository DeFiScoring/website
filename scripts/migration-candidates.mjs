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
//   --index <rev:path>   check the composition against a contract index
//                        (#380's docs/contract-index.json): each planned slot
//                        must be carried under exactly its allocated file name.
//   --write-dir <dir>    also write the composed migrations/ there (for #391's
//                        readiness check or a local wrangler dry run).
//   --rename PR:old=new  simulate a renumbering the ledger owner has ruled but
//                        the carrier has not pushed yet. Reported as simulated;
//                        this script never edits a PR.
// Same-name files whose bodies differ between two heads are reported: inside a
// stack (one head contains the other) as an in-stack edit, otherwise as a
// divergent copy that a merge would resolve by whichever lands last. Identical
// bodies under two different names are reported as a stale copy of a renumber.
// Seed fixtures are composed from the pinned base and candidate heads too.
// Only literal stage declarations and SQL blobs are read; conflicting fixture
// revisions, removed stages, or inconsistent stage ordering fail the run.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkOrdering, checkPopulatedUpgrade, loadDir, contentFindings, checkAllocation, composeCandidateFixtures } from "../test/migrations-order.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (...a) => execFileSync("git", a, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 << 20 }).trim();
// A file's exact content: --write-dir feeds checks that compare checksums, so the last newline counts.
const blob = (spec) => execFileSync("git", ["show", spec], { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 << 20 });

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const bi = argv.indexOf("--base");
const baseRef = bi >= 0 ? argv[bi + 1] : "origin/main";
const optVal = new Set();
const opts = (flag) => argv.flatMap((a, i) => (a === flag ? (optVal.add(i + 1), [argv[i + 1]]) : []));
if (bi >= 0) optVal.add(bi + 1);
const indexSpec = opts("--index")[0];
const writeDir = opts("--write-dir")[0];
const renames = opts("--rename").map((r) => {
  const m = /^#?(\d+):([^=]+)=(.+)$/.exec(r || "");
  if (!m) { console.error(`bad --rename ${r}; want PR:old=new`); process.exit(2); }
  return { pr: Number(m[1]), from: m[2], to: m[3] };
});
const specs = argv.filter((a, i) => !a.startsWith("--") && !optVal.has(i));
if (!specs.length) {
  console.error("usage: node scripts/migration-candidates.mjs PR[@sha] ... [--base ref] [--json]");
  process.exit(2);
}

git("fetch", "-q", "origin", "main");
const baseSha = git("rev-parse", baseRef);
const files = new Map(); // name -> {sql, from}
for (const name of git("ls-tree", "--name-only", `${baseSha}:migrations`).split("\n").filter(Boolean)) {
  files.set(name, { sql: blob(`${baseSha}:migrations/${name}`), from: "main" });
}

const heads = [];
const errors = [];
const notes = [];
const copies = new Map(); // name -> [{pr, sha, hash}]
const sha256 = (t) => createHash("sha256").update(t).digest("hex");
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
  const simulated = [];
  for (const orig of changed) {
    const sql = blob(`${sha}:migrations/${orig}`);
    const rn = renames.find((r) => r.pr === Number(pr) && r.from === orig);
    const name = rn ? rn.to : orig;
    if (rn) simulated.push(`${orig} -> ${name}`);
    if (!copies.has(name)) copies.set(name, []);
    copies.get(name).push({ pr: Number(pr), sha, hash: sha256(sql) });
    const prev = files.get(name);
    if (prev && prev.from === "main") {
      // A stack on an older base carries main's own migrations; only a
      // different body is an edit to history.
      if (prev.sql !== sql) errors.push(`#${pr}: edits ${name}, which is already on main`);
      continue;
    }
    files.set(name, { sql, from: `#${pr}` });
  }
  for (const r of renames.filter((r) => r.pr === Number(pr) && !changed.includes(r.from))) {
    errors.push(`#${pr}: --rename ${r.from} given but the head does not carry it (already renamed?)`);
  }
  heads.push({ pr: Number(pr), sha, mergeBase: mb, simulated_renames: simulated,
    migrations: [...files].filter(([, f]) => f.from === `#${pr}`).map(([n]) => n) });
}

// Content checks across heads, then the allocation in the contract index.
const contains = (a, b) => { try { git("merge-base", "--is-ancestor", a, b); return true; } catch { return false; } };
const content = contentFindings(copies, contains);
notes.push(...content.notes); errors.push(...content.errors);
const seed = composeCandidateFixtures(baseSha, heads, (ref, file) => blob(`${ref}:${file}`), contains);
errors.push(...seed.errors);
let allocation = [];
let retiredSlots = [];
if (indexSpec) {
  const index = JSON.parse(git("show", indexSpec));
  retiredSlots = (index.migrations ?? []).filter((m) => m.status === "retired").map((m) => m.slot);
  const al = checkAllocation(index, files, copies);
  allocation = al.rows; errors.push(...al.errors);
}

const dir = mkdtempSync(path.join(tmpdir(), "migcand-"));
try {
  for (const [name, f] of files) writeFileSync(path.join(dir, name), f.sql);
  if (writeDir) { mkdirSync(writeDir, { recursive: true }); for (const [name, f] of files) writeFileSync(path.join(writeDir, name), f.sql); }
  const migs = loadDir(dir);
  const ord = checkOrdering(migs.map((m) => m.name), retiredSlots);
  const slots = new Set(migs.map(m => Number(m.name.slice(0, 4))));
  for (const s of seed.stages) if (!slots.has(s.after)) errors.push(`seed stage ${s.file} has no migration at ${s.after}`);
  const fixturesDir = path.join(dir, "fixtures");
  mkdirSync(fixturesDir);
  for (const stage of seed.stages) writeFileSync(path.join(fixturesDir, stage.file), stage.sql);
  const up = checkPopulatedUpgrade(migs, { seeds: seed.stages, fixturesDir });
  const report = {
    base: baseSha, index: indexSpec ?? null, heads, allocation, content_notes: notes,
    order: migs.map((m) => `${m.name} (${files.get(m.name).from})`),
    seed_fixtures: seed.stages.map(({ file, after, ref, sql }) => ({ file, after, ref, sha256: sha256(sql) })),
    ordering_errors: ord.errors, errors,
    upgrade: up.steps.filter((s) => Number(s.name.slice(0, 4)) > 14), upgrade_errors: up.errors, tables: up.tables,
  };
  if (json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`base ${baseSha.slice(0, 8)}`);
    for (const h of heads) console.log(`  #${h.pr} @ ${h.sha.slice(0, 8)} (merge-base ${h.mergeBase.slice(0, 8)}): ${h.migrations.join(", ") || "no migrations"}${h.simulated_renames.length ? `  [SIMULATED rename ${h.simulated_renames.join("; ")}]` : ""}`);
    if (allocation.length) {
      console.log(`allocation (${indexSpec}):`);
      for (const a of allocation) console.log(`  ${a.ok ? "✓" : "✗"} ${a.slot} ${a.file} index:#${a.index_pr} carrier:${a.retired ? "retired (no file)" : a.carrier ?? "none"}${a.squatters.length ? ` squatters:${a.squatters.join(",")}` : ""}${!a.carrier && a.other_numbers.length ? ` found-as:${a.other_numbers.join(",")}` : ""}`);
    }
    if (notes.length) { console.log("content:"); for (const n of notes) console.log(`  · ${n}`); }
    console.log("apply order:");
    for (const o of report.order.filter((o) => Number(o.slice(0, 4)) > 14)) console.log(`  ${o}`);
    console.log("ordering:"); for (const e of ord.errors) console.log(`  ✗ ${e}`); if (!ord.errors.length) console.log(retiredSlots.length ? "  ✓ unique, contiguous except explicitly retired slots" : "  ✓ unique, contiguous");
    for (const e of errors) console.log(`  ✗ ${e}`);
    console.log("seed fixtures:");
    for (const s of report.seed_fixtures) console.log(`  ${s.file} after ${s.after} @ ${s.ref.slice(0, 8)} (${s.sha256.slice(0, 16)})`);
    console.log(`populated upgrade (${up.tables} tables at the end):`);
    for (const s of report.upgrade) console.log(`  ${s.ok ? "✓" : "✗"} ${s.name}${s.notes.length ? "\n      " + s.notes.join("\n      ") : ""}`);
    const unattributed = up.errors.filter((e) => !report.upgrade.some((s) => e.startsWith(s.name + ":")));
    for (const e of unattributed) console.log(`  ✗ ${e}`);
  }
  process.exitCode = ord.errors.length || errors.length || up.errors.length ? 1 : 0;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
