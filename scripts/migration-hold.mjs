// The migration hold (#82, #1726). While .github/migration-hold.json is on
// main, a pull request that touches migrations/ fails CI verdict. Before this,
// the hold was only a comment on #200, and two merges broke it within a day.
//
// Everything is compared with main as it is now, not with the base commit in
// the event: that one can be old, and a stacked pull request can be pointed at
// main later without a new run.
//
// The hold ends in a pull request that removes the marker and nothing else,
// once the D1 evidence on it passes the release gate.
//
// holdProblems is pure. readHold takes api(path) and the checkout.
//
// It acts on new runs only: a verdict from before the hold stays green. It is
// also read from the pull request's own checkout, like every other rule of
// CI verdict, so a change to this file needs a look in review.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export const HOLD_FILE = ".github/migration-hold.json";
export const EVIDENCE_FILE = "release/d1-evidence.json";
const DIR = "migrations/";
const FILES_LIMIT = 300; // The compare API lists no more files than this.
const LIST_LIMIT = 1000; // The contents API lists no more entries than this.

/**
 * main:   { held: boolean, migrations: { name: blob } } as on main now
 * tree:   { held: boolean, migrations: { name: blob } } as this pull request leaves it
 * files:  [{ filename, previous_filename? }] changed by this pull request
 * evidence: null when the evidence passes the release gate, else why not
 */
export function holdProblems({ main, tree, files, evidence }) {
  if (!main.held) return [];
  const problems = [], p = (code, detail) => problems.push({ code, detail });
  const changed = new Set(files.flatMap((f) => [f.filename, f.previous_filename]).filter(Boolean));
  const touched = new Set([...changed].filter((f) => f.startsWith(DIR)).map((f) => f.slice(DIR.length)));
  for (const [name, blob] of Object.entries(tree.migrations)) if (main.migrations[name] !== blob) touched.add(name);
  // A branch from before the last migration does not have it yet: no change.
  for (const name of [...touched]) if (!changed.has(DIR + name) && !(name in tree.migrations)) touched.delete(name);
  if (touched.size) p("migration-hold", `no migration may merge while ${HOLD_FILE} is on main: ${[...touched].sort().join(", ")}. This is not a fault of the change; it waits for the end of the hold (#82).`);
  if (!tree.held && changed.has(HOLD_FILE)) {
    const others = [...changed].filter((f) => f !== HOLD_FILE).sort();
    if (others.length) p("hold-removed-with-other-changes", `the pull request that removes ${HOLD_FILE} changes nothing else: ${others.join(", ")}`);
    if (evidence) p("hold-removed-without-evidence", evidence);
  }
  return problems;
}

/** The release gate on the evidence in this checkout: null when it passes, else its answer. */
export function evidenceProblem(root) {
  const r = spawnSync(process.execPath, [path.join(root, "scripts/release-schema-gate.mjs"), "--manifest", EVIDENCE_FILE, "--max-age-hours", "168", "--require"], { cwd: root, encoding: "utf8" });
  if (r.status === 0) return null;
  return `${EVIDENCE_FILE} does not pass the release gate: ${`${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n")[0].slice(0, 300) || "no answer"}`;
}

/** Problems of the hold for one pull request or queue commit. A read that fails is a problem too. */
export async function readHold({ api, repo, head, root }) {
  try {
    if (!head) throw new Error("the event names no head commit");
    const names = await api(`/repos/${repo}/contents/.github?ref=main`);
    if (!Array.isArray(names) || !names.some((f) => f.name === "ci-verdict.json")) throw new Error("the list of .github/ on main is not complete");
    if (!names.some((f) => `.github/${f.name}` === HOLD_FILE)) return [];
    const list = await api(`/repos/${repo}/contents/migrations?ref=main`);
    if (!Array.isArray(list) || !list.length || list.length >= LIST_LIMIT) throw new Error("the list of migrations on main is not complete");
    const { files } = await api(`/repos/${repo}/compare/main...${head}`);
    if (!Array.isArray(files) || files.length >= FILES_LIMIT) throw new Error(`the list of changed files is not complete (${files?.length ?? "none"}); during the hold, split a change of ${FILES_LIMIT} files or more`);
    const tree = {};
    for (const line of execFileSync("git", ["ls-tree", "HEAD", DIR], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean)) {
      const [meta, file] = line.split("\t");
      tree[file.slice(DIR.length)] = meta.split(" ")[2];
    }
    if (!Object.keys(tree).length) throw new Error("this checkout has no migrations");
    const held = fs.existsSync(path.join(root, HOLD_FILE));
    return holdProblems({
      main: { held: true, migrations: Object.fromEntries(list.map((f) => [f.name, f.sha])) },
      tree: { held, migrations: tree }, files,
      evidence: held ? null : evidenceProblem(root),
    });
  } catch (e) { return [{ code: "hold-unreadable", detail: e.message }]; }
}
