#!/usr/bin/env node
/* Replay regression fixtures against historical revisions (INT-040, #1108).
 *
 *   node tools/intel/regression/replay.mjs [--fixture <file>]... [--head <rev>|--no-head] [--json]
 *
 * With no --fixture, every tools/intel/regression/fixtures/*.json is replayed.
 * For each fixture and each of its revisions (failing, fixing, and the head
 * revision, HEAD by default) the runner:
 *   1. checks the commit is in the local history (offline; never fetches);
 *   2. materialises package.json plus subject.tree_paths with `git archive`
 *      into a fresh scratch directory, links node_modules read-only by symlink;
 *   3. runs the probe in a fresh Node process with test/lib/net-guard.mjs
 *      preloaded, a minimal environment (PATH only) and a timeout;
 *   4. compares the probe output with the fixture's independent expected output.
 * The verdict comes from fixture.mjs verdictFor(). Exit status: 0 when every
 * fixture is reproduced, open or pending; 1 on any other verdict; 2 on bad
 * arguments. Pending fixtures are not run and never count as a pass.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { validateFixture, verdictFor, VERDICTS, sha256Hex } from "./fixture.mjs";
import { GIT_ENV } from "../code/snapshot.mjs";
import { tokenize } from "../code/js-parse.mjs";
import { isProsePath, isTestPath } from "../lib/repair-patterns.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "../../..");
export const FIXTURE_DIR = path.join(HERE, "fixtures");
const PROBE_HOST = path.join(HERE, "probe-host.mjs");
const NET_GUARD = path.join(REPO_ROOT, "test/lib/net-guard.mjs");
const OK_VERDICTS = new Set([VERDICTS.REPRODUCED, VERDICTS.OPEN, VERDICTS.PENDING]);

function git(args, opts = {}) {
  return spawnSync("git", ["-C", opts.repo || REPO_ROOT, ...args], { encoding: opts.encoding ?? "utf8", maxBuffer: 256 << 20, input: opts.input, env: { ...process.env, ...GIT_ENV } });
}

export function resolveCommit(rev, repo = REPO_ROOT) {
  const r = git(["rev-parse", "--verify", "--quiet", rev + "^{commit}"], { repo });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** "after" when `failing` is an ancestor of `fixing`, "not_after" when it is not, null when a shallow history cannot tell. */
export function revisionOrder(failing, fixing, repo = REPO_ROOT) {
  const r = git(["merge-base", "--is-ancestor", failing, fixing], { repo });
  if (r.status === 0) return "after";
  return r.status === 1 && git(["rev-parse", "--is-shallow-repository"], { repo }).stdout.trim() === "false" ? "not_after" : null;
}

// A line break after these words, or before ++ and --, changes what the program does.
const LINE_ENDS_IT = new Set(["return", "throw", "break", "continue", "yield", "async"]);
/** True when two versions of a JavaScript file differ in nothing but comments and layout. Unreadable text counts as different. */
export function sameProgram(before, after) {
  const read = (text) => {
    const { tokens, errors } = tokenize(text);
    return errors.length ? null : JSON.stringify(tokens.map((t, i) => [t.t, text.slice(t.s, t.e), (LINE_ENDS_IT.has(tokens[i - 1]?.v) || t.v === "++" || t.v === "--") && !!t.nl]));
  };
  const a = read(before);
  return a !== null && a === read(after);
}

/** True when the fixing revision itself changes what a file the probe loads does, tests aside; null when git cannot tell. */
export function changesSubject(fixture, repo = REPO_ROOT) {
  const { fixing } = fixture.revisions;
  const commentsOnly = (p) => {
    if (!/\.[cm]?js$/.test(p)) return false;
    const [a, b] = [fixing + "^1", fixing].map((rev) => git(["show", `${rev}:${p}`], { repo }));
    return a.status === 0 && b.status === 0 && sameProgram(a.stdout, b.stdout);
  };
  const r = git(["diff-tree", "-r", "-z", "--no-commit-id", "--name-only", "--no-renames", fixing + "^1", fixing, "--", ...fixture.subject.paths, ...fixture.subject.tree_paths], { repo });
  return r.status === 0 ? r.stdout.split("\0").some((p) => p && !isTestPath(p) && !isProsePath(p) && !commentsOnly(p)) : null;
}

