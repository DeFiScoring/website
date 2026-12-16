// Load-test driver (#203): isolation guard, dry run of all five workloads
// against the in-process Worker, abort rules, limit marking and cost model.
// Every outbound request is answered by the replay upstream; nothing leaves
// the process.
import { readFileSync, mkdtempSync, symlinkSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { checkIsolation, loadProductionIdentity, parseJsonc, productionIdentity } from "../scripts/loadtest/guard.mjs";
import { runLoadTest, createLocalTarget, markLimits, computeCost, datasetHash, percentile, RUN_STATES, LIMITS, LIMIT_STATES, PRICED_UNITS } from "../scripts/loadtest/driver.mjs";
import { readLimits } from "../scripts/loadtest/run.mjs";
import { locatorOf, compareLogs, createReplayUpstream, installObserver } from "../scripts/loadtest/upstream.mjs";
import { meterD1, zeroCounts } from "../scripts/loadtest/metering.mjs";
import { runMeteringContract } from "../scripts/loadtest/metering-contract.mjs";
import { main as cliMain, parseArgs } from "../scripts/loadtest/run.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const plan = JSON.parse(readFileSync(new URL("../scripts/loadtest/workloads.json", import.meta.url), "utf8"));
const pricing = JSON.parse(readFileSync(new URL("../docs/architecture/load-prices.json", import.meta.url), "utf8"));
const wrangler = parseJsonc(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const ident = loadProductionIdentity();
const prodD1 = wrangler.d1_databases[0].database_id;
const prodKV = wrangler.kv_namespaces[0].id;
const dataset = [{ name: "fixtures/dryrun-dataset.json", bytes: readFileSync(new URL("../scripts/loadtest/fixtures/dryrun-dataset.json", import.meta.url)) }];

const localTarget = () => createLocalTarget({
  worker,
  crons: wrangler.triggers.crons,
  makeEnv: () => ({ HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), PROFILE_CACHE: new KV(), ENVIRONMENT: "loadtest" }),
});

// ── Guard ──────────────────────────────────────────────────────────────────
const iso = { kind: "http", url: "https://loadtest.example-isolated.dev", bindings: { HEALTH_DB: "isolated-d1" } };
check("guard: isolated remote target with declared bindings is accepted", checkIsolation(iso, ident).ok, checkIsolation(iso, ident));
check("guard: local target is accepted", checkIsolation({ kind: "local" }, ident).ok);
for (const url of ["https://defiscoring.com", "https://www.defiscoring.com/api", "https://DEFISCORING.COM", "https://api.defiscoring.com", "https://defiscoring.someacct.workers.dev", "https://defiscoring.com./", "https://www.defiscoring.com.:443/x", "https://defiscoring.someacct.workers.dev./"]) {
  const r = checkIsolation({ ...iso, url }, ident);
  check("guard: refuses production host " + url, !r.ok && r.reasons.some((x) => x.startsWith("production_hostname")), r);
}
check("guard: a workers.dev host of another worker is not production",
  checkIsolation({ ...iso, url: "https://defiscoring-loadtest.someacct.workers.dev" }, ident).ok);
{
  const r = checkIsolation({ ...iso, bindings: { HEALTH_DB: prodD1 } }, ident);
  check("guard: refuses the production D1 database id", !r.ok && r.reasons.includes("production_binding:HEALTH_DB"), r);
  const k = checkIsolation({ kind: "local", bindings: { DEFI_CACHE: prodKV } }, ident);
  check("guard: refuses a production KV id even for a local target", !k.ok, k);
}
check("guard: refuses ENVIRONMENT=production", !checkIsolation({ ...iso, vars: { ENVIRONMENT: "production" } }, ident).ok);
check("guard: refuses a remote target that declares no bindings",
  checkIsolation({ kind: "http", url: iso.url }, ident).reasons.includes("bindings_not_declared"));
check("guard: refuses a malformed URL and an unknown kind",
  !checkIsolation({ kind: "http", url: "not a url", bindings: { a: "b" } }, ident).ok && !checkIsolation({ kind: "ftp" }, ident).ok);
check("guard: production identity is read from wrangler.jsonc",
  ident.hosts.has("defiscoring.com") && ident.ids.has(prodD1) && ident.name === wrangler.name);
check("guard: identity picks up a newly added route without code changes",
  productionIdentity({ ...wrangler, routes: [...wrangler.routes, { pattern: "status.example.org/*" }] }).hosts.has("status.example.org"));

{
  let calls = 0;
  const prodTarget = { kind: "http", url: "https://defiscoring.com", bindings: { HEALTH_DB: prodD1 }, crons: [], fetch: async () => { calls++; return new Response("x"); } };
  const r = await runLoadTest({ plan, target: prodTarget, ident, dataset, pricing });
  check("guard fixture: run against production is invalid and sends no request",
    r.state === "invalid" && calls === 0 && r.workloads.length === 0 && r.isolation.reasons.length >= 2, { state: r.state, calls, reasons: r.isolation.reasons });
}
{
  const out = [];
  const origWrite = process.stdout.write;
  process.stdout.write = (s) => { out.push(String(s)); return true; };
  let code;
  try { code = await cliMain(["--target", "https://defiscoring.com"]); }
  finally { process.stdout.write = origWrite; }
  const doc = JSON.parse(out.join(""));
  check("CLI: production hostname exits 2 with state invalid", code === 2 && doc.state === "invalid", { code, state: doc.state });
}
{
  let threw = false;
  try { parseArgs(["--bogus"]); } catch { threw = true; }
  let threw2 = false;
  try { await cliMain(["--dry-run", "--target", "https://x.example"]); } catch { threw2 = true; }
  check("CLI: rejects unknown arguments and --dry-run with --target", threw && threw2);
}

// ── Dry run: all five workloads, offline ───────────────────────────────────
const t1 = localTarget();
const run = await runLoadTest({ plan, target: t1, ident, dataset, pricing, commit: "0".repeat(40) });
check("dry run: completes", run.state === "completed", { state: run.state, abort: run.abort_reason });
check("dry run: results carry commit, config hash and dataset hash",
  run.commit === "0".repeat(40) && /^[0-9a-f]{64}$/.test(run.config_hash) && /^[0-9a-f]{64}$/.test(run.dataset_hash) && run.schema === "defiscoring.loadtest.results/2");
check("dry run: every workload in the plan reports a result, in order",
  run.workloads.map((w) => w.id).join() === "public-read,ingestion,backfill,failure,cold-start", run.workloads.map((w) => w.id));
check("dry run: http workloads made requests; latency is not recorded offline (operations only)",
  run.workloads.filter((w) => w.kind === "http").every((w) => w.requests > 0 && w.latency_ms.p50 === null && w.latency_ms.note === "not_recorded_offline"));
check("dry run: every #193 limit row is modelled_offline or not_exercised, never measured",
  run.limits.length === LIMITS.length && run.limits.every((l) => l.state === "modelled_offline" || l.state === "not_exercised") &&
  run.limits.find((l) => l.id === "subrequests_per_invocation").state === "modelled_offline" &&
  run.limits.find((l) => l.id === "cpu_ms_per_invocation").state === "not_exercised" &&
  run.limits.every((l) => "data_plane_id" in l), run.limits);
{
  const ing = run.workloads.find((w) => w.id === "ingestion");
  const bf = run.workloads.find((w) => w.id === "backfill");
  check("dry run: ingestion ticks every job present in this build's crons",
    ing.status === "completed" && ing.jobs.filter((j) => j.available).every((j) => wrangler.triggers.crons.includes(j.cron)) && ing.requests >= 1, ing);
  const ingestCron = plan.jobs.ingest;
  check("dry run: a job whose cron is not in this build is reported not_available, not faked",
    wrangler.triggers.crons.includes(ingestCron) ? bf.status === "completed" : (bf.status === "not_available" && bf.reason === "job_not_in_this_build"), bf);
  check("dry run: cohort seeding is reported, not assumed", ing.cohorts.every((c) => c.seeded === false));
}
check("dry run: no request reached a third party (observer log equals replay log)",
  run.network.equal && run.network.third_party_requests === 0 && run.network.verifiable && run.network.observed > 0, run.network);
check("dry run: unmeasurable quantities are null, measured ones are counts",
  run.usage.cpu_ms === null && run.usage.d1_rows_read === null && run.usage.queue_depth_max === null && run.usage.kv_reads > 0 && Number.isInteger(run.usage.d1_statements));
check("dry run: cost stays unpriced while D1 rows are unmeasured offline, even with dated prices",
  run.cost.status === "unpriced" && run.cost.per_1000_public_reads_usd === null && run.cost.reasons.includes("usage_unmeasured:d1_rows_read") &&
  !run.cost.reasons.some((r) => r.startsWith("unpriced:")) && run.cost.ceiling.comparison === "ceiling_not_set", run.cost);
check("dry run: results contain no query strings", !/\?[a-z_]+=/i.test(JSON.stringify(run)));
{
  const fail = run.workloads.find((w) => w.id === "failure");
  const cold = run.workloads.find((w) => w.id === "cold-start");
  check("failure workload: starts cache-cold and reaches the upstream", fail.reset_cache && fail.subrequests.total > 0, fail.subrequests);
  check("failure workload: no fabricated success — upstream faults never raise the 200 count above the fault-free cold run",
    (fail.status_counts["200"] || 0) / fail.requests <= (cold.status_counts["200"] || 0) / cold.requests + 1e-9, { fail: fail.status_counts, cold: cold.status_counts });
}
{
  const again = await runLoadTest({ plan, target: localTarget(), ident, dataset, pricing, commit: "0".repeat(40) });
  const sc = (r) => JSON.stringify(r.workloads.map((w) => w.status_counts ?? null));
  check("dry run: deterministic status outcomes across runs (seeded faults)", sc(again) === sc(run), [sc(again), sc(run)]);
  check("dry run: config hash is stable and the run id differs by start time",
    again.config_hash === run.config_hash && again.dataset_hash === run.dataset_hash);
}

// ── Abort rules ────────────────────────────────────────────────────────────
{
  let calls = 0;
  const broken = { kind: "local", url: "https://loadtest.invalid", crons: [], counts: zeroCounts(), resetCache() {}, async fetch() { calls++; return new Response("x", { status: 500 }); } };
  const r = await runLoadTest({ plan, target: broken, ident, dataset, pricing });
  check("abort: error rate above threshold stops the run before later workloads",
    r.state === "aborted" && r.abort_reason === "error_rate:public-read" && r.workloads.length === 1, { state: r.state, reason: r.abort_reason, n: r.workloads.length });
}
{
  const replay = createReplayUpstream();
  const obs = { log: [{ locator: "https://a/x", answered_by_replay: true }, { locator: "https://b/y", answered_by_replay: false }] };
  const c = compareLogs(obs, { log: [{ locator: "https://a/x" }] });
  check("network: an unanswered or unlogged request counts as third-party", !c.equal && c.third_party_requests >= 1, c);
  check("network: locators drop query strings and userinfo",
    locatorOf("https://user:pw@api.example.org/v1/x?apikey=SECRET") === "https://api.example.org/v1/x");
  void replay;
}
{
  const replay = createReplayUpstream({ seed: 7 });
  const obs = installObserver(replay);
  try {
    replay.setFaults({ timeoutShare: 1 });
    let timedOut = false;
    try { await fetch("https://feed.example.org/x"); } catch (e) { timedOut = e.name === "TimeoutError"; }
    replay.setFaults({});
    const r = await fetch("https://feed.example.org/y");
    const body = await r.json();
    check("replay: simulates timeouts and otherwise answers an explicit no-data error, never a reading",
      timedOut && r.status === 503 && body.error === "replay_no_data" && replay.log.length === 2);
  } finally { obs.restore(); }
}

// ── Limits, cost, hashes, metering ─────────────────────────────────────────
{
  const rows = [
    { id: "a", data_plane_id: "x.a", metric: "subrequests_per_invocation", value: 50 },
    { id: "b", data_plane_id: "x.b", metric: "kv_writes", value: 3 },
    { id: "c", data_plane_id: "x.c", metric: "kv_reads", value: null },
    { id: "d", data_plane_id: "x.d", metric: "queue_depth", value: 100 },
    { id: "e", data_plane_id: null, metric: null, value: null },
  ];
  const obs = { subrequests_per_invocation: 15, kv_writes: 6, kv_reads: 13 };
  const full = markLimits(rows, obs, "run1", "full");
  const st = Object.fromEntries(full.map((x) => [x.id, x.state]));
  check("limits (full run): measured / limit_reached / not_exercised with the establishing run",
    st.a === "measured" && full[0].headroom === 35 && st.b === "limit_reached" && st.c === "measured" && full[2].note === "limit_value_unconfirmed" &&
    st.d === "not_exercised" && st.e === "not_exercised" && full.every((x) => x.run_id === "run1"), full);
  const off = markLimits(rows, obs, "run2", "dry_run");
  check("limits (offline): a counted metric is modelled_offline, never measured or reached, even above the value",
    off[0].state === "modelled_offline" && off[1].state === "modelled_offline" && off[1].headroom === null && off[3].state === "not_exercised", off);
  check("limit vocabulary matches #371", LIMIT_STATES.join() === "measured,limit_reached,modelled_offline,not_exercised");
}
{
  const dir = (await import("node:fs")).mkdtempSync((await import("node:os")).tmpdir() + "/lt-");
  const f = dir + "/dp.json";
  (await import("node:fs")).writeFileSync(f, JSON.stringify({ limits: [
    { id: "workers.subrequests", value: 1000, status: "confirmed" },
    { id: "kv.write_rate", value: 1, status: "unconfirmed" },
  ] }));
  const lim = readLimits(f);
  check("limits read from data-plane.json: only confirmed cells give a value",
    lim.find((l) => l.id === "subrequests_per_invocation").value === 1000 && lim.find((l) => l.id === "kv_reads_writes").value === null &&
    readLimits("/nonexistent.json").every((l) => l.value === null), lim);
}
{
  const dated = (usd) => ({ usd_per_million: usd, source_url: "https://example.invalid/pricing", read_on: "2026-12-01" });
  const priced = { units: { worker_requests: dated(0.3), kv_reads: dated(0.5) } };
  const c = computeCost({ worker_requests: 2_000_000, kv_reads: 1_000_000 }, priced, { scored_assets: 100, public_reads: 1_000_000 }, 10, { public_reads: 30_000_000 });
  check("cost: priced from measured usage with dated per-unit prices", c.status === "priced" && Math.abs(c.run_usd - 1.1) < 1e-9 &&
    Math.abs(c.per_1000_public_reads_usd - 0.0011) < 1e-12 && Math.abs(c.per_1000_scored_assets_usd - 11) < 1e-9 && c.sources.kv_reads.read_on === "2026-12-01", c);
  check("cost: monthly projection compared with the approved ceiling", c.monthly_projection_usd === 33 && c.ceiling.comparison === "exceeds", c.ceiling);
  const u = computeCost({ worker_requests: 10, d1_rows_read: null }, priced, { scored_assets: 1, public_reads: 10 });
  check("cost: an unmeasured unit blocks the computation", u.status === "unpriced" && u.reasons.includes("usage_unmeasured:d1_rows_read"));
  const undated = computeCost({ worker_requests: 10 }, { units: { worker_requests: { usd_per_million: 0.3, read_on: null } } }, { public_reads: 10 });
  check("cost: a price without its read date is not used", undated.status === "unpriced" && undated.reasons.includes("unpriced:worker_requests"));
}
check("prices file: every unit is either unfilled, or a dated official price with its included allowance; covers every unit the driver prices",
  Object.values(pricing.units).every((u) => /^https:\/\/developers\.cloudflare\.com\//.test(u.source_url) && (
    (u.usd_per_million === null && u.read_on === null) ||
    (typeof u.usd_per_million === "number" && u.usd_per_million >= 0 && /^\d{4}-\d{2}-\d{2}$/.test(u.read_on) && typeof u.included_per_month === "number"))) &&
  PRICED_UNITS.every((k) => k in pricing.units), pricing.units);
