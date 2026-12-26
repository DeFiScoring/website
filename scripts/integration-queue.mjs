// Integration queue (#200): what the open pull requests ask of the shared
// files, read from the pull requests themselves. A slot or a runner line that
// is agreed only in a comment is easy to miss, so nothing here reads comments.
//
//   gh api "repos/OWNER/REPO/pulls?state=open&per_page=100&page=1" \
//     --jq '[.[] | {number, state, head: .head.sha}]' > prs.json     (repeat for each page)
//   git fetch origin main '+refs/pull/*/head:refs/remotes/pull/*'
//   node scripts/integration-queue.mjs prs.json [--base origin/main] [--merges] [--json]
//
// It reports, for the heads in prs.json against the base commit:
//   - slots: which pull requests add each migration, and the next free slot;
//   - runner: suites a pull request adds to test/run.mjs, and suites in the
//     manifest that wait for a runner line ("deferred");
//   - routes: routes a pull request adds to docs/contract-index.json;
//   - shared: which pull requests change each shared integration file;
//   - merges, with --merges: pull requests that git cannot merge with the base,
//     or with each other, and the files. Whoever merges second resolves them,
//     so they are listed and do not change the exit code.
// Exit 1 on a conflict:
//   slot-collision   two different files, or two versions of one file, for one slot
//   slot-taken       a pull request adds a second file to a slot the base holds
//   slot-unrecorded  an added migration that the pull request's own index does not list
//   base-edited      a pull request changes or removes a migration the base holds
//   slot-name        an added migration whose file name is not NNNN_name.sql
//   route-collision  two pull requests give one new route different owner issues
//   table-collision  two pull requests give one new table different owners or migrations
//   owner-changed    a pull request changes the owner of a route or table the base has
//   head-unreadable  a listed head is not in this clone (fetch it first)
// Stacked pull requests carry the same file with the same bytes: that is one
// request, not a conflict. It changes no file or branch and needs no network.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SLOT_FILE = /^(\d{4})_[a-z0-9_]+\.sql$/;
export const SHARED = Object.freeze(["test/run.mjs", "test/manifest.json", "docs/contract-index.json", "worker/index.js", "wrangler.jsonc", "package.json", "_data/nav.yml", "admin/index.html"]);
const isShared = (f) => SHARED.includes(f) || f.startsWith(".github/workflows/");

const routeKey = (r) => `${String(r.method ?? "GET").toUpperCase()} ${r.route}`;
const tableText = (t) => `owner issue ${t.owner_issue ?? "none"}, migration ${t.migration ?? "none"}`;
const slotText = (n) => String(n).padStart(4, "0");

/**
 * Pure. base: { migrations: { file: blob }, slots: [planned slot], routes: [{route, method, owner_issue}], tables: [{name, owner_issue, migration}], deferred: [id], known: [id] in any lane, suites: [id] }
 * prs: [{ number, error? , changed: [path], migrations: { file: blob }, index: { slots: [file], routes, tables }, was: { routes, tables } where the branch left the base, suites: [id], deferred: [id] }]
 */
