/* Platform regressions in the local Cloudflare runtime (workerd).
 *
 * The offline suites run worker/index.js in Node against a node:sqlite D1
 * shim and a Map-backed KV. This suite runs the same Worker, bundled by
 * `wrangler deploy --dry-run`, in workerd (the lockfile's Miniflare), and
 * pins behaviour the shim cannot see, in seven groups (run in this order):
 *
 *   A. local D1 migrations on POPULATED data, through the real
 *      `wrangler d1 migrations apply --local` and `d1 execute --local`;
 *   N. negative fixtures: a migration D1 refuses and one that loses rows
 *      must both be caught;
 *   R. the binding contract between the local config and wrangler.jsonc;
 *   B. static responses vs API fallback through the real assets binding;
 *   C. every cron in wrangler.jsonc, then a replay of the same tick, with no
 *      provider secrets and every outbound request failing, including the
 *      job_runs rows each cron records;
 *   D. binding semantics where workerd and the shim disagree;
 *   M. the load-test metering contract on workerd D1.
 *
 * Credential-free and offline: a derived local-only config (no account,
 * routes, AI or remote IDs), in-memory or temp-dir state, outbound fetch
 * answered 503 by the harness. Nothing is sent to Cloudflare or a provider.
 *
 *   node test/workerd-runtime.mjs                 all groups (~2 min, most of it the wrangler CLI in A and N)
 *   node test/workerd-runtime.mjs --only B,D      some groups
 *   node test/workerd-runtime.mjs --json out.json the report as JSON
 *   node test/workerd-runtime.mjs --self-test     shows the detectors and the report can fail (no runtime)
 *   node test/workerd-runtime.mjs --fault D       throws inside group D, to see the crash report
 *
 * The report. Each group is `passed`, `failed` (a check failed, or it
 * recorded no check), `crashed` (it threw; the error is kept and the later
 * groups still run) or `not_run`. The exit code is 0 only when every
 * requested group passed, so a default run needs all seven. The --json file
 * is written before the first group and after every group, with
 * `complete: false` until the summary: a run that dies leaves the groups it
 * finished on disk. An unknown or empty --only value, or any unknown
 * argument, exits 2 before anything runs.
 *
 * On a failed HTTP check, the route, status, headers and the first 2 KB of
 * the body are written to $WORKERD_ARTIFACTS (default: a temp dir) and the
 * path is printed. Nothing is written when everything passes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as H from "../scripts/workerd-harness.mjs";
import { SOLD_HISTORY_DAYS } from "../worker/lib/retention-prune.js";
import { D1, KV } from "./d1.mjs";

const GROUPS = ["A", "N", "R", "B", "C", "D", "M"]; // run order
const USAGE = `usage: node test/workerd-runtime.mjs [--only <groups>] [--json <file>] [--fault <group>]
       node test/workerd-runtime.mjs --self-test
  groups: ${GROUPS.join(", ")} (comma-separated, upper case; default: all)`;

/** { only, json, fault, selfTest } or { error }. Nothing is defaulted from a bad value. */
function parseArgs(argv) {
  const o = { only: null, json: null, fault: null, selfTest: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--self-test") { o.selfTest = true; continue; }
    if (!["--only", "--json", "--fault"].includes(a)) return { error: `unknown argument ${JSON.stringify(a)}` };
    const v = argv[++i];
    if (v === undefined || v.startsWith("--") || !v.trim()) return { error: `${a} needs a value` };
    o[a.slice(2)] = v;
  }
  if (o.only != null) {
    const ids = o.only.split(",").map((s) => s.trim());
    const bad = ids.filter((g) => !GROUPS.includes(g));
    if (bad.length) return { error: `--only: unknown group ${bad.map((g) => JSON.stringify(g)).join(", ")}` };
    o.only = GROUPS.filter((g) => ids.includes(g));
  } else o.only = [...GROUPS];
  if (o.fault != null && !o.only.includes(o.fault)) return { error: `--fault: ${JSON.stringify(o.fault)} is not a group of this run` };
  return o;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.error) { console.error(`workerd-runtime: ${opts.error}\n${USAGE}`); process.exit(2); }
const SELF_TEST = opts.selfTest;
const FIX = path.join(H.ROOT, "test/fixtures/workerd");
const SITE = path.join(FIX, "site");
const SEED = path.join(FIX, "populated-0016.sql");
const SEED_AT = "0016";

/**
 * Checks, groups and the report. One per run; the self-test makes its own
 * with made-up groups to show a crash is reported and not lost.
 */