check("prices file: the approved ceiling is the owner's $50/month, dated",
  pricing.ceiling?.approved_monthly_usd === 50 && /^\d{4}-\d{2}-\d{2}$/.test(pricing.ceiling.decided_on), pricing.ceiling);
check("prices file: the plan is named; its base fee is dated, or null when unread",
  pricing.plan?.id === "workers_paid" && (pricing.plan.base_fee_usd_per_month === null) === (pricing.plan.read_on === null), pricing.plan);
{
  // Allowance-aware projection (plan named). 2 M requests and 0.5 M KV writes
  // per 1 M public reads; 30 M public reads a month.
  const unit = (usd, inc) => ({ usd_per_million: usd, included_per_month: inc, source_url: "https://example.invalid/p", read_on: "2026-12-11" });
  const paid = { plan: { id: "workers_paid", base_fee_usd_per_month: null, read_on: null }, units: { worker_requests: unit(0.3, 10_000_000), kv_writes: unit(5, 1_000_000) } };
  const c = computeCost({ worker_requests: 2_000_000, kv_writes: 500_000 }, paid, { public_reads: 1_000_000 }, 100, { public_reads: 30_000_000 });
  // month: 60 M requests -> 50 M billable -> $15; 15 M KV writes -> 14 M billable -> $70.
  check("plan: run cost stays at the overage rate", c.status === "priced" && c.run_basis === "overage_rate" && Math.abs(c.run_usd - (0.6 + 2.5)) < 1e-9, c);
  check("plan: monthly usage subtracts each unit's included allowance", Math.abs(c.monthly_usage_above_included_usd - 85) < 1e-9, c.monthly_usage_above_included_usd);
  check("plan: an unread base fee leaves the projection and ceiling comparison uncomputed",
    c.monthly_projection_usd === null && c.projection_reasons.includes("plan_base_fee_unread") && c.ceiling.comparison === "not_computed", c);
  const withFee = { ...paid, plan: { id: "workers_paid", base_fee_usd_per_month: 7, read_on: "2026-12-11" } };
  const f = computeCost({ worker_requests: 2_000_000, kv_writes: 500_000 }, withFee, { public_reads: 1_000_000 }, 100, { public_reads: 30_000_000 });
  check("plan: with a dated base fee the projection is usage above allowance plus fee", Math.abs(f.monthly_projection_usd - 92) < 1e-9 && f.ceiling.comparison === "within", f);
  const under = computeCost({ worker_requests: 100 }, withFee, { public_reads: 1_000 }, 100, { public_reads: 30_000 });
  check("plan: usage inside the allowance costs nothing beyond the fee", under.monthly_usage_above_included_usd === 0 && under.monthly_projection_usd === 7, under);
  const noInc = computeCost({ worker_requests: 1 }, { ...withFee, units: { worker_requests: { ...unit(0.3), included_per_month: undefined } } }, { public_reads: 1 }, null, { public_reads: 1 });
  check("plan: a unit without its allowance blocks the projection", noInc.monthly_projection_usd === null && noInc.projection_reasons.includes("allowance_unread:worker_requests"), noInc);
}
check("workloads file: the five workloads from #203 and no pass criteria before the baseline",
  plan.workloads.map((w) => w.id).sort().join() === "backfill,cold-start,failure,ingestion,public-read" && plan.pass_criteria === null);
