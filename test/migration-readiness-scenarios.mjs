#!/usr/bin/env node
// Cross-PR scenarios for #391's schema readiness check over a composed
// migration set (#82, #200). Local SQLite files in a temp dir only; nothing
// remote is read or written.
//
//   node test/migration-readiness-scenarios.mjs --readiness 391@dd8655b7 \
//        --base-root <dir> --root <dir> [--renamed-from <dir>]
//
//   --readiness PR@sha  #391's scripts/schema-readiness.mjs at a pinned head
//                       (fetched read-only, copied to a temp dir); or a path.
//   --base-root dir     a tree whose migrations/ is what production has today
//                       (main). Default: this repository.
//   --root dir          a tree whose migrations/ is the composition to check
//                       (scripts/migration-candidates.mjs --write-dir).
//   --renamed-from dir  the same composition before a ruled renumbering, to
//                       check what happens to a store that applied the old name.
//
// Scenarios:
//   1 production today → readiness says pending, listing exactly the
//     composition's new files in filename order
//   2 apply them in filename order (0018 after 0023: out of order in history)
//     → ready
//   3 a store that applied every file of the pre-rename composition, judged
//     against the renamed one → drift naming the old file, the new file pending
//   4 the same store after wrangler applies the new name → whether the
//     migration's CREATE … IF NOT EXISTS lets it pass silently (still drift:
//     the old record stays)
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (...a) => execFileSync("git", a, { cwd: repoRoot, encoding: "utf8", maxBuffer: 64 << 20 }).trim();
const arg = (k) => { const i = process.argv.indexOf(k); return i > -1 ? process.argv[i + 1] : null; };
const files = (root) => readdirSync(path.join(root, "migrations")).filter((f) => /^\d{4}_.+\.sql$/.test(f)).sort();

// What `wrangler d1 migrations apply` does: run each file, record its name.
function applyRecorded(dbFile, root, names) {
  const db = new DatabaseSync(dbFile);
  db.exec("CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)");
  const errors = [];
  for (const n of names) {
    // One transaction per file, so a failing file leaves nothing behind.
    try {
      db.exec("BEGIN");
      db.exec(readFileSync(path.join(root, "migrations", n), "utf8"));
      db.prepare("INSERT INTO d1_migrations (name) VALUES (?)").run(n);
      db.exec("COMMIT");
    } catch (e) { try { db.exec("ROLLBACK"); } catch {} errors.push(`${n}: ${e.message}`); break; }
  }
  db.close();
  return errors;
}

async function loadReadiness(spec, tmp) {
  if (!spec) throw new Error("--readiness PR@sha or path is required");
  if (/^\d+(@[0-9a-f]+)?$/.test(spec)) {
    const [pr, pin] = spec.split("@");
    git("fetch", "-q", "origin", `pull/${pr}/head`);
    const sha = git("rev-parse", "FETCH_HEAD");
    if (pin && !sha.startsWith(pin)) throw new Error(`#${pr}: pinned ${pin} but head is ${sha.slice(0, 8)}`);
    const f = path.join(tmp, "schema-readiness.mjs");
    writeFileSync(f, git("show", `${sha}:scripts/schema-readiness.mjs`));
    return { mod: await import(pathToFileURL(f).href), from: `#${pr} @ ${sha.slice(0, 8)}` };
  }
  return { mod: await import(pathToFileURL(path.resolve(spec)).href), from: spec };
}

