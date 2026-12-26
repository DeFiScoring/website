#!/usr/bin/env node
/* State of every rejected-solution record at a revision (INT-041, #1109).
 *
 *   node tools/intel/memory/status.mjs [--at <rev>] [--now <ISO>] [--reversed <ref>]... [--dir <records>] [--json]
 *
 * Builds the evaluation context from the local git history only (offline):
 * the SHA-256 of each file a record names, as it is at --at (default HEAD),
 * and dependency versions from package-lock.json at that revision. Prints each
 * record's state: active, stale (revalidate) or invalidated (retired). Exit 0
 * when every record is valid; 1 when any record fails validation; 2 on bad
 * arguments. A stale or invalidated rejection is never turned into guidance.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateRejected, evaluateRejection, sha256Hex } from "./negative-knowledge.mjs";
import { GIT_ENV } from "../code/snapshot.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../../..");
export const RECORD_DIR = path.join(HERE, "rejected");

function gitShow(rev, p, repo) {
  const r = spawnSync("git", ["-C", repo, "show", `${rev}:${p}`], { encoding: "buffer", maxBuffer: 256 << 20, env: { ...process.env, ...GIT_ENV } });
  return r.status === 0 ? r.stdout : null;
}
export function fileDigestAt(rev, p, repo = REPO_ROOT) {
  const b = gitShow(rev, p, repo);
  return b === null ? null : sha256Hex(b);
}
export function dependencyVersionAt(rev, name, repo = REPO_ROOT) {
  const b = gitShow(rev, "package-lock.json", repo);
  if (!b) return undefined;
  try { return JSON.parse(b.toString("utf8")).packages?.["node_modules/" + name]?.version; } catch { return undefined; }
}
export function resolveRev(rev, repo = REPO_ROOT) {
  const r = spawnSync("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  return r.status === 0 ? r.stdout.trim() : null;
}
export function contextAt(records, { at = "HEAD", now, reversed = [], fixtures = {}, repo = REPO_ROOT } = {}) {
  const files = Object.create(null), dependencies = Object.create(null);
  // A revision that is not in the local history (or a shallow clone) leaves
  // the context unknown, which evaluates as stale; never as "deleted".
  if (!resolveRev(at, repo)) return { files, dependencies, reversed, fixtures, now, revision: null };
  for (const r of records) {
    for (const f of r.context?.files || []) if (!(f.path in files)) files[f.path] = fileDigestAt(at, f.path, repo);
    for (const n of Object.keys(r.context?.dependencies || {})) if (!(n in dependencies)) { const v = dependencyVersionAt(at, n, repo); if (v !== undefined) dependencies[n] = v; }
  }
  return { files, dependencies, reversed, fixtures, now };
}
export function loadRecords(dir = RECORD_DIR) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()
    .map((f) => ({ file: path.join(dir, f), record: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) }));
}

async function main(argv) {
  let at = "HEAD", now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z"), json = false, dir = RECORD_DIR;
  const reversed = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--at") at = argv[++i];
    else if (a === "--now") now = argv[++i];
    else if (a === "--reversed") reversed.push(argv[++i]);
    else if (a === "--json") json = true;
    else if (a === "--dir") dir = path.resolve(argv[++i]);
    else { console.error(`unknown argument ${a}`); return 2; }
  }
  const items = loadRecords(dir);
  const ctx = contextAt(items.map((x) => x.record), { at, now, reversed });
  const rows = items.map(({ file, record }) => {
    const problems = validateRejected(record);
    if (problems.length) return { file: path.basename(file), id: record.id ?? null, valid: false, problems };
    return { file: path.basename(file), id: record.id, valid: true, ...evaluateRejection(record, ctx) };
  });
  if (json) console.log(JSON.stringify({ schema: "intel.rejected-status/1", at, now, rows }, null, 1));
  else for (const r of rows) console.log(r.valid ? `${r.state.padEnd(12)} ${r.file}  ${r.reasons.map((x) => `${x.kind}:${x.outcome}`).join(" ")}` : `INVALID      ${r.file}  ${r.problems.join("; ")}`);
  return rows.every((r) => r.valid) ? 0 : 1;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));
