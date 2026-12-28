/* Disabled jobs make no provider calls (S07-N44).
 *
 * Every off switch a scheduled data job has today, driven through the real
 * scheduled() dispatch where the job is wired to a cron, with a global fetch
 * spy that fails closed on any request. A control run with the switch on
 * proves the spy sees calls. Offline, synthetic data only.
 *
 *   ingest (*\/30)         INGEST_ENABLED unset / "0"; a non-production
 *                          ENVIRONMENT without INGEST_ALLOW_NON_PRODUCTION;
 *                          a source set `enabled: false`, including its
 *                          running backfill plan; a source absent from
 *                          INGEST_SOURCES (its backfill plan)
 *   sanctions (daily)      no OFAC_LIST_URL / SANCTIONS_FEED_URL
 *   market ingest          MARKET_INGEST_ENABLED unset (not on a cron yet)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { FIXTURE_BASE } from "../worker/lib/ingest-adapters.js";
import { planBackfill, controlBackfill, backfillReport, runBackfillTick } from "../worker/lib/backfill.js";
import { runMarketIngest } from "../worker/handlers/ingest-market.js";
import { jsonFeedAdapter } from "../worker/lib/sources/json-feed.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const T = Date.UTC(2026, 11, 13, 12, 0, 0);
const calls = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input.url;
  calls.push(url);
  if (!url.startsWith(FIXTURE_BASE)) throw new Error("fail-closed: unexpected request " + new URL(url).host);
  return Response.json({ observations: [], next_page: null, as_of: T - 60_000 });
};

const SOURCES = [{ source_id: "fx", adapter: "fixture", partitions: ["p1", "p2"] }];
const envOf = (extra = {}) => ({ HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ENVIRONMENT: "production", INGEST_SOURCES: JSON.stringify(SOURCES), RELEASE_SHA: "t", ...extra });

async function fire(env, cron) {
  const pending = [];
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try {
    await worker.scheduled({ cron, scheduledTime: T }, env, { waitUntil(p) { pending.push(p); } });
    await Promise.all(pending);
  } finally { Object.assign(console, { log, warn, error }); }
  return (await env.HEALTH_DB.prepare("SELECT job, outcome, detail FROM job_runs ORDER BY id").all()).results;
}

async function withBackfill(env, sourceId = "fx") {
  await planBackfill(env, { id: "hist", source_id: sourceId, adapter: "fixture", partitions: ["h1"], pages_per_invocation: 2, pages_hint: 4, gap_after: 2, rewind_pages: 1 }, { now: T - 1000 });
  await controlBackfill(env, "hist", "start", { now: T - 1000 });
  return env;
}

try {
  /* ---------- control: switch on, the spy sees calls ---------- */
  {
    calls.length = 0;
    const env = await withBackfill(envOf({ INGEST_ENABLED: "1" }));
    const runs = await fire(env, "*/30 * * * *");
    check("control: INGEST_ENABLED=1 → forward and backfill both call the provider",
      calls.some((u) => u.includes("partition=p1")) && calls.some((u) => u.includes("partition=h1")) && runs[0].outcome === "ok",
      { calls, runs });
  }

  /* ---------- ingest switched off ---------- */
  for (const [label, extra] of [
    ["INGEST_ENABLED unset", {}],
    ['INGEST_ENABLED "0"', { INGEST_ENABLED: "0" }],
    ['INGEST_ENABLED "true" (only "1" turns it on)', { INGEST_ENABLED: "true" }],
    ["ENVIRONMENT unset, INGEST_ENABLED \"1\"", { INGEST_ENABLED: "1", ENVIRONMENT: undefined }],
    ["ENVIRONMENT staging without INGEST_ALLOW_NON_PRODUCTION", { INGEST_ENABLED: "1", ENVIRONMENT: "staging" }],
  ]) {
    calls.length = 0;
    const env = await withBackfill(envOf(extra));
    const runs = await fire(env, "*/30 * * * *");
    const rep = await backfillReport(env, "hist");
    check(`${label} → no provider call (forward or backfill), one skipped ingest run, backfill untouched`,
      calls.length === 0 && runs.length === 3 && runs.some((r) => r.job === "control-events" && r.outcome === "skipped") && runs.some((r) => r.job === "build-snapshot" && r.outcome === "skipped") && runs.some((r) => r.job === "ingest" && r.outcome === "skipped") && rep.partitions[0].pages_done === 0,
      { calls, runs, backfill: rep.partitions });
  }

  /* ---------- one source switched off, with a running backfill ---------- */
  {
    calls.length = 0;
    const env = await withBackfill(envOf({ INGEST_ENABLED: "1", INGEST_SOURCES: JSON.stringify([{ ...SOURCES[0], enabled: false }]) }));
    const runs = await fire(env, "*/30 * * * *");
    const rep = await backfillReport(env, "hist");
    check("source enabled:false → no forward call and no backfill call for that source",
      calls.length === 0 && runs[0].outcome === "skipped", { calls, runs });
    check("…the backfill plan stays running with no pages done: nothing is lost, nothing is fetched",
      rep.status === "running" && rep.partitions[0].pages_done === 0 && rep.partitions[0].state === "pending", rep);
  }
  {
    // A disabled source must not stop another source's backfill.
    calls.length = 0;
    const env = envOf({ INGEST_ENABLED: "1", INGEST_SOURCES: JSON.stringify([{ ...SOURCES[0], enabled: false }, { source_id: "other", adapter: "fixture", enabled: false, partitions: ["o1"] }, { source_id: "live", adapter: "fixture", partitions: [] }]) });
    await withBackfill(env, "fx");
    await planBackfill(env, { id: "hist-live", source_id: "live", adapter: "fixture", partitions: ["l1"], pages_per_invocation: 1, pages_hint: 1, gap_after: 2, rewind_pages: 1 }, { now: T - 1000 });
    await controlBackfill(env, "hist-live", "start", { now: T - 1000 });
    await fire(env, "*/30 * * * *");
    check("…while a backfill for a source not switched off still runs (only l1 requested; `live` is listed backfill-only with partitions: [])",
      calls.length > 0 && calls.every((u) => u.includes("partition=l1")), calls);
  }
  {
    // A source absent from INGEST_SOURCES gets no backfill call either (owner decision).
    calls.length = 0;
    const env = await withBackfill(envOf({ INGEST_ENABLED: "1", INGEST_SOURCES: JSON.stringify([{ source_id: "other", adapter: "fixture", partitions: [] }]) }), "fx");
    const runs = await fire(env, "*/30 * * * *");
    const rep = await backfillReport(env, "hist");
    check("source absent from INGEST_SOURCES → no forward or backfill call, one skipped ingest run",
      calls.length === 0 && runs.length === 3 && runs.some((r) => r.job === "control-events" && r.outcome === "skipped") && runs.some((r) => r.job === "build-snapshot" && r.outcome === "skipped") && runs.some((r) => r.job === "ingest" && r.outcome === "skipped"), { calls, runs });
    const tick = await runBackfillTick(env, { adapters: { fixture: { costPerPage: 1 } }, now: T, configuredSources: ["other"] });
    check("…the backfill tick reports the plan skipped: source_not_configured",
      tick.outcome === "skipped" && tick.reason === "source_not_configured" && tick.plans[0].skipped === "source_not_configured" && calls.length === 0, tick);
    check("…the plan stays running with no pages done until the source is listed again",
      rep.status === "running" && rep.partitions[0].pages_done === 0 && rep.partitions[0].state === "pending", rep);
    calls.length = 0;
    env.INGEST_SOURCES = JSON.stringify([{ source_id: "fx", adapter: "fixture", partitions: [] }]);
    await fire(env, "*/30 * * * *");
    check("…and resumes once the source is listed backfill-only (partitions: [] → no forward call)",
      calls.length > 0 && calls.every((u) => u.includes("partition=h1")), calls);
  }

  /* ---------- sanctions with no feed configured ---------- */
  {
    calls.length = 0;
    const env = envOf();
    const runs = await fire(env, "17 3 * * *");
    const sr = runs.find((r) => r.job === "sanctions-refresh");
    check("daily cron with no sanctions feed URL → no request, sanctions-refresh recorded, retention prune still ran",
      calls.length === 0 && sr && runs.some((r) => r.job === "retention-prune"), { calls, runs });
  }

  /* ---------- market ingest switched off (not on a cron yet) ---------- */
  {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const FX = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/ingest-market/run-25.json"), "utf8"));
    const transportCalls = [];
    const transport = async (req) => { transportCalls.push(req.url); return { status: 599, text: "" }; };
    const sources = FX.sources.map((s) => jsonFeedAdapter({ ...s, recorded: true, datasets: ["price"] }));
    for (const flag of [undefined, "0", "true"]) {
      calls.length = 0; transportCalls.length = 0;
      const env = { HEALTH_DB: new D1("./migrations"), ...(flag === undefined ? {} : { MARKET_INGEST_ENABLED: flag }) };
      const r = await runMarketIngest(env, { sources, transport, allowRecorded: true, subjects: FX.subjects, now: () => T });
      const rows = (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM job_runs").first()).n;
      check(`MARKET_INGEST_ENABLED ${flag === undefined ? "unset" : JSON.stringify(flag)} → skipped, no transport or fetch call, no run row`,
        r.outcome === "skipped" && transportCalls.length === 0 && calls.length === 0 && rows === 0, { r, transportCalls, calls, rows });
    }
  }
} finally {
  globalThis.fetch = realFetch;
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} disabled-no-calls checks passed`);
if (failed.length) process.exit(1);
