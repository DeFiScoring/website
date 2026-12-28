/* Ingestion retry, empty and resume semantics (#144, #145, #148).
 *
 * Two fixtures that must never be confused:
 *   - exhausted provider: every request times out or answers 5xx/429;
 *   - known empty: the source answers, completely, with nothing.
 * The first is absence of evidence: bounded retry with backoff, then
 * "exhausted" with one probe per cooldown, and last_complete_as_of never
 * moves. The second is evidence: "verified_empty", as-of advanced, no early
 * retry. Also: Retry-After is a floor, nothing is requested while backing
 * off, a recovery resets the schedule, a crash between write and checkpoint
 * resumes without duplicates, a local drain is deterministic, and the queue
 * summary reports what an operator needs. Synthetic data; fail-closed fetch.
 */
import { D1, KV } from "./d1.mjs";
import {
  runScheduledIngest, ingestStatus, ingestQueueSummary, drainIngest, retryPolicy, failureState, SINKS, ingestLagQueue,
} from "../worker/handlers/ingest.js";
import { jobLag } from "../worker/lib/job-lag.js";
import worker from "../worker/index.js";
import { FIXTURE_BASE } from "../worker/lib/ingest-adapters.js";
import * as jobs from "../worker/lib/jobs.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const quiet = async (fn) => {
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, { log, warn, error }); }
};

const T0 = 1_800_000_000_000;
const MIN = 60_000;
const obs = (s, v, t) => ({ subject_id: s, quantity: "spot_price_usd", value: v, unit: "USD", observed_at: t });

// partition behaviours, switchable per test
const behaviour = {};
const requested = [];
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input.url;
  if (!url.startsWith(FIXTURE_BASE)) throw new Error("fail-closed: unexpected request " + new URL(url).host);
  const u = new URL(url);
  const part = u.searchParams.get("partition"), page = u.searchParams.get("page");
  requested.push(`${part}:${page}`);
  const b = behaviour[part] || "ok";
  if (b === "timeout") { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }
  if (b === "http503") return new Response("down", { status: 503 });
  if (b === "http429") return new Response("slow down", { status: 429, headers: { "retry-after": "7200" } });
  if (b === "empty") return Response.json({ observations: [], next_page: null, as_of: T0 - MIN });
  // One valid row, one without a quantity: the adapter reports the page partial.
  if (b === "partial-row") return Response.json({ observations: [obs("p", "5", T0), { subject_id: "q" }], next_page: null, as_of: T0 });
  if (b === "partial-first") {
    return page === "1"
      ? Response.json({ observations: [obs("p", "5", T0), { subject_id: "q" }], next_page: 2, as_of: T0 })
      : Response.json({ observations: [obs("r", "6", T0)], next_page: null, as_of: T0 });
  }
  if (b === "two-pages") {
    return page === "1"
      ? Response.json({ observations: [obs("a", "1", T0 - MIN), obs("b", "2", T0 - MIN)], next_page: 2, as_of: T0 - MIN })
      : Response.json({ observations: [obs("c", "3", T0 - MIN)], next_page: null, as_of: T0 - MIN });
  }
  return Response.json({ observations: [obs("a", "1", T0 - MIN)], next_page: null, as_of: T0 - MIN });
};