function reporter({ requested, jsonOut = null, fault = null, print = console.log }) {
  const results = [], timings = {}, findings = [], groups = {}, executed = [];
  let current = null, jsonError = null;
  const flush = (complete = false) => {
    if (!jsonOut) return;
    try { fs.writeFileSync(jsonOut, JSON.stringify({ requested, executed, complete, groups, results, timings, findings }, null, 2)); }
    catch (e) { jsonError = String(e && e.message || e); }
  };
  function check(name, cond, detail) {
    results.push({ group: current, name, ok: !!cond, xfail: false });
    print((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
  }
  // A known, documented deviation: reported, not failed, while it stays exactly as documented.
  function known(name, isKnown, ref, detail) {
    results.push({ group: current, name, ok: isKnown, xfail: isKnown });
    print((isKnown ? "XFAIL " : "FAIL  ") + name + `  [${ref}]` + (isKnown ? "" : "  →  changed: " + JSON.stringify(detail)));
    if (isKnown) findings.push({ group: current, name, ref });
  }
  // Runs one group. A throw is that group's result, never the end of the run.
  async function group(id, title, fn) {
    if (!requested.includes(id)) return;
    print(`\n${id}. ${title}`);
    const g = groups[id] = { status: "running", checks: 0, failed: 0, known: 0, error: null, ms: 0 };
    const started = Date.now();
    executed.push(id);
    current = id;
    flush();
    try {
      if (fault === id) throw new Error(`--fault: deliberate crash in group ${id}`);
      await fn();
    } catch (e) {
      g.error = { message: String(e && e.message || e), stack: e && e.stack ? String(e.stack) : null };
      print(`CRASH group ${id}: ${g.error.stack || g.error.message}`);
    }
    const mine = results.filter((x) => x.group === id);
    g.checks = mine.length;
    g.failed = mine.filter((x) => !x.ok).length;
    g.known = mine.filter((x) => x.xfail).length;
    g.ms = Date.now() - started;
    g.status = g.error ? "crashed" : g.failed || !g.checks ? "failed" : "passed";
    // Counted in the summary line too, so "n/n passed" cannot sit above a crash.
    if (g.error) results.push({ group: id, name: `group ${id} crashed: ${g.error.message}`, ok: false, xfail: false, crash: true });
    else if (!g.checks) { results.push({ group: id, name: `group ${id} recorded no check`, ok: false, xfail: false }); print(`FAIL  group ${id} recorded no check`); }
    current = null;
    flush();
  }
  // Prints the summary, writes the final JSON and returns the exit code.
  function finish() {
    for (const id of requested) {
      if (groups[id]) continue;
      groups[id] = { status: "not_run", checks: 0, failed: 0, known: 0, error: null, ms: 0 };
      results.push({ group: id, name: `group ${id} did not run`, ok: false, xfail: false });
      print(`FAIL  group ${id} did not run`);
    }
    const failed = results.filter((x) => !x.ok);
    const xfail = results.filter((x) => x.xfail).length;
    const notPassed = requested.filter((id) => groups[id].status !== "passed");
    print(`\ngroups: ${requested.map((id) => `${id} ${groups[id].status.replace("_", " ")} (${groups[id].checks})`).join(", ")}`);
    print(`workerd-runtime: ${results.length - failed.length}/${results.length} passed${xfail ? ` (${xfail} known deviations)` : ""}`);
    print("timings_ms " + JSON.stringify(timings));
    flush(true);
    if (jsonError) print(`FAIL  the --json file could not be written: ${jsonError}`);
    return failed.length || notPassed.length || jsonError ? 1 : 0;
  }
  flush();
  return { results, timings, findings, groups, check, known, group, finish, jsonError: () => jsonError };
}

const report = reporter({ requested: SELF_TEST ? ["self-test"] : opts.only, jsonOut: opts.json, fault: opts.fault });
if (report.jsonError()) { console.error(`workerd-runtime: --json: ${report.jsonError()}\n${USAGE}`); process.exit(2); }
const { check, known, group, timings, findings } = report;
let artifactsDir = null;
async function capture(label, res, body) {
  artifactsDir ||= process.env.WORKERD_ARTIFACTS || fs.mkdtempSync(path.join(os.tmpdir(), "workerd-artifacts-"));
  fs.mkdirSync(artifactsDir, { recursive: true });
  const f = path.join(artifactsDir, label.replace(/[^\w.-]+/g, "_") + ".txt");
  fs.writeFileSync(f, `${res.status}\n${[...res.headers].map(([k, v]) => `${k}: ${v}`).join("\n")}\n\n${String(body).slice(0, 2048)}`);
  console.log(`      captured: ${f}`);
}
const time = async (k, fn) => { const t = Date.now(); try { return await fn(); } finally { timings[k] = Date.now() - t; } };

function isSpaHtml(type, body) { return /text\/html/.test(type || "") && /<title>workerd fixture home<\/title>/.test(body); }
function diffCounts(before, after) { return Object.keys(before).filter((t) => before[t] !== after[t]).map((t) => ({ table: t, before: before[t], after: after[t] })); }
// Every host the Worker may call with no secrets configured. A new host here
// is a new outbound dependency: add it on purpose (and to docs/coverage-inventory.json).
const PROVIDER_HOSTS = new Set(["ethereum-rpc.publicnode.com", "api.coingecko.com", "coins.llama.fi", "hub.snapshot.org", "api.etherscan.io",
  "www.treasury.gov", "sanctionslistservice.ofac.treas.gov", "defiscoring.com", "api.llama.fi", "yields.llama.fi"]);
function unexpectedHosts(urls) { return [...new Set(urls.map((u) => new URL(u).host))].filter((h) => !PROVIDER_HOSTS.has(h)); }

// The Worker's own source for the static scan in group D: worker/index.js and
// every regular .js file under worker/lib and worker/handlers, at any depth.
// Directories (whatever their name), other file types and non-JS files are
// skipped; a root that does not exist throws instead of scanning nothing.
const SOURCE_ROOTS = ["worker/index.js", "worker/lib", "worker/handlers"];
function sourceFiles(roots) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".js")) out.push(p);
    }
  };
  for (const r of roots) { if (fs.statSync(r).isDirectory()) walk(r); else out.push(r); }
  return out;
}
// Every KV put with a literal expirationTtl below 60 s (KV refuses those), with
// the binding it is called on, or null when the call is not `env.<BINDING>.put(`.
function lowTtlPuts(files) {
  const out = [];
  for (const f of files) {
    const src = fs.readFileSync(f, "utf8");
    for (const m of src.matchAll(/expirationTtl:\s*(\d+(?:\s*\*\s*\d+)*)/g)) {
      const ttl = m[1].split("*").reduce((n, x) => n * Number(x), 1);
      if (ttl >= 60) continue;
      const call = /env\.(\w+)\s*\.put\((?:(?!env\.)[^;])*$/.exec(src.slice(0, m.index));
      out.push({ file: f, line: src.slice(0, m.index).split("\n").length, ttl, binding: call ? call[1] : null });
    }
  }
  return out;
}

// job_runs (#142) in group C: the jobs each cron in wrangler.jsonc starts and
// the outcome each records, [first tick, replay of the same tick], with no
// secrets and every provider unreachable. Each run is one closed row.
//   retention-prune    ok       needs only D1.
//   sanctions-refresh  skipped  no feed URL is configured without secrets.
//   review-queue       ok       needs only D1 (0053); no record is due, so nothing is created.
//   report-drafts      skipped  the report_sync switch is off.
//   report-retention   skipped  REPORT_RECORDS_ENABLED is not set.
//   reconcile-registry skipped  RECONCILE_ENABLED is not set.
//   evaluate-inclusion skipped  INCLUSION_JOB_ENABLED is not set.
//   alert-scan         ok       the scan completes; no rule fires from missing data.
//   rescore            failed, then skipped. The first tick claims the one due
//                      watched wallet; with every provider down its score is
//                      withheld (data_unavailable), which the queue counts as
//                      a failed attempt and backs off (15 minutes by default),
//                      so the replay finds nothing due (all_fresh).
//   ingest             skipped  INGEST_ENABLED is not set.
//   build-snapshot     skipped  RANK_SNAPSHOT_JOB_ENABLED is not set.
//   control-events     skipped  CONTROL_EVENTS_ENABLED is not set.
// This is what main does today, pinned so a change is seen. Whether `failed`
// then `skipped` is the intended record for the re-score job with every
// provider down is the Runtime owner's to confirm (#557); if that changes,
// change this table with it.
const CRON_RUNS = {
  "17 3 * * *": { "retention-prune": ["ok", "ok"], "sanctions-refresh": ["skipped", "skipped"], "review-queue": ["ok", "ok"], "report-drafts": ["skipped", "skipped"], "report-retention": ["skipped", "skipped"], "reconcile-registry": ["skipped", "skipped"], "evaluate-inclusion": ["skipped", "skipped"] },
  "*/5 * * * *": { "alert-scan": ["ok", "ok"] },
  "*/15 * * * *": { rescore: ["failed", "skipped"] },
  "*/30 * * * *": { ingest: ["skipped", "skipped"], "build-snapshot": ["skipped", "skipped"], "control-events": ["skipped", "skipped"] },
};
const expectedRuns = (cron, pass) => Object.entries(CRON_RUNS[cron] || {}).map(([job, o]) => `${job} cron ${o[pass]}`);
// The scheduled time group C gives every cron: the latest 03:17 UTC (the
// daily cron's minute) at or before `now`. The retention prune cuts scores at
// the real clock minus DATA_RETENTION_DAYS (a var in wrangler.jsonc, which the
// local config carries) or the longest history a plan sells, whichever is
// longer, so a fixed date here would leave the "recent" score
// the group inserts an hour before the tick outside the window once enough
// days had passed.
const DAY_MS = 86_400_000;
const retentionMs = () => Math.max(parseInt(H.readProdConfig().vars?.DATA_RETENTION_DAYS || "180", 10), SOLD_HISTORY_DAYS) * DAY_MS;
function dailyTick(now) {
  const d = new Date(now);
  const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 3, 17);
  return t <= now ? t : t - DAY_MS;
}
// A run row as "job trigger outcome"; a row that was never closed is "open".
const runKey = (r) => `${r.job} ${r.trigger} ${r.finished_at == null ? "open" : r.outcome}`;
// What is missing from, and what is unexpected in, a set of job_runs rows.
function runsDiff(expected, rows) {
  const unexpected = rows.map(runKey).sort();
  const missing = [];
  for (const k of [...expected].sort()) { const i = unexpected.indexOf(k); if (i < 0) missing.push(k); else unexpected.splice(i, 1); }
  return { missing, unexpected, same: !missing.length && !unexpected.length };
}

