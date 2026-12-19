// The local-d1 restore rehearsal target (#531).
//
//   node test/restore-rehearsal-d1.mjs
//
// No outbound connection (checked behind a counting proxy). The pure parts (SQL literals, the seed file, the local-only
// guard, the child environment, the round-trip comparison) and the refusals
// are checked without starting any process. Then the fixture, and a variant
// with awkward strings, go through Wrangler's local D1 for real: seed,
// export, import into a fresh database, the round-trip check and the
// post-restore checks. Wrangler runs with --local only, placeholder
// database ids, no Cloudflare credentials and no stored login.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { rehearse, exportManifest, manifestOf, tableHash, CHECKS } from "../scripts/restore-rehearsal.mjs";
import {
  sqlLiteral, seedSql, assertLocal, childEnv, wranglerConfig, roundtripCheck, rehearseLocalD1, LOCAL_DATABASES, wranglerVersion, CONFIG_FILE,
} from "../scripts/restore-rehearsal-d1.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push(!!cond);
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : `  →  ${JSON.stringify(detail)}`}`);
}
const throws = (f, re) => { try { f(); return false; } catch (e) { return re.test(e.message); } };
const fixture = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/restore-rehearsal/fixture.json"), "utf8"));
const committedExport = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/restore-rehearsal/export-manifest.json"), "utf8"));
const manifest = manifestOf(fixture);

// ---- SQL literals and the seed file ----
{
  check("sqlLiteral: NULL, numbers, booleans and strings with doubled quotes",
    sqlLiteral(null) === "NULL" && sqlLiteral(3) === "3" && sqlLiteral(-1.5) === "-1.5" && sqlLiteral(true) === "1" && sqlLiteral(false) === "0"
      && sqlLiteral("it's") === "'it''s'" && sqlLiteral("") === "''");
  check("sqlLiteral refuses objects, arrays, NaN and Infinity (the fixture format has none)",
    throws(() => sqlLiteral({}), /unsupported/) && throws(() => sqlLiteral([1]), /unsupported/)
      && throws(() => sqlLiteral(NaN), /non-finite/) && throws(() => sqlLiteral(Infinity), /non-finite/));
  check("seedSql refuses a table name that is not a plain identifier",
    throws(() => seedSql({ schema: [], rows: { "t; DROP TABLE x": [[1]] } }), /unsupported table name/));
  // The seed file, run by plain SQLite, gives exactly the dump the export manifest describes.
  const db = new DatabaseSync(":memory:");
  db.exec(seedSql(fixture));
  const exp = committedExport;
  check("the seed file of the fixture restores every table with the export manifest's row counts and hashes",
    Object.entries(exp.tables).every(([t, m]) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n === m.rows && tableHash(db, t) === m.sha256));
  const odd = structuredClone(fixture);
  odd.rows.billing_events[0][2] = "it's \"quoted\"; -- not a comment\nline two ✓";
  const db2 = new DatabaseSync(":memory:");
  db2.exec(seedSql(odd));
  check("…and a value with quotes, a semicolon, a comment marker, a newline and non-ASCII comes back unchanged",
    db2.prepare("SELECT amount FROM billing_events WHERE event_id = ?").get(odd.rows.billing_events[0][0]).amount === odd.rows.billing_events[0][2]);
}

// ---- local only ----
{
  const ok = (args) => { try { return assertLocal(args); } catch { return false; } };
  const src = LOCAL_DATABASES.src.database_name;
  const C = ["-c", CONFIG_FILE];
  check("assertLocal accepts the four commands the rehearsal runs",
    ok(["d1", "execute", src, "--local", "--file", "seed.sql", ...C]) && ok(["d1", "export", src, "--local", "--output", "dump.sql", ...C])
      && ok(["d1", "execute", LOCAL_DATABASES.dst.database_name, "--local", "--file", "dump.sql", ...C])
      && ok(["d1", "migrations", "apply", LOCAL_DATABASES.schema.database_name, "--local", ...C]));
  check("assertLocal refuses --remote in any form, even beside --local, and --preview",
    !ok(["d1", "execute", src, "--local", "--remote", "--file", "x", ...C]) && !ok(["d1", "execute", src, "--local", "--remote=true", ...C])
      && !ok(["d1", "execute", src, "--local", "--no-remote", ...C]) && !ok(["d1", "execute", src, "--local", "--preview", ...C]));
  check("assertLocal refuses a command without --local, with it negated or given a value, or twice",
    !ok(["d1", "execute", src, "--file", "x", ...C]) && !ok(["d1", "execute", src, "--local", "--no-local", ...C])
      && !ok(["d1", "execute", src, "--local=false", ...C]) && !ok(["d1", "execute", src, "--local", "--local", ...C]));
  check("assertLocal refuses anything but d1 execute/export/migrations apply",
    !ok(["deploy", "--local", ...C]) && !ok(["d1", "delete", src, "--local", ...C]) && !ok(["d1", "migrations", "list", src, "--local", ...C]));
  check("assertLocal requires the placeholder database as the command's database, not just somewhere in the arguments",
    !ok(["d1", "execute", "defi_health", "--local", "--file", src, ...C]) && !ok(["d1", "execute", "--local", src, ...C]));
  check("assertLocal requires the temporary config and only it (not the repository's wrangler.jsonc, not --config=)",
    !ok(["d1", "execute", src, "--local", "--file", "x"]) && !ok(["d1", "execute", src, "--local", "-c", "../../wrangler.jsonc"])
      && !ok(["d1", "execute", src, "--local", "--config=wrangler.json"]) && !ok(["d1", "execute", src, "--local", ...C, "--config", "wrangler.jsonc"]));
  check("assertLocal refuses moving state out of the temporary folder (--persist-to, --cwd)",
    !ok(["d1", "execute", src, "--local", ...C, "--persist-to", "/srv"]) && !ok(["d1", "execute", src, "--local", ...C, "--cwd=/"]));
  const env = childEnv({ PATH: "/bin", CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", CF_API_KEY: "k", cf_email: "e", WRANGLER_LOG_PATH: "/x", HOME: "/h", USERPROFILE: "/u" }, "/tmp/x");
  check("the child environment has no Cloudflare credentials or Wrangler settings from outside",
    !Object.keys(env).some((k) => /^(CF_|WRANGLER_LOG)/i.test(k)) && !Object.entries(env).some(([k, v]) => /^CLOUDFLARE_/i.test(k) && k !== "CLOUDFLARE_CF_FETCH_ENABLED") && env.PATH === "/bin", env);
  check("…its HOME, USERPROFILE and config home are the temporary folder (no ~/.wrangler or XDG login is read)",
    env.HOME === "/tmp/x" && env.USERPROFILE === "/tmp/x" && env.XDG_CONFIG_HOME === "/tmp/x/config", env);
  check("…telemetry is off and Miniflare's cf.json download is switched off", env.WRANGLER_SEND_METRICS === "false" && env.CLOUDFLARE_CF_FETCH_ENABLED === "false", env);
  const cfg = wranglerConfig();
  check("the configuration names only placeholder databases, no account and no production database",
    cfg.d1_databases.every((d) => /^00000000-0000-4000-8000-00000000000\d$/.test(d.database_id) && d.database_name.startsWith("rehearsal-"))
      && !("account_id" in cfg) && !JSON.stringify(cfg).includes("defi_health"), cfg);
}

// ---- the round-trip comparison ----
{
  const fresh = () => { const db = new DatabaseSync(":memory:"); db.exec(seedSql(fixture)); return db; };
  check("roundtripCheck passes a faithful restore", roundtripCheck(fresh(), committedExport).ok);
  const sim = fresh(); sim.exec("CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB)");
  check("…and ignores the tables the local simulator adds (_cf_*)", roundtripCheck(sim, committedExport).ok);
  const changed = fresh(); changed.exec("UPDATE billing_events SET amount = '0.01'");
  const rc = roundtripCheck(changed, committedExport);
  check("a value changed on the way → d1_roundtrip_verified fails with table_hash_mismatch naming billing_events, no row values",
    !rc.ok && rc.detail.problems.some((p) => p.kind === "table_hash_mismatch" && p.table === "billing_events") && !/0\.01/.test(JSON.stringify(rc)), rc);
  const dropped = fresh(); dropped.exec("DELETE FROM sessions WHERE rowid = (SELECT MIN(rowid) FROM sessions)");
  check("a row lost on the way → table_row_count_mismatch naming sessions",
    roundtripCheck(dropped, committedExport).detail?.problems.some((p) => p.kind === "table_row_count_mismatch" && p.table === "sessions"));
  const lost = fresh(); lost.exec("DROP TABLE evidence_manifest");
  check("a table lost on the way → table_missing", roundtripCheck(lost, committedExport).detail?.problems.some((p) => p.kind === "table_missing" && p.table === "evidence_manifest"));
  const extra = fresh(); extra.exec("CREATE TABLE stray (a)");
  check("a table that appeared on the way → table_unlisted", roundtripCheck(extra, committedExport).detail?.problems.some((p) => p.kind === "table_unlisted" && p.table === "stray"));
  const noTrig = fresh(); noTrig.exec("DROP TRIGGER audit_no_update");
  check("the number of triggers restored is reported", roundtripCheck(noTrig, committedExport).triggers === 1 && roundtripCheck(fresh(), committedExport).triggers === 2);
}

// ---- refusals start nothing ----
{
  let calls = 0;
  const run = () => { calls++; return { status: 0, stdout: "", stderr: "" }; };
  const base = { fixture, manifest, exportManifest: committedExport, run };
  // Not a refusal: rehearseLocalD1 takes no target, so an extra argument cannot redirect it.
  const prod = await rehearseLocalD1({ ...base, target: "production" });
  check("the local-d1 runner only ever runs the local-d1 target (a target argument is ignored)", prod.target === "local-d1");
  calls = 0; // count only the refusals below
  const missing = await rehearseLocalD1({ ...base, exportManifest: null });
  check("no export manifest → refused export_manifest_missing", missing.status === "refused" && missing.reason === "export_manifest_missing");
  const tampered = structuredClone(fixture); tampered.rows.billing_events[0][2] = "1.00";
  const mm = await rehearseLocalD1({ ...base, fixture: tampered });
  check("a dump that does not match its export manifest → refused export_manifest_mismatch", mm.status === "refused" && mm.reason === "export_manifest_mismatch");
  const unexpected = await rehearseLocalD1({ ...base, expect: { ledger_head: "0099_later" } });
  check("an unexpected ledger head → refused", unexpected.status === "refused");
  check("…and no Wrangler process was started for any refusal", calls === 0, calls);
  const sync = rehearse({ fixture, manifest, exportManifest: committedExport, target: "local-d1" });
  check("the in-memory rehearse() never stands in for local-d1 (refused local_d1_needs_runner)", sync.status === "refused" && sync.reason === "local_d1_needs_runner");
  for (const t of ["production", "isolated", "staging"]) {
    const r = rehearse({ fixture, manifest, exportManifest: committedExport, target: t });
    check(`the existing refusal of target ${t} is unchanged`, r.status === "refused" && r.reason === { production: "production_target", isolated: "isolated_environment_not_approved", staging: "unknown_target" }[t], r);
  }
}

// ---- a failing step ----
{
  let dir = null;
  const run = (args, { cwd }) => {
    dir = cwd;
    if (args[1] === "export") return { status: 1, stdout: "", stderr: `INSERT INTO accounts VALUES ('acct-1', 'h1');\n✘ [ERROR] ${"x".repeat(500)}` };
    return { status: 0, stdout: "", stderr: "" };
  };
  const r = await rehearseLocalD1({ fixture, manifest, exportManifest: committedExport, run });
  check("a Wrangler step that fails → failed wrangler_step_failed naming the step and its exit code",
    r.status === "failed" && r.reason === "wrangler_step_failed" && r.step === "export" && r.exit === 1 && "seed" in r.d1.steps_ms, r);
  check("…keeping only the last line of its output, cut to 200 characters (no SQL it echoed)", r.last.length === 200 && !/acct-1/.test(r.last));
  check("…and the temporary folder is removed", dir && !fs.existsSync(dir), dir);
  let dir2 = null;
  const r0 = await rehearseLocalD1({ fixture, manifest, exportManifest: committedExport, run: () => ({ status: 0 }) });
  check("an export that exits 0 but writes no dump → failed export_wrote_no_dump (never a pass)", r0.status === "failed" && r0.reason === "export_wrote_no_dump", r0);
  const r2 = await rehearseLocalD1({ fixture, manifest, exportManifest: committedExport, run: (a, { cwd }) => { dir2 = cwd; if (a[1] === "export") fs.writeFileSync(path.join(cwd, "dump.sql"), "-- fake\n"); return { status: 0 }; } });
  check("an import that leaves no new database file → failed restored_database_not_found (never a pass)", r2.status === "failed" && r2.reason === "restored_database_not_found", r2);
  check("…and its temporary folder is removed too", dir2 && !fs.existsSync(dir2));
  // The environment each Wrangler process is given, with credentials set in this process.
  const saved = { t: process.env.CLOUDFLARE_API_TOKEN, h: process.env.HOME };
  process.env.CLOUDFLARE_API_TOKEN = "synthetic-not-a-token";
  const envs = [];
  await rehearseLocalD1({ fixture, manifest, exportManifest: committedExport, run: (a, { env, cwd }) => { envs.push({ env, cwd }); return { status: 0 }; } });
  if (saved.t === undefined) delete process.env.CLOUDFLARE_API_TOKEN; else process.env.CLOUDFLARE_API_TOKEN = saved.t;
  check("every Wrangler process gets the cleaned environment: no token although one is set here, HOME in its temporary folder",
    envs.length > 0 && envs.every(({ env, cwd }) => !("CLOUDFLARE_API_TOKEN" in env) && env.HOME === cwd && env.CLOUDFLARE_CF_FETCH_ENABLED === "false"), envs.map((e) => Object.keys(e.env).filter((k) => /CLOUDFLARE|HOME/.test(k))));

  // A restore that lost a table: the import "creates" a database without evidence_manifest.
  const lossy = (args, { cwd }) => {
    if (args[1] === "export") fs.writeFileSync(path.join(cwd, "dump.sql"), "-- fake\n");
    if (args[1] === "execute" && args[2] === LOCAL_DATABASES.dst.database_name) {
      const d = path.join(cwd, ".wrangler/state/v3/d1/miniflare-D1DatabaseObject");
      fs.mkdirSync(d, { recursive: true });
      const db = new DatabaseSync(path.join(d, "restored-by-fake.sqlite"));
      db.exec(seedSql(fixture));
      db.exec("DROP TABLE evidence_manifest");
      db.close();
    }
    return { status: 0 };
  };
  const lost = await rehearseLocalD1({ fixture, manifest, exportManifest: committedExport, run: lossy });
  check("a restore that lost a table → failed (post_restore_checks_errored), with d1_roundtrip_verified naming the table, never a crash or a pass",
    lost.status === "failed" && lost.reason === "post_restore_checks_errored" && lost.failed.includes("d1_roundtrip_verified")
      && lost.checks[0].detail.problems.some((p) => p.kind === "table_missing" && p.table === "evidence_manifest") && !/d1|d2|d3/.test(lost.error), lost);
}

// ---- through Wrangler's local D1 ----
const version = wranglerVersion();
if (!version) {
  check("wrangler is installed (devDependency) for the local-d1 round trip", false, "node_modules/wrangler missing: run npm ci");
} else {
  let dir = null;
  const wrapped = (args, opts) => { dir = opts.cwd; return spawnSync(process.execPath, [path.join(root, "node_modules/wrangler/bin/wrangler.js"), ...args], { ...opts, encoding: "utf8", timeout: 180000 }); };
  // Behind a proxy (its own process) that refuses and records every connection.
  const plog = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "restore-d1-proxy-")), "connections.log");
  const proxy = spawn(process.execPath, ["-e", `
    const net = require("node:net"), fs = require("node:fs");
    const srv = net.createServer((s) => { s.once("data", (d) => { fs.appendFileSync(${JSON.stringify(plog)}, d.toString().split("\\r\\n")[0] + "\\n"); s.end("HTTP/1.1 403 Forbidden\\r\\n\\r\\n"); }); s.on("error", () => {}); });
    srv.listen(0, "127.0.0.1", () => console.log(srv.address().port));`], { stdio: ["ignore", "pipe", "inherit"] });
  const port = await new Promise((res) => proxy.stdout.once("data", (d) => res(String(d).trim())));
  const proxyVars = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy"];
  const savedProxy = Object.fromEntries(proxyVars.map((k) => [k, process.env[k]]));
  for (const k of proxyVars.slice(0, 4)) process.env[k] = `http://127.0.0.1:${port}`;
  process.env.NO_PROXY = ""; process.env.no_proxy = "";
  const r = await rehearseLocalD1({ fixture, manifest, exportManifest: committedExport, run: wrapped });
  for (const [k, v] of Object.entries(savedProxy)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  proxy.kill();
  const attempts = fs.existsSync(plog) ? fs.readFileSync(plog, "utf8").split("\n").filter(Boolean) : [];
  check("the Wrangler round trip makes no outbound connection (all proxy variables pointed at a counting proxy: 0 attempts)", attempts.length === 0, attempts);
  check("the fixture goes through Wrangler's local D1 (seed, export, import into a fresh database) and passes", r.status === "passed", r.failed ?? r);
  check("…with d1_roundtrip_verified first and every post-restore check after it",
    r.checks?.[0]?.name === "d1_roundtrip_verified" && r.checks.length === CHECKS.length + 1, r.checks?.map((c) => c.name));
  check("…each step timed, the Wrangler version and the restored triggers recorded",
    ["seed", "export", "import", "roundtrip_check"].every((s) => r.d1?.steps_ms[s] > 0) && r.d1.wrangler === version && r.d1.triggers_restored === 2 && r.d1.dump_bytes > 0, r.d1);
  check("…and its temporary folder (Wrangler state included) is removed", dir && !fs.existsSync(dir), dir);

  // Awkward strings survive D1's own export and import.
  const odd = structuredClone(fixture);
  odd.rows.billing_events[0][2] = "it's \"quoted\"; -- not a comment\nline two ✓";
  odd.rows.evidence_manifest[0][1] = "r2://bucket/a'b/✓";
  const oddExp = exportManifest(odd);
  const r2 = await rehearseLocalD1({ fixture: odd, manifest: manifestOf(odd), exportManifest: oddExp, run: wrapped });
  check("values with quotes, a semicolon, a comment marker, a newline and non-ASCII survive D1's export and import (d1_roundtrip_verified)",
    r2.status === "passed" && r2.checks[0].ok, r2.failed ?? r2);

  // A tampered immutable row is still caught after the Wrangler round trip.
  const tampered = structuredClone(fixture);
  tampered.rows.audit_log[1][2] = "key_deleted";
  const r3 = await rehearseLocalD1({ fixture: tampered, manifest, exportManifest: exportManifest(tampered), run: wrapped });
  check("a tampered immutable row → failed immutable_hash_mismatch after the round trip (the checks are not vacuous on D1)",
    r3.status === "failed" && r3.failed.includes("immutable_hash_mismatch") && r3.checks[0].ok, r3.failed);

  const cli = spawnSync(process.execPath, [path.join(root, "scripts/restore-rehearsal.mjs"), "--target", "local-d1"], { encoding: "utf8", timeout: 240000 });
  check("the one-command CLI runs the local-d1 target and passes", cli.status === 0 && /"target": "local-d1"/.test(cli.stdout) && /"passed"/.test(cli.stdout), cli.stdout.slice(-400) + cli.stderr.slice(-400));
}

// ---- the record and the document ----
{
  const recs = fs.readdirSync(path.join(root, "docs/rehearsals")).filter((f) => /^\d{4}-\d{2}-\d{2}-restore-local-d1\.json$/.test(f));
  const rec = recs.length && JSON.parse(fs.readFileSync(path.join(root, "docs/rehearsals", recs[0]), "utf8"));
  check("a dated local-d1 rehearsal record with timed steps is committed",
    rec && rec.status === "passed" && rec.target === "local-d1" && rec.rehearsed_on === recs[0].slice(0, 10) && rec.d1?.steps_ms?.import > 0, recs);
  const doc = fs.readFileSync(path.join(root, "docs/architecture/recovery.md"), "utf8");
  check("recovery.md describes the local-d1 target and its record", /--target local-d1/.test(doc) && recs.every((f) => doc.includes(f)));
}

const failed = results.filter((x) => !x).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