async function main() {
  const tmp = mkdtempSync(path.join(tmpdir(), "readiness-"));
  let fails = 0;
  const ok = (c, m, detail) => { console.log(`${c ? "  ✓" : "  ✗"} ${m}${!c && detail ? "\n      " + detail : ""}`); if (!c) fails++; };
  try {
    const { mod: R, from } = await loadReadiness(arg("--readiness"), tmp);
    const baseRoot = path.resolve(arg("--base-root") ?? repoRoot);
    const root = path.resolve(arg("--root") ?? repoRoot);
    const oldRoot = arg("--renamed-from") ? path.resolve(arg("--renamed-from")) : null;
    const prod = files(baseRoot), comp = files(root);
    const fresh = comp.filter((f) => !prod.includes(f));
    console.log(`readiness ${from}; production ${prod.length} files, composition ${comp.length} (+${fresh.length})`);

    console.log("1 production today");
    const db1 = path.join(tmp, "prod.sqlite");
    const e1 = applyRecorded(db1, baseRoot, prod);
    ok(!e1.length, "main's migrations apply", e1.join("; "));
    const r1 = await R.readiness(root, await R.dumpSqlite(db1));
    ok(r1.state === "pending", `state pending (got ${r1.state})`, JSON.stringify(r1.drift));
    ok(JSON.stringify(r1.pending) === JSON.stringify(fresh), `pending lists the ${fresh.length} new files in filename order`, `got ${r1.pending.join(", ")}`);

    console.log("2 apply pending in filename order");
    const e2 = applyRecorded(db1, root, r1.pending);
    ok(!e2.length, "every pending file applies on top of production's schema", e2.join("; "));
    const r2 = await R.readiness(root, await R.dumpSqlite(db1));
    ok(r2.state === "ready", `state ready (got ${r2.state})`, JSON.stringify(r2.drift.slice(0, 5)));
    const hist = new DatabaseSync(db1, { readOnly: true }).prepare("SELECT name FROM d1_migrations ORDER BY id").all().map((r) => r.name);
    const outOfOrder = hist.findIndex((n, i) => i > 0 && n < hist[i - 1]);
    console.log(`    recorded history is ${outOfOrder > -1 ? `out of filename order from ${hist[outOfOrder]} (after ${hist[outOfOrder - 1]})` : "in filename order"}`);

    if (oldRoot) {
      const oldFiles = files(oldRoot);
      const gone = oldFiles.filter((f) => !comp.includes(f)), added = comp.filter((f) => !oldFiles.includes(f));
      console.log(`3 a store that applied the pre-rename names (${gone.join(", ")} → ${added.join(", ")})`);
      const db3 = path.join(tmp, "early.sqlite");
      const e3 = applyRecorded(db3, oldRoot, oldFiles);
      ok(!e3.length, "the pre-rename composition applies", e3.join("; "));
      const r3 = await R.readiness(root, await R.dumpSqlite(db3));
      ok(r3.state === "drift", `state drift (got ${r3.state})`);
      for (const g of gone) ok(r3.drift.some((d) => d.kind === "recorded-without-file" && d.detail.startsWith(g)), `drift names ${g} as recorded without a file`);
      ok(JSON.stringify(r3.pending) === JSON.stringify(added), `the renamed file is pending: ${added.join(", ")}`, `got ${r3.pending.join(", ")}`);
      console.log("4 wrangler then applies the pending renamed file");
      const e4 = applyRecorded(db3, root, r3.pending);
      console.log(`    ${e4.length ? "apply FAILED: " + e4.join("; ") : "apply succeeded (CREATE … IF NOT EXISTS: the second apply is a silent no-op)"}`);
      const r4 = await R.readiness(root, await R.dumpSqlite(db3));
      // While the old record stands, the old file's tables are "unexpected" too: correct.
      ok(r4.state === "drift" && gone.every((g) => r4.drift.some((d) => d.kind === "recorded-without-file" && d.detail.startsWith(g))),
        `still drift, naming the stale record (${[...new Set(r4.drift.map((d) => d.kind))].join(", ")})`);
      if (e4.length) console.log("    → every store that applied the old name blocks `migrations apply` until its record is renamed");
      console.log("5 remedy: rename the record in d1_migrations (no schema change)");
      const db5 = new DatabaseSync(db3);
      for (let i = 0; i < gone.length; i++) db5.prepare("UPDATE d1_migrations SET name = ? WHERE name = ?").run(added[i], gone[i]);
      db5.close();
      const r5 = await R.readiness(root, await R.dumpSqlite(db3));
      ok(r5.state === "ready", `state ready after renaming the record (got ${r5.state})`, JSON.stringify(r5.drift.slice(0, 4)));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(fails ? `\n${fails} check(s) failed` : "\nall scenarios behaved as expected");
  return fails ? 1 : 0;
}

process.exitCode = await main();