/* ---------- self-test: each detector, and the report itself, catches its failure ---------- */
if (SELF_TEST) {
  await group("self-test", "each detector and the report catch their failure (no runtime)", async () => {
    const { maxCompoundTerms } = await import("./migration-d1-limits.mjs").catch(() => ({}));
    check("self-test: a JSON 404 is not mistaken for the SPA page", !isSpaHtml("application/json", '{"success":false}'));
    check("self-test: the SPA page is recognised", isSpaHtml("text/html; charset=utf-8", fs.readFileSync(path.join(SITE, "index.html"), "utf8")));
    check("self-test: a changed row count is reported", diffCounts({ a: 1, b: 2 }, { a: 1, b: 3 }).length === 1);
    check("self-test: a host outside the provider allowlist is reported", unexpectedHosts(["https://evil.example/x"]).length === 1);
    if (maxCompoundTerms) check("self-test: compound counter available from #472", maxCompoundTerms("SELECT 1 UNION SELECT 2") === 2);

    // The source walk. Git keeps no empty directory, so the tree is built here.
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), "workerd-selftest-"));
    for (const d of ["lib/nested/deeper", "lib/empty", "lib/named.js", "handlers"]) fs.mkdirSync(path.join(tree, d), { recursive: true });
    const put = (rel, text) => fs.writeFileSync(path.join(tree, rel), text);
    put("index.js", "await env.DEFI_CACHE.put(k, v, { expirationTtl: 604800 });\n");
    put("lib/top.js", "// nothing\nawait env.GONE\n  .put(k, v, { expirationTtl: 15 });\n");
    put("lib/nested/a.js", "await env.DEFI_CACHE.put(k, v, { expirationTtl: 30 });\n");
    put("lib/nested/deeper/b.js", "await kv.put(k, v, { expirationTtl: 10 });\nawait env.DEFI_CACHE.put(k, v, { expirationTtl: 5 * 60 });\n");
    put("lib/named.js/inner.js", "export {};\n");
    put("lib/notes.txt", "await env.DEFI_CACHE.put(k, v, { expirationTtl: 1 });\n");
    put("lib/nested/readme.md", "expirationTtl: 2\n");
    put("handlers/h.js", "await env.DEFI_CACHE.put(k, v, { expirationTtl: ttl });\n");
    const rel = (f) => path.relative(tree, f).split(path.sep).join("/");
    let walked = null, walkError = null;
    try { walked = sourceFiles(["index.js", "lib", "handlers"].map((r) => path.join(tree, r))).map(rel); } catch (e) { walkError = String(e && e.message || e); }
    check("self-test: the source walk returns exactly the .js files of a tree with nested, empty and .js-named directories and non-JS files, without throwing",
      JSON.stringify(walked) === JSON.stringify(["index.js", "lib/named.js/inner.js", "lib/nested/a.js", "lib/nested/deeper/b.js", "lib/top.js", "handlers/h.js"]), { walked, walkError });
    let missingRoot = null;
    try { sourceFiles([path.join(tree, "absent")]); } catch (e) { missingRoot = e.code; }
    check("self-test: a scan root that does not exist throws instead of scanning nothing", missingRoot === "ENOENT", missingRoot);
    const low = lowTtlPuts(sourceFiles([tree])).map((x) => `${rel(x.file)}:${x.line} ${x.ttl} ${x.binding}`);
    check("self-test: a literal KV TTL below 60 s is reported with its file, line and binding, at any depth; 60 s and above, products and non-JS files are not",
      JSON.stringify(low) === JSON.stringify(["lib/nested/a.js:1 30 DEFI_CACHE", "lib/nested/deeper/b.js:1 10 null", "lib/top.js:3 15 GONE"]), low);

    // The job_runs comparison of group C.
    const row = (job, outcome, finished_at = 1) => ({ job, trigger: "cron", outcome, finished_at });
    const want = expectedRuns("17 3 * * *", 0);
    const d = (rows) => runsDiff(want, rows);
    check("self-test: job_runs: the stated rows are accepted", d([row("sanctions-refresh", "skipped"), row("retention-prune", "ok")]).same);
    check("self-test: job_runs: a job that recorded no run is reported", JSON.stringify(d([row("retention-prune", "ok")]).missing) === '["sanctions-refresh cron skipped"]');
    check("self-test: job_runs: an unexpected outcome is reported",
      JSON.stringify(d([row("retention-prune", "failed"), row("sanctions-refresh", "skipped")])) === '{"missing":["retention-prune cron ok"],"unexpected":["retention-prune cron failed"],"same":false}');
    check("self-test: job_runs: a run left open is reported", d([row("retention-prune", null, null), row("sanctions-refresh", "skipped")]).unexpected.join() === "retention-prune cron open");
    check("self-test: job_runs: a second run of the same job is reported", d([row("retention-prune", "ok"), row("retention-prune", "ok"), row("sanctions-refresh", "skipped")]).unexpected.join() === "retention-prune cron ok");
    check("self-test: job_runs: a run with another trigger is reported", !d([{ ...row("retention-prune", "ok"), trigger: "manual" }, row("sanctions-refresh", "skipped")]).same);
    check("self-test: job_runs: the replay expectation differs from the first tick only where stated (rescore)",
      JSON.stringify(Object.keys(CRON_RUNS).filter((c) => expectedRuns(c, 0).join() !== expectedRuns(c, 1).join())) === '["*/15 * * * *"]');

    // Group C's tick follows the clock: at any date the score inserted an
    // hour before it is inside the prune's window, and the seeded one is not.
    const at = (iso) => Date.parse(iso);
    const ticks = [["2026-12-13T03:16:59.999Z", "2026-12-12T03:17:00.000Z"], ["2026-12-13T03:17:00.000Z", "2026-12-13T03:17:00.000Z"], ["2026-12-13T23:59:59.999Z", "2026-12-13T03:17:00.000Z"],
      ["2027-01-01T00:00:00.000Z", "2026-12-31T03:17:00.000Z"], ["2028-03-01T02:00:00.000Z", "2028-02-29T03:17:00.000Z"], ["2027-06-09T12:00:00.000Z", "2027-06-09T03:17:00.000Z"], ["2031-08-20T10:00:00.000Z", "2031-08-20T03:17:00.000Z"]];
    const wrongTick = ticks.filter(([now, want]) => new Date(dailyTick(at(now))).toISOString() !== want).map(([now]) => [now, new Date(dailyTick(at(now))).toISOString()]);
    check("self-test: group C's tick is the latest 03:17 UTC at or before the clock (either side of the minute, year end, leap day)", wrongTick.length === 0, wrongTick);
    const window = retentionMs();
    const survives = (now, computedAt) => computedAt >= now - window; // the prune deletes computed_at < cutoff
    check(`self-test: at each of those clocks the score inserted an hour before the tick is inside the ${window / DAY_MS}-day retention window, and the seeded 2025-01-01 one is outside it`,
      window >= 2 * DAY_MS && ticks.every(([now]) => survives(at(now), dailyTick(at(now)) - 3600_000) && !survives(at(now), at("2025-01-01T00:00:00Z"))));

    // The report: a crash in one group must not lose the others, the JSON or the summary.
    const out = path.join(tree, "report.json");
    const lines = [];
    const fake = reporter({ requested: ["P", "X", "F", "E", "Q"], jsonOut: out, print: (s) => lines.push(s) });
    const atStart = JSON.parse(fs.readFileSync(out, "utf8"));
    await fake.group("P", "passes", async () => { fake.check("p1", true); });
    let during = null, ranZ = false;
    await fake.group("X", "throws after one check", async () => { fake.check("x1", true); during = JSON.parse(fs.readFileSync(out, "utf8")); throw new Error("boom"); });
    await fake.group("F", "has a failing check", async () => { fake.check("f1", false, "detail"); fake.check("f2", true); });
    await fake.group("E", "records no check", async () => {});
    await fake.group("Z", "was not requested", async () => { ranZ = true; });
    const code = fake.finish();
    const rep = JSON.parse(fs.readFileSync(out, "utf8"));
    const st = (r) => Object.fromEntries(Object.entries(r.groups).map(([k, g]) => [k, `${g.status} ${g.checks}/${g.failed}`]));
    check("self-test: report: the JSON exists before the first group, listing what was requested",
      atStart.complete === false && atStart.requested.join() === "P,X,F,E,Q" && atStart.executed.length === 0, atStart);
    check("self-test: report: the JSON on disk while a later group runs already holds the finished group",
      during && during.complete === false && JSON.stringify(st(during)) === '{"P":"passed 1/0","X":"running 0/0"}', during && st(during));
    check("self-test: report: a group that throws is `crashed` with its error, and the check it recorded first is kept",
      rep.groups.X.status === "crashed" && rep.groups.X.error.message === "boom" && /boom/.test(rep.groups.X.error.stack) && rep.groups.X.checks === 1 && rep.results.some((x) => x.name === "x1" && x.ok), rep.groups.X);
    check("self-test: report: the groups after the crash still run and are reported (failed check, no check, not run)",
      JSON.stringify(st(rep)) === '{"P":"passed 1/0","X":"crashed 1/0","F":"failed 2/1","E":"failed 0/0","Q":"not_run 0/0"}' && rep.executed.join() === "P,X,F,E" && rep.complete === true, st(rep));
    check("self-test: report: a group that was not requested does not run", ranZ === false && !rep.groups.Z);
    check("self-test: report: the summary line and the group line are printed after a crash, and the exit code is 1",
      code === 1 && lines.includes("workerd-runtime: 3/7 passed") && lines.some((l) => /^\ngroups: P passed \(1\), X crashed \(1\), F failed \(2\), E failed \(0\), Q not run \(0\)$/.test(l)), { code, tail: lines.slice(-4) });
    const partial = reporter({ requested: ["P", "Q"], print: () => {} });
    await partial.group("P", "passes", async () => { partial.check("p1", true); });
    check("self-test: report: a requested group with no outcome fails the run although every check passed", partial.finish() === 1 && partial.groups.Q.status === "not_run");
    const good = reporter({ requested: ["P"], print: () => {} });
    await good.group("P", "passes", async () => { good.check("p1", true); good.known("k1", true, "ref"); });
    check("self-test: report: a run whose requested groups all pass exits 0 (a known deviation is not a failure)", good.finish() === 0 && good.groups.P.status === "passed" && good.groups.P.known === 1);
    const unwritable = reporter({ requested: ["P"], jsonOut: path.join(tree, "absent", "report.json"), print: () => {} });
    await unwritable.group("P", "passes", async () => { unwritable.check("p1", true); });
    check("self-test: report: a JSON file that cannot be written fails the run", unwritable.finish() === 1 && !!unwritable.jsonError());

    // Arguments, in-process and through the command line (nothing starts: both end before the first group's body).
    const err = (...argv) => parseArgs(argv).error || null;
    check("self-test: arguments: no --only means all seven groups, in run order", parseArgs([]).only.join() === "A,N,R,B,C,D,M" && parseArgs(["--only", "D, B"]).only.join() === "B,D");
    const refused = [["--only", "Z"], ["--only", "d"], ["--only", ""], ["--only", "A,,B"], ["--only", ","], ["--only"], ["--only", "--json", "x"], ["--onyl", "D"], ["--json"], ["--only", "A", "--fault", "D"]].map((a) => err(...a));
    check("self-test: arguments: an unknown, lower-case, empty or missing --only value is an error, as is an unknown argument", refused.every(Boolean), refused);
    const cli = (...argv) => spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...argv], { encoding: "utf8", timeout: 60_000 });
    for (const argv of [["--only", "Z"], ["--only", ""], ["--only"]]) {
      const r = cli(...argv, "--json", path.join(tree, "never.json"));
      check(`self-test: command line: ${JSON.stringify(argv.join(" "))} exits 2, names the valid groups and runs nothing`,
        r.status === 2 && /groups: A, N, R, B, C, D, M/.test(r.stderr) && !/passed/.test(r.stdout) && !fs.existsSync(path.join(tree, "never.json")), { status: r.status, stderr: r.stderr.slice(-300) });
    }
    const crashJson = path.join(tree, "crash.json");
    const r = cli("--only", "R", "--fault", "R", "--json", crashJson);
    const cr = fs.existsSync(crashJson) ? JSON.parse(fs.readFileSync(crashJson, "utf8")) : null;
    check("self-test: command line: a group that throws still ends with the summary line and the JSON (`crashed`, complete), exit 1",
      r.status === 1 && /^workerd-runtime: 0\/1 passed$/m.test(r.stdout) && /^groups: R crashed \(0\)$/m.test(r.stdout)
        && cr && cr.complete === true && cr.groups.R.status === "crashed" && /deliberate crash/.test(cr.groups.R.error.message) && cr.requested.join() === "R",
      { status: r.status, stdout: r.stdout.slice(-300), json: cr && cr.groups });
    fs.rmSync(tree, { recursive: true, force: true });
  });
  process.exit(report.finish());
}

