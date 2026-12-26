// Which open pull requests can merge now (#1724, #1725). It reads saved API
// answers and the fetched heads. It merges nothing and changes nothing.
//
//   gh api "repos/OWNER/REPO/pulls?state=open&per_page=100&page=1" \
//     --jq '[.[] | {number, draft, base: .base.ref, ref: .head.ref, head: .head.sha}]' > prs.json     (repeat for each page)
//   for sha in $(jq -r '.[].head' prs.json); do gh api "repos/OWNER/REPO/commits/$sha/check-runs?check_name=CI%20verdict&per_page=100" \
//     --jq '.check_runs[] | {head: .head_sha, id, name, status, conclusion}'; done | jq -s . > checks.json
//   git fetch origin main '+refs/pull/*/head:refs/remotes/pull/*'
//   node scripts/pr-queue.mjs prs.json checks.json [--base origin/main] [--json]
//
// ready    CI verdict succeeded on this very head, and nothing below applies
// waiting  no finished CI verdict on this head
// refused  with one reason or more:
//   head-unreadable  the head is not in this clone (fetch it first)
//   landed           main already has every commit of it
//   draft            its author has not released it
//   migration        it brings a migration that main does not have
//   conflict         git cannot merge it with main
//   contained        another pull request that could merge has all its commits
//   stacked          it is aimed at the branch of another open pull request
//   stale-base       it is aimed at a branch that no open pull request has
//   verdict          CI verdict finished on this head, without success
// Ready means ready alone: test the list together before merging it, and see
// scripts/integration-queue.mjs --merges for conflicts between two of them.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gitFacts, mergeConflicts } from "./integration-queue.mjs";

export const VERDICT = "CI verdict";
const MAIN = "main";

/** The newest CI verdict on exactly this head: "success", another conclusion, or null while there is none. */
export function verdictOf(head, checks) {
  const run = checks.filter((c) => c.head === head && c.name === VERDICT).sort((a, b) => b.id - a.id)[0];
  return run && run.status === "completed" ? run.conclusion ?? "none" : null;
}

/**
 * Pure. prs: [{ number, draft, base, ref, head, error?, migrations: [file], conflicts: [file], within: [number], landed: boolean }]
 * where `within` names the open pull requests that hold every commit of this one.
 */
export function classify(prs, checks) {
  const refs = new Map(prs.map((p) => [p.ref, p.number])), out = new Map();
  for (const p of prs) {
    const reasons = [], add = (code, detail) => reasons.push({ code, detail });
    if (p.error) add("head-unreadable", p.error);
    if (p.landed) add("landed", "main has all its commits");
    if (p.draft !== false) add("draft", p.draft ? "marked as a draft" : "the list does not say whether it is a draft");
    if (p.migrations?.length) add("migration", p.migrations.join(", "));
    if (p.conflicts?.length) add("conflict", p.conflicts.join(", "));
    if (p.base !== MAIN) refs.has(p.base) ? add("stacked", `on #${refs.get(p.base)}`) : add("stale-base", String(p.base));
    out.set(p.number, { number: p.number, verdict: verdictOf(p.head, checks), reasons });
  }
  const blocked = new Set([...out.values()].filter((r) => r.reasons.length).map((r) => r.number));
  for (const p of prs) {
    // The upper part of a stack is refused above, so the lower part does not
    // count as contained in it. Two pull requests with the same head hold each
    // other: the older number stays.
    const larger = (p.within ?? []).filter((n) => !blocked.has(n)).filter((n) => {
      const o = prs.find((x) => x.number === n);
      return o && (o.head !== p.head || n < p.number);
    });
    if (larger.length) out.get(p.number).reasons.push({ code: "contained", detail: `in #${larger.join(", #")}` });
  }
  return [...out.values()].map((r) => {
    if (r.verdict !== null && r.verdict !== "success") r.reasons.push({ code: "verdict", detail: r.verdict });
    return { ...r, state: r.reasons.length ? "refused" : r.verdict === "success" ? "ready" : "waiting" };
  }).sort((a, b) => a.number - b.number);
}

/** The git facts classify needs, for each listed pull request. */
export function readFacts(root, list, baseRef) {
  const base = gitFacts(root, baseRef);
  if (base.error) throw new Error(`base ${baseRef}: ${base.error}`);
  const facts = new Map(list.map((p) => [p.number, gitFacts(root, p.head, baseRef)]));
  const good = list.filter((p) => !facts.get(p.number).error);
  // The commits each head has and the base does not.
  const own = new Map(good.map((p) => [p.number, new Set(execFileSync("git", ["rev-list", `${baseRef}..${p.head}`], { cwd: root, encoding: "utf8", maxBuffer: 64 << 20 }).split("\n").filter(Boolean))]));
  return list.map((p) => {
    const f = facts.get(p.number);
    if (f.error) return { ...p, error: f.error };
    return {
      ...p,
      migrations: f.changed.filter((x) => x.startsWith("migrations/")).map((x) => x.slice("migrations/".length)).filter((x) => f.migrations[x] !== base.migrations[x] || !(x in base.migrations)).sort(),
      conflicts: mergeConflicts(root, [{ number: p.number, head: p.head }], baseRef).flatMap((m) => m.files),
      within: good.filter((o) => o.number !== p.number && own.get(o.number).has(p.head)).map((o) => o.number),
      landed: own.get(p.number).size === 0,
    };
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), bi = args.indexOf("--base"), baseRef = bi > -1 ? args.splice(bi, 2)[1] : "origin/main";
  const asJson = args.includes("--json"), [prsFile, checksFile] = args.filter((a) => !a.startsWith("--"));
  if (!prsFile || !checksFile || !baseRef) { console.error("usage: node scripts/pr-queue.mjs <prs.json> <checks.json> [--base <ref>] [--json]"); process.exit(2); }
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), read = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
  const rows = classify(readFacts(root, read(prsFile), baseRef), read(checksFile));
  if (asJson) console.log(JSON.stringify(rows, null, 2));
  else for (const state of ["ready", "waiting", "refused"]) {
    const of = rows.filter((r) => r.state === state);
    console.log(`${state} (${of.length})`);
    for (const r of of) console.log(`  #${r.number}${r.reasons.length ? `  ${r.reasons.map((x) => `${x.code}: ${x.detail}`).join("; ")}` : ""}`);
  }
}
