// Contract index checker (#200): one owner per table, route and shared
// contract; migration slots allocated once; the index agrees with the
// repository.
//
//   node scripts/contract-index.mjs            report on this checkout; exit 1 on a problem
//   node scripts/contract-index.mjs --json     the same, machine-readable
//   node scripts/contract-index.mjs --base <ref>
//        also compare migrations/ with a trusted base commit (#560): a file
//        the base has must keep its bytes, its name and its slot; only
//        additions pass. CONTRACT_INDEX_BASE is read when --base is absent.
//        A ref that does not resolve is a problem (base-unresolved), never a
//        skip. The base has to be in the clone: a one-commit checkout needs
//        the base commit fetched first. An empty CONTRACT_INDEX_BASE is the
//        same as none: a workflow expression such as
//        github.event.pull_request.base.sha is empty on a push. --base with
//        an empty or missing value is still a problem. tests.yml fetches
//        the pull request's base commit and passes it to `npm test`.
//   CONTRACT_INDEX_PR=<number> node scripts/contract-index.mjs --base <ref>
//        also requires a slot for each migration this pull request adds (#1726):
//        the index on the base must hold a `planned` entry for that file with
//        this pull request's number. An empty number is none, as on a push.
//   node scripts/contract-index.mjs --carriers <prs.json>
//        also check each planned migration's recorded carrier PR. prs.json is
//        [{ number, state: "open"|"merged"|"closed", head }] (e.g. from the
//        pulls API); heads must be fetched locally (refs/pull/*/head).
//
// The index is docs/contract-index.json. Facts come from the tree:
//   - tables: migrations/*.sql applied in filename order to an empty SQLite
//     database; a table belongs to the first migration after which it exists
//     (a rebuild through a temporary table keeps its original owner);
//   - routes: the registry the dispatcher is written against (V1_ROUTES in
//     worker/handlers/v1/index.js), each entry asked of the dispatcher
//     (handleV1), and one unowned /api/v1 path asked of the Worker entry
//     (worker/index.js) to see whether it reaches the dispatcher at all.
//     String literals are not read: '/api/v1/' in a startsWith and
//     '/api/v1/entities/' as a link base are not endpoints (#560);
//   - contract docs: the files the index names;
//   - checksums: sha256 of each migration's bytes, against the index (#82).
//     The recorded checksums live in the same tree as the migrations, so one
//     change can edit both; the base comparison is what catches that;
//   - suites: the names in test/run.mjs SUITES, for the registration list.
// Ordering, gaps and the populated upgrade are #299's (migrations-order);
// this checks allocation and ownership only. Pure checks are exported so the
// test drives them with fixtures.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SLOT = /^(\d{4})_[a-z0-9_]+\.sql$/;

// ---- facts from the tree ----

/** The committed index. */
export const readIndex = (root) => JSON.parse(fs.readFileSync(path.join(root, "docs/contract-index.json"), "utf8"));

export function migrationFiles(root) {
  const dir = path.join(root, "migrations");
  return fs.readdirSync(dir).filter((f) => SLOT.test(f)).sort();
}

// Apply each migration to a fresh in-memory database and record which
// tables each one leaves behind that did not exist before it.
// A file that cannot be applied after its predecessors (a removed or renamed
// prerequisite, #560) stops the replay: it is reported through `onError`
// ({ file, message }) and it and every later file get no tables, instead of
// the whole check crashing before the base comparison can name the cause.
export async function tablesByMigration(root, files = migrationFiles(root), onError = null) {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const names = () => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name));
  const out = {};
  const owner = new Map();
  let failed = null;
  for (const f of files) {
    if (failed) { out[f] = []; continue; }
    try { db.exec(fs.readFileSync(path.join(root, "migrations", f), "utf8")); }
    catch (e) {
      failed = { file: f, message: e.message };
      if (onError) onError(failed); else { db.close(); throw e; }
      out[f] = [];
      continue;
    }
    const now = names();
    out[f] = [];
    for (const t of now) if (!owner.has(t)) { owner.set(t, f); out[f].push(t); }
    for (const t of [...owner.keys()]) if (!now.has(t)) owner.delete(t); // dropped for good
  }
  for (const f of files) out[f] = out[f].filter((t) => owner.get(t) === f).sort();
  db.close();
  return out;
}