const src = (...partitions) => [{ source_id: "fx", adapter: "fixture", partitions }];
const envOf = (extra = {}) => ({ HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ENVIRONMENT: "production", INGEST_ENABLED: "1", ...extra });
const tick = (env, sources, now) => quiet(() => runScheduledIngest(env, null, { sources, now }));
const status = async (env, sources) => Object.fromEntries((await ingestStatus(env, sources)).map((s) => [s.partition.split(":")[1], s]));
const rows = async (env) => (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM ingest_staging").first()).n;

/* ---------- pure schedule ---------- */
{
  const p = retryPolicy({});
  const delays = [];
  let st = { state: "fresh" };
  for (let i = 0; i < 6; i++) { st = failureState(st, { reason: "timeout" }, 0, p); delays.push([st.state, st.attempts, st.next_attempt_at / 1000]); }
  check("backoff: 5m, 10m, 20m, 40m, then exhausted with a 24h probe, attempts capped",
    JSON.stringify(delays) === JSON.stringify([["unavailable", 1, 300], ["unavailable", 2, 600], ["unavailable", 3, 1200], ["unavailable", 4, 2400], ["exhausted", 5, 86400], ["exhausted", 5, 86400]]), delays);
  const capped = failureState({ attempts: 2 }, {}, 0, { baseSec: 3600, maxSec: 5000, maxAttempts: 10, exhaustedCooldownSec: 86400 });
  check("backoff is capped at INGEST_RETRY_MAX_SEC", capped.next_attempt_at === 5000 * 1000, capped);
  const hinted = failureState({}, { retryAfterSec: 7200 }, 0, p);
  check("Retry-After is a floor on the delay", hinted.next_attempt_at === 7200 * 1000 && hinted.state === "unavailable", hinted);
  const wild = failureState({}, { retryAfterSec: 10 * 86400 }, 0, p);
  check("an absurd Retry-After is bounded by the exhausted cooldown", wild.next_attempt_at === 86400 * 1000, wild);
  const cfg = retryPolicy({ INGEST_RETRY_BASE_SEC: "60", INGEST_MAX_ATTEMPTS: "3", INGEST_RETRY_MAX_SEC: "bogus" });
  check("policy reads env with safe defaults for bad values", cfg.baseSec === 60 && cfg.maxAttempts === 3 && cfg.maxSec === 21600, cfg);
}

/* ---------- exhausted provider vs known empty, side by side ---------- */
{
  const env = envOf();
  const S = src("dead", "empty");
  behaviour.dead = "timeout"; behaviour.empty = "empty";
  requested.length = 0;
  const r1 = await tick(env, S, T0);
  let st = await status(env, S);
  check("tick 1: the dead partition is unavailable with attempts 1 and a 5-minute retry; the empty one is verified_empty",
    st.dead.state === "unavailable" && st.dead.attempts === 1 && st.dead.next_attempt_at === T0 + 5 * MIN &&
    st.empty.state === "verified_empty" && st.empty.last_complete_as_of === T0 - MIN && st.empty.next_attempt_at === null, st);
  check("tick 1 outcome is partial (one failed, one complete), and nothing is written for either",
    r1.outcome === "partial" && r1.failed === 1 && await rows(env) === 0, r1);
  check("evidence: the dead partition has no as-of; the empty partition's as-of is the source's",
    st.dead.last_complete_as_of === null && st.empty.observed_empty_at === T0);

  requested.length = 0;
  const r2 = await tick(env, S, T0 + 2 * MIN);
  check("while backing off, the dead partition is not requested at all",
    !requested.some((k) => k.startsWith("dead:")) && r2.backing_off === 1, { requested, r2 });

  // Walk the clock through every retry until exhausted.
  let now = T0;
  for (let i = 0; i < 4; i++) { now = (await status(env, S)).dead.next_attempt_at; await tick(env, S, now); }
  st = await status(env, S);
  check("after 5 consecutive failures the partition is exhausted, with a 24h probe time",
    st.dead.state === "exhausted" && st.dead.attempts === 5 && st.dead.next_attempt_at === now + 86400_000, st.dead);
  const deadCalls = () => requested.filter((k) => k.startsWith("dead:")).length;
  requested.length = 0;
  for (let h = 1; h < 24; h++) await tick(env, S, now + h * 3600_000);
  check("exhausted: zero requests across the next 23 hourly ticks (bounded)", deadCalls() === 0, requested);
  await tick(env, S, now + 86400_000);
  st = await status(env, S);
  check("one probe at the cooldown; failing again keeps it exhausted for another 24h",
    deadCalls() === 1 && st.dead.state === "exhausted" && st.dead.next_attempt_at === now + 2 * 86400_000, st.dead);
  check("exhausted never advances the as-of; the empty partition's as-of stands", st.dead.last_complete_as_of === null && st.empty.last_complete_as_of === T0 - MIN);

  const summary = ingestQueueSummary(await ingestStatus(env, S), now + 86400_000 + MIN);
  check("queue summary: one exhausted backing off, one verified empty due, oldest complete as-of and next attempt",
    summary.by_state.exhausted === 1 && summary.by_state.verified_empty === 1 && summary.backing_off === 1 && summary.due === 1 &&
    summary.oldest_complete_as_of === T0 - MIN && summary.next_attempt_at === now + 2 * 86400_000, summary);

  // Recovery.
  behaviour.dead = "ok";
  await tick(env, S, now + 2 * 86400_000);
  st = await status(env, S);
  check("a successful probe resets attempts and the schedule and records its as-of",
    st.dead.state === "fresh" && st.dead.attempts === 0 && st.dead.next_attempt_at === null && st.dead.last_complete_as_of === T0 - MIN && await rows(env) === 1, st.dead);
}

/* ---------- Retry-After honoured end to end ---------- */
{
  const env = envOf();
  const S = src("limited");
  behaviour.limited = "http429";
  await tick(env, S, T0);
  const st = await status(env, S);
  check("429 with Retry-After 7200: next attempt in 2h, not 5m", st.limited.state === "unavailable" && st.limited.error === "http_429" && st.limited.next_attempt_at === T0 + 7200_000, st.limited);
}

/* ---------- a failure mid-cycle keeps the cursor and the rows ---------- */
{
  const env = envOf({ INGEST_SUBREQUEST_BUDGET: "1" });
  const S = src("paged");
  behaviour.paged = "two-pages";
  await tick(env, S, T0);
  let st = await status(env, S);
  check("budget 1: page 1 written, cursor saved at page 2", st.paged.cursor === "2" && await rows(env) === 2, st.paged);
  behaviour.paged = "http503";
  await tick(env, S, T0 + MIN);
  st = await status(env, S);
  check("page 2 fails: cursor still page 2, rows kept, retry scheduled",
    st.paged.cursor === "2" && st.paged.state === "unavailable" && st.paged.attempts === 1 && await rows(env) === 2, st.paged);
  behaviour.paged = "two-pages";
  await tick(env, S, st.paged.next_attempt_at);
  st = await status(env, S);
  check("after backoff it resumes at page 2 and completes: fresh, not empty (rows came on page 1)",
    st.paged.state === "fresh" && st.paged.cursor === null && await rows(env) === 3, st.paged);
}

/* ---------- durable resume: crash between write and checkpoint ---------- */
{
  const env = envOf();
  const S = src("paged");
  behaviour.paged = "two-pages";
  const real = jobs.advanceCheckpoint;
  // The jobs module's export is read-only; patch through D1 instead: make the
  // checkpoint table refuse writes for one tick, after the rows are written.
  await env.HEALTH_DB.exec("CREATE TRIGGER crash_cp BEFORE UPDATE ON job_checkpoints BEGIN SELECT RAISE(ABORT, 'simulated crash'); END;");
  await env.HEALTH_DB.exec("CREATE TRIGGER crash_cp_i BEFORE INSERT ON job_checkpoints BEGIN SELECT RAISE(ABORT, 'simulated crash'); END;");
  const crashed = await tick(env, S, T0).catch((e) => ({ threw: e.message }));
  const afterCrash = await rows(env);
  await env.HEALTH_DB.exec("DROP TRIGGER crash_cp; DROP TRIGGER crash_cp_i;");
  void real;
  await tick(env, S, T0 + MIN);
  const st = await status(env, S);
  check("after a crash between write and checkpoint, the rerun completes with no duplicate rows",
    afterCrash === 2 && st.paged.state === "fresh" && await rows(env) === 3, { crashed, afterCrash, st: st.paged, rows: await rows(env) });
}

/* ---------- deterministic local drain ---------- */
{
  const run = async () => {
    const env = envOf({ INGEST_SUBREQUEST_BUDGET: "1" });
    behaviour.paged = "two-pages"; behaviour.empty = "empty"; behaviour.dead = "timeout";
    return quiet(() => drainIngest(env, { sources: src("paged", "empty", "dead"), now: T0, maxTicks: 10 }));
  };
  const a = await run(), b = await run();
  const strip = (d) => JSON.stringify(d.status);
  check("drain: runs bounded ticks until no progress and ends with every partition settled",
    a.ticks > 1 && a.ticks <= 10 && a.status.every((s) => s.cursor === null) &&
    a.summary.by_state.fresh === 1 && a.summary.by_state.verified_empty === 1 && a.summary.by_state.unavailable === 1, { ticks: a.ticks, summary: a.summary });
  check("drain: two runs over fresh databases end in identical state", strip(a) === strip(b));
  const off = await quiet(() => drainIngest({ HEALTH_DB: new D1("./migrations"), INGEST_ENABLED: "0" }, { sources: src("paged"), now: T0 }));
  check("drain respects the off switch (one skipped tick)", off.ticks === 1 && off.last.skipped === "disabled", off.last);
}

/* ---------- a partial cycle is stored but not promoted (S07-044/045) ---------- */
{
  const env = envOf();
  behaviour.gen = "ok";
  await tick(env, src("gen"), T0);
  const s1 = (await status(env, src("gen"))).gen;
  behaviour.gen = "partial-row";
  await tick(env, src("gen"), T0 + 60 * MIN);
  const s2 = (await status(env, src("gen"))).gen;
  check("partial cycle: rows stored, state partial, complete as-of stays at the last complete cycle",
    s1.state === "fresh" && s1.last_complete_as_of === T0 - MIN && s2.state === "partial" &&
    s2.last_complete_as_of === T0 - MIN && s2.last_partial_as_of === T0 && s2.error === "invalid_rows" && await rows(env) === 2, { s1, s2 });
  const lag = await ingestLagQueue(env, T0 + 61 * MIN, src("gen"));
  check("partial cycle: job-lag counts it as outstanding, aged from the last complete cycle",
    lag.depth === 1 && lag.oldest_due_at === T0 - MIN, lag);
  const env2 = envOf();
  behaviour.gen2 = "partial-first";
  await tick(env2, src("gen2"), T0);
  const s3 = (await status(env2, src("gen2"))).gen2;
  check("partial first page, clean last page: the cycle is still partial, never-complete as-of stays null",
    s3.state === "partial" && s3.last_complete_as_of === null && s3.last_partial_as_of === T0 && s3.error === "invalid_rows", s3);
  behaviour.gen2 = "two-pages";
  await tick(env2, src("gen2"), T0 + 60 * MIN);
  const s4 = (await status(env2, src("gen2"))).gen2;
  check("a following complete cycle promotes: fresh, as-of advanced, partial marker cleared",
    s4.state === "fresh" && s4.last_complete_as_of === T0 - MIN && s4.last_partial_as_of === null && s4.error === null, s4);
}

/* ---------- pluggable sinks (#162 writer hook) ---------- */
{
  const env = envOf();
  behaviour.paged = "two-pages";
  const seen = [];
  const marketSink = { id: "market", async write(_env, { source, partition, observations }) { seen.push(...observations.map((o) => `${source}:${partition}:${o.subject_id}`)); return { written: observations.length }; } };
  const sources = [{ source_id: "mk", adapter: "fixture", partitions: ["paged"], sink: "market" }];
  const r = await quiet(() => runScheduledIngest(env, null, { sources, now: T0, sinks: { ...SINKS, market: marketSink } }));
  check("a source's named sink receives its pages; the staging table gets nothing",
    r.outcome === "ok" && r.written === 3 && seen.length === 3 && await rows(env) === 0, { r, seen });
  const r2 = await quiet(() => runScheduledIngest(env, null, { sources: [{ ...sources[0], sink: "nope" }], now: T0 }));
  check("an unknown sink refuses the source rather than defaulting to staging",
    r2.skipped === "all_refused" && r2.refused?.[0]?.reason === "unknown_sink:nope" && await rows(env) === 0, r2);

  const env2 = envOf();
  let fail = true;
  const pagesSeen = [];
  const flaky = { id: "flaky", async write(e, args) { pagesSeen.push(JSON.stringify(args.page)); if (fail) throw new Error("D1 busy"); return SINKS.staging.write(e, args); } };
  const S2 = [{ source_id: "fx", adapter: "fixture", partitions: ["paged"], sink: "flaky" }];
  const f1 = await quiet(() => runScheduledIngest(env2, null, { sources: S2, now: T0, sinks: { flaky } }));
  const st1 = await status(env2, src("paged"));
  check("a sink failure fails the partition without backoff and without moving the checkpoint",
    f1.outcome === "failed" && f1.partitions[0].reason === "sink_failed" && st1.paged.state === "never_ingested" && st1.paged.attempts === 0 && st1.paged.next_attempt_at === null, { f1, st1 });
  fail = false;
  await quiet(() => runScheduledIngest(env2, null, { sources: S2, now: T0 + MIN, sinks: { flaky } }));
  check("…and the next tick re-reads and completes", (await status(env2, src("paged"))).paged.state === "fresh" && await rows(env2) === 3);
  check("a sink receives the page identity, and the re-read after a sink failure carries the same identity",
    pagesSeen.length === 3 && pagesSeen[0] === pagesSeen[1] && JSON.parse(pagesSeen[0]).cursor === null
      && JSON.parse(pagesSeen[0]).next_cursor != null && JSON.parse(pagesSeen[2]).cursor === JSON.parse(pagesSeen[0]).next_cursor, pagesSeen);
}

/* ---------- overlapping ticks: a stale tick cannot regress the checkpoint ---------- */
{
  const env = envOf();
  const sources = src("race");
  behaviour.race = "two-pages";
  const realFetch = globalThis.fetch;
  let release, gateUsed = false;
  const gate = new Promise((r) => { release = r; });
  // The first request (tick A's page 1) waits until tick B has finished.
  globalThis.fetch = async (input, init) => {
    if (!gateUsed) { gateUsed = true; await gate; }
    return realFetch(input, init);
  };
  try {
    const a = quiet(() => runScheduledIngest(env, null, { sources, now: T0 }));
    await new Promise((r) => setTimeout(r, 0));
    const b = await quiet(() => runScheduledIngest(env, null, { sources, now: T0 + 1000 }));
    const afterB = await status(env, sources);
    release();
    const ra = await a;
    const afterA = await status(env, sources);
    const cpB = await env.HEALTH_DB.prepare("SELECT version, cursor FROM job_checkpoints WHERE job = 'ingest' AND partition_key = 'fx:race'").first();
    check("overlapping ticks: the late tick loses the compare-and-set and stops; the newer checkpoint and cycle stand",
      b.outcome === "ok" && afterB.race.state === "fresh" && ra.partitions[0].reason === "conflict"
        && afterA.race.state === "fresh" && afterA.race.cursor === null && afterA.race.updated_at === afterB.race.updated_at,
      { b: b.partitions, a: ra.partitions, afterB: afterB.race, afterA: afterA.race, cpB });
    check("…and its duplicate page write adds no rows", await rows(env) === 3, await rows(env));
  } finally {
    globalThis.fetch = realFetch;
  }
}

/* ---------- flag off through the real scheduled() dispatch ---------- */
for (const flag of [undefined, "0"]) {
  const env = envOf({ INGEST_ENABLED: flag, INGEST_SOURCES: JSON.stringify(src("p1")), RELEASE_SHA: "test-sha" });
  if (flag === undefined) delete env.INGEST_ENABLED;
  const before = requested.length;
  const lines = [], pending = [];
  const { log, warn, error } = console;
  console.log = (...a) => lines.push(a.join(" "));
  console.warn = console.error = () => {};
  try {
    await worker.scheduled({ cron: "*/30 * * * *", scheduledTime: T0 }, env, { waitUntil(p) { pending.push(p); } });
    await Promise.all(pending);
  } finally { Object.assign(console, { log, warn, error }); }
  const runsRows = (await env.HEALTH_DB.prepare("SELECT job, outcome FROM job_runs").all()).results;
  const logs = lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).filter((o) => o.evt === "job_run");
  const lag = await jobLag(env, "ingest", { now: T0 + 1000, queue: (e, t) => ingestLagQueue(e, t, src("p1")) });
  check(`INGEST_ENABLED ${flag === undefined ? "unset" : '"0"'}: the */30 trigger records one skipped run and one log line for ingest, build-snapshot and control-events, makes no request, and job-lag no longer reads "no runs yet"`,
    [runsRows, logs].every((l) => l.map((r) => r.job).sort().join() === "build-snapshot,control-events,ingest" && l.every((r) => r.outcome === "skipped"))
      && requested.length === before && lag.state !== "unknown" && lag.last_invocation_at != null,
    { runsRows, logs, requests: requested.length - before, lag: { state: lag.state, last: lag.last_invocation_at } });
}

