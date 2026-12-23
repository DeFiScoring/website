#!/usr/bin/env node
/* Build the frozen repair-replay corpus (INT-042, #1110) from local git history.
 *
 *   node tools/intel/replay/build-corpus.mjs --issues <issues.json> [--at <rev>] [--repo <dir>] [--write]
 *   node tools/intel/replay/build-corpus.mjs --check [--repo <dir>]
 *
 * Internal engineering-intelligence tooling; offline. Inputs are this
 * repository's own non-merge commits in the fixed range BASE..--at (default
 * the audited commit; --ancestry-path, so only descendants of BASE) and a
 * snapshot of its issue titles (number, title, created_at only).
 *
 * The range is explicit so that the frozen data does not depend on clone
 * depth. BASE itself is excluded: in a shallow clone it is a graft root, and
 * git reports its whole tree as its change (339 files here), which would make
 * it a fake repair. The build refuses when BASE is missing or when any commit
 * in the range is itself a shallow graft (its parents not present).
 *
 * Writes four files under tools/intel/replay/data/, kept apart on purpose:
 *   corpus.json      repair records (commits that touch worker/): what a
 *                    retriever may read, each with its commit time
 *   cases.json       held-out queries: the issue title written before the fix,
 *                    and the cutoff (the fixing commit's time). No fix commit,
 *                    no gold files.
 *   answer-key.json  per case: fix commit and gold files, plus a canary
 *                    string. Only the evaluator reads it; the retriever runs
 *                    in a process that is not allowed to.
 *   issues.json      the issue-title snapshot, reduced to the issues used.
 *
 * A case is a non-merge commit that touches worker/ and whose subject names
 * exactly one issue (not a pull request) created before the commit. The split
 * (tune / heldout) is decided by the SHA-256 of the issue number, so every
 * case of one issue lands on the same side.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../../..");
export const DATA_DIR = path.join(HERE, "data");
export const AUDITED = "681edb54f7464e1d98710e9273fdd44efe4f5d99";
export const BASE = "fe61a09bd530068f0d98c868c6a81aea9ea6a888"; // excluded; see above
const sha = (s) => createHash("sha256").update(s).digest("hex");
const iso = (t) => new Date(t * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
export const splitOf = (issue) => (parseInt(sha("int042-split:" + issue).slice(0, 2), 16) < 64 ? "tune" : "heldout");
/** Commits on the ancestry path BASE..AUDITED, counted in a full clone. Fewer means the history is cut. */
export const RANGE_COMMITS = 3183;
export const CANARY = "INTEL-CANARY-" + sha("int042-canary:" + AUDITED).slice(0, 24);
const SOURCE = (f) => f.startsWith("worker/");
// Binary and image assets carry no text a query can match, and retina asset names
// (with an at-sign before "2x") look like addresses to the intelligence tree's privacy scan.
const TEXTUAL = (f) => !/\.(png|jpe?g|webp|gif|svg|ico|avif|woff2?|ttf|otf|pdf|zip|gz)$/i.test(f) && !f.includes("@");

const git = (repo, args) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 1 << 28 });

/** Commits in BASE..at (descendants of BASE only). { commits } or { error }. */
export function readHistory(at = AUDITED, repo = REPO_ROOT, base = BASE) {
  for (const rev of [base, at]) if (git(repo, ["cat-file", "-e", rev + "^{commit}"]).status !== 0) return { error: `revision ${rev.slice(0, 12)} is not in the local history` };
  const range = git(repo, ["rev-list", "--ancestry-path", `${base}..${at}`]);
  if (range.status !== 0) return { error: "git rev-list failed" };
  const inRange = new Set(range.stdout.split("\n").filter(Boolean));
  const shallowFile = git(repo, ["rev-parse", "--git-path", "shallow"]).stdout.trim();
  const shallowPath = path.isAbsolute(shallowFile) ? shallowFile : path.join(repo, shallowFile);
  const grafts = fs.existsSync(shallowPath) ? fs.readFileSync(shallowPath, "utf8").split("\n").filter(Boolean) : [];
  const cut = grafts.filter((h) => inRange.has(h));
  if (cut.length) return { error: `history is cut inside the range (shallow graft ${cut[0].slice(0, 12)}); fetch more history` };
  // A graft can cut the path to the base and stay out of the range itself, which leaves too few commits, or none.
  const expected = base === BASE && at === AUDITED ? RANGE_COMMITS : null;
  if (!inRange.size || (expected !== null && inRange.size !== expected)) return { error: `history is cut: ${inRange.size} commits in the range${expected === null ? "" : `, not ${expected}`}; fetch more history` };
  const r = git(repo, ["log", "--ancestry-path", `${base}..${at}`, "--no-merges", "--format=@@%H%x09%ct%x09%s", "--name-only"]);
  if (r.status !== 0) return { error: "git log failed" };
  const commits = [];
  let cur = null;
  for (const l of r.stdout.split("\n")) {
    if (l.startsWith("@@")) { const [h, t, ...s] = l.slice(2).split("\t"); cur = { commit: h, t: Number(t), subject: s.join("\t"), files: [] }; commits.push(cur); }
    else if (l && cur) cur.files.push(l);
  }
  return { commits, range_commits: inRange.size };
}
/** Back-compatible: the commits, or null when the history is not usable. */
export function readCommits(at = AUDITED, repo = REPO_ROOT) { return readHistory(at, repo).commits || null; }