// Routes (#560). The registry is the list the dispatcher is written against;
// the dispatcher is asked each entry, because a registry line alone proves
// nothing. handleV1 reports the handler that answered through onRoute; no
// handler means its own typed 404, and a 405 means a handler owns the path
// but not the method. An empty env is enough: a handler without its database
// still answers (503), which is an answer from that handler.
export const ROUTE_REGISTRY = "worker/handlers/v1/index.js";
export const WORKER_ENTRY = "worker/index.js";
const PROBE_ORIGIN = "https://probe.invalid";
const fillPath = (p) => p.replace(/\{[^}]+\}/g, "x");

async function askDispatcher(handleV1, method, routePath) {
  let handler = null;
  try {
    const req = new Request(PROBE_ORIGIN + fillPath(routePath), { method, body: method === "GET" || method === "HEAD" ? undefined : "{}" });
    const res = await handleV1(req, {}, { onRoute: (n) => { handler = n; } });
    if (!res) return { dispatched: null, answer: "no response (the path fell through)" };
    if (!handler) return { dispatched: null, answer: `its own typed ${res.status}` };
    if (res.status === 405) return { dispatched: null, answer: `405 from ${handler} (the method is not served)` };
    return { dispatched: handler, answer: `${res.status} from ${handler}` };
  } catch (e) {
    return { dispatched: null, answer: `an exception: ${e.message}` };
  }
}

// Does the Worker entry hand /api/v1 to the dispatcher? One request for a
// path no handler owns: the dispatcher answers it with its typed JSON 404,
// the router's own fall-through does not.
async function askEntry(root) {
  const file = path.join(root, WORKER_ENTRY);
  if (!fs.existsSync(file)) return { wired: false, entry: `${WORKER_ENTRY} is not in the tree` };
  try {
    const worker = (await import(pathToFileURL(file).href)).default;
    const res = await worker.fetch(new Request(`${PROBE_ORIGIN}/api/v1/contract-index-probe`), {}, { waitUntil() {}, passThroughOnException() {} });
    const type = (res.headers.get("content-type") ?? "no content type").split(";")[0];
    let code = null;
    try { code = JSON.parse(await res.text())?.data?.error?.code ?? null; } catch { /* not JSON: not the dispatcher */ }
    if (res.status === 404 && code === "not_found") return { wired: true, entry: `${WORKER_ENTRY} answers an unowned /api/v1 path with the dispatcher's typed 404` };
    return { wired: false, entry: `${WORKER_ENTRY} answers an unowned /api/v1 path with ${res.status} ${type}, not the dispatcher's typed 404` };
  } catch (e) {
    return { wired: false, entry: `${WORKER_ENTRY} could not be asked: ${e.message}` };
  }
}

export async function routeFacts(root) {
  const file = path.join(root, ROUTE_REGISTRY);
  if (!fs.existsSync(file)) return { routes: [], wired: false, entry: `${ROUTE_REGISTRY} is not in the tree` };
  const { V1_ROUTES, handleV1 } = await import(pathToFileURL(file).href);
  if (!Array.isArray(V1_ROUTES) || typeof handleV1 !== "function") throw new Error(`${ROUTE_REGISTRY} must export V1_ROUTES and handleV1`);
  const routes = [];
  for (const r of V1_ROUTES) routes.push({ method: r.method, path: r.path, handler: r.handler, ...(await askDispatcher(handleV1, r.method, r.path)) });
  return { routes, ...(await askEntry(root)) };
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
  let replayError = null;
  const tables = await tablesByMigration(root, files, (e) => { replayError = e; });
  return {
    migrationFiles: files,
    checksums: Object.fromEntries(files.map((f) => [f, sha256(fs.readFileSync(path.join(root, "migrations", f)))])),
    tables,
    replayError,
    ...(await routeFacts(root)),
    suites: suitesInRunner(root),
    exists: (p) => fs.existsSync(path.join(root, p)),
  };
}

// git is asked about the repository at `root` and nothing else. Run from a
// git hook the environment names the caller's repository (GIT_DIR and its
// companions), which would win over cwd.
function gitEnv() {
  const env = { ...process.env };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX"]) delete env[k];
  return env;
}