/** Materialise a revision's tree paths into a fresh directory. */
export function materialise(rev, treePaths, { repo = REPO_ROOT, scratch = os.tmpdir() } = {}) {
  const commit = resolveCommit(rev, repo);
  if (!commit) return { ok: false, error_kind: "revision_unavailable" };
  const ar = git(["archive", "--format=tar", commit, "--", "package.json", ...treePaths], { repo, encoding: "buffer" });
  if (ar.status !== 0) return { ok: false, error_kind: "tree_path_missing", commit };
  const dir = fs.mkdtempSync(path.join(scratch, "rf-"));
  const tx = spawnSync("tar", ["-x", "-C", dir], { input: ar.stdout });
  if (tx.status !== 0) { fs.rmSync(dir, { recursive: true, force: true }); return { ok: false, error_kind: "extract_failed", commit }; }
  const nm = path.join(repo, "node_modules");
  try { if (fs.existsSync(nm)) fs.symlinkSync(nm, path.join(dir, "node_modules"), "dir"); }
  catch { fs.rmSync(dir, { recursive: true, force: true }); return { ok: false, error_kind: "extract_failed", commit }; }
  return { ok: true, commit, dir };
}

/* The probe runs under Node's permission model: it may read only the replay
 * tree, the dependencies it links to, the probe itself and the two host files;
 * it may not write files, spawn processes or start workers. net-guard refuses
 * sockets. The result line carries a per-run nonce passed on stdin (the probe
 * never sees it), and the last such line wins, so stdout written by the probe
 * or by subject code cannot forge an observation. */
export function runProbe(probeAbs, dir, input, { timeoutMs = 30000, repo = REPO_ROOT } = {}) {
  const nonce = randomBytes(16).toString("hex");
  const reads = [dir, probeAbs, PROBE_HOST, NET_GUARD, path.join(REPO_ROOT, "worker/lib/evidence.js")]; // net-guard imports evidence.js
  const nm = path.join(repo, "node_modules");
  if (fs.existsSync(nm)) reads.push(nm, fs.realpathSync(nm));
  const r = spawnSync(process.execPath, ["--no-warnings", "--permission", ...reads.map((x) => "--allow-fs-read=" + x),
    "--import", pathToFileURL(NET_GUARD).href, PROBE_HOST, probeAbs, dir], {
    cwd: dir, input: JSON.stringify({ nonce, input: input ?? null }), encoding: "utf8", timeout: timeoutMs,
    env: { PATH: process.env.PATH || "/usr/bin:/bin", ...(process.env.RF_DEBUG === "1" ? { RF_DEBUG: "1" } : {}) },
  });
  if (process.env.RF_DEBUG === "1" && r.stderr) process.stderr.write(r.stderr);
  if (r.error && r.error.code === "ETIMEDOUT") return { ok: false, error_kind: "timeout" };
  const tag = `RF-RESULT ${nonce} `;
  const line = (r.stdout || "").split("\n").filter((l) => l.startsWith(tag)).pop();
  if (!line) return { ok: false, error_kind: "probe_crash", exit: r.status };
  let res;
  try { res = JSON.parse(line.slice(tag.length)); } catch { return { ok: false, error_kind: "probe_crash", exit: r.status }; }
  // net-guard marks the process failed when anything tried to open a socket;
  // a probe that reached for the network did not produce a valid observation.
  if (res.ok && r.status !== 0 && /net-guard/.test(r.stderr || "")) return { ok: false, error_kind: "network_attempt" };
  if (res.ok && r.status !== 0) return { ok: false, error_kind: "probe_crash", exit: r.status };
  return res;
}