/* ---------- shared runtime ---------- */
let wd, bundleFile, rt;
async function runtime() {
  if (rt) return rt;
  wd = H.workdir({ siteDir: SITE });
  const b = await time("bundle_ms", async () => H.bundle(wd));
  bundleFile = b.file;
  rt = await time("start_ms", () => H.start(wd, { bundleFile }));
  // Production-shaped state for B, C and D: migrated to SEED_AT, seeded, then
  // every later migration applied on top (the path a live D1 takes).
  const db = await rt.d1();
  rt.migration = await time("migrate_seeded_ms", async () => {
    const a = await H.applyMigrations(db, H.migrationFiles(undefined, SEED_AT));
    if (a.failedAt) return a;
    await H.execSqlFile(db, SEED);
    const b = await H.applyMigrations(db, H.migrationFiles());
    return { ...b, applied: [...a.applied, ...b.applied] };
  });
  return rt;
}
async function tableCounts(db) {
  const tables = (await db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name").all()).results.map((r) => r.name);
  const out = {};
  for (const t of tables) out[t] = (await db.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).first()).n;
  return out;
}

/* ================= A. migrations on populated data (real wrangler CLI) ================= */
await group("A", "local D1 migrations on populated data", async () => {
  const w = H.workdir({ siteDir: SITE });
  H.setMigrationsDir(w, H.stagedMigrations(w, SEED_AT));
  const m1 = await time("A_migrate_to_seed_ms", async () => H.migrationsCli(w));
  check(`wrangler d1 migrations apply --local: 0001–${SEED_AT} on an empty D1`, m1.ok && m1.applied.length === H.migrationFiles(undefined, SEED_AT).length, m1);
  const seed = H.d1ExecuteCli(w, { file: SEED });
  check("wrangler d1 execute --local --file: the populated fixture loads", seed.ok, seed.out.slice(-400));
  {
    // wrangler's local D1 commands run their own Miniflare. Point its proxy at
    // a local socket that records every CONNECT: none may be made (S07-N49).
    // spawnSync blocks this event loop, so connections queue in the backlog
    // and are counted once the command returns.
    const net = await import("node:net");
    const seen = [];
    const trap = net.createServer((sock) => { seen.push(sock.remoteAddress); sock.once("data", (b) => seen.push(b.toString().split("\r\n")[0])); sock.destroy(); });
    await new Promise((res) => trap.listen(0, "127.0.0.1", res));
    const proxy = `http://127.0.0.1:${trap.address().port}`;
    const probe = H.d1ExecuteCli(w, { command: "SELECT 1 AS one", env: { HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy } });
    await new Promise((res) => setTimeout(res, 200));
    trap.close();
    check("wrangler d1 execute --local makes no outbound connection (no request.cf fetch to workers.cloudflare.com)",
      probe.ok && probe.results[0]?.one === 1 && seen.length === 0, { ok: probe.ok, connections: seen });
  }
  const q = (sql) => H.d1ExecuteCli(w, { command: sql }).results;
  const countsSql = (names) => names.map((t) => `SELECT '${t}' AS t, COUNT(*) AS n FROM "${t}"`).join(" UNION ALL ");
  const tablesBefore = q("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations' ORDER BY name").map((r) => r.name);
  // One statement per ≤5 tables: D1 caps a compound SELECT at 5 terms.
  const counts = (names) => { const o = {}; for (let i = 0; i < names.length; i += 5) for (const r of q(countsSql(names.slice(i, i + 5)))) o[r.t] = r.n; return o; };
  const before = counts(tablesBefore);
  check(`seeded rows present in ${Object.values(before).filter((n) => n > 0).length} tables`, before.users === 3 && before.work_items === 2 && before.alert_deliveries === 2, before);

  H.setMigrationsDir(w, path.join(H.ROOT, "migrations"));
  const m2 = await time("A_migrate_rest_ms", async () => H.migrationsCli(w));
  const rest = H.migrationFiles().length - H.migrationFiles(undefined, SEED_AT).length;
  const recorded = q("SELECT COUNT(*) AS n FROM d1_migrations")[0]?.n;
  check(`wrangler d1 migrations apply --local: the remaining ${rest} migrations apply on top of populated data`, m2.ok && m2.applied.length === rest && recorded === H.migrationFiles().length,
    { failedAt: m2.failedAt, error: m2.error, applied: m2.applied, recorded });
  if (!m2.ok) findings.push({ group: "A", name: `migration ${m2.failedAt} fails on populated local D1`, error: m2.error });
  const after = counts(tablesBefore);
  check("no pre-existing table gained or lost rows", diffCounts(before, after).length === 0, diffCounts(before, after));
  // D1 refuses PRAGMA integrity_check (SQLITE_AUTH); quick_check is allowed.
  const integ = q("PRAGMA quick_check");
  check("PRAGMA quick_check is ok (integrity_check is not authorised on D1)", integ.length === 1 && Object.values(integ[0])[0] === "ok", integ);
  const fk = q("PRAGMA foreign_key_check");
  check("PRAGMA foreign_key_check is clean", fk.length === 0, fk.slice(0, 5));
  const edge = q("SELECT (SELECT COUNT(*) FROM alert_deliveries WHERE channel_id IS NULL) AS orphan, (SELECT display_name FROM users WHERE id = 3) AS name, (SELECT state FROM work_items WHERE state = 'failed_parked') AS parked, (SELECT revoked_at FROM api_keys WHERE id = 'key-revoked') AS revoked");
  check("edge rows survive unchanged (delivery without channel, non-ASCII name, parked item, revoked key)",
    edge[0]?.orphan === 1 && edge[0]?.name === "Suspendu — ünïcode" && edge[0]?.parked === "failed_parked" && edge[0]?.revoked === 1767312000000, edge);
});

