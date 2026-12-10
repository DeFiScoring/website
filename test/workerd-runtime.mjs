/* Platform regressions in the local Cloudflare runtime (workerd).
 *
 * The offline suites run worker/index.js in Node against a node:sqlite D1
 * shim and a Map-backed KV. This suite runs the same Worker, bundled by
 * `wrangler deploy --dry-run`, in workerd (the lockfile's Miniflare), and
 * pins four kinds of behaviour the shim cannot see:
 *
 *   A. local D1 migrations on POPULATED data, through the real
 *      `wrangler d1 migrations apply --local` and `d1 execute --local`;
 *   B. static responses vs API fallback through the real assets binding;
 *   C. every cron in wrangler.jsonc, then a replay of the same tick, with no
 *      provider secrets and every outbound request failing;
 *   D. binding semantics where workerd and the shim disagree.
 *
 * Credential-free and offline: a derived local-only config (no account,
 * routes, AI or remote IDs), in-memory or temp-dir state, outbound fetch
 * answered 503 by the harness. Nothing is sent to Cloudflare or a provider.
 *
 *   node test/workerd-runtime.mjs                 all groups (~45 s)
 *   node test/workerd-runtime.mjs --only B,D      some groups
 *   node test/workerd-runtime.mjs --json out.json timings and findings as JSON
 *   node test/workerd-runtime.mjs --self-test     shows the detectors can fail (no runtime)
 *   node test/workerd-runtime.mjs --only N        negative fixtures in the real runtime:
 *                                                 a migration D1 refuses and one that loses
 *                                                 rows must both be caught
 *
 * On a failed HTTP check, the route, status, headers and the first 2 KB of
 * the body are written to $WORKERD_ARTIFACTS (default: a temp dir) and the
 * path is printed. Nothing is written when everything passes.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as H from "../scripts/workerd-harness.mjs";
import { D1, KV } from "./d1.mjs";

const args = process.argv.slice(2);
const only = (args.includes("--only") ? args[args.indexOf("--only") + 1] : "A,B,C,D,M,N,R").split(",");
const SELF_TEST = args.includes("--self-test");
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : null;
const FIX = path.join(H.ROOT, "test/fixtures/workerd");
const SITE = path.join(FIX, "site");
const SEED = path.join(FIX, "populated-0016.sql");
const SEED_AT = "0016";

const results = [];
const timings = {};
const findings = [];
let artifactsDir = null;
function check(name, cond, detail) {
  results.push({ name, ok: !!cond, xfail: false });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
// A known, documented deviation: reported, not failed, while it stays exactly as documented.
function known(name, isKnown, ref, detail) {
  results.push({ name, ok: isKnown, xfail: isKnown });
  console.log((isKnown ? "XFAIL " : "FAIL  ") + name + `  [${ref}]` + (isKnown ? "" : "  →  changed: " + JSON.stringify(detail)));
  if (isKnown) findings.push({ group: "B", name, ref });
}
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

/* ---------- self-test: each detector catches its failure ---------- */
if (SELF_TEST) {
  const { maxCompoundTerms } = await import("./migration-d1-limits.mjs").catch(() => ({}));
  check("self-test: a JSON 404 is not mistaken for the SPA page", !isSpaHtml("application/json", '{"success":false}'));
  check("self-test: the SPA page is recognised", isSpaHtml("text/html; charset=utf-8", fs.readFileSync(path.join(SITE, "index.html"), "utf8")));
  check("self-test: a changed row count is reported", diffCounts({ a: 1, b: 2 }, { a: 1, b: 3 }).length === 1);
  check("self-test: a host outside the provider allowlist is reported", unexpectedHosts(["https://evil.example/x"]).length === 1);
  if (maxCompoundTerms) check("self-test: compound counter available from #472", maxCompoundTerms("SELECT 1 UNION SELECT 2") === 2);
  finish();
  process.exit(process.exitCode);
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
if (only.includes("A")) {
  console.log("\nA. local D1 migrations on populated data");
  const w = H.workdir({ siteDir: SITE });
  H.setMigrationsDir(w, H.stagedMigrations(w, SEED_AT));
  const m1 = await time("A_migrate_to_seed_ms", async () => H.migrationsCli(w));
  check(`wrangler d1 migrations apply --local: 0001–${SEED_AT} on an empty D1`, m1.ok && m1.applied.length === H.migrationFiles(undefined, SEED_AT).length, m1);
  const seed = H.d1ExecuteCli(w, { file: SEED });
  check("wrangler d1 execute --local --file: the populated fixture loads", seed.ok, seed.out.slice(-400));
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
}

/* ================= N. negative fixtures: the upgrade checks fail when they should ================= */
if (only.includes("N")) {
  console.log("\nN. negative fixtures (test/fixtures/workerd/negative): each must be caught");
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
}

/* ================= R. binding contract: test environment vs production's binding names ================= */
if (only.includes("R")) {
  console.log("\nR. binding identity: the local config against wrangler.jsonc, and refusal when a binding is missing");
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
  findings.push({ group: "R", name: "binding contract", detail: c });
}

/* ================= B. static vs API fallback ================= */
if (only.includes("B")) {
  console.log("\nB. static responses vs API fallback (assets binding, run_worker_first, SPA not-found)");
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
  const api = await get("/api/auth/methods");
  const apiOk = api.res.status === 200 && /application\/json/.test(api.type) && !isSpaHtml(api.type, api.body);
  check("GET /api/auth/methods → JSON from the Worker, never the static page", apiOk, [api.res.status, api.type]); if (!apiOk) await capture("B_api_methods", api.res, api.body);
  const nonce = await get("/api/auth/nonce");
  check("GET /api/auth/nonce → JSON from the Worker (D1-backed), not the static page", /json/.test(nonce.type) && nonce.res.status < 500 && !isSpaHtml(nonce.type, nonce.body), [nonce.res.status, nonce.type]);
  const unknownApi = await get("/api/does-not-exist");
  known("GET /api/does-not-exist → today: 200 static index; intended: the API's JSON 404",
    unknownApi.res.status === 200 && isSpaHtml(unknownApi.type, unknownApi.body), "#86 docs/pages-migration.md; becomes the API 404 with #81", [unknownApi.res.status, unknownApi.type]);
  const post = await get("/api/does-not-exist", { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
  known("POST /api/does-not-exist → today: falls through to the assets binding (non-JSON); intended: JSON 404/405",
    !/json/.test(post.type), "#81", [post.res.status, post.type]);
  const opt = await get("/api/auth/methods", { method: "OPTIONS", headers: { origin: "https://defiscoring.com", "access-control-request-method": "GET" } });
  check("OPTIONS preflight on an API route is answered by the Worker (2xx, no HTML)", opt.res.status >= 200 && opt.res.status < 300 && !isSpaHtml(opt.type, opt.body), [opt.res.status, opt.type]);
  check("no outbound request was needed to serve static or API-boundary responses", r.outbound.length === 0, r.outbound);
}

/* ================= C. cron / replay with missing provider data ================= */
if (only.includes("C")) {
  console.log("\nC. every cron, then a replay of the same tick: no secrets, every outbound request fails");
  const r = await runtime();
  const db = await r.d1();
  const m = r.migration;
  check(`all ${H.migrationFiles().length} migrations applied in workerd D1 (seeded at ${SEED_AT})`, !m.failedAt, m);
  const T = Date.UTC(2026, 11, 10, 3, 17);
  // A recent score must survive the daily prune; the seeded 2026-01-01 one is past retention.
  await db.prepare("INSERT INTO health_scores (wallet, score, computed_at) VALUES (?, 700, ?)").bind("0x4444444444444444444444444444444444444444", T - 3600_000).run();
  const crons = H.readProdConfig().triggers.crons;
  const tick = async (label) => {
    const out = {};
    for (const c of crons) {
      const before = r.outbound.length;
      const t = Date.now();
      const res = await r.scheduled(c, T);
      out[c] = { outcome: res.outcome, outbound: r.outbound.length - before, ms: Date.now() - t };
    }
    timings[`C_${label}_ms`] = Object.values(out).reduce((n, x) => n + x.ms, 0);
    return out;
  };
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
  const t2 = await tick("replay");
  const snap2 = await tableCounts(db);
  const changed = diffCounts(snap1, snap2).filter((d) => !["job_runs"].includes(d.table));
  check("replaying the same tick changes no table (idempotent with missing data)", changed.length === 0, changed);
  check("replay completes the same way", JSON.stringify(Object.values(t2).map((x) => x.outcome)) === JSON.stringify(Object.values(t1).map((x) => x.outcome)), t2);
  const unknownCron = await r.scheduled("1 2 3 4 5", T);
  check("an unknown cron pattern is logged and does nothing", unknownCron.outcome === "ok" && r.logs.some((l) => /unknown cron pattern/.test(l.message)) && diffCounts(snap2, await tableCounts(db)).length === 0);
  const runs = (await db.prepare("SELECT COUNT(*) n FROM job_runs").first()).n;
  if (runs === 2) {
    console.log("NOTE  job_runs: no cron on main records a run (only the 2 seeded rows). Recording is candidate work (#142, #287/#293); unimplemented on main.");
    findings.push({ group: "C", name: "cron runs are not recorded in job_runs on main", ref: "#142/#293" });
  }
  findings.push({ group: "C", name: "outbound per cron with no secrets", detail: Object.fromEntries(crons.map((c) => [c, t1[c].outbound])) });
}

/* ================= D. binding semantics: workerd vs the node shim ================= */
if (only.includes("D")) {
  console.log("\nD. binding semantics where workerd and the offline shim (test/d1.mjs) differ");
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
  const src = fs.readFileSync(path.join(H.ROOT, "worker/index.js"), "utf8") + fs.readdirSync(path.join(H.ROOT, "worker/lib")).map((f) => fs.readFileSync(path.join(H.ROOT, "worker/lib", f), "utf8")).join("");
  const lowTtl = [...src.matchAll(/expirationTtl:\s*(\d+)/g)].map((x) => Number(x[1])).filter((n) => n < 60);
  const boundKv = new Set(H.readProdConfig().kv_namespaces.map((x) => x.binding));
  const ttl15 = /env\.(\w+)\.put\((?:(?!env\.)[^;])*?expirationTtl:\s*15\b/.exec(src);
  check("every literal KV TTL below 60 s is on a binding that does not exist (dead code), so it cannot fail in production",
    lowTtl.length === 0 || (ttl15 && !boundKv.has(ttl15[1])), { lowTtl, binding: ttl15 && ttl15[1], bound: [...boundKv] });
  if (ttl15 && !boundKv.has(ttl15[1])) findings.push({ group: "D", name: `env.${ttl15[1]}.put(..., { expirationTtl: 15 }) targets an unbound KV (gas cache never stored); would throw if bound`, ref: "worker/index.js handleGas" });
}

/* ================= M. d1_statements metering contract on workerd D1 ================= */
if (only.includes("M")) {
  console.log("\nM. load-test metering (scripts/loadtest/metering.mjs) around D1 in workerd, same cases as the shim");
  const { runMeteringContract } = await import("../scripts/loadtest/metering-contract.mjs");
  const r = await runtime();
  const rows = await runMeteringContract(await r.d1());
  for (const x of rows) check(`workerd — metering ${x.id} counts ${x.expect}`, x.ok, x);
  // Same cases on the shim: counts must be identical; whether the binding
  // throws may differ only where the shim is known not to match workerd.
  const shimRows = await runMeteringContract(new D1(fs.mkdtempSync(path.join(os.tmpdir(), "shim-m-"))));
  const KNOWN_THROW_DIFF = new Set(["empty_batch_counts_zero"]); // workerd rejects batch([]); test/d1.mjs returns []
  const cmp = rows.map((x, i) => ({ id: x.id, workerd: { got: x.got, threw: x.threw }, shim: { got: shimRows[i].got, threw: shimRows[i].threw } }));
  check("workerd and the shim count d1_statements identically on every case", cmp.every((c) => c.workerd.got === c.shim.got), cmp);
  const throwDiffs = cmp.filter((c) => c.workerd.threw !== c.shim.threw).map((c) => c.id);
  check("…and throw identically, except the known empty-batch deviation", throwDiffs.every((id) => KNOWN_THROW_DIFF.has(id)), throwDiffs);
  for (const id of throwDiffs) console.log(`NOTE  shim deviation: ${id}: workerd throws, test/d1.mjs does not (counts match)`);
  findings.push({ group: "M", name: "metering contract: workerd vs shim", detail: cmp });
}

function finish() {
  const failed = results.filter((x) => !x.ok);
  const xfail = results.filter((x) => x.xfail).length;
  console.log(`\nworkerd-runtime: ${results.length - failed.length}/${results.length} passed${xfail ? ` (${xfail} known deviations)` : ""}`);
  console.log("timings_ms " + JSON.stringify(timings));
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ results, timings, findings }, null, 2));
  if (artifactsDir) console.log(`artifacts: ${artifactsDir}`);
  process.exitCode = failed.length ? 1 : 0;
}
if (!SELF_TEST) {
  try { finish(); } finally { if (rt) await rt.dispose(); }
}
if (SELF_TEST && rt) await rt.dispose();