export function build(commits, issues) {
  const byN = new Map(issues.map((i) => [i.n, i]));
  const repairs = commits.filter((c) => c.files.some(SOURCE)).sort((a, b) => a.t - b.t || (a.commit < b.commit ? -1 : 1));
  const refs = (s) => [...new Set([...s.matchAll(/#(\d{1,6})\b/g)].map((m) => Number(m[1])))];
  const records = repairs.map((c) => ({
    id: "rp1:" + c.commit, commit: c.commit, time: iso(c.t), subject: c.subject,
    files: [...new Set(c.files.filter(TEXTUAL))].sort(), issues: refs(c.subject).filter((n) => byN.has(n)).map((n) => "#" + n),
  }));
  const cases = [], key = {};
  let seq = 0;
  for (const c of repairs) {
    const ns = refs(c.subject).filter((n) => byN.has(n));
    if (ns.length !== 1) continue;
    const iss = byN.get(ns[0]);
    if (Date.parse(iss.created_at) >= c.t * 1000) continue; // the query must predate the fix
    const id = "case-" + String(++seq).padStart(4, "0");
    cases.push({ id, issue: "#" + iss.n, query: iss.title, cutoff: iso(c.t), split: splitOf(iss.n) });
    key[id] = { fix_commit: c.commit, gold_files: [...new Set(c.files.filter(SOURCE))].sort() };
  }
  const used = new Set(cases.map((c) => Number(c.issue.slice(1))));
  for (const r of records) for (const i of r.issues) used.add(Number(i.slice(1)));
  return {
    corpus: { schema: "intel.repair-corpus/1", audited_commit: AUDITED, range: `${BASE}..${AUDITED} (ancestry path, base excluded)`, knowledge_state: "knowledge-candidate",
      note: "Commits from this repository's history that touch worker/. Evaluation corpus only; not admitted knowledge (INT-025).", records },
    cases: { schema: "intel.replay-cases/1", audited_commit: AUDITED, split_rule: "sha256('int042-split:'+issue) first byte < 64 -> tune, else heldout", cases },
    answerKey: { schema: "intel.replay-answer-key/1", audited_commit: AUDITED, canary: CANARY,
      relevance: "a retrieved record is relevant when it touched at least one gold file (worker/ files changed by the fixing commit)", cases: key },
    issues: { schema: "intel.issue-title-snapshot/1", fetched: "2026-12-19 via GitHub REST issues list (state=all); number, title and created_at only",
      issues: issues.filter((i) => used.has(i.n)).sort((a, b) => a.n - b.n) },
  };
}

const FILES = { corpus: "corpus.json", cases: "cases.json", answerKey: "answer-key.json", issues: "issues.json" };
// One record per line keeps the frozen files small and diffs readable.
const dump = (o) => "{\n" + Object.entries(o).map(([k, v]) => {
  const val = Array.isArray(v) ? "[\n" + v.map((x) => "  " + JSON.stringify(x)).join(",\n") + "\n ]"
    : v && typeof v === "object" ? "{\n" + Object.entries(v).map(([a, b]) => "  " + JSON.stringify(a) + ": " + JSON.stringify(b)).join(",\n") + "\n }"
    : JSON.stringify(v);
  return " " + JSON.stringify(k) + ": " + val;
}).join(",\n") + "\n}\n";

async function main(argv) {
  let issuesPath = path.join(DATA_DIR, "issues.json"), at = AUDITED, repo = REPO_ROOT, write = false, check = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--issues") issuesPath = argv[++i];
    else if (a === "--at") at = argv[++i];
    else if (a === "--repo") repo = path.resolve(argv[++i]);
    else if (a === "--write") write = true;
    else if (a === "--check") check = true;
    else { console.error(`unknown argument ${a}`); return 2; }
  }
  const raw = JSON.parse(fs.readFileSync(issuesPath, "utf8"));
  const issues = Array.isArray(raw) ? raw : raw.issues;
  const h0 = readHistory(at, repo);
  if (h0.error) { console.error(h0.error); return 1; }
  const out = build(h0.commits, issues);
  if (check) {
    const diff = Object.entries(FILES).filter(([k, f]) => fs.readFileSync(path.join(DATA_DIR, f), "utf8") !== dump(out[k])).map(([, f]) => f);
    console.log(diff.length ? `differs: ${diff.join(", ")}` : "committed data matches a rebuild from local history");
    return diff.length ? 1 : 0;
  }
  if (write) for (const [k, f] of Object.entries(FILES)) fs.writeFileSync(path.join(DATA_DIR, f), dump(out[k]));
  const h = out.cases.cases.filter((c) => c.split === "heldout");
  console.log(`records ${out.corpus.records.length}, cases ${out.cases.cases.length} (heldout ${h.length}, tune ${out.cases.cases.length - h.length}), issues ${out.issues.issues.length}${write ? ", written" : ""}`);
  return 0;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