/* ---------- job-lag sees ingestion's partitions (#148) ---------- */
{
  const env = envOf();
  const sources = src("lagok", "lagdead");
  behaviour.lagok = "ok"; behaviour.lagdead = "timeout";
  {
    // Before the first tick: nothing has run and no partition was tried.
    // That is "unknown" with every partition never-attempted, never "parked".
    const before = await jobLag(env, "ingest", { now: T0, queue: (e, t) => ingestLagQueue(e, t, sources) });
    check("never started: job unknown, both partitions never_attempted, none parked or retrying (S07-N45)",
      before.state === "unknown" && before.never_attempted === 2 && before.parked === 0 && before.retrying === 0,
      { state: before.state, never: before.never_attempted, parked: before.parked, retrying: before.retrying });
  }
  let now = T0;
  // Every tick is recorded as a run; the job succeeds overall because one
  // partition answers, while the other dies and becomes exhausted.
  for (let i = 0; i < 12; i++) {
    const run = await jobs.beginRun(env, "ingest", { now });
    await quiet(() => runScheduledIngest(env, null, { sources, now }));
    await jobs.finishRun(env, run, { outcome: "ok", attempted: 2, succeeded: 1, now: now + 1000 });
    now += 6 * 60 * MIN;
  }
  now -= 6 * 60 * MIN;
  const queue = (e, t) => ingestLagQueue(e, t, sources);
  const blind = await jobLag(env, "ingest", { now: now + 2000 });
  const seen = await jobLag(env, "ingest", { now: now + 2000, queue });
  check("without the ingestion queue reader, job-lag reports ingest as idle with depth 0 (the gap this closes)",
    blind.depth === 0 && blind.state === "idle", { state: blind.state, depth: blind.depth });
  check("with it: depth 1, parked 1 (exhausted), and the oldest outstanding partition's age",
    seen.depth === 1 && seen.parked === 1 && seen.queued_total === 2 && seen.oldest_due_age_ms != null && seen.queue_detail?.by_state?.exhausted === 1,
    { depth: seen.depth, parked: seen.parked, total: seen.queued_total, age: seen.oldest_due_age_ms, detail: seen.queue_detail });
  check("…and the exhausted partition is parked, not never-attempted", seen.parked === 1 && seen.never_attempted === 0 && seen.retrying === 0,
    { never: seen.never_attempted, parked: seen.parked, retrying: seen.retrying });
  check("a partition that has never completed while the job keeps succeeding reads as lagging, with a backlog warning",
    seen.state === "lagging" && /backlog is growing/.test(seen.warning || ""), { state: seen.state, warning: seen.warning });
  behaviour.lagdead = "ok";
  now += 25 * 60 * MIN;
  const run = await jobs.beginRun(env, "ingest", { now });
  await quiet(() => runScheduledIngest(env, null, { sources, now }));
  await jobs.finishRun(env, run, { outcome: "ok", attempted: 2, succeeded: 2, now: now + 1000 });
  const healed = await jobLag(env, "ingest", { now: now + 2000, queue });
  check("…and returns to idle once every partition has a complete cycle", healed.depth === 0 && healed.state === "idle", { state: healed.state, depth: healed.depth });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} ingest-retry checks passed`);
if (failed.length) process.exit(1);