/* ================= N. negative fixtures: the upgrade checks fail when they should ================= */
await group("N", "negative fixtures (test/fixtures/workerd/negative): each must be caught", async () => {
  for (const [file, expect] of [["9001_compound_over_limit.sql", "apply"], ["9002_silent_row_loss.sql", "rows"]]) {
    const w = H.workdir({ siteDir: SITE });
    H.setMigrationsDir(w, H.stagedMigrations(w, SEED_AT));
    H.migrationsCli(w);
    H.d1ExecuteCli(w, { file: SEED });
    const dir = H.stagedMigrations(w, "9999");
    fs.copyFileSync(path.join(FIX, "negative", file), path.join(dir, file));
    const q = (sql) => H.d1ExecuteCli(w, { command: sql }).results;
    const before = q("SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM account_identities) AS ids")[0];
    H.setMigrationsDir(w, dir);
    const m = H.migrationsCli(w);
    const after = q("SELECT (SELECT COUNT(*) FROM users) AS users, (SELECT COUNT(*) FROM account_identities) AS ids")[0];
    if (expect === "apply") check(`negative ${file}: wrangler d1 migrations apply --local refuses it`, !m.ok && m.failedAt === file && /compound SELECT/.test(m.error || ""), m);
    else check(`negative ${file}: it applies, and the row-count check reports the loss`, m.ok && diffCounts(before, after).length === 2, { m: m.ok, before, after });
  }
});

