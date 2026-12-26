/* Generic mutant runner for property suites (INT-046, DeFiScoring/website#1114).
 *
 * Internal engineering-intelligence pipeline only; never customer-facing.
 *
 * Modelled on scripts/score-mutants.mjs (#592, commit 156fa6e6), but not wired
 * to the score suite: the files to copy, the mutants and the suite command are
 * injected. Conventions kept from that script:
 *   - a mutant is { id, area, file, before, after }; `before` must occur
 *     exactly once in `file`, and is replaced once, in a temporary copy. Up to
 *     `jobs` mutants run at a time, each in a copy of its own;
 *     `after` may be "" (a deletion mutant);
 *   - the checkout is never edited: the listed paths are copied to a fresh
 *     temporary directory outside the checkout, node_modules is linked (never
 *     mutated), each change is made and undone there, the directory is removed
 *     at the end, and the run fails if ANY file under the copied paths in the
 *     checkout was written, created or removed during the run (every file is
 *     hashed before and after, not only the mutated ones);
 *   - the suite prints one line per check, "PASS  <name>" or
 *     "FAIL  <name>  →  <detail>"; a mutant is DETECTED (killed) only by a
 *     FAIL whose name starts with "<area>: " (a FAIL in another area does not
 *     count);
 *   - exit codes: 0 every mutant detected, 1 a mutant survived, 2 setup error
 *     (text not found exactly once, the unchanged copy does not pass, the
 *     suite stopped without a FAIL line, the copy could not be made).
 *
 * Node only (node:child_process, node:fs, node:os, node:path); not Worker code.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MUTANTS_VERSION = "1";
export const EXIT = Object.freeze({ DETECTED: 0, SURVIVED: 1, SETUP_ERROR: 2 });
export const OUTCOMES = Object.freeze(["detected", "survived", "setup-error"]);
const FIELDS = ["id", "area", "file", "before", "after"];

/** Names of the FAIL lines in a suite's output (text before "  →  "). */
export const failLines = (out) => [...String(out).matchAll(/^FAIL\s+(.+)$/gm)].map((m) => m[1].split("  →  ")[0].trim());

/** Problems with a mutant list: [] when well formed. */
export function validateMutants(mutants) {
  const p = [], ids = new Set();
  if (!Array.isArray(mutants) || !mutants.length) return ["mutants must be a non-empty array"];
  for (const [i, m] of mutants.entries()) {
    for (const f of FIELDS) if (typeof m?.[f] !== "string" || (!m[f] && f !== "after")) p.push(`mutants[${i}].${f}`);
    if (m?.before === m?.after) p.push(`mutants[${i}] changes nothing`);
    if (ids.has(m?.id)) p.push(`mutants[${i}].id duplicate ${m.id}`);
    ids.add(m?.id);
    if (typeof m?.file === "string" && (path.isAbsolute(m.file) || m.file.split(/[\\/]/).includes(".."))) p.push(`mutants[${i}].file must be relative inside the root`);
  }
  return p;
}

const sha = (file) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
/** sha256 of every regular file under `paths` (relative to base), node_modules skipped: { relPath: hash }. */
export function snapshot(base, paths) {
  const out = {};
  const walk = (rel) => {
    const abs = path.join(base, rel);
    if (!fs.existsSync(abs)) { out[rel] = null; return; }
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) { out[rel] = `link:${fs.readlinkSync(abs)}`; return; }
    if (st.isDirectory()) { for (const e of fs.readdirSync(abs).sort()) if (e !== "node_modules") walk(path.join(rel, e)); return; }
    out[rel] = sha(abs);
  };
  for (const p of paths) walk(p);
  return out;
}
const diffSnapshots = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();

/**
 * Run `mutants` against a suite in a temporary copy of `root`.
 *   root     the checkout
 *   copy     paths (relative to root) the suite needs; directories are copied recursively
 *   mutants  [{ id, area, file, before, after }]
 *   command  { args: [...], env?: {...}, timeoutMs?, areaEnv? }: run as `node <args>` in the copy.
 *            areaEnv names a variable that is set to the mutant's area, so that the suite
 *            can leave out the areas that cannot count for it. The unchanged copy always
 *            runs without it, in full.
 *   linkNodeModules  link root/node_modules into the copy (default true)
 *   tmpdir   where to create the temporary directory (default os.tmpdir())
 *   jobs     mutants run at a time (default: the CPUs available, at most 4)
 * Resolves to { setup_error, clean, results }; each result is the mutant plus
 * { line, outcome, witnesses, elsewhere, reason, ms }, in the order given.
 * Throws at once on bad arguments; rejects when the copy cannot be made or the
 * checkout changed; callers report that as a setup error.
 */
export function runMutants({ root, copy, mutants, command, linkNodeModules = true, tmpdir = os.tmpdir(), jobs = Math.min(4, os.availableParallelism()) } = {}) {
  const problems = validateMutants(mutants);
  if (!Array.isArray(copy) || !copy.length) problems.push("copy must list the files the suite needs");
  if (!Array.isArray(command?.args) || !command.args.length) problems.push("command.args required");
  if (command?.areaEnv !== undefined && !/^[A-Z][A-Z0-9_]*$/.test(command.areaEnv)) problems.push("command.areaEnv must be a variable name");
  if (!Number.isInteger(jobs) || jobs < 1) problems.push("jobs must be a positive integer");
  if (problems.length) throw new TypeError(`runMutants: ${problems.join("; ")}`);
  return runAll({ root, copy, mutants, command, linkNodeModules, tmpdir, jobs });
}

