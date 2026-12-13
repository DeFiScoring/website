#!/usr/bin/env node
// Reproducible integration evidence for stacked PRs (#200, #199).
//
// Builds a throwaway worktree at a base ref, merges the given refs in order
// (no fetch, no push: only refs already in the local repository), runs the
// named standalone suites with the network guard preloaded, and prints one
// JSON report: every ref's commit, the merge result, and each suite's
// pass/fail line. The worktree is removed afterwards. Nothing is written to
// the current checkout.
//
//   node scripts/integration-evidence.mjs --base origin/main \
//     --merge origin/<branch-a> --merge origin/<branch-b> \
//     --suite evidence-store --suite evidence-types [--union CHANGELOG.md]
//
// --union <file> resolves a conflict in that file only by keeping both
// sides (git merge-file --union), as for stacked CHANGELOG sections; the
// report lists every file resolved that way. Any other conflict stops the run.
//
// Exit code: 0 when every merge is clean and every suite passes, 1 otherwise,
// 2 on bad arguments. "Integrated" here means merged locally and tested; it
// says nothing about what is merged on GitHub or deployed.

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (args, cwd = repo) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function parseArgs(argv) {
  const out = { base: null, merge: [], suite: [], union: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = argv[i + 1];
    if (a === "--base" && v) { out.base = v; i++; }
    else if (a === "--merge" && v) { out.merge.push(v); i++; }
    else if (a === "--suite" && v) { out.suite.push(v); i++; }
    else if (a === "--union" && v) { out.union.push(v); i++; }
    else return { error: `unknown or incomplete argument: ${a}` };
  }
  if (!out.base) return { error: "--base is required" };
  if (!out.suite.length) return { error: "at least one --suite is required" };
  for (const s of out.suite) if (!/^[a-z0-9][a-z0-9-]*$/.test(s)) return { error: `bad suite name: ${s}` };
  return out;
}

/** The last "N/M ... passed" style line of a suite's output, if any. */
export function summaryLine(text) {
  const lines = String(text).split("\n").map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) if (/\d+\/\d+/.test(lines[i])) return lines[i];
  return lines[lines.length - 1] || "";
}

export function run(opts) {
  const report = { base: { ref: opts.base, sha: null }, merges: [], suites: [], ok: false };
  report.base.sha = git(["rev-parse", "--verify", `${opts.base}^{commit}`]);
  const dir = mkdtempSync(path.join(tmpdir(), "integration-evidence-"));
  try {
    git(["worktree", "add", "--detach", "--quiet", dir, report.base.sha]);
    const env = { ...process.env, GIT_AUTHOR_NAME: "integration-evidence", GIT_AUTHOR_EMAIL: "integration-evidence@invalid", GIT_COMMITTER_NAME: "integration-evidence", GIT_COMMITTER_EMAIL: "integration-evidence@invalid" };
    let clean = true;
    for (const ref of opts.merge) {
      const sha = git(["rev-parse", "--verify", `${ref}^{commit}`]);
      const m = spawnSync("git", ["merge", "--no-edit", "--quiet", sha], { cwd: dir, encoding: "utf8", env });
      const entry = { ref, sha, merged: m.status === 0 };
      if (m.status !== 0) {
        const conflicts = git(["diff", "--name-only", "--diff-filter=U"], dir).split("\n").filter(Boolean);
        if (conflicts.length && conflicts.every((f) => opts.union.includes(f))) {
          for (const f of conflicts) {
            const stage = (n) => execFileSync("git", ["show", `:${n}:${f}`], { cwd: dir, encoding: "utf8" });
            const tmp = mkdtempSync(path.join(tmpdir(), "ie-union-"));
            const [o, b, t] = ["ours", "base", "theirs"].map((k) => path.join(tmp, k));
            writeFileSync(o, stage(2)); writeFileSync(b, stage(1)); writeFileSync(t, stage(3));
            const merged = spawnSync("git", ["merge-file", "-p", "--union", o, b, t], { encoding: "utf8" }).stdout;
            writeFileSync(path.join(dir, f), merged);
            rmSync(tmp, { recursive: true, force: true });
            git(["add", f], dir);
          }
          execFileSync("git", ["commit", "--no-edit", "--quiet"], { cwd: dir, env });
          entry.merged = true;
          entry.resolved_union = conflicts;
        } else {
          entry.conflicts = conflicts;
          spawnSync("git", ["merge", "--abort"], { cwd: dir });
          clean = false;
        }
      }
      report.merges.push(entry);
      if (!clean) break;
    }
    report.tree = git(["rev-parse", "HEAD^{tree}"], dir);
    if (clean) {
      // The worktree lives under the OS temp dir, where Node cannot resolve
      // packages: link the checkout's node_modules in (read-only use).
      const nm = path.join(repo, "node_modules");
      report.node_modules = existsSync(nm) && !existsSync(path.join(dir, "node_modules"));
      if (report.node_modules) symlinkSync(nm, path.join(dir, "node_modules"), "dir");
      const guard = path.join(dir, "test/lib/net-guard.mjs");
      for (const name of opts.suite) {
        const file = path.join(dir, "test", `${name}.mjs`);
        if (!existsSync(file)) { report.suites.push({ suite: name, present: false, ok: false }); continue; }
        const args = existsSync(guard) ? ["--import", guard, file] : [file];
        const r = spawnSync(process.execPath, args, { cwd: dir, encoding: "utf8", timeout: 300_000 });
        const summary = summaryLine(r.stdout);
        // A suite that dies before printing a count is reported as crashed,
        // with its first error line, not with the runtime banner.
        const crashed = r.status !== 0 && !/\d+\/\d+/.test(summary);
        const firstError = String(r.stderr).split("\n").map((l) => l.trim()).find((l) => /^(\w*Error\b|Error \[)[^]*?:/.test(l)) || null;
        report.suites.push({ suite: name, present: true, ok: r.status === 0, crashed, net_guard: existsSync(guard), summary: crashed ? null : summary, error: crashed ? firstError : null });
      }
    }
    report.ok = clean && report.suites.length > 0 && report.suites.every((s) => s.ok);
    return report;
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", dir], { cwd: repo });
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.error) { console.error(opts.error); process.exit(2); }
  const report = run(opts);
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}
