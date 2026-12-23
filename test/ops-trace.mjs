/* Local ops trace: one ingestion partition healthy → degraded → recovered
 * (S07-N41/N42), through the real cron entry (worker/index.js scheduled,
 * "*\/30 * * * *" → runScheduledJob("ingest") → runScheduledIngest).
 *
 * Per tick it records what an operator would read and what it cost:
 *   outcome and error class (job_runs), partition state, job-lag state,
 *   processing lag (now − the partition's last complete as-of),
 *   outbound requests, D1 statements and KV operations (the #203 meters in
 *   scripts/loadtest/metering.mjs).
 *
 * Offline: a fake clock, a stubbed fetch serving the synthetic fixture
 * endpoint, the node:sqlite D1 shim. Counts are local operation counts, not
 * Cloudflare-billed figures; CPU time and D1 rows read are not measurable
 * here and are reported as null.
 *
 *   node test/ops-trace.mjs                 assertions
 *   node test/ops-trace.mjs --json <file>   also write the trace
 */
import fs from "node:fs";
import { D1, KV } from "./d1.mjs";
import { meterD1, meterKV, zeroCounts } from "../scripts/loadtest/metering.mjs";
import { FIXTURE_BASE } from "../worker/lib/ingest-adapters.js";
import { jobLag } from "../worker/lib/job-lag.js";
import { ingestStatus, ingestQueueSummary, ingestLagQueue } from "../worker/handlers/ingest.js";
import { DEFAULT_THRESHOLDS } from "../worker/lib/job-lag.js";

const args = process.argv.slice(2);
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : null;
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

// ---- fake clock and upstream ------------------------------------------------
const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
let clock = T0;
const realNow = Date.now;
Date.now = () => clock;

let mode = "healthy";
let outbound = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  const url = new URL(typeof input === "string" ? input : input.url);
  if (!url.href.startsWith(FIXTURE_BASE)) throw new Error("ops-trace: unexpected outbound " + url.host);
  outbound++;
  if (mode === "degraded") return new Response("upstream unavailable", { status: 503 });
  const page = url.searchParams.get("page");
  const asOf = clock - MIN;
  const obs = (id, v) => ({ subject_id: id, quantity: "price_usd", value: v, unit: "USD", observed_at: asOf });
  const body = page === "1"
    ? { observations: [obs("fixture:alpha", "1.01"), obs("fixture:beta", "2.02")], next_page: 2, as_of: asOf }
    : { observations: [obs("fixture:gamma", "3.03")], next_page: null, as_of: asOf };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
};

const { default: worker } = await import("../worker/index.js");

// ---- metered environment -----------------------------------------------------
const counts = zeroCounts();
const rawDb = new D1("./migrations");
const env = {
  HEALTH_DB: meterD1(rawDb, counts),
  DEFI_CACHE: meterKV(new KV(), counts),
  PROFILE_CACHE: meterKV(new KV(), counts),
  ENVIRONMENT: "production", INGEST_ENABLED: "1",
  INGEST_SOURCES: JSON.stringify([{ source_id: "fixture-prices", adapter: "fixture", partitions: ["spot"] }]),
  RELEASE_SHA: "ops-trace",
};
const KEY = "fixture-prices:spot";

