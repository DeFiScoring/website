// Contract index checker (#200): one owner per table, route and shared
// contract; migration slots allocated once; the index agrees with the
// repository.
//
//   node scripts/contract-index.mjs            report on this checkout; exit 1 on a problem
//   node scripts/contract-index.mjs --json     the same, machine-readable
//
// The index is docs/contract-index.json. Facts come from the tree:
//   - tables: migrations/*.sql applied in filename order to an empty SQLite
//     database; a table belongs to the first migration after which it exists
//     (a rebuild through a temporary table keeps its original owner);
//   - routes: every "/api/v1/..." string literal under worker/;
//   - contract docs: the files the index names;
//   - checksums: sha256 of each migration's bytes, against the index (#82);
//   - suites: the names in test/run.mjs SUITES, for the registration list.
// Ordering, gaps and the populated upgrade are #299's (migrations-order);
// this checks allocation and ownership only. Pure checks are exported so the
// test drives them with fixtures.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SLOT = /^(\d{4})_[a-z0-9_]+\.sql$/;

// ---- facts from the tree ----

export function migrationFiles(root) {
  const dir = path.join(root, "migrations");
  return fs.readdirSync(dir).filter((f) => SLOT.test(f)).sort();
}

// Apply each migration to a fresh in-memory database and record which
// tables each one leaves behind that did not exist before it.
export async function tablesByMigration(root, files = migrationFiles(root)) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const names = () => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name));
  const out = {};
  const owner = new Map();
  for (const f of files) {
    db.exec(fs.readFileSync(path.join(root, "migrations", f), "utf8"));
    const now = names();
    out[f] = [];
    for (const t of now) if (!owner.has(t)) { owner.set(t, f); out[f].push(t); }
    for (const t of [...owner.keys()]) if (!now.has(t)) owner.delete(t); // dropped for good
  }
  for (const f of files) out[f] = out[f].filter((t) => owner.get(t) === f).sort();
  db.close();
  return out;
}

export function routesInWorker(root) {
  const found = new Set();
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.m?js$/.test(e.name)) {
        for (const m of fs.readFileSync(p, "utf8").matchAll(/["'`](\/api\/v1\/[A-Za-z0-9_\-/:{}.]*)["'`]/g)) found.add(m[1].replace(/\/+$/, ""));
      }
    }
  };
  walk(path.join(root, "worker"));
  return [...found].sort();
}

