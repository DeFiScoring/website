/* D1's SQLite limits, checked against every migration.
 *
 * The node:sqlite shim (test/d1.mjs) runs migrations with SQLite's defaults.
 * D1 does not: a compound SELECT is capped at 5 terms. 0017's 7-term
 * UNION ALL passed every offline suite and failed `wrangler d1 migrations
 * apply --local` with "too many terms in compound SELECT".
 *
 *   node test/migration-d1-limits.mjs            static limit check + equivalence (shim)
 *   node test/migration-d1-limits.mjs --workerd  also applies every migration with the
 *                                                lockfile wrangler into a fresh local D1
 *                                                (workerd; no credentials, nothing remote)
 *   node test/migration-d1-limits.mjs --self-test  shows the limit check can fail
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIG = path.join(root, "migrations");
const D1_MAX_COMPOUND_TERMS = 5; // SQLITE_LIMIT_COMPOUND_SELECT in D1 (workerd)
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

/** Longest chain of SELECTs joined by UNION/INTERSECT/EXCEPT at one nesting level. */
export function maxCompoundTerms(sql) {
  const s = sql.replace(/--[^\n]*/g, " ").replace(/\/\*[\s\S]*?\*\//g, " ").replace(/'(?:[^']|'')*'/g, "''");
  const toks = s.match(/\(|\)|;|\b(?:UNION|INTERSECT|EXCEPT)\b/gi) || [];
  let depth = 0, max = 1;
  const chain = [1];
  for (const t of toks) {
    if (t === "(") { depth++; chain[depth] = 1; }
    else if (t === ")") { max = Math.max(max, chain[depth] || 1); depth = Math.max(0, depth - 1); }
    else if (t === ";") { max = Math.max(max, chain[depth] || 1); chain[depth] = 1; }
    else { chain[depth] = (chain[depth] || 1) + 1; max = Math.max(max, chain[depth]); }
  }
  return max;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (!isMain) { /* imported: helpers only */ }
else if (process.argv.includes("--self-test")) {
  const bad = "INSERT INTO t SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6;";
  const nested = "SELECT * FROM (SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6) x;";
  const ok = "SELECT 'a UNION b UNION c UNION d UNION e UNION f' UNION SELECT 1; -- UNION UNION UNION UNION UNION\nSELECT * FROM (VALUES (1),(2),(3),(4),(5),(6),(7));";
  check("self-test: a 6-term chain is caught", maxCompoundTerms(bad) === 6);
  check("self-test: a 6-term chain inside a subquery is caught", maxCompoundTerms(nested) === 6);
  check("self-test: strings, comments and multi-row VALUES are not counted", maxCompoundTerms(ok) === 2, maxCompoundTerms(ok));
} else {
  /* ---------- static: no migration exceeds D1's compound SELECT cap ---------- */
  const files = fs.readdirSync(MIG).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
  const over = files.map((f) => [f, maxCompoundTerms(fs.readFileSync(path.join(MIG, f), "utf8"))]).filter(([, n]) => n > D1_MAX_COMPOUND_TERMS);
  check(`no migration has a compound SELECT over D1's ${D1_MAX_COMPOUND_TERMS} terms (${files.length} files)`, over.length === 0, over);

  /* ---------- equivalence: 0017 as rewritten seeds the same rows as before ---------- */
  let before = null;
  try { before = execFileSync("git", ["show", "727df06:migrations/0017_provider_registry.sql"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch {}
  if (before == null) {
    console.log("SKIP  equivalence: commit 727df06 is not in this clone (fetch main history to run it)");
  } else {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mig-0017-"));
    fs.cpSync(MIG, tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, "0017_provider_registry.sql"), before);
    const dump = (db) => Object.fromEntries(["chains", "providers", "provider_endpoints", "provider_endpoint_capabilities", "provider_registry_versions"]
      .map((t) => [t, db.db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()]));
    const old = dump(new D1(tmp)), now = dump(new D1(MIG));
    check("0017 rewritten: identical rows in all five registry tables", JSON.stringify(old) === JSON.stringify(now),
      Object.keys(old).filter((t) => JSON.stringify(old[t]) !== JSON.stringify(now[t])));
    check(`0017 rewritten: same number of endpoint capabilities (${now.provider_endpoint_capabilities.length})`, now.provider_endpoint_capabilities.length === old.provider_endpoint_capabilities.length && old.provider_endpoint_capabilities.length > 0, now.provider_endpoint_capabilities.length);
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  /* ---------- workerd: the real command, into a fresh local D1 ---------- */
  if (process.argv.includes("--workerd")) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mig-workerd-"));
    fs.writeFileSync(path.join(dir, "wrangler.jsonc"), JSON.stringify({
      name: "migration-limits-local", main: path.join(root, "worker/index.js"), compatibility_date: "2025-04-01",
      d1_databases: [{ binding: "HEALTH_DB", database_name: "local_health", database_id: "local-health", migrations_dir: MIG }],
    }));
    const t = Date.now();
    const r = spawnSync(path.join(root, "node_modules/.bin/wrangler"), ["d1", "migrations", "apply", "local_health", "--local", "--persist-to", path.join(dir, "state"), "--config", path.join(dir, "wrangler.jsonc")],
      { cwd: dir, encoding: "utf8", env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1", FORCE_COLOR: "0" }, timeout: 180_000 });
    const out = (r.stdout || "") + (r.stderr || "");
    const err = (out.replace(/\x1b\[[0-9;]*m/g, "").match(/ERROR\]\s*(.+)/) || [])[1];
    check(`wrangler d1 migrations apply --local: all ${files.length} migrations apply in workerd D1 (${Date.now() - t} ms)`, r.status === 0 && !err, err || out.slice(-600));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (isMain) {
  const failed = results.filter((r) => !r.ok);
  console.log(`\nmigration-d1-limits: ${results.length - failed.length}/${results.length} passed`);
  if (failed.length) process.exit(1);
}