export const probeDigest = (probeAbs) => { try { return sha256Hex(fs.readFileSync(probeAbs)); } catch { return null; } };

function observe(fixture, rev, opts) {
  if (rev == null) return null;
  const m = materialise(rev, fixture.subject.tree_paths, opts);
  if (!m.ok) return { ok: false, error_kind: m.error_kind, revision: m.commit || rev };
  try {
    const o = runProbe(path.join(opts.repo || REPO_ROOT, fixture.subject.probe), m.dir, fixture.input, { timeoutMs: opts.timeoutMs, repo: opts.repo || REPO_ROOT });
    return { ...o, revision: m.commit };
  } finally {
    fs.rmSync(m.dir, { recursive: true, force: true });
  }
}

/** Replay one fixture. Returns { slug, id, verdict, reason, observations }. */
export function replayFixture(fixture, { head = "HEAD", repo = REPO_ROOT, scratch, timeoutMs } = {}) {
  const problems = validateFixture(fixture);
  if (problems.length) return { slug: fixture?.slug ?? null, id: fixture?.id ?? null, verdict: VERDICTS.INVALID, reason: "invalid_record", problems };
  const ownScratch = !scratch;
  const opts = { repo, scratch: scratch || fs.mkdtempSync(path.join(os.tmpdir(), "rf-scratch-")), timeoutMs };
  const obs = { failing: null, fixing: null, head: null };
  try {
    if (fixture.reproducibility.declared !== "pending") {
      if (probeDigest(path.join(repo, fixture.subject.probe)) !== fixture.subject.probe_sha256) obs.probe_changed = true;
      else {
        obs.failing = observe(fixture, fixture.revisions.failing, opts);
        obs.fixing = observe(fixture, fixture.revisions.fixing, opts);
        if (fixture.revisions.fixing) {
          obs.order = revisionOrder(fixture.revisions.failing, fixture.revisions.fixing, repo);
          obs.fix_changes_subject = changesSubject(fixture, opts.repo);
          obs.parent = observe(fixture, fixture.revisions.fixing + "^1", opts);
        }
        obs.head = head ? observe(fixture, head, opts) : null;
      }
    }
  } finally {
    if (ownScratch) fs.rmSync(opts.scratch, { recursive: true, force: true });
  }
  const v = verdictFor(fixture, obs);
  return { slug: fixture.slug, id: fixture.id, ...v, observations: obs };
}

export function loadFixtures(dir = FIXTURE_DIR) {
  return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()
    .map((f) => ({ file: path.join(dir, f), fixture: JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) }));
}

async function main(argv) {
  const files = [];
  let head = "HEAD", json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--fixture") files.push(argv[++i]);
    else if (a === "--head") head = argv[++i];
    else if (a === "--no-head") head = null;
    else if (a === "--json") json = true;
    else { console.error(`unknown argument ${a}`); return 2; }
  }
  const items = files.length ? files.map((f) => ({ file: f, fixture: JSON.parse(fs.readFileSync(f, "utf8")) })) : loadFixtures();
  const results = items.map(({ file, fixture }) => ({ file: path.relative(REPO_ROOT, path.resolve(file)), ...replayFixture(fixture, { head }) }));
  if (json) console.log(JSON.stringify({ schema: "intel.regression-replay/1", head, results }, null, 1));
  else for (const r of results) {
    const o = r.observations || {};
    const fmt = (x) => (x == null ? "-" : x.ok ? (x.revision || "").slice(0, 8) : `${(x.revision || "").slice(0, 8)}:${x.error_kind}`);
    console.log(`${r.verdict.padEnd(18)} ${String(r.slug).padEnd(34)} failing=${fmt(o.failing)} fixing=${fmt(o.fixing)} head=${fmt(o.head)}  (${r.reason})`);
  }
  return results.every((r) => OK_VERDICTS.has(r.verdict)) ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