// Suite names registered in test/run.mjs (`["name", "description"]` rows).
export function suitesInRunner(root) {
  const p = path.join(root, "test", "run.mjs");
  if (!fs.existsSync(p)) return null;
  return [...fs.readFileSync(p, "utf8").matchAll(/^\s*\["([a-z0-9-]+)"\s*,/gm)].map((m) => m[1]);
}

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

export async function readFacts(root) {
  const files = migrationFiles(root);
  return {
    migrationFiles: files,
    checksums: Object.fromEntries(files.map((f) => [f, sha256(fs.readFileSync(path.join(root, "migrations", f)))])),
    tables: await tablesByMigration(root, files),
    routes: routesInWorker(root),
    suites: suitesInRunner(root),
    exists: (p) => fs.existsSync(path.join(root, p)),
  };
}

// ---- checks ----

const MILESTONE = (m) => (typeof m === "string" && /^M\d+$/.test(m) ? Number(m.slice(1)) : null);
const hasOneOwner = (e) => e.owner_issue === "legacy" || Number.isInteger(e.owner_issue);

export function checkIndex(index, facts) {
  const problems = [];
  // An entry that landed as planned (same file, same tables) is stale, not
  // wrong: merging a planned migration must not turn the check red. The
  // index owner promotes it to main/implemented.
  const stale = [];
  const add = (code, detail) => problems.push({ code, detail });

  // Migrations: one entry per slot; entries on main match the files.
  const bySlot = new Map();
  for (const m of index.migrations ?? []) {
    if (bySlot.has(m.slot)) add("migration-duplicate-slot", `${m.slot}: ${bySlot.get(m.slot).file} and ${m.file}`);
    else bySlot.set(m.slot, m);
    if (!SLOT.test(m.file) || !m.file.startsWith(`${m.slot}_`)) add("migration-bad-name", `${m.slot}: ${m.file}`);
    if (!hasOneOwner(m)) add("migration-no-owner", m.file);
  }
  const diskSlots = new Map();
  for (const f of facts.migrationFiles) {
    const slot = f.slice(0, 4);
    if (diskSlots.has(slot)) add("migration-duplicate-slot", `${slot}: ${diskSlots.get(slot)} and ${f} are both in migrations/`);
    diskSlots.set(slot, f);
    const m = bySlot.get(slot);
    if (!m) add("migration-unlisted", `${f} is in migrations/ but not in the index`);
    else if (m.file !== f) add("migration-slot-mismatch", `${slot}: index says ${m.file}, migrations/ has ${f}`);
    else if (m.status === "planned") stale.push(`${f}: planned → main (record its sha256)`);
    else if (m.status !== "main") add("migration-status", `${f} is in migrations/ but the index says ${m.status}`);
  }
  // Historical migrations are immutable (#82): production may have applied
  // them, and D1 never re-runs an applied file, so an edit silently forks
  // the schema. A main migration without a recorded checksum is stale.
  for (const m of bySlot.values()) {
    const actual = facts.checksums?.[m.file];
    if (m.status === "main" && actual) {
      if (!m.sha256) stale.push(`${m.file}: record its sha256`);
      else if (m.sha256 !== actual) add("migration-modified", `${m.file} changed after it reached main (recorded ${m.sha256.slice(0, 12)}, now ${actual.slice(0, 12)}); add a new migration instead`);
    }
  }
  for (const m of bySlot.values()) {
    if (m.status === "main" && !diskSlots.has(m.slot)) add("migration-missing", `${m.file} is marked main but is not in migrations/ (an applied migration must never be renumbered or removed)`);
  }

  // Tables: exactly one entry, one owner, and on-disk tables agree.
  const tables = new Map();
  for (const t of index.tables ?? []) {
    if (tables.has(t.name)) add("table-duplicate-owner", `${t.name}: #${tables.get(t.name).owner_issue} and #${t.owner_issue}`);
    else tables.set(t.name, t);
    if (!hasOneOwner(t)) add("table-no-owner", t.name);
    if (!bySlot.has(t.migration)) add("table-unknown-migration", `${t.name} → ${t.migration}`);
  }
  for (const [file, names] of Object.entries(facts.tables)) {
    for (const n of names) {
      const t = tables.get(n);
      if (!t) add("table-unlisted", `${n} (created by ${file}) is not in the index`);
      else if (t.migration !== file.slice(0, 4)) add("table-migration-mismatch", `${n}: index says ${t.migration}, created by ${file}`);
      else if (t.status === "planned") stale.push(`${n}: planned → implemented`);
      else if (t.status !== "implemented") add("table-status", `${n} exists on disk but the index says ${t.status}`);
    }
  }
  const onDisk = new Set(Object.values(facts.tables).flat());
  for (const t of tables.values()) {
    if (t.status === "implemented" && !onDisk.has(t.name)) add("table-missing", `${t.name} is marked implemented but no migration on disk creates it`);
  }

  // Routes: the router may not expose an /api/v1 route the index omits;
  // an implemented route must be in the router.
  const routes = new Map();
  for (const r of index.routes ?? []) {
    if (routes.has(r.route)) add("route-duplicate-owner", `${r.route}: #${routes.get(r.route).owner_issue} and #${r.owner_issue}`);
    else routes.set(r.route, r);
    if (!hasOneOwner(r)) add("route-no-owner", r.route);
  }
  for (const r of facts.routes) if (!routes.has(r)) add("route-unlisted", `${r} is in worker/ but not in the index`);
  for (const r of routes.values()) if (r.status === "implemented" && !facts.routes.includes(r.route)) add("route-missing", `${r.route} is marked implemented but worker/ does not expose it`);

  // Contracts: one owner each; a merged contract's file exists; no consumer
  // depends on a contract of a later milestone.
  const contracts = new Map();
  for (const c of index.contracts ?? []) {
    if (contracts.has(c.id)) add("contract-duplicate-owner", `${c.id}: #${contracts.get(c.id).owner_issue} and #${c.owner_issue}`);
    else contracts.set(c.id, c);
    if (!hasOneOwner(c)) add("contract-no-owner", c.id);
    if (c.status !== "planned" && c.doc && !facts.exists(c.doc)) add("contract-file-missing", `${c.id}: ${c.doc}`);
    const own = MILESTONE(c.milestone);
    for (const k of c.consumers ?? []) {
      const theirs = MILESTONE(k.milestone);
      if (own !== null && theirs !== null && theirs < own) add("consumer-later-milestone", `#${k.issue} (${k.milestone}) consumes ${c.id}, owned at ${c.milestone}`);
    }
  }

  // Shared integration files: exactly one integrator each.
  const shared = new Map();
  for (const s of index.shared_files ?? []) {
    if (shared.has(s.path)) add("shared-duplicate-integrator", s.path);
    else shared.set(s.path, s);
    if (!s.integrator) add("shared-no-integrator", s.path);
  }

  // Registrations: the single list of entries feature PRs need in shared
  // files (runner lines, router wiring, CI steps, nav). Each names the file,
  // the entry, the PR that introduces it and its state. A runner line that is
  // already in test/run.mjs but still listed as pending is stale, not wrong.
  const REG_STATUS = new Set(["carried", "requested", "unrequested", "main"]);
  const covers = (p) => [...shared.keys()].some((k) => p === k || (k.endsWith("/") && p.startsWith(k)));
  const seenReg = new Set();
  const suites = facts.suites ? new Set(facts.suites) : null;
  for (const r of index.registrations ?? []) {
    const key = `${r.file} ${r.entry}`;
    if (seenReg.has(key)) add("registration-duplicate", key);
    seenReg.add(key);
    if (!covers(r.file)) add("registration-file-not-shared", `${key}: ${r.file} has no integrator in shared_files`);
    if (!Number.isInteger(r.pr)) add("registration-no-pr", key);
    if (!REG_STATUS.has(r.status)) add("registration-status", `${key}: ${r.status}`);
    if (r.file === "test/run.mjs" && suites) {
      const present = suites.has(r.entry);
      if (present && r.status !== "main") stale.push(`${r.entry}: ${r.status} → main (in test/run.mjs)`);
      if (!present && r.status === "main") add("registration-missing", `${r.entry} is listed as on main but test/run.mjs has no such suite`);
      if (present && r.test && !facts.exists(r.test)) add("registration-test-missing", `${r.entry}: test/run.mjs names it but ${r.test} is not in the tree`);
    }
  }

  // Overlaps are either resolved to one owner, or left open with their
  // candidates; an open overlap is reported, not failed.
  const open = [];
  for (const o of index.overlaps ?? []) {
    if (o.status === "resolved" && !Number.isInteger(o.owner_issue)) add("overlap-no-owner", o.topic);
    if (o.status === "open") open.push(o.topic);
  }

  return { ok: problems.length === 0, problems, stale, open_overlaps: open };
}

// ---- CLI ----

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const index = JSON.parse(fs.readFileSync(path.join(root, "docs/contract-index.json"), "utf8"));
  const r = checkIndex(index, await readFacts(root));
  if (process.argv.includes("--json")) console.log(JSON.stringify(r, null, 2));
  else {
    for (const p of r.problems) console.log(`✗ ${p.code}: ${p.detail}`);
    if (r.stale.length) console.log(`landed, index needs promoting: ${r.stale.join("; ")}`);
    if (r.open_overlaps.length) console.log(`open overlaps (owners not yet agreed): ${r.open_overlaps.join("; ")}`);
    console.log(r.ok ? "contract index agrees with the tree" : `${r.problems.length} problem(s)`);
  }
  process.exitCode = r.ok ? 0 : 1;
}