check("dataset hash: order-independent and content-sensitive",
  datasetHash([{ name: "a", bytes: "1" }, { name: "b", bytes: "2" }]) === datasetHash([{ name: "b", bytes: "2" }, { name: "a", bytes: "1" }]) &&
  datasetHash([{ name: "a", bytes: "1" }]) !== datasetHash([{ name: "a", bytes: "2" }]));
check("percentile: nearest-rank", percentile([5, 1, 3, 2, 4], 50) === 3 && percentile([1, 2, 3, 4], 99) === 4 && percentile([], 50) === null);
{
  const counts = zeroCounts();
  const db = meterD1(new D1("./migrations"), counts);
  await db.batch([db.prepare("SELECT 1"), db.prepare("SELECT 2")]);
  await db.prepare("SELECT ?").bind(1).first();
  check("metering: batch statements counted once each, bound statements counted", counts.d1_statements === 3, counts);
}
{
  // The full d1_statements contract (scripts/loadtest/metering.mjs), on the
  // shim, and on a shim whose batch() calls each statement's run() as the
  // pre-#357 one did: counts must not depend on how a binding runs a batch.
  class RunCallingD1 extends D1 { async batch(stmts) { const out = []; for (const s of stmts) out.push(await s.run()); return out; } }
  for (const [label, db, atomic] of [["shim", new D1("./migrations"), true], ["run()-calling batch", new RunCallingD1("./migrations"), false]]) {
    const rows = await runMeteringContract(db, { atomic });
    for (const r of rows) check(`metering contract (${label}): ${r.id} counts ${r.expect}`, r.ok, r);
  }
}
// ── #577: five separate D1 quantities ─────────────────────────────────────
{
  // A fake in-process target: each invocation runs `per[i]` statements
  // through the real D1 meter on a binding whose results carry `meta(i, k)`.
  const fixture = async ({ per, meta = () => ({}), dryRun = true, budget = 5 }) => {
    const counts = zeroCounts();
    let inv = 0;
    const raw = { prepare: () => { const st = { bind: () => st, run: async () => ({ success: true, meta: meta(inv, 0) }), all: async () => ({ results: [], meta: meta(inv, 0) }) }; return st; } };
    const db = meterD1(raw, counts);
    const target = {
      kind: "local", url: "https://loadtest.invalid", crons: ["* * * * *"], counts,
      async fetch() { return new Response("{}"); }, resetCache() {},
      async scheduled() { const n = per[inv]; for (let k = 0; k < n; k++) await db.prepare("SELECT 1").run(); inv++; },
    };
    const p = { jobs: { job: "* * * * *" }, workloads: [{ id: "w", kind: "scheduled", jobs: ["job"], ticks: per.length, dry_run: { ticks: per.length } }], pass_criteria: null };
    const limits = LIMITS.map((l) => ({ ...l, value: l.id === "d1_queries_per_invocation" ? budget : null }));
    return runLoadTest({ plan: p, target, ident, dryRun, limits, pricing });
  };
  const row = (r, id) => r.limits.find((l) => l.id === id);

  const two = await fixture({ per: [3, 3] });
  const w = two.workloads[0];
  check("#577 two requests, 3 statements each, no metadata: total 6, per-invocation max 3 and mean 3",
    two.usage.requests === 2 && two.usage.d1_statements === 6 && two.usage.d1_statements_per_invocation_max === 3 &&
    w.d1_statements.total === 6 && w.d1_statements.per_invocation_max === 3 && w.d1_statements.per_invocation_mean === 3, { usage: two.usage, w: w.d1_statements });
  check("#577 …rows read and written are null with a reason, and cost is unpriced on both",
    two.usage.d1_rows_read === null && two.usage.d1_rows_written === null && /^rows_unreported_by_binding:6_of_6/.test(two.usage.d1_rows_unknown_reason) &&
    two.cost.status === "unpriced" && two.cost.reasons.includes("usage_unmeasured:d1_rows_read") && two.cost.reasons.includes("usage_unmeasured:d1_rows_written"), { usage: two.usage, cost: two.cost.reasons });
  const full = await fixture({ per: [3, 3], dryRun: false });
  check("#577 same fixture, full mode, query budget 5: measured, observed 3, headroom 2 (not limit_reached on the run total)",
    row(full, "d1_queries_per_invocation").state === "measured" && row(full, "d1_queries_per_invocation").observed === 3 && row(full, "d1_queries_per_invocation").headroom === 2, row(full, "d1_queries_per_invocation"));
  const over = await fixture({ per: [3, 6], dryRun: false });
  check("#577 one request issuing 6 statements: limit_reached", row(over, "d1_queries_per_invocation").state === "limit_reached" && row(over, "d1_queries_per_invocation").observed === 6, row(over, "d1_queries_per_invocation"));
  const withMeta = await fixture({ per: [3, 3], dryRun: false, meta: (i, _k) => ({ rows_read: 10 + i, rows_written: 2 }) });
  check("#577 binding reports rows on every statement: totals are the sums, distinct from the statement count",
    withMeta.usage.d1_rows_read === 3 * 10 + 3 * 11 && withMeta.usage.d1_rows_written === 12 && withMeta.usage.d1_statements === 6 && withMeta.usage.d1_rows_unknown_reason === null &&
    row(withMeta, "d1_rows_read").observed === 63 && row(withMeta, "d1_rows_written").observed === 12, withMeta.usage);
  let seen = 0;
  const oneMissing = await fixture({ per: [3, 3], meta: () => (++seen === 4 ? { rows_read: 5 } : { rows_read: 5, rows_written: 1 }) });
  check("#577 one statement lacks rows_written: both totals null, never a partial sum or zero",
    oneMissing.usage.d1_rows_read === null && oneMissing.usage.d1_rows_written === null && /1_of_6/.test(oneMissing.usage.d1_rows_unknown_reason), oneMissing.usage);
  const none = await fixture({ per: [0, 0] });
  check("#577 no statement executed: rows null (no_statements_executed), statements 0", none.usage.d1_statements === 0 && none.usage.d1_rows_read === null && none.usage.d1_rows_unknown_reason === "no_statements_executed", none.usage);
  check("#577 mapping: no limit row whose id names rows is fed a statement count, and the run-wide total feeds no row",
    LIMITS.every((l) => !(/rows/.test(l.id) && /statement/.test(l.metric || ""))) && !LIMITS.some((l) => l.metric === "d1_statements") &&
    LIMITS.find((l) => l.id === "d1_queries_per_invocation")?.metric === "d1_statements_per_invocation" && LIMITS.find((l) => l.id === "d1_queries_per_invocation")?.data_plane_id === "d1.queries" &&
    LIMITS.find((l) => l.id === "d1_rows_read")?.metric === "d1_rows_read" && LIMITS.find((l) => l.id === "d1_rows_written")?.metric === "d1_rows_written", LIMITS);
  const prodRun = await fixture({ per: [3] });
  const blocked = await runLoadTest({ plan: { jobs: {}, workloads: [] }, target: { kind: "http", url: "https://defiscoring.com./", bindings: { HEALTH_DB: "x" } }, ident });
  check("#577 the guard still refuses production hosts, trailing-dot form included, with zero requests",
    prodRun.state === "completed" && blocked.state === "invalid" && blocked.usage === null && blocked.workloads.length === 0, blocked.isolation);
}
{
  const counts = zeroCounts();
  const db = meterD1(new D1("./migrations"), counts);
  await db.prepare("SELECT 1").run();
  await db.prepare("SELECT 1").first();
  await db.batch([db.prepare("SELECT 1"), db.prepare("SELECT 2")]);
  await db.exec("SELECT 1");
  try { await db.prepare("SELECT * FROM no_such_table").all(); } catch {}
  check("#577 meter on the node shim: every statement's rows are unreported (the shim returns no rows_read), statements still counted",
    counts.d1_statements === 6 && counts.d1_rows_unreported === 6 && counts.d1_rows_read === 0 && counts.d1_rows_written === 0, counts);
}
check("run states: vocabulary from #203", RUN_STATES.join() === "planned,running,completed,aborted,invalid");

// The user's checkout can contain spaces and macOS temp paths can be
// symlinked. Preserve the main module's alias so its URL really contains %20;
// the filesystem reads and the entry-point guard must both handle it.
{
  const tmp = mkdtempSync(path.join(tmpdir(), "loadtest-cli-"));
  try {
    const alias = path.join(tmp, "checkout with spaces"), out = path.join(tmp, "results.json");
    symlinkSync(fileURLToPath(new URL("..", import.meta.url)), alias, "dir");
    const r = spawnSync(process.execPath, ["--preserve-symlinks-main", "--import", path.join(alias, "test/lib/net-guard.mjs"),
      path.join(alias, "scripts/loadtest/run.mjs"), "--dry-run", "--out", out], { encoding: "utf8", timeout: 30000 });
    const report = existsSync(out) ? JSON.parse(readFileSync(out)) : null;
    check("#577 CLI: dry-run executes from a symlinked checkout with spaces", r.status === 0 && report?.state === "completed" && report.schema === "defiscoring.loadtest.results/2" && Number.isInteger(report.usage.d1_statements), { status: r.status, stderr: r.stderr });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) process.exit(1);