async function runAll({ root, copy, mutants, command, linkNodeModules, tmpdir, jobs }) {
  const base = fs.realpathSync(root);
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir), "intel-mutants-"));
  const watched = [...new Set([...copy, ...mutants.map((m) => m.file)])];
  const before = snapshot(base, watched);
  const run = (cwd, area = null) => new Promise((resolve) => {
    const t0 = Date.now();
    let out = "", err = "";
    const p = spawn(process.execPath, command.args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...(command.env || {}), ...(command.areaEnv && area ? { [command.areaEnv]: area } : {}) } });
    const timer = setTimeout(() => p.kill("SIGKILL"), command.timeoutMs ?? 120_000);
    p.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
    p.stderr.setEncoding("utf8").on("data", (d) => { err += d; });
    const end = (code) => {
      clearTimeout(timer);
      const all = out + "\n" + err;
      resolve({ code: code ?? 1, fails: failLines(all), last: all.trim().split("\n").pop().slice(0, 200), ms: Date.now() - t0 });
    };
    p.on("error", (e) => { err += e.message; end(1); });
    p.on("close", end);
  });
  const makeCopy = (n) => {
    const dir = path.join(tmp, String(n));
    for (const f of copy) fs.cpSync(path.join(base, f), path.join(dir, f), { recursive: true });
    const modules = path.join(base, "node_modules");
    if (linkNodeModules && fs.existsSync(modules)) fs.symlinkSync(fs.realpathSync(modules), path.join(dir, "node_modules"), "dir");
    return dir;
  };
  const one = async (dir, m) => {
    const file = path.join(dir, m.file);
    const src = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    const count = src == null ? 0 : src.split(m.before).length - 1;
    if (count !== 1) {
      return { ...m, line: null, outcome: "setup-error", witnesses: [], elsewhere: [], ms: 0,
        reason: src == null ? "file not found in the copy" : `the text to replace occurs ${count} times, not once` };
    }
    const line = src.slice(0, src.indexOf(m.before)).split("\n").length;
    fs.writeFileSync(file, src.replace(m.before, () => m.after));
    let r;
    try { r = await run(dir, m.area); } finally { fs.writeFileSync(file, src); }
    const witnesses = r.fails.filter((n) => n.startsWith(m.area + ": "));
    const elsewhere = r.fails.filter((n) => !n.startsWith(m.area + ": "));
    const outcome = witnesses.length ? "detected" : r.code !== 0 && r.fails.length === 0 ? "setup-error" : "survived";
    const reason = outcome === "detected" ? null
      : outcome === "setup-error" ? `the suite stopped without a FAIL line (exit ${r.code}): ${r.last}`
        : r.fails.length ? `failed only outside ${m.area}: ${r.fails[0]}` : "every check still passed";
    return { ...m, line, outcome, witnesses, elsewhere, reason, ms: r.ms };
  };
  const results = [];
  let setup_error = null, clean = null;
  try {
    if (!path.relative(base, tmp).startsWith("..")) throw new Error(`temporary directory ${tmp} is inside the checkout`);
    const first = makeCopy(0);
    clean = await run(first);
    if (clean.code !== 0 || clean.fails.length) setup_error = `the suite does not pass on the unchanged copy (exit ${clean.code}): ${clean.fails[0] || clean.last}`;
    if (!setup_error) {
      const dirs = [first, ...Array.from({ length: Math.min(jobs, mutants.length) - 1 }, (_, i) => makeCopy(i + 1))];
      let next = 0;
      // allSettled, so that no child still runs in a copy when it is removed below.
      const done = await Promise.allSettled(dirs.map(async (dir) => { while (next < mutants.length) { const i = next++; results[i] = await one(dir, mutants[i]); } }));
      const failed = done.find((d) => d.status === "rejected");
      if (failed) throw failed.reason;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const touched = diffSnapshots(before, snapshot(base, watched));
  if (touched.length) throw new Error(`the checkout changed during the run: ${touched.join(", ")}`);
  return { setup_error, clean, results };
}

/** 2 when anything could not be evaluated, 1 when a mutant survived, else 0. */
export function exitCodeFor({ setup_error, results }) {
  if (setup_error || results.some((r) => r.outcome === "setup-error")) return EXIT.SETUP_ERROR;
  return results.some((r) => r.outcome !== "detected") ? EXIT.SURVIVED : EXIT.DETECTED;
}

/** One line per mutant, then a summary line. */
export function formatResults({ setup_error, results }) {
  const n = (o) => results.filter((r) => r.outcome === o).length;
  const lines = setup_error ? [`setup error: ${setup_error}`] : [];
  for (const r of results) lines.push([r.outcome.padEnd(11), r.id, r.area.padEnd(20), `${r.file}:${r.line ?? "?"}`.padEnd(34),
    r.outcome === "detected" ? `[${r.witnesses.length} check(s): ${r.witnesses[0]}]` : `[${r.reason}]`].join("  "));
  lines.push(`${n("detected")} of ${results.length} mutants detected, ${n("survived")} survived, ${n("setup-error") + (setup_error ? 1 : 0)} setup error(s)`);
  return lines.join("\n");
}
