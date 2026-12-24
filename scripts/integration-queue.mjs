// Integration queue (#200): what the open pull requests ask of the shared
// files, read from the pull requests themselves. A slot or a runner line that
// is agreed only in a comment is easy to miss, so nothing here reads comments.
//
//   gh api "repos/OWNER/REPO/pulls?state=open&per_page=100&page=1" \
//     --jq '[.[] | {number, state, head: .head.sha}]' > prs.json     (repeat for each page)
//   git fetch origin main '+refs/pull/*/head:refs/remotes/pull/*'
//   node scripts/integration-queue.mjs prs.json [--base origin/main] [--json]
//
// It reports, for the heads in prs.json against the base commit:
//   - slots: which pull requests add each migration, and the next free slot;
//   - runner: suites a pull request adds to test/run.mjs, and suites in the
//     manifest that wait for a runner line ("deferred");
//   - routes: routes a pull request adds to docs/contract-index.json;
//   - shared: which pull requests change each shared integration file.
// Exit 1 on a conflict:
//   slot-collision   two different files, or two versions of one file, for one slot
//   slot-taken       a pull request adds a second file to a slot the base holds
//   slot-unrecorded  an added migration that the pull request's own index does not list
//   base-edited      a pull request changes or removes a migration the base holds
//   route-collision  two pull requests give one new route different owner issues
//   head-unreadable  a listed head is not in this clone (fetch it first)
// Stacked pull requests carry the same file with the same bytes: that is one
// request, not a conflict. It writes nothing and needs no network.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SLOT_FILE = /^(\d{4})_[a-z0-9_]+\.sql$/;
export const SHARED = Object.freeze(["test/run.mjs", "test/manifest.json", "docs/contract-index.json", "worker/index.js", "wrangler.jsonc", "package.json", "_data/nav.yml", "admin/index.html"]);
const isShared = (f) => SHARED.includes(f) || f.startsWith(".github/workflows/");

const routeKey = (r) => `${String(r.method ?? "GET").toUpperCase()} ${r.route}`;
const slotText = (n) => String(n).padStart(4, "0");

/**
 * Pure. base: { migrations: { file: blob }, slots: [planned slot], routes: [{route, method, owner_issue}], deferred: [id], known: [id] in any lane, suites: [id] }
 * prs: [{ number, error? , changed: [path], migrations: { file: blob }, index: { slots: [file], routes }, suites: [id], deferred: [id] }]
 */
export function queue(base, prs) {
  const problems = [], add = (code, detail, numbers) => problems.push({ code, detail, prs: [...new Set(numbers)].sort((a, b) => a - b) });
  const bySlot = new Map(), routes = new Map(), runner = new Map(), waiting = new Map(), shared = new Map();
  const baseSlots = new Map(Object.keys(base.migrations).map((f) => [f.slice(0, 4), f]));
  const baseRoutes = new Set((base.routes ?? []).map(routeKey)), baseSuites = new Set(base.suites ?? []);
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
    if (changed.has("docs/contract-index.json")) for (const r of pr.index?.routes ?? []) {
      const k = routeKey(r); if (baseRoutes.has(k)) continue;
      if (!routes.has(k)) routes.set(k, new Map());
      note(routes.get(k), r.owner_issue ?? "none", pr.number);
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
    const migrations = {};
    for (const line of git("ls-tree", ref, "migrations/").split("\n").filter(Boolean)) {
      const [meta, name] = line.split("\t"), file = name.slice(11);
      if (SLOT_FILE.test(file)) migrations[file] = meta.split(" ")[2];
    }
    const index = json("docs/contract-index.json"), manifest = json("test/manifest.json"), run = show("test/run.mjs") ?? "";
    const list = /const SUITES = \[([\s\S]*?)\n\];/.exec(run)?.[1] ?? "";
    return {
      migrations,
      index: { slots: (index?.migrations ?? []).map((m) => m.file), routes: index?.routes ?? [] },
      deferred: (manifest?.entries ?? []).filter((e) => e.lane === "deferred").map((e) => e.id),
      known: (manifest?.entries ?? []).map((e) => e.id),
      suites: [...list.matchAll(/^\s*\["([^"]+)"/gm)].map((m) => m[1]),
      changed: base ? git("diff", "--name-only", "--no-renames", git("merge-base", base, ref).trim(), ref).split("\n").filter(Boolean) : [],
    };
  } catch (e) { return { error: e instanceof SyntaxError ? "a JSON file does not parse" : "not in this clone, or it shares no commit with the base" }; }
}

export function readQueue(root, list, baseRef) {
  const b = gitFacts(root, baseRef);
  if (b.error) throw new Error(`base ${baseRef}: ${b.error}`);
  const open = list.filter((p) => p.state === undefined || p.state === "open");
  return queue({ migrations: b.migrations, slots: b.index.slots.map((f) => f.slice(0, 4)), routes: b.index.routes, deferred: b.deferred, known: b.known, suites: b.suites },
    open.map((p) => ({ number: p.number, ...gitFacts(root, p.head, baseRef) })));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), bi = args.indexOf("--base"), baseRef = bi > -1 ? args.splice(bi, 2)[1] : "origin/main";
  const asJson = args.includes("--json"), file = args.find((a) => !a.startsWith("--"));
  if (!file || !baseRef) { console.error("usage: node scripts/integration-queue.mjs <prs.json> [--base <ref>] [--json]"); process.exit(2); }
  const r = readQueue(path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), JSON.parse(fs.readFileSync(file, "utf8")), baseRef);
  if (asJson) console.log(JSON.stringify(r, null, 2));
  else {
    const n = (x) => x.prs.length ? ` #${x.prs.join(", #")}` : " (on the base)";
    console.log(`next free migration slot: ${r.next_free_slot}\n\nslots requested`);
    for (const s of r.slots) for (const f of s.files) console.log(`  ${f.file}${n(f)}`);
    console.log("\nrunner lines added"); for (const x of r.runner) console.log(`  ${x.id}${n(x)}`);
    console.log("\nsuites without a runner line"); for (const x of r.waiting) console.log(`  ${x.id}${n(x)}`);
    console.log("\nroutes added to the index"); for (const x of r.routes) console.log(`  ${x.route} (owner ${x.owner_issue})${n(x)}`);
    console.log("\nshared files changed"); for (const x of r.shared) console.log(`  ${x.id}${n(x)}`);
    console.log(); for (const p of r.problems) console.log(`✗ ${p.code}: ${p.detail}`);
    console.log(r.ok ? "no conflict between the open pull requests" : `${r.problems.length} conflict(s)`);
  }
  process.exitCode = r.ok ? 0 : 1;
}
