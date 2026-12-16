/* D1's SQLite limits, checked against every migration.
 *
 * The node:sqlite shim (test/d1.mjs) runs migrations with SQLite's defaults.
 * D1 does not: a compound SELECT is capped at 5 terms. 0017's 7-term
 * UNION ALL passed every offline suite and failed `wrangler d1 migrations
 * apply --local` with "too many terms in compound SELECT".
 *
 * 0017 was rewritten for that (#472), the one recorded amendment of a
 * shipped migration (#82). The equivalence checks seed a database with the
 * file as it was and one with the file as it is, and compare the rows. The
 * file as it was is a committed fixture, so the comparison does not depend
 * on how much git history the checkout has. Its sha256 must be the
 * `amended.previous_sha256` docs/contract-index.json records for 0017; a
 * missing or altered fixture fails both equivalence checks (#575). The
 * self-test does not lean on that fixture: where it needs a usable baseline
 * it builds one, so with the fixture gone the default run still reaches the
 * required checks, and they are what name the fixture.
 *
 *   node test/migration-d1-limits.mjs            self-test, then static limit check +
 *                                                equivalence (shim); as test/run.mjs runs it
 *   node test/migration-d1-limits.mjs --checks   the three required checks only
 *   node test/migration-d1-limits.mjs --workerd  the required checks, and applies every
 *                                                migration with the lockfile wrangler into a
 *                                                fresh local D1 (workerd; no credentials,
 *                                                nothing remote)
 *   node test/migration-d1-limits.mjs --self-test  shows each check can fail
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIG = path.join(root, "migrations");
const INDEX = path.join(root, "docs/contract-index.json");
// migrations/0017_provider_registry.sql byte for byte as it first reached
// main (#270), before #472 rewrote the capability seed.
const BASELINE_REL = "test/fixtures/migrations/0017_provider_registry.pre-amend.sql";
const BASELINE_0017 = path.join(root, BASELINE_REL);
// Set for the copy of this file the self-test starts; see selfTest().
const NESTED = "MIGRATION_D1_LIMITS_NESTED";
const REGISTRY_TABLES = ["chains", "providers", "provider_endpoints", "provider_endpoint_capabilities", "provider_registry_versions"];
const D1_MAX_COMPOUND_TERMS = 5; // SQLITE_LIMIT_COMPOUND_SELECT in D1 (workerd)
let results = [];
// The checks a run must produce a result for; `required` on a check is its id here.
const REQUIRED = ["compound-limit", "0017-rows", "0017-capabilities"];
function check(name, cond, detail, required) {
  results.push({ name, ok: !!cond, required });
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

const shown = (p) => (p.startsWith(root + path.sep) ? path.relative(root, p) : p);

/** The pre-amendment 0017 from the fixture, or the reason it cannot be used. */
function loadBaseline(file, indexFile) {
  let want;
  try { want = JSON.parse(fs.readFileSync(indexFile, "utf8")).migrations.find((m) => m.slot === "0017").amended.previous_sha256; } catch {}
  if (!/^[0-9a-f]{64}$/.test(want || "")) return { error: `${shown(indexFile)} records no amended.previous_sha256 for 0017 to verify the baseline against` };
  if (!fs.existsSync(file)) return { error: `baseline fixture ${shown(file)} is missing` };
  const bytes = fs.readFileSync(file);
  const got = createHash("sha256").update(bytes).digest("hex");
  if (got !== want) return { error: `baseline fixture ${shown(file)} has sha256 ${got}; ${shown(indexFile)} records previous_sha256 ${want} for 0017` };
  return { bytes };
}

/**
 * 0017 as rewritten seeds the same rows as before. Returns the two checks,
 * always both: without a usable baseline, or when either side cannot be
 * seeded, both fail with the reason. There is no outcome that skips them.
 */