export function queue(base, prs) {
  const problems = [], add = (code, detail, numbers) => problems.push({ code, detail, prs: [...new Set(numbers)].sort((a, b) => a - b) });
  const bySlot = new Map(), routes = new Map(), tables = new Map(), runner = new Map(), waiting = new Map(), shared = new Map();
  const baseSlots = new Map(Object.keys(base.migrations).map((f) => [f.slice(0, 4), f]));
  const baseRoutes = new Set((base.routes ?? []).map(routeKey)), baseSuites = new Set(base.suites ?? []);
  const baseTables = new Set((base.tables ?? []).map((t) => t.name));
  const note = (map, key, n) => { if (!map.has(key)) map.set(key, []); map.get(key).push(n); };
  for (const id of base.deferred ?? []) waiting.set(id, []);
  // An older branch still lists suites the base has settled since.
  const settled = new Set([...(base.known ?? []), ...(base.deferred ?? []), ...baseSuites]);

  for (const pr of prs) {
    if (pr.error) { add("head-unreadable", `#${pr.number}: ${pr.error}`, [pr.number]); continue; }
    const changed = new Set(pr.changed);
    for (const f of pr.changed) if (isShared(f)) note(shared, f, pr.number);
    for (const f of pr.changed) {
      const file = f.startsWith("migrations/") ? f.slice(11) : null;
      if (file && pr.misnamed?.includes(file)) add("slot-name", `#${pr.number} adds ${file}, which is not named NNNN_name.sql`, [pr.number]);
      if (!file || !SLOT_FILE.test(file)) continue;
      const slot = file.slice(0, 4), blob = pr.migrations[file];
      if (base.migrations[file]) {
        if (blob !== base.migrations[file]) add("base-edited", `#${pr.number} ${blob ? "changes" : "removes"} ${file}, which is on the base`, [pr.number]);
        continue;
      }
      if (!blob) continue; // added and removed again inside the branch
      if (baseSlots.has(slot)) add("slot-taken", `#${pr.number} adds ${file}, but ${baseSlots.get(slot)} holds slot ${slot} on the base`, [pr.number]);
      if (!(pr.index?.slots ?? []).includes(file)) add("slot-unrecorded", `#${pr.number} adds ${file} without an entry in its docs/contract-index.json`, [pr.number]);
      if (!bySlot.has(slot)) bySlot.set(slot, new Map());
      note(bySlot.get(slot), `${file}\0${blob}`, pr.number);
    }
    if (changed.has("docs/contract-index.json")) {
      // Only what the branch itself changed: an older branch still carries the
      // owners that the base had when it left.
      const was = new Map([...(pr.was?.routes ?? []).map((r) => [routeKey(r), r.owner_issue]), ...(pr.was?.tables ?? []).map((t) => [`table ${t.name}`, t.owner_issue])]);
      const kept = (k, owner) => { if (was.has(k) && was.get(k) !== owner) add("owner-changed", `#${pr.number} changes the owner of ${k} from issue ${was.get(k) ?? "none"} to ${owner ?? "none"}`, [pr.number]); };
      for (const r of pr.index?.routes ?? []) {
        const k = routeKey(r); if (baseRoutes.has(k)) { kept(k, r.owner_issue); continue; }
        if (!routes.has(k)) routes.set(k, new Map());
        note(routes.get(k), r.owner_issue ?? "none", pr.number);
      }
      for (const t of pr.index?.tables ?? []) {
        if (baseTables.has(t.name)) { kept(`table ${t.name}`, t.owner_issue); continue; }
        if (!tables.has(t.name)) tables.set(t.name, new Map());
        note(tables.get(t.name), tableText(t), pr.number);
      }
    }
    if (changed.has("test/run.mjs")) for (const id of pr.suites ?? []) if (!baseSuites.has(id)) note(runner, id, pr.number);
    if (changed.has("test/manifest.json")) for (const id of pr.deferred ?? []) if (!settled.has(id)) note(waiting, id, pr.number);
  }

  const slots = [];
  for (const [slot, files] of [...bySlot].sort(([a], [b]) => a.localeCompare(b))) {
    const versions = [...files].map(([k, n]) => ({ file: k.split("\0")[0], prs: n }));
    slots.push({ slot, files: versions });
    if (versions.length > 1) add("slot-collision", `slot ${slot}: ${versions.map((v) => `${v.file} (#${v.prs.join(", #")})`).join(" and ")}`, versions.flatMap((v) => v.prs));
  }
  for (const [k, owners] of routes) if (owners.size > 1) add("route-collision", `${k}: ${[...owners].map(([o, n]) => `owner issue ${o} (#${n.join(", #")})`).join(" and ")}`, [...owners.values()].flat());
  for (const [k, owners] of tables) if (owners.size > 1) add("table-collision", `table ${k}: ${[...owners].map(([o, n]) => `${o} (#${n.join(", #")})`).join(" and ")}`, [...owners.values()].flat());
  const used = [...baseSlots.keys(), ...bySlot.keys(), ...(base.slots ?? [])].map(Number);
  const flat = (map) => [...map].map(([id, n]) => ({ id, prs: n })).sort((a, b) => a.id.localeCompare(b.id));
  return {
    ok: problems.length === 0, problems, next_free_slot: slotText(Math.max(0, ...used) + 1), slots,
    runner: flat(runner), waiting: flat(waiting).filter((w) => !runner.has(w.id)),
    routes: [...routes].map(([route, o]) => ({ route, owner_issue: [...o.keys()][0], prs: [...new Set([...o.values()].flat())] })).sort((a, b) => a.route.localeCompare(b.route)),
    shared: flat(shared),
  };
}

// ---- facts from git (read-only) ----

export function gitFacts(root, ref, base = null) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(String(ref))) return { error: "not a ref" };
  const show = (f) => { try { return git("show", `${ref}:${f}`); } catch { return null; } };
  const json = (f) => { const t = show(f); return t === null ? null : JSON.parse(t); };
  try {
    git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
    const migrations = {}, misnamed = [];
    for (const line of git("ls-tree", ref, "migrations/").split("\n").filter(Boolean)) {
      const [meta, name] = line.split("\t"), file = name.slice(11);
      if (SLOT_FILE.test(file)) migrations[file] = meta.split(" ")[2];
      else if (/\.sql$/i.test(file)) misnamed.push(file);
    }
    const from = base ? git("merge-base", base, ref).trim() : null;
    const wasIndex = from ? JSON.parse((() => { try { return git("show", `${from}:docs/contract-index.json`); } catch { return "{}"; } })()) : {};
    const index = json("docs/contract-index.json"), manifest = json("test/manifest.json"), run = show("test/run.mjs") ?? "";
    const list = /const SUITES = \[([\s\S]*?)\n\];/.exec(run)?.[1] ?? "";
    return {
      migrations, misnamed,
      index: { slots: (index?.migrations ?? []).map((m) => m.file), routes: index?.routes ?? [], tables: index?.tables ?? [] },
      was: { routes: wasIndex.routes ?? [], tables: wasIndex.tables ?? [] },
      deferred: (manifest?.entries ?? []).filter((e) => e.lane === "deferred").map((e) => e.id),
      known: (manifest?.entries ?? []).map((e) => e.id),
      suites: [...list.matchAll(/^\s*\["([^"]+)"/gm)].map((m) => m[1]),
      changed: base ? git("diff", "--name-only", "--no-renames", from, ref).split("\n").filter(Boolean) : [],
    };
  } catch (e) { return { error: e instanceof SyntaxError ? "a JSON file does not parse" : "not in this clone, or it shares no commit with the base" }; }
}

const isOpen = (p) => p.state === undefined || p.state === "open";

/**
 * What git cannot merge by itself: each open head with the base, and each two
 * heads that change a file in common. git merge-tree touches no branch, index
 * or working file. A head that already contains the other one is a stack.
 */
export function mergeConflicts(root, list, baseRef) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 << 20 });
  const heads = list.filter(isOpen).map((p) => ({ number: p.number, head: p.head, facts: gitFacts(root, p.head, baseRef) })).filter((p) => !p.facts.error);
  const files = (a, b) => {
    try { git("merge-tree", "--write-tree", "--name-only", "--no-messages", a, b); return []; } catch (e) {
      if (e.status !== 1) throw new Error(`git merge-tree failed (it needs git 2.38 or newer): ${e.message}`);
      return e.stdout.split("\n").slice(1).filter(Boolean);
    }
  };
  const out = [], own = new Map();
  for (const p of heads) { const f = files(baseRef, p.head); own.set(p.number, new Set(f)); if (f.length) out.push({ prs: [p.number], files: f }); }
  heads.forEach((a, i) => heads.slice(i + 1).forEach((b) => {
    const touched = new Set(a.facts.changed);
    if (!b.facts.changed.some((f) => touched.has(f))) return;
    // A file that already conflicts with the base says nothing about the pair.
    const f = files(a.head, b.head).filter((x) => !own.get(a.number).has(x) && !own.get(b.number).has(x));
    if (f.length) out.push({ prs: [a.number, b.number].sort((x, y) => x - y), files: f });
  }));
  return out;
}

export function readQueue(root, list, baseRef) {
  const b = gitFacts(root, baseRef);
  if (b.error) throw new Error(`base ${baseRef}: ${b.error}`);
  const open = list.filter(isOpen);
  return queue({ migrations: b.migrations, slots: b.index.slots.map((f) => f.slice(0, 4)), routes: b.index.routes, tables: b.index.tables, deferred: b.deferred, known: b.known, suites: b.suites },
    open.map((p) => ({ number: p.number, ...gitFacts(root, p.head, baseRef) })));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), bi = args.indexOf("--base"), baseRef = bi > -1 ? args.splice(bi, 2)[1] : "origin/main";
  const asJson = args.includes("--json"), merges = args.includes("--merges"), file = args.find((a) => !a.startsWith("--"));
  if (!file || !baseRef) { console.error("usage: node scripts/integration-queue.mjs <prs.json> [--base <ref>] [--merges] [--json]"); process.exit(2); }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), list = JSON.parse(fs.readFileSync(file, "utf8"));
  const r = readQueue(root, list, baseRef);
  if (merges) r.merges = mergeConflicts(root, list, baseRef);
  if (asJson) console.log(JSON.stringify(r, null, 2));
  else {
    const n = (x) => x.prs.length ? ` #${x.prs.join(", #")}` : " (on the base)";
    console.log(`next free migration slot: ${r.next_free_slot}\n\nslots requested`);
    for (const s of r.slots) for (const f of s.files) console.log(`  ${f.file}${n(f)}`);
    console.log("\nrunner lines added"); for (const x of r.runner) console.log(`  ${x.id}${n(x)}`);
    console.log("\nsuites without a runner line"); for (const x of r.waiting) console.log(`  ${x.id}${n(x)}`);
    console.log("\nroutes added to the index"); for (const x of r.routes) console.log(`  ${x.route} (owner ${x.owner_issue})${n(x)}`);
    console.log("\nshared files changed"); for (const x of r.shared) console.log(`  ${x.id}${n(x)}`);
    if (r.merges) {
      console.log("\nneed a hand-made merge");
      for (const m of r.merges) console.log(`  ${m.prs.length > 1 ? `#${m.prs.join(" with #")}` : `#${m.prs[0]} with the base`}: ${m.files.join(", ")}`);
      if (!r.merges.length) console.log("  none");
    }
    console.log(); for (const p of r.problems) console.log(`✗ ${p.code}: ${p.detail}`);
    console.log(r.ok ? "no conflict between the open pull requests" : `${r.problems.length} conflict(s)`);
  }
  process.exitCode = r.ok ? 0 : 1;
}