async function tick(label, at, upstream) {
  clock = at; mode = upstream;
  const before = { ...counts, outbound };
  const waits = [];
  const { warn, log, error } = console;
  console.warn = console.log = console.error = () => {};
  try {
    await worker.scheduled({ cron: "*/30 * * * *", scheduledTime: at }, env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  } finally { Object.assign(console, { warn, log, error }); }
  const run = rawDb.db.prepare("SELECT outcome, error_class, items_attempted, items_failed, subrequests_used FROM job_runs WHERE job = 'ingest' ORDER BY started_at DESC, id DESC LIMIT 1").get();
  const status = await ingestStatus(env);
  const part = status.find((p) => p.partition === KEY);
  const summary = ingestQueueSummary(status, at);
  // As admin health reads it (worker/handlers/admin/health.js): ingestion's
  // queue is its partitions, not work_items.
  const lag = await jobLag(env, "ingest", { now: at, queue: ingestLagQueue });
  const lastComplete = part.last_complete_as_of;
  return {
    tick: label, at: new Date(at).toISOString(), upstream,
    run: { outcome: run?.outcome ?? null, error_class: run?.error_class ?? null, subrequests_used: run?.subrequests_used ?? null },
    partition: { state: part.state, error: part.error, attempts: part.attempts, next_attempt_at: part.next_attempt_at ? new Date(part.next_attempt_at).toISOString() : null },
    job_lag_state: lag.state ?? null, job_lag_warning: lag.warning ?? null,
    staged_rows_total: rawDb.db.prepare("SELECT COUNT(*) AS n FROM ingest_staging").get().n,
    processing_lag_ms: lastComplete == null ? null : at - lastComplete,
    queue: { by_state: Object.fromEntries(Object.entries(summary.by_state).filter(([, n]) => n)), backing_off: summary.backing_off, due: summary.due },
    metered: {
      outbound_requests: outbound - before.outbound,
      d1_statements: counts.d1_statements - before.d1_statements,
      kv_reads: counts.kv_reads - before.kv_reads, kv_writes: counts.kv_writes - before.kv_writes, kv_lists: counts.kv_lists - before.kv_lists,
      cpu_ms: null, d1_rows_read: null,
    },
  };
}

const trace = [];
trace.push(await tick("1 healthy", T0, "healthy"));
trace.push(await tick("2 degraded", T0 + 30 * MIN, "degraded"));
trace.push(await tick("3 degraded", T0 + 60 * MIN, "degraded"));
trace.push(await tick("4 degraded", T0 + 90 * MIN, "degraded"));
trace.push(await tick("5 recovered", T0 + 120 * MIN, "healthy"));
Date.now = realNow; globalThis.fetch = realFetch;

for (const t of trace) {
  console.log(`  ${t.tick.padEnd(12)} run=${String(t.run.outcome).padEnd(7)} part=${String(t.partition.state).padEnd(12)} lag=${t.processing_lag_ms == null ? "-" : t.processing_lag_ms / MIN + "m"} ` +
    `job_lag=${String(t.job_lag_state).padEnd(8)} out=${t.metered.outbound_requests} d1=${t.metered.d1_statements} kv=${t.metered.kv_reads}r/${t.metered.kv_writes}w rows=${t.staged_rows_total}`);
}
const [h, d1, d2, d3, r] = trace;
check("healthy: run ok, partition fresh, two pages fetched, 3 rows staged, lag is the source's 1 min",
  h.run.outcome === "ok" && h.partition.state === "fresh" && h.metered.outbound_requests === 2 && h.staged_rows_total === 3 && h.processing_lag_ms === MIN, h);
check("degraded: run failed with the provider's error class, partition unavailable and backing off",
  d1.run.outcome === "failed" && d1.run.error_class === "http_503" && d1.partition.state === "unavailable" && d1.partition.attempts === 1 && !!d1.partition.next_attempt_at, d1);
check("degraded: lag grows from the last complete as-of (31, 61, 91 min) and no row is written",
  d1.processing_lag_ms === 31 * MIN && d2.processing_lag_ms === 61 * MIN && d3.processing_lag_ms === 91 * MIN &&
  [d1, d2, d3].every((t) => t.staged_rows_total === 3), [d1, d2, d3].map((t) => [t.processing_lag_ms, t.staged_rows_total]));
check("degraded: one request per tick (the page is retried, nothing else is fetched)", [d1, d2, d3].every((t) => t.metered.outbound_requests === 1));
check(`job-lag reads 'failing' from the ${DEFAULT_THRESHOLDS.consecutive_failures}nd consecutive failed run (owner decision, was 3rd); after one failure 'healthy' with the partition due`,
  DEFAULT_THRESHOLDS.consecutive_failures === 2 &&
  d1.job_lag_state === "healthy" && d2.job_lag_state === "failing" && d3.job_lag_state === "failing" && /http_503/.test(d2.job_lag_warning || ""), [d1, d2, d3].map((t) => t.job_lag_state));
check("recovered: run ok, partition fresh, attempts reset, lag back to 1 min, job-lag idle",
  r.run.outcome === "ok" && r.partition.state === "fresh" && r.partition.attempts === 0 && r.processing_lag_ms === MIN && r.job_lag_state === "idle" && r.staged_rows_total === 6, r);
check("every tick is metered: D1 statements counted, CPU and rows read reported as unmeasured (null)",
  trace.every((t) => t.metered.d1_statements > 0 && t.metered.cpu_ms === null && t.metered.d1_rows_read === null), trace.map((t) => t.metered));

if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ generated_by: "test/ops-trace.mjs", synthetic: true, trace }, null, 2));
const failed = results.filter((x) => !x.ok);
console.log(`\nops-trace: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
