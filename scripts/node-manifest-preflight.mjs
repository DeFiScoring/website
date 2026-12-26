#!/usr/bin/env node
// CI preflight over every reviewed node control-plane manifest (#257).
//
// Read-only and offline. It walks one or more manifest directories, runs
// session 13's validator (scripts/node-manifest-check.mjs) unchanged on each
// desired manifest, reconciles it with its effective observation when one is
// committed next to it, and adds the checks only a whole directory can make:
//
//   - every *.desired.json passes preflight (secret-shaped values, cross-
//     environment references, excessive scope, unexpected consumers or
//     triggers, dispatch or live targets in isolated environments, ...);
//   - one desired manifest per environment in a directory;
//   - every *.effective.json has a desired manifest for the same environment,
//     and an environment has at most one;
//   - a reconcile that is `blocked` fails (a retired or revoked credential
//     active, a secret-shaped or foreign value in the observation);
//   - a desired migration level names a file that exists in migrations/
//     (a manifest cannot require a schema the repository does not have).
//
// `drifted` and `awaiting_binding` are reported, not failed: an environment
// that is not bound yet is the normal state before the owner provisions it.
// --strict fails on them too.
//
//   node scripts/node-manifest-preflight.mjs [--strict] [--migrations dir] [dir ...]
//   default dir: test/fixtures/node-manifests
//   exit 0: every manifest passes · 1: a failure (listed) · 2: --strict and drift
//
// Output is one JSON report. Errors name a file, a path and a code only, never
// the offending value. Nothing is written.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { preflight, reconcile, revisionOf } from "./node-manifest-check.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The four-digit migration prefixes present in a migrations directory, in order. */
export function migrationSlots(dir) {
  try { return fs.readdirSync(dir).map((f) => /^(\d{4})_.*\.sql$/.exec(f)?.[1]).filter(Boolean).sort(); } catch { return []; }
}

/** Whether an object in this JSON text names one key twice: the parser would keep the last and hide the first. */
export function hasDuplicateKey(text) {
  const open = [];
  for (const [tok, , colon] of text.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}[\]]/g)) {
    if (tok === "{" || tok === "[") open.push(new Set());
    else if (tok === "}" || tok === "]") open.pop();
    else if (colon) {
      const key = JSON.parse(tok.slice(0, tok.length - colon.length)), keys = open.at(-1);
      if (keys?.has(key)) return true;
      keys?.add(key);
    }
  }
  return false;
}

/**
 * preflightDirs(dirs, { migrationsDir, strict }) → { ok, strict, manifests: [...], failures: [...] }
 * Pure apart from reading the files it is given.
 */
export function preflightDirs(dirs, { migrationsDir = path.join(root, "migrations"), strict = false } = {}) {
  const failures = [];
  const manifests = [];
  const rel = (f) => path.relative(root, path.resolve(f)) || ".";
  const fail = (file, code, p = "") => failures.push({ file: rel(file), code, path: p });
  const slots = migrationSlots(migrationsDir);
  for (const dir of dirs) {
    let files;
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort(); } catch { fail(dir, "directory_unreadable"); continue; }
    // A manifest is an object. Anything else, `null` included, fails: skipped, it would read as "nothing to check".
    const read = (f) => {
      const file = path.join(dir, f);
      let m, text;
      try { text = fs.readFileSync(file, "utf8"); m = JSON.parse(text); } catch { fail(file, "invalid_json"); return null; }
      if (!m || typeof m !== "object" || Array.isArray(m)) { fail(file, "not_an_object"); return null; }
      if (hasDuplicateKey(text)) { fail(file, "duplicate_json_key"); return null; }
      return m;
    };
    if (!files.some((x) => x.endsWith(".desired.json"))) fail(dir, "no_desired_manifest");
    const desired = new Map();
    for (const f of files.filter((x) => x.endsWith(".desired.json"))) {
      const file = path.join(dir, f);
      const m = read(f); if (!m) continue;
      const pre = preflight(m);
      for (const e of pre.errors) fail(file, e.code, e.path);
      if (desired.has(m.environment)) fail(file, "duplicate_environment", "environment");
      else desired.set(m.environment, { file: f, m });
      const lvl = m.migrations?.latest;
      if (/^\d{4}$/.test(lvl || "") && !slots.includes(lvl)) fail(file, "migration_level_not_in_repository", "migrations.latest");
    }
    const effective = new Map();
    for (const f of files.filter((x) => x.endsWith(".effective.json"))) {
      const m = read(f); if (!m) continue;
      if (!desired.has(m.environment)) fail(path.join(dir, f), "effective_without_desired", "environment");
      // Reconciling only one of two would hide what the other one shows.
      else if (effective.has(m.environment)) fail(path.join(dir, f), "duplicate_effective", "environment");
      else effective.set(m.environment, { file: f, m });
    }
    for (const f of files.filter((x) => !x.endsWith(".desired.json") && !x.endsWith(".effective.json"))) fail(path.join(dir, f), "unrecognized_manifest_file");
    for (const [env, d] of desired) {
      const e = effective.get(env);
      const r = reconcile(structuredClone(d.m), e ? structuredClone(e.m) : null);
      if (r.status === "blocked") for (const x of r.diff.length ? r.diff : [{ path: "", kind: "blocked" }]) fail(path.join(dir, e?.file || d.file), "reconcile_blocked:" + x.kind, x.path);
      if (strict && (r.status === "drifted" || r.status === "awaiting_binding")) fail(path.join(dir, d.file), "strict_" + r.status);
      manifests.push({ file: rel(path.join(dir, d.file)), environment: env, revision: revisionOf(d.m), effective: e ? rel(path.join(dir, e.file)) : null, status: r.status,
        diff: r.diff.map((x) => ({ path: x.path, kind: x.kind })) });
    }
  }
  return { ok: failures.length === 0, strict, migrations_latest: slots.at(-1) || null, manifests, failures };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const strict = args.includes("--strict");
  const mi = args.indexOf("--migrations");
  const migrationsDir = mi >= 0 ? args[mi + 1] : undefined;
  const dirs = args.filter((a, i) => a !== "--strict" && !(mi >= 0 && (i === mi || i === mi + 1)));
  const report = preflightDirs(dirs.length ? dirs : [path.join(root, "test/fixtures/node-manifests")], { migrationsDir, strict });
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : report.failures.every((f) => f.code.startsWith("strict_")) ? 2 : 1);
}