// Which PR heads carry each migration file, from local commits (read-only).
export function carrierFacts(root, prs) {
  const carriers = {};
  const prState = {};
  for (const p of prs) {
    prState[p.number] = p.state;
    if (p.state !== "open" || !p.head) continue;
    let names = [];
    try {
      names = execFileSync("git", ["ls-tree", "--name-only", p.head, "migrations/"], { cwd: root, env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        .split("\n").filter(Boolean).map((f) => f.replace(/^migrations\//, ""));
    } catch { continue; }
    for (const f of names) (carriers[f] ??= { open: [], merged: [] }).open.push(p.number);
  }
  return { carriers, prState };
}

// Migrations on a trusted base commit, read from git objects and never from
// the working tree: { ref, commit, migrations: { file: sha256 } }, or
// { ref, error } when the ref names no commit in this clone. mergeBase
// compares with the commit HEAD and the ref share, for a local branch that
// is behind the ref; a caller that holds the base commit passes it as it is.
export function baseFacts(root, ref, { mergeBase = false } = {}) {
  const env = gitEnv();
  const git = (args, encoding = "utf8") => execFileSync("git", args, { cwd: root, env, encoding, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 });
  if (typeof ref !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._/^~@{}-]*$/.test(ref)) return { ref, error: `${JSON.stringify(ref ?? null)} is not a ref` };
  let commit;
  try { commit = git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).trim(); }
  catch { return { ref, error: `${ref} names no commit in this clone (fetch the base commit first)` }; }
  if (mergeBase) {
    try { commit = git(["merge-base", "HEAD", commit]).trim(); }
    catch { return { ref, error: `HEAD and ${ref} share no commit in this clone` }; }
  }
  const migrations = {};
  for (const line of git(["ls-tree", commit, "migrations/"]).split("\n").filter(Boolean)) {
    const [meta, name] = line.split("\t");
    const [, type, oid] = meta.split(" ");
    const f = name.replace(/^migrations\//, "");
    if (type === "blob" && SLOT.test(f)) migrations[f] = sha256(git(["cat-file", "blob", oid], "buffer"));
  }
  let planned = null;
  try { planned = JSON.parse(git(["show", `${commit}:docs/contract-index.json`])).migrations.filter((m) => m.status === "planned").map(({ slot, file, pr }) => ({ slot, file, pr })); } catch { /* checkSlots names it */ }
  return { ref, commit, migrations, planned };
}

// A new migration needs its slot on the base first (#1726), so two pull
// requests cannot take one number and nobody finds out after the merge. A
// stacked pull request that carries a lower one's file fails until that one has
// merged. `added` is checkAgainstBase's list; `planned` is baseFacts'.
export function checkSlots(added, planned, pr) {
  const problems = [], add = (code, detail) => problems.push({ code, detail });
  if (!added.length) return problems;
  if (!Array.isArray(planned)) { add("slots-unreadable", "docs/contract-index.json on the base cannot be read, so no slot can be confirmed"); return problems; }
  if (!Number.isInteger(pr) || pr < 1) { add("slots-unreadable", "the pull request number is not a number"); return problems; }
  for (const f of added) {
    const m = planned.find((x) => x.file === f), slot = planned.find((x) => x.slot === f.slice(0, 4));
    if (!m) add("migration-not-planned", `${f}: the base's index has no planned entry for it${slot ? `; slot ${slot.slot} is held for ${slot.file} (#${slot.pr})` : ""}. Ask for the slot on #200`);
    else if (m.pr !== pr) add("migration-planned-for-another", `${f}: the slot belongs to #${m.pr ?? "nobody"}, not to #${pr}`);
  }
  return problems;
}

// Against the base only additions pass (#560). A file the base has keeps its
// bytes, its name and its slot, whatever docs/contract-index.json says in
// the same change. An added file may take any free slot: the index allocates
// slots below ones already on main (0022 under 0023), and checkIndex is what
// holds an addition to its allocation.
export function checkAgainstBase(facts, base) {
  const problems = [];
  const add = (code, detail) => problems.push({ code, detail });
  if (!base || base.error || !base.migrations) {
    add("base-unresolved", `migrations/ was not compared with a base: ${base?.error ?? "no base given"}`);
    return { ok: false, problems, ref: base?.ref ?? null, commit: null, unchanged: 0, added: [] };
  }
  const now = facts.checksums ?? {};
  const fresh = Object.keys(now).filter((f) => !(f in base.migrations)).sort();
  const moved = new Set();
  let unchanged = 0;
  for (const [f, sum] of Object.entries(base.migrations).sort(([a], [b]) => a.localeCompare(b))) {
    const slot = f.slice(0, 4);
    if (now[f] === sum) { unchanged++; continue; }
    if (now[f]) {
      add("migration-modified-since-base", `${f} differs from the base (base ${sum.slice(0, 12)}, now ${now[f].slice(0, 12)}); a migration on the base is never edited, add a new one instead`);
      continue;
    }
    const same = fresh.filter((g) => now[g] === sum);
    for (const g of same) moved.add(g);
    const inSlot = fresh.filter((g) => g.startsWith(`${slot}_`) && !same.includes(g));
    if (!same.length) add("migration-removed-since-base", `${f} is on the base but not in migrations/${inSlot.length ? `; slot ${slot} now holds ${inSlot.join(", ")}` : ""}`);
    else if (same.some((g) => g.startsWith(`${slot}_`))) add("migration-renamed-since-base", `${f} is now ${same.join(", ")}: the same bytes under another name`);
    else add("migration-reordered-since-base", `${f} is now ${same.join(", ")}: the same bytes moved out of slot ${slot}`);
  }
  return { ok: problems.length === 0, problems, ref: base.ref, commit: base.commit, unchanged, added: fresh.filter((g) => !moved.has(g)) };
}

// ---- checks ----

const MILESTONE = (m) => (typeof m === "string" && /^M\d+$/.test(m) ? Number(m.slice(1)) : null);
const hasOneOwner = (e) => e.owner_issue === "legacy" || Number.isInteger(e.owner_issue);

export function checkIndex(index, facts) {
  const problems = [];
  // A table, route or runner line that landed while its entry still says
  // planned or requested is stale, not wrong: it is listed for promoting and
  // the check stays green. A migration is different (#560): while its entry
  // is planned, or main without a sha256, nothing holds its bytes, so the
  // change that puts the file in migrations/ also records it.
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
    else if (m.status === "planned") add("migration-not-promoted", `${f} is in migrations/ but the index says planned, so its bytes are not checked; set it to main and record its sha256${facts.checksums?.[f] ? ` (${facts.checksums[f]})` : ""}`);
    else if (m.status !== "main") add("migration-status", `${f} is in migrations/ but the index says ${m.status}`);
  }
  // Historical migrations are immutable (#82): production may have applied
  // them, and D1 never re-runs an applied file, so an edit silently forks
  // the schema. A main migration without a recorded checksum is unchecked.
  for (const m of bySlot.values()) {
    const actual = facts.checksums?.[m.file];
    if (m.status === "main" && actual) {
      if (!m.sha256) add("migration-no-checksum", `${m.file} is main but has no recorded sha256 (its bytes are ${actual})`);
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
  if (facts.replayError) {
    add("migration-unreplayable", `${facts.replayError.file} fails after the files before it (${facts.replayError.message}); a prerequisite was removed, renamed or reordered, so tables from this file on are not compared`);
  }
  const onDisk = new Set(Object.values(facts.tables).flat());
  for (const t of tables.values()) {
    if (facts.replayError && !onDisk.has(t.name)) continue; // unknown past the failed file, already reported
    if (t.status === "implemented" && !onDisk.has(t.name)) add("table-missing", `${t.name} is marked implemented but no migration on disk creates it`);
  }

  // Routes: one owner per method and path. The registry may not declare a
  // method and path the index omits. An implemented route is declared in the
  // registry, answered by the dispatcher, and reachable: the Worker entry
  // hands /api/v1 to that dispatcher. A planned route for which all three
  // hold is stale (needs promoting). Declared and answered but not reachable
  // is reported as unserved, and is not a problem while the entry says
  // planned: the handler is on main and the router line is still to come.
  const routes = new Map();
  for (const r of index.routes ?? []) {
    const key = `${r.method ?? "ANY"} ${r.route}`;
    if (routes.has(key)) add("route-duplicate-owner", `${key}: #${routes.get(key).owner_issue} and #${r.owner_issue}`);
    else routes.set(key, r);
    if (!hasOneOwner(r)) add("route-no-owner", key);
  }
  const declared = facts.routes ?? [];
  const entry = facts.entry ?? "the Worker entry does not reach the dispatcher";
  const unserved = [];
  for (const f of declared) {
    const key = `${f.method} ${f.path}`;
    if (!routes.has(key) && !routes.has(`ANY ${f.path}`)) add("route-unlisted", `${key} is in V1_ROUTES but not in the index`);
    if (f.dispatched && !facts.wired) unserved.push(key);
  }
  for (const [key, r] of routes) {
    const mine = declared.filter((f) => f.path === r.route && (!r.method || f.method === r.method));
    const unanswered = mine.filter((f) => !f.dispatched);
    if (r.status === "implemented") {
      if (!mine.length) add("route-missing", `${key} is marked implemented but V1_ROUTES does not declare it`);
      else if (unanswered.length) add("route-not-dispatched", `${key} is marked implemented and declared in V1_ROUTES, but the dispatcher answers it with ${unanswered[0].answer ?? "its typed 404"}`);
      else if (!facts.wired) add("route-not-served", `${key} is marked implemented, but ${entry}`);
    }
    if (r.status === "planned" && mine.length && !unanswered.length && facts.wired) stale.push(`${key}: planned → implemented`);
  }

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

  // Carriers (only when PR facts are given): a planned migration's recorded
  // PR must be open and carry the file. A PR merged into an intermediate
  // branch while the file is still absent from main has not delivered it.
  if (facts.carriers) {
    for (const m of index.migrations ?? []) {
      if (m.status !== "planned") continue;
      const c = facts.carriers[m.file] ?? { open: [], merged: [] };
      const pr = facts.prState?.[m.pr];
      const others = c.open.length ? `; open carriers: ${c.open.map((n) => `#${n}`).join(", ")}` : "; no open PR carries it";
      if (pr === "merged") add("migration-carrier-merged-not-main", `${m.file}: #${m.pr} was merged, but not into main (the file is not in migrations/)${others}`);
      else if (!c.open.includes(m.pr)) add("migration-carrier-stale", `${m.file}: the index names #${m.pr}, which ${pr ? `is ${pr} and ` : ""}does not carry it${others}`);
    }
  }

  // Overlaps are either resolved to one owner, or left open with their
  // candidates; an open overlap is reported, not failed.
  const open = [];
  for (const o of index.overlaps ?? []) {
    if (o.status === "resolved" && !Number.isInteger(o.owner_issue)) add("overlap-no-owner", o.topic);
    if (o.status === "open") open.push(o.topic);
  }

  return { ok: problems.length === 0, problems, stale, open_overlaps: open, unserved_routes: unserved, entry: facts.wired ? null : entry };
}

// ---- CLI ----

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const index = readIndex(root);
  const facts = await readFacts(root);
  const ci = process.argv.indexOf("--carriers");
  if (ci > -1) Object.assign(facts, carrierFacts(root, JSON.parse(fs.readFileSync(process.argv[ci + 1], "utf8"))));
  const r = checkIndex(index, facts);
  // --base with no value is a named problem too, not a run without the
  // comparison. An empty CONTRACT_INDEX_BASE is no base (see the header).
  const bi = process.argv.indexOf("--base");
  const baseRef = bi > -1 ? process.argv[bi + 1] ?? "" : process.env.CONTRACT_INDEX_BASE || undefined;
  if (baseRef !== undefined) {
    r.base = checkAgainstBase(facts, baseFacts(root, baseRef));
    r.problems.push(...r.base.problems);
    if (process.env.CONTRACT_INDEX_PR) r.problems.push(...checkSlots(r.base.added, baseFacts(root, baseRef).planned, Number(process.env.CONTRACT_INDEX_PR)));
    r.ok = r.problems.length === 0;
  }
  if (process.argv.includes("--json")) console.log(JSON.stringify(r, null, 2));
  else {
    for (const p of r.problems) console.log(`✗ ${p.code}: ${p.detail}`);
    if (r.stale.length) console.log(`landed, index needs promoting: ${r.stale.join("; ")}`);
    if (r.unserved_routes.length) console.log(`${r.unserved_routes.length} route(s) declared in V1_ROUTES and answered by the dispatcher are not served: ${r.entry}`);
    if (r.open_overlaps.length) console.log(`open overlaps (owners not yet agreed): ${r.open_overlaps.join("; ")}`);
    if (r.base?.commit) console.log(`migrations compared with ${r.base.ref} (${r.base.commit.slice(0, 12)}): ${r.base.unchanged} unchanged${r.base.added.length ? `, added: ${r.base.added.join(", ")}` : ""}`);
    else if (!r.base) console.log("migrations not compared with a base (pass --base <ref> or set CONTRACT_INDEX_BASE)");
    console.log(r.ok ? "contract index agrees with the tree" : `${r.problems.length} problem(s)`);
  }
  process.exitCode = r.ok ? 0 : 1;
}