/* ================= R. binding contract: test environment vs production's binding names ================= */
await group("R", "binding identity: the local config against wrangler.jsonc, and refusal when a binding is missing", async () => {
  const prod = H.readProdConfig();
  const w = H.workdir({ siteDir: SITE });
  const c = H.bindingContract(prod, w.cfg);
  check("derived local config meets the contract: every production binding present by name, no production identity",
    c.status === "ready" && c.missing.length === 0 && c.identity.length === 0 && c.extra.length === 0, c);
  check("…and the only binding absent by design is AI (remote-only), with its reason",
    c.absent_by_design.map((x) => x.binding).join() === (prod.ai?.binding || ""), c.absent_by_design);
  const clone = () => JSON.parse(JSON.stringify(w.cfg));
  const refusal = async (label, cfg, re) => {
    const t = Date.now();
    let err = null;
    try { const rt2 = await H.start({ ...w, cfg }, { bundleFile: "/nonexistent/never-loaded.js", prod }); await rt2.dispose(); } catch (e) { err = e; }
    check(`missing/unsafe binding refused before workerd starts: ${label}`,
      err?.name === "HarnessBlocked" && err.status === "blocked" && re.test(err.message) && Date.now() - t < 2000, { name: err?.name, message: err?.message });
  };
  { const x = clone(); x.kv_namespaces = x.kv_namespaces.filter((k) => k.binding !== "DEFI_CACHE"); await refusal("KV DEFI_CACHE removed", x, /missing kv binding DEFI_CACHE/); }
  { const x = clone(); x.d1_databases = []; await refusal("D1 HEALTH_DB removed", x, /missing d1 binding HEALTH_DB/); }
  { const x = clone(); delete x.vars.ALLOWED_ORIGINS; await refusal("var ALLOWED_ORIGINS removed", x, /missing var binding ALLOWED_ORIGINS/); }
  { const x = clone(); x.d1_databases[0].database_id = prod.d1_databases[0].database_id; await refusal("D1 pointed at the production database id", x, /production database/); }
  { const x = clone(); x.account_id = prod.account_id || "0000"; await refusal("account_id set", x, /account_id is set/); }
  {
    // The runtime itself must not reach the network: Miniflare's request.cf
    // fetch is disabled, and the converted options still carry that.
    const { convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
    const conv = convertV4MiniflareOptions({ ...H.OFFLINE_RUNTIME_OPTIONS, name: "w", modules: true, script: "export default {}" });
    check("no request.cf fetch to workers.cloudflare.com at start: cf is false before and after option conversion",
      H.OFFLINE_RUNTIME_OPTIONS.cf === false && conv.cf === false, { harness: H.OFFLINE_RUNTIME_OPTIONS, converted: conv.cf });
  }
  findings.push({ group: "R", name: "binding contract", detail: c });
});

/* ================= B. static vs API fallback ================= */
await group("B", "static responses vs API fallback (assets binding, run_worker_first, SPA not-found)", async () => {
  const r = await runtime();
  const get = async (p, init) => { const res = await r.fetch(p, init); const body = await res.text(); return { res, body, type: res.headers.get("content-type") || "" }; };
  const home = await get("/");
  const okHome = home.res.status === 200 && isSpaHtml(home.type, home.body);
  check("GET / → 200, the static index", okHome, home.res.status); if (!okHome) await capture("B_home", home.res, home.body);
  const sec = ["strict-transport-security", "content-security-policy", "x-content-type-options", "x-frame-options"].filter((h) => !home.res.headers.has(h));
  check("static HTML carries the Worker's security headers", sec.length === 0, { missing: sec });
  check("static HTML is revalidated (Cache-Control: max-age=0, must-revalidate)", /max-age=0, must-revalidate/.test(home.res.headers.get("cache-control") || ""), home.res.headers.get("cache-control"));
  const css = await get("/assets/site.css?v=1");
  check("GET /assets/site.css?v=1 → 200 text/css from the assets binding", css.res.status === 200 && /text\/css/.test(css.type), [css.res.status, css.type]);
  // worker/index.js withAssetCaching() only sets Cache-Control when the
  // response has none ("The ASSETS binding sets no Cache-Control of its own").
  // In workerd the assets binding always sends one, so the year-long
  // immutable rule for ?v= assets never applies.
  known("versioned /assets/ → today: the binding's \"public, max-age=0, must-revalidate\"; intended by withAssetCaching(): \"max-age=31536000, immutable\"",
    /max-age=0, must-revalidate/.test(css.res.headers.get("cache-control") || ""), "finding: worker/index.js withAssetCaching vs the assets binding (owner to confirm on production headers)", css.res.headers.get("cache-control"));
  const deep = await get("/dashboard/some/deep/link");
  check("GET an unknown page → 200 index (SPA fallback, today's production per #86)", deep.res.status === 200 && isSpaHtml(deep.type, deep.body), deep.res.status);
  // #555: internal paths answer a real 404 in the runtime, for GET and HEAD,
  // never the SPA home page (worker/lib/internal-paths.js).
  for (const p of ["/SECRETS.md", "/threat_model.md", "/AUDIT.md", "/CHANGELOG.md", "/package.json", "/package-lock.json", "/docs/DEPLOYMENT.md", "/docs/"]) {
    for (const method of ["GET", "HEAD"]) {
      const x = await get(p, { method });
      check(`${method} ${p} → 404, not the home page (#555)`, x.res.status === 404 && !isSpaHtml(x.type, x.body), [x.res.status, x.type]);
    }
  }
  // #585: the version_metadata binding exists in the runtime and /health names it.
  const health = await get("/health");
  check("GET /health → the version_metadata id as `version`, a well-formed version id", health.res.status === 200 && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(JSON.parse(health.body).version), health.body.slice(0, 200));
  const api = await get("/api/auth/methods");
  const apiOk = api.res.status === 200 && /application\/json/.test(api.type) && !isSpaHtml(api.type, api.body);
  check("GET /api/auth/methods → JSON from the Worker, never the static page", apiOk, [api.res.status, api.type]); if (!apiOk) await capture("B_api_methods", api.res, api.body);
  const nonce = await get("/api/auth/nonce");
  check("GET /api/auth/nonce → JSON from the Worker (D1-backed), not the static page", /json/.test(nonce.type) && nonce.res.status < 500 && !isSpaHtml(nonce.type, nonce.body), [nonce.res.status, nonce.type]);
  for (const method of ["GET", "POST"]) {
    const { res, type, body } = await get("/api/does-not-exist", { method });
    check(`${method} /api/does-not-exist → JSON 404 from the Worker`,
      res.status === 404 && /application\/json/.test(type) && JSON.parse(body).error === "not_found",
      [res.status, type, body.slice(0, 120)]);
  }
  const opt = await get("/api/auth/methods", { method: "OPTIONS", headers: { origin: "https://defiscoring.com", "access-control-request-method": "GET" } });
  check("OPTIONS preflight on an API route is answered by the Worker (2xx, no HTML)", opt.res.status >= 200 && opt.res.status < 300 && !isSpaHtml(opt.type, opt.body), [opt.res.status, opt.type]);
  check("no outbound request was needed to serve static or API-boundary responses", r.outbound.length === 0, r.outbound);
});

/* ================= C. cron / replay with missing provider data ================= */
await group("C", "every cron, then a replay of the same tick: no secrets, every outbound request fails", async () => {
  const r = await runtime();
  const db = await r.d1();
  const m = r.migration;
  check(`all ${H.migrationFiles().length} migrations applied in workerd D1 (seeded at ${SEED_AT})`, !m.failedAt, m);
  // The clock is read once; every cron in both ticks gets this scheduled time.
  const T = dailyTick(Date.now());
  // A recent score must survive the daily prune; the seeded 2025-01-01 one is past retention.
  await db.prepare("INSERT INTO health_scores (wallet, score, computed_at) VALUES (?, 700, ?)").bind("0x4444444444444444444444444444444444444444", T - 3600_000).run();
  const crons = H.readProdConfig().triggers.crons;
  const runRows = async (afterId = 0) => (await db.prepare("SELECT id, job, trigger, scheduled_at, started_at, finished_at, outcome, items_attempted, items_failed, error_class, detail FROM job_runs WHERE id > ? ORDER BY id").bind(afterId).all()).results;
  const lastRunId = async () => (await db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM job_runs").first()).id;
  const tick = async (label) => {
    const out = {};
    for (const c of crons) {
      const before = r.outbound.length;
      const from = await lastRunId();
      const t = Date.now();
      const res = await r.scheduled(c, T);
      out[c] = { outcome: res.outcome, outbound: r.outbound.length - before, ms: Date.now() - t, runs: await runRows(from) };
    }
    timings[`C_${label}_ms`] = Object.values(out).reduce((n, x) => n + x.ms, 0);
    return out;
  };
  // job_runs against CRON_RUNS: per cron, exactly the stated runs, each closed
  // and carrying the tick's scheduled time.
  const runsOf = (t) => Object.values(t).flatMap((x) => x.runs);
  const runsWrong = (t, pass) => crons.map((c) => ({ cron: c, ...runsDiff(expectedRuns(c, pass), t[c].runs) })).filter((d) => !d.same);
  const badlyClosed = (t) => runsOf(t).filter((x) => x.finished_at == null || x.finished_at < x.started_at || x.scheduled_at !== T).map((x) => ({ job: x.job, scheduled_at: x.scheduled_at, finished_at: x.finished_at }));
  const stated = (pass) => crons.flatMap((c) => expectedRuns(c, pass));
  const openRuns = async () => (await db.prepare("SELECT COUNT(*) n FROM job_runs WHERE finished_at IS NULL").first()).n;
  check("every cron in wrangler.jsonc has a stated job_runs expectation (CRON_RUNS), and no other cron has one",
    JSON.stringify([...crons].sort()) === JSON.stringify(Object.keys(CRON_RUNS).sort()), { crons, stated: Object.keys(CRON_RUNS) });
  // The fixture's two rows, both from 2026-01-01: a finished re-score and an
  // alert scan that never finished.
  const SEEDED_RUNS = ["alert-scan cron open", "rescore cron ok"];
  // The daily prune (30 days for job_runs) removes the unfinished one and
  // keeps the re-score: a job's latest success is never pruned.
  const SEEDED_RUNS_KEPT = ["rescore cron ok"];
  const seeded = runsDiff(SEEDED_RUNS, await runRows());
  check("job_runs before the first tick: the two seeded rows (a finished re-score, an alert scan left open)", seeded.same, seeded);
  const scores0 = (await db.prepare("SELECT COUNT(*) n FROM health_scores").first()).n;
  const deliveries0 = (await db.prepare("SELECT COUNT(*) n FROM alert_deliveries").first()).n;
  const t1 = await tick("tick1");
  const snap1 = await tableCounts(db);
  check(`each of ${crons.length} crons completes (outcome ok) with every provider unreachable`, Object.values(t1).every((x) => x.outcome === "ok"), t1);
  const threw = r.logs.filter((l) => /\[scheduled:[\w-]+\] threw/.test(l.message));
  check("no job threw (no \"[scheduled:<job>] threw\" log line)", threw.length === 0, threw.map((l) => l.message.slice(0, 200)));
  check("no score is written from missing provider data (only the retention prune changed health_scores)",
    snap1.health_scores === scores0 - 1 && (await db.prepare("SELECT COUNT(*) n FROM health_scores WHERE wallet = '0x4444444444444444444444444444444444444444'").first()).n === 1,
    { before: scores0, after: snap1.health_scores });
  check("no alert is delivered from missing data", snap1.alert_deliveries === deliveries0, { before: deliveries0, after: snap1.alert_deliveries });
  const hosts = unexpectedHosts(r.outbound);
  check("every outbound request goes to a known provider host (fail-closed harness answered 503)", hosts.length === 0, hosts);
  check(`job_runs, first tick: each cron records exactly its stated runs (${stated(0).map((k) => k.replace(" cron ", " ")).join(", ")})`, runsWrong(t1, 0).length === 0, runsWrong(t1, 0));
  check("…each closed on the first tick, with the tick's scheduled time", runsOf(t1).length > 0 && badlyClosed(t1).length === 0, badlyClosed(t1));
  const table1 = runsDiff([...SEEDED_RUNS_KEPT, ...stated(0)], await runRows());
  check("job_runs after the first tick: those runs and the seeded re-score success; no run is open (the prune removed the seeded unfinished one)",
    table1.same && (await openRuns()) === 0, { ...table1, open: await openRuns() });
  const t2 = await tick("replay");
  const snap2 = await tableCounts(db);
  const changed = diffCounts(snap1, snap2).filter((d) => !["job_runs"].includes(d.table));
  check("replaying the same tick changes no table but job_runs (idempotent with missing data)", changed.length === 0, changed);
  check("replay completes the same way", JSON.stringify(Object.values(t2).map((x) => x.outcome)) === JSON.stringify(Object.values(t1).map((x) => x.outcome)), t2);
  check(`job_runs, replay: each cron records one more run per job as stated (${stated(1).map((k) => k.replace(" cron ", " ")).join(", ")})`, runsWrong(t2, 1).length === 0, runsWrong(t2, 1));
  check("…each closed on the replay, with the tick's scheduled time", runsOf(t2).length > 0 && badlyClosed(t2).length === 0, badlyClosed(t2));
  const table2 = runsDiff([...SEEDED_RUNS_KEPT, ...stated(0), ...stated(1)], await runRows());
  check("job_runs after the replay: the first tick's rows unchanged plus the replay's; no run is open", table2.same && (await openRuns()) === 0, { ...table2, open: await openRuns() });
  const unknownCron = await r.scheduled("1 2 3 4 5", T);
  // Log lines arrive over a pipe, not with the result of scheduled(): wait for this one.
  const unknownLogged = () => r.logs.some((l) => /unknown cron pattern/.test(l.message));
  for (let i = 0; i < 200 && !unknownLogged(); i++) await new Promise((res) => setTimeout(res, 50));
  const unknownChanged = diffCounts(snap2, await tableCounts(db));
  check("an unknown cron pattern is logged and does nothing (no table changes, job_runs included)", unknownCron.outcome === "ok" && unknownLogged() && unknownChanged.length === 0,
    { outcome: unknownCron.outcome, logged: unknownLogged(), changed: unknownChanged, last_logs: r.logs.slice(-3).map((l) => l.message.slice(0, 200)) });
  // The pipe keeps the order, so every line of both ticks has arrived by now.
  const threwLate = r.logs.filter((l) => /\[scheduled:[\w-]+\] threw/.test(l.message));
  check("no job threw in either tick, read once every log line has arrived", unknownLogged() && threwLate.length === 0, threwLate.map((l) => l.message.slice(0, 200)));
  const recorded = (t) => runsOf(t).map((x) => ({ job: x.job, outcome: x.outcome, attempted: x.items_attempted, failed: x.items_failed, error_class: x.error_class, detail: x.detail }));
  findings.push({ group: "C", name: "job_runs per tick with no secrets and every provider unreachable", detail: { first_tick: recorded(t1), replay: recorded(t2) } });
  findings.push({ group: "C", name: "outbound per cron with no secrets", detail: Object.fromEntries(crons.map((c) => [c, t1[c].outbound])) });
});

/* ================= D. binding semantics: workerd vs the node shim ================= */
await group("D", "binding semantics where workerd and the offline shim (test/d1.mjs) differ", async () => {
  const r = await runtime();
  const w = await r.d1();
  const k = await r.kv("DEFI_CACHE");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shim-"));
  const s = new D1(tmp); const skv = new KV();
  const run = async (f, db, kv) => { try { return { v: await f(db, kv) }; } catch (e) { return { err: String(e && e.message || e) }; } };
  const qs = (n) => Array.from({ length: n }, () => "?").join(",");
  const probes = [
    ["D1: 101 bound parameters", (db) => db.prepare(`SELECT ${qs(101)}`).bind(...Array(101).fill(1)).first().then(() => "ok"), (x) => /too many SQL variables/.test(x.err || "")],
    ["D1: 6-term compound SELECT", (db) => db.prepare("SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6").all().then((x) => x.results.length), (x) => /too many terms in compound SELECT/.test(x.err || "")],
    ["D1: batch() with a failing statement rolls back the whole batch", async (db) => {
      await db.prepare("CREATE TABLE IF NOT EXISTS probe_atomic (x INTEGER UNIQUE)").run();
      try { await db.batch([db.prepare("INSERT INTO probe_atomic VALUES (1)"), db.prepare("INSERT INTO probe_atomic VALUES (1)")]); } catch {}
      return (await db.prepare("SELECT COUNT(*) AS n FROM probe_atomic").first()).n;
    }, (x) => x.v === 0],
    ["D1: integer beyond 2^53 is returned rounded, not thrown", (db) => db.prepare("SELECT 9007199254740993 AS x").first().then((x) => String(x.x)), (x) => x.v === "9007199254740992"],
    ["D1: first() on no row is null", (db) => db.prepare("SELECT 1 AS x WHERE 0").first(), (x) => x.v === null],
    ["KV: expirationTtl below 60 is rejected", (_d, kv) => kv.put("probe-ttl", "1", { expirationTtl: 15 }).then(() => "ok"), (x) => /at least 60/.test(x.err || "")],
    ["KV: get of a missing key is null", (_d, kv) => kv.get("probe-missing"), (x) => x.v === null],
  ];
  const parity = [];
  for (const [name, f, expectWorkerd] of probes) {
    const a = await run(f, w, k), b = await run(f, s, skv);
    check(`workerd — ${name}`, expectWorkerd(a), a);
    const same = JSON.stringify(a.v ?? null) === JSON.stringify(b.v ?? null) && !!a.err === !!b.err;
    parity.push({ probe: name, workerd: a.err ? "throws" : a.v, shim: b.err ? "throws" : b.v, same });
  }
  const diffs = parity.filter((p) => !p.same);
  console.log(`NOTE  the offline shim differs from workerd on ${diffs.length} of ${parity.length} probes:`);
  for (const d of diffs) console.log(`        ${d.probe}: workerd ${JSON.stringify(d.workerd)}, shim ${JSON.stringify(d.shim)}`);
  findings.push({ group: "D", name: "shim vs workerd parity", detail: parity });

  // The Worker's code relies on these, end to end:
  const ip = { "cf-connecting-ip": "203.0.113.7" };
  const statuses = [];
  for (let i = 0; i < 7; i++) statuses.push((await r.fetch("/api/portfolio/_diag", { headers: ip })).status);
  check("rate limit trips in real KV: /api/portfolio/_diag allows 6 per 60 s, the 7th is 429", statuses.slice(0, 6).every((x) => x !== 429) && statuses[6] === 429, statuses);
  const other = await r.fetch("/api/portfolio/_diag", { headers: { "cf-connecting-ip": "203.0.113.8" } });
  check("…and the limit is per client: another IP is not limited", other.status !== 429, other.status);
  // Static: KV refuses a TTL below 60 s (probe above), so a literal one in the
  // Worker's source must be on a binding production does not have.
  const scanned = sourceFiles(SOURCE_ROOTS.map((p) => path.join(H.ROOT, p)));
  const low = lowTtlPuts(scanned).map((x) => ({ ...x, file: path.relative(H.ROOT, x.file) }));
  const boundKv = new Set(H.readProdConfig().kv_namespaces.map((x) => x.binding));
  check(`every literal KV TTL below 60 s in ${SOURCE_ROOTS.join(", ")} (${scanned.length} files, all depths) is on a binding that does not exist (dead code), so it cannot fail in production`,
    scanned.length > 1 && low.every((x) => x.binding && !boundKv.has(x.binding)), { low, bound: [...boundKv], files: scanned.length });
  for (const x of low) if (x.binding && !boundKv.has(x.binding)) findings.push({ group: "D", name: `env.${x.binding}.put(..., { expirationTtl: ${x.ttl} }) targets an unbound KV (never stored); would throw if bound`, ref: `${x.file}:${x.line}` });
});

/* ================= M. d1_statements metering contract on workerd D1 ================= */
await group("M", "load-test metering (scripts/loadtest/metering.mjs) around D1 in workerd, same cases as the shim", async () => {
  const { runMeteringContract } = await import("../scripts/loadtest/metering-contract.mjs");
  const r = await runtime();
  const rows = await runMeteringContract(await r.d1());
  for (const x of rows) check(`workerd — metering ${x.id} counts ${x.expect}`, x.ok, x);
  // Same cases on the shim: counts must be identical; whether the binding
  // throws may differ only where the shim is known not to match workerd.
  const shimRows = await runMeteringContract(new D1(fs.mkdtempSync(path.join(os.tmpdir(), "shim-m-"))));
  // test/d1.mjs now rejects batch([]) as workerd does; no deviation is expected.
  const KNOWN_THROW_DIFF = new Set();
  const cmp = rows.map((x, i) => ({ id: x.id, workerd: { got: x.got, threw: x.threw }, shim: { got: shimRows[i].got, threw: shimRows[i].threw } }));
  check("workerd and the shim count d1_statements identically on every case", cmp.every((c) => c.workerd.got === c.shim.got), cmp);
  const throwDiffs = cmp.filter((c) => c.workerd.threw !== c.shim.threw).map((c) => c.id);
  check("…and throw identically (the shim rejects an empty batch, as workerd does)", throwDiffs.every((id) => KNOWN_THROW_DIFF.has(id)), throwDiffs);
  // D1 limits node:sqlite does not have: both sides must accept 100 bound
  // parameters, refuse 101, and refuse an empty batch.
  {
    const limits = async (db) => {
      await db.prepare("CREATE TABLE IF NOT EXISTS lim (id TEXT PRIMARY KEY)").run();
      const at = async (n) => {
        const ids = Array.from({ length: n }, (_, i) => "x" + i);
        try { await db.prepare(`SELECT COUNT(*) AS c FROM lim WHERE id IN (${ids.map(() => "?").join(",")})`).bind(...ids).first(); return "ok"; }
        catch (e) { return /too many SQL variables/.test(e.message) ? "too_many" : "other:" + e.message; }
      };
      let empty;
      try { await db.batch([]); empty = "ok"; } catch (e) { empty = /No SQL statements/.test(e.message) ? "no_statements" : "other:" + e.message; }
      return { p100: await at(100), p101: await at(101), empty_batch: empty };
    };
    const w = await limits(await r.d1());
    const s2 = await limits(new D1(fs.mkdtempSync(path.join(os.tmpdir(), "shim-lim-"))));
    const want = { p100: "ok", p101: "too_many", empty_batch: "no_statements" };
    check("D1 limits: workerd accepts 100 bound parameters, refuses 101, refuses an empty batch", JSON.stringify(w) === JSON.stringify(want), w);
    check("…and test/d1.mjs answers the same, so unbounded IN lists fail in npm test", JSON.stringify(s2) === JSON.stringify(want), s2);
  }
  for (const id of throwDiffs) console.log(`NOTE  shim deviation: ${id}: workerd throws, test/d1.mjs does not (counts match)`);
  findings.push({ group: "M", name: "metering contract: workerd vs shim", detail: cmp });
});

/* ---------- summary: always reached, whatever a group did ---------- */
let exitCode = 1;
try {
  exitCode = report.finish();
  if (artifactsDir) console.log(`artifacts: ${artifactsDir}`);
} finally {
  if (rt) await rt.dispose().catch((e) => { exitCode = 1; console.log(`FAIL  the runtime did not shut down: ${e && e.message || e}`); });
}
process.exitCode = exitCode;
