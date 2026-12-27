#!/usr/bin/env node
// Does this pull request need the browser jobs of tests.yml? (#1729)
//
//   node scripts/browser-scope.mjs [--event <name>]      (default: $GITHUB_EVENT_NAME)
//
// It prints `browser=skip` only when every changed file is an internal document
// that no page is built from and no browser step reads. In every other case,
// and whenever the change cannot be read, it prints `browser=run` and still
// exits 0: a doubt costs runner time, never a check.
//
// The changed files are the difference between the pull request's merge commit
// and its first parent, which is the base as GitHub merged it. The checkout
// needs fetch-depth: 2. "Tests result" accepts a skipped browser job only when
// this job succeeded and said `skip` (test/browser-scope.mjs runs that step).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Folders whose files are never published (`exclude` in _config.yml, NEVER in test/site-build.mjs). Only their .md files count: data files there are read by code. */
export const INTERNAL = Object.freeze(["docs/", "_changelog/"]);
/** Documents that a browser step reads, or that code it runs names. test/browser-scope.mjs finds a missing one. */
export const READ_BY_BROWSER = Object.freeze([
  "docs/api/", "docs/data-contracts/", "docs/design/", "docs/intel/", "docs/models/", "docs/release-evidence/",
  "docs/api-migration.md",
  "_changelog/1115-stress-benchmarks.md", // test/intel-stress-benchmarks.mjs
]);

export const isInternal = (f) => f.endsWith(".md") && INTERNAL.some((d) => f.startsWith(d)) && !READ_BY_BROWSER.some((d) => f === d || (d.endsWith("/") && f.startsWith(d)));

/** Pure. files: changed paths, or null when they could not be read. */
export function decide({ event, files }) {
  const run = (reason) => ({ browser: "run", reason });
  if (event !== "pull_request") return run(`every check runs on ${event || "an unknown event"}`);
  if (!Array.isArray(files)) return run("the changed files could not be read");
  if (!files.length) return run("no changed file was found");
  const other = files.filter((f) => typeof f !== "string" || !isInternal(f));
  if (other.length) return run(`${other.length} of ${files.length} changed file(s) can affect a page or a browser step, first: ${String(other[0])}`);
  return { browser: "skip", reason: `all ${files.length} changed file(s) are internal documents that no page or browser step uses` };
}

/** Changed paths of the merge commit at HEAD, both names of a rename; null when HEAD is not a merge of two commits. */
export function changedFiles(cwd = process.cwd()) {
  const git = (...a) => execFileSync("git", a, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const parents = git("cat-file", "-p", "HEAD").split("\n\n")[0].split("\n").filter((l) => l.startsWith("parent "));
  if (parents.length !== 2) return null;
  return git("diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD").split("\0").filter(Boolean);
}

function main(argv, env = process.env) {
  const i = argv.indexOf("--event");
  const event = i >= 0 ? argv[i + 1] : env.GITHUB_EVENT_NAME;
  let files = null;
  try { files = changedFiles(); } catch (e) { console.log(`::warning title=browser scope::${String(e.message || e).split("\n")[0]}`); }
  const d = decide({ event, files });
  const line = d.browser === "skip" ? "Browser jobs skipped" : "Browser jobs run";
  console.log(`browser=${d.browser}\n${line}: ${d.reason}`);
  if (env.GITHUB_OUTPUT) fs.appendFileSync(env.GITHUB_OUTPUT, `browser=${d.browser}\n`);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### ${line}\n\n${d.reason.replace(/[`|<>]/g, "")}\n`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