export function equivalence({ migrations = MIG, baseline = BASELINE_0017, index = INDEX } = {}) {
  const ROWS = "0017 rewritten: identical rows in all five registry tables";
  const COUNT = "0017 rewritten: same number of endpoint capabilities";
  const both = (detail) => [{ id: "0017-rows", name: ROWS, ok: false, detail }, { id: "0017-capabilities", name: COUNT, ok: false, detail }];
  const b = loadBaseline(baseline, index);
  if (b.error) return both(b.error);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mig-0017-"));
  try {
    fs.cpSync(migrations, tmp, { recursive: true });
    fs.writeFileSync(path.join(tmp, "0017_provider_registry.sql"), b.bytes);
    const dump = (db) => Object.fromEntries(REGISTRY_TABLES.map((t) => [t, db.db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all()]));
    const old = dump(new D1(tmp)), now = dump(new D1(migrations));
    const n = now.provider_endpoint_capabilities.length, o = old.provider_endpoint_capabilities.length;
    return [
      { id: "0017-rows", name: ROWS, ok: JSON.stringify(old) === JSON.stringify(now),
        detail: REGISTRY_TABLES.filter((t) => JSON.stringify(old[t]) !== JSON.stringify(now[t])) },
      { id: "0017-capabilities", name: `${COUNT} (${n})`, ok: n === o && o > 0, detail: { now: n, before: o } },
    ];
  } catch (e) {
    return both(`the comparison could not be seeded: ${e.message}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Summary line and exit code for one block of checks. A required check with
 * no result is counted against the total and fails the run; it is never
 * reported as passed.
 */
export function summarize(label, results, required = []) {
  const failed = results.filter((r) => !r.ok);
  const skipped = required.filter((id) => !results.some((r) => r.required === id));
  const total = results.length + skipped.length;
  return {
    skipped,
    line: `${label}: ${results.length - failed.length}/${total} passed` + (required.length ? ` (${required.length} required, ${skipped.length} skipped)` : ""),
    code: failed.length || skipped.length ? 1 : 0,
  };
}
const tally = { passed: 0, failed: 0 };
function finish(label, required) {
  const s = summarize(label, results, required);
  const bad = results.filter((r) => !r.ok).length + s.skipped.length;
  tally.passed += results.length - results.filter((r) => !r.ok).length;
  tally.failed += bad;
  for (const id of s.skipped) console.log(`FAIL  required check did not run: ${id}`);
  console.log(`\n${s.line}`);
  results = [];
  return s.code;
}

function selfTest() {
  const bad = "INSERT INTO t SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6;";
  const nested = "SELECT * FROM (SELECT 1 UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5 UNION SELECT 6) x;";
  const ok = "SELECT 'a UNION b UNION c UNION d UNION e UNION f' UNION SELECT 1; -- UNION UNION UNION UNION UNION\nSELECT * FROM (VALUES (1),(2),(3),(4),(5),(6),(7));";
  check("self-test: a 6-term chain is caught", maxCompoundTerms(bad) === 6);
  check("self-test: a 6-term chain inside a subquery is caught", maxCompoundTerms(nested) === 6);
  check("self-test: strings, comments and multi-row VALUES are not counted", maxCompoundTerms(ok) === 2, maxCompoundTerms(ok));

  // The equivalence checks must fail, by name, in each of these.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "mig-0017-self-"));
  try {
    const failsBoth = (r, re) => r.length === 2 && r.every((c) => !c.ok && re.test(String(c.detail)));
    const absent = path.join(tmp, "absent.sql");
    const missing = equivalence({ baseline: absent });
    check("self-test: a missing baseline fixture fails both equivalence checks and names the file",
      failsBoth(missing, /baseline fixture .*absent\.sql is missing/), missing);

    const altered = path.join(tmp, "altered.sql");
    const bytes = fs.existsSync(BASELINE_0017) ? fs.readFileSync(BASELINE_0017) : Buffer.from("\n");
    bytes[bytes.length - 1] ^= 0x2a; // the final newline: one byte, same SQL
    fs.writeFileSync(altered, bytes);
    const recorded = JSON.parse(fs.readFileSync(INDEX, "utf8")).migrations.find((m) => m.slot === "0017")?.amended?.previous_sha256;
    const mismatch = equivalence({ baseline: altered });
    check("self-test: a baseline altered by one byte fails both on the previous_sha256 in docs/contract-index.json",
      failsBoth(mismatch, new RegExp(`has sha256 [0-9a-f]{64}; docs/contract-index\\.json records previous_sha256 ${recorded}`)), mismatch);

    const noRecord = path.join(tmp, "index.json");
    fs.writeFileSync(noRecord, JSON.stringify({ migrations: [{ slot: "0017", file: "0017_provider_registry.sql" }] }));
    const unrecorded = equivalence({ index: noRecord });
    check("self-test: an index with no previous_sha256 for 0017 fails both, so the fixture is never trusted unverified",
      failsBoth(unrecorded, /records no amended\.previous_sha256 for 0017/), unrecorded);

    // A copy of today's migrations with one seed row changed, then one
    // dropped. The baseline here is the self-test's own (today's 0017, and
    // an index that records its sha256), so these two cases show the row
    // comparison works whether or not the committed fixture is usable.
    const own = { baseline: path.join(tmp, "own-baseline.sql"), index: path.join(tmp, "own-index.json") };
    fs.copyFileSync(path.join(MIG, "0017_provider_registry.sql"), own.baseline);
    fs.writeFileSync(own.index, JSON.stringify({ migrations: [{ slot: "0017", amended: { previous_sha256: createHash("sha256").update(fs.readFileSync(own.baseline)).digest("hex") } }] }));
    const same = equivalence(own);
    check("self-test: with a baseline of its own (today's 0017) both equivalence checks pass", same.length === 2 && same.every((c) => c.ok), same);
    const edited = (name, from, to) => {
      const dir = path.join(tmp, name);
      fs.cpSync(MIG, dir, { recursive: true });
      const f = path.join(dir, "0017_provider_registry.sql"), sql = fs.readFileSync(f, "utf8"), out = sql.replace(from, to);
      fs.writeFileSync(f, out);
      return out === sql ? null : dir;
    };
    const tables = (c) => (Array.isArray(c?.detail) ? c.detail : []);
    const rowDir = edited("row", "'xDAI'", "'XDAI'");
    const row = rowDir ? equivalence({ ...own, migrations: rowDir }) : [];
    check("self-test: a changed seed row in a copy of 0017 fails the row check and names the table",
      row.length === 2 && !row[0].ok && tables(row[0]).includes("chains") && !tables(row[0]).includes("providers") && row[1].ok, row);

    const capDir = edited("cap", /\('etherscan',\s*'index_first_tx'\)/, "('nobody', 'index_first_tx')");
    const cap = capDir ? equivalence({ ...own, migrations: capDir }) : [];
    check("self-test: a dropped capability seed fails the count check and names the table in the row check",
      cap.length === 2 && !cap[0].ok && tables(cap[0]).join() === "provider_endpoint_capabilities" && !cap[1].ok && cap[1].detail?.now < cap[1].detail?.before, cap);

    // The default run (as test/run.mjs starts it) in a copy of the tree whose
    // fixture is missing, then altered: the self-test passes, the required
    // checks run and name the fixture, and the 3-check summary is printed.
    // The copy's own self-test leaves this case out, or it would never end.
    if (!process.env[NESTED]) {
      const tree = (name, fixture) => {
        const dir = path.join(tmp, name);
        for (const rel of ["test/migration-d1-limits.mjs", "test/d1.mjs", "docs/contract-index.json"]) {
          fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
          fs.copyFileSync(path.join(root, rel), path.join(dir, rel));
        }
        fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ type: "module" }));
        fs.cpSync(MIG, path.join(dir, "migrations"), { recursive: true });
        if (fixture) {
          fs.mkdirSync(path.join(dir, path.dirname(BASELINE_REL)), { recursive: true });
          fs.writeFileSync(path.join(dir, BASELINE_REL), fixture);
        }
        const r = spawnSync(process.execPath, ["--no-warnings", path.join(dir, "test/migration-d1-limits.mjs")], { cwd: dir, encoding: "utf8", env: { ...process.env, [NESTED]: "1" }, timeout: 120_000 });
        return { status: r.status, out: (r.stdout || "") + (r.stderr || "") };
      };
      const firstFail = (out) => (out.match(/^FAIL  (.*)$/m) || [])[1] || "";
      const reaches = (r, re) => r.status === 1 && !/\n\s+at |TypeError/.test(r.out) && /^migration-d1-limits self-test: (\d+)\/\1 passed$/m.test(r.out)
        && /^migration-d1-limits: 1\/3 passed \(3 required, 0 skipped\)$/m.test(r.out) && /^0017 rewritten: identical rows/.test(firstFail(r.out)) && re.test(firstFail(r.out));
      const gone = tree("no-fixture", null);
      check("self-test: the default run without the baseline fixture exits 1, passes its self-test, and its first FAIL is the row check naming the missing file, under a 1/3 summary",
        reaches(gone, /baseline fixture test\/fixtures\/migrations\/0017_provider_registry\.pre-amend\.sql is missing/), gone.out.slice(-1500));
      const changed = tree("changed-fixture", Buffer.concat([fs.existsSync(BASELINE_0017) ? fs.readFileSync(BASELINE_0017) : Buffer.alloc(0), Buffer.from("\n")]));
      check("self-test: the default run with one byte added to the fixture exits 1 the same way, on the sha256 mismatch",
        reaches(changed, new RegExp(`has sha256 [0-9a-f]{64}; docs/contract-index\\.json records previous_sha256 ${recorded}`)), changed.out.slice(-1500));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const ran = [{ name: "a", ok: true, required: "compound-limit" }];
  const short = summarize("x", ran, REQUIRED);
  check("self-test: a required check with no result fails the run and is counted as skipped, not passed",
    short.code === 1 && short.skipped.join() === "0017-rows,0017-capabilities" && /: 1\/3 passed \(3 required, 2 skipped\)$/.test(short.line), short);
  const full = summarize("x", REQUIRED.map((id) => ({ name: id, ok: true, required: id })), REQUIRED);
  check("self-test: with every required check passed the summary is 3/3 and exit 0",
    full.code === 0 && /: 3\/3 passed \(3 required, 0 skipped\)$/.test(full.line), full);
}

function checks(argv) {
  /* ---------- static: no migration exceeds D1's compound SELECT cap ---------- */
  const files = fs.readdirSync(MIG).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
  const over = files.map((f) => [f, maxCompoundTerms(fs.readFileSync(path.join(MIG, f), "utf8"))]).filter(([, n]) => n > D1_MAX_COMPOUND_TERMS);
  check(`no migration has a compound SELECT over D1's ${D1_MAX_COMPOUND_TERMS} terms (${files.length} files)`, over.length === 0, over, "compound-limit");

  /* ---------- equivalence: 0017 as rewritten seeds the same rows as before ---------- */
  for (const c of equivalence()) check(c.name, c.ok, c.detail, c.id);

  /* ---------- workerd: the real command, into a fresh local D1 ---------- */
  if (argv.includes("--workerd")) {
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

const isMain = process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  // With no arguments (as test/run.mjs runs it) the self-test runs first and
  // the required checks last, so the final count is the required one.
  const argv = process.argv.slice(2);
  let code = 0;
  if (argv.includes("--self-test") || !argv.length) {
    // A throw in the self-test is one failed check; the required checks below
    // still run and print their own summary.
    try { selfTest(); } catch (e) { check("self-test: ran to the end", false, String(e?.stack ?? e).split("\n").slice(0, 3)); }
    code = finish("migration-d1-limits self-test");
  }
  if (!argv.includes("--self-test")) {
    checks(argv);
    code = finish("migration-d1-limits", REQUIRED) || code;
  }
  // One result for the whole run (#593): the self-test and the required checks together.
  // Printed inline, not through test/lib/suite-result.mjs: the self-test runs a copy
  // of this file in a tree that holds only the files it needs.
  console.log("suite-result " + JSON.stringify({ suite: process.env.DEFI_SUITE_ID || "migration-d1-limits", passed: tally.passed, failed: tally.failed, total: tally.passed + tally.failed }));
  process.exit(code);
}
