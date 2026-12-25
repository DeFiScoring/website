/* Checkpointed, idempotent, resumable backfill (#145).
 *
 * A synthetic source with 10 pages, served by a stubbed fetch through the
 * real fixture adapter, on the D1 shim (migrations through 0026). The
 * issue's seven fixtures:
 *   1. kill after page 4: the next invocation resumes at page 5, and the
 *      final rows equal a clean run's;
 *   2. the whole backfill run twice: a byte-equal export;
 *   3. pages delivered out of order, and one page twice: the same result;
 *   4. page 7 fails permanently: completed with one recorded gap, the
 *      other pages present;
 *   5. a restated value on replay: both revisions kept, with distinct
 *      ingestion times;
 *   6. two invocations race for one partition: one wins, no double advance;
 *   7. a block-hash mismatch at the checkpoint: the partition rewinds and
 *      rewrites idempotently.
 * Also checked: the number of invocations is ceil(N / pages-per-invocation),
 * no invocation exceeds its budget, forward ingestion keeps its share, and
 * pause / resume / cancel. Synthetic data only.
 */
import { D1, KV } from "./d1.mjs";
import { fixtureAdapter, FIXTURE_BASE } from "../worker/lib/ingest-adapters.js";
import { planBackfill, controlBackfill, runBackfillTick, backfillReport, backfillFindings, exportRows, dryRun, specProblems, BACKFILL_JOB, PARTITION_STATES } from "../worker/lib/backfill.js";
import { runScheduledIngest } from "../worker/handlers/ingest.js";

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
const T = 1_800_000_000_000, DAY = 86_400_000, LEASE = 5 * 60_000 + 1;
const hashOf = (n, alt = "") => "0x" + (alt + String(n)).padStart(64, "0");
let served = [];          // page keys the source answered, in order
let tweak = () => null;   // per-test override: (partition, page, count) → body | "throw" | null
const seen = {};
function pageBody(partition, n, restated = false) {
  return {
    observations: [
      { subject_id: `asset:${partition}:a`, quantity: "close_usd", value: restated && n === 2 ? "999.00" : `${100 + n}.00`, unit: "USD", observed_at: T - (11 - n) * DAY },
      { subject_id: `asset:${partition}:b`, quantity: "close_usd", value: `${200 + n}.00`, unit: "USD", observed_at: T - (11 - n) * DAY },
    ],
    next_page: n < 10 ? n + 1 : null,
    as_of: T - (11 - n) * DAY,
    block: { number: 1000 + n, hash: hashOf(1000 + n), parent_hash: hashOf(999 + n) },
  };
}
globalThis.fetch = async (input) => {
  const u = new URL(typeof input === "string" ? input : input.url);
  if (!u.href.startsWith(FIXTURE_BASE)) return new Response("offline fixture", { status: 503 });
  const p = u.searchParams.get("partition"), n = Number(u.searchParams.get("page"));
  const k = `${p}:${n}`;
  seen[k] = (seen[k] || 0) + 1;
  const t = tweak(p, n, seen[k]);
  if (t === "error") { served.push(`${k}!`); return new Response("upstream error", { status: 502 }); }
  served.push(k);
  return Response.json(t || pageBody(p, n));
};
let throwOn = null;
let hangOn = null; // a killed worker: the call never returns, nothing after it runs
const adapter = {
  id: "fx", costPerPage: 1,
  async fetchObservations(source, partition, cursor, ctx) {
    if (hangOn && hangOn(partition, Number(cursor))) { hangOn = null; return new Promise(() => {}); }
    if (throwOn && throwOn(partition, Number(cursor))) { throwOn = null; throw new Error("adapter threw mid-run"); }
    return fixtureAdapter.fetchObservations(source, partition, cursor, ctx);
  },
};
const ADAPTERS = { fx: adapter };
const envOf = (extra = {}) => ({ HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ENVIRONMENT: "production", INGEST_ENABLED: "1", ...extra });
const reset = () => { served = []; tweak = () => null; throwOn = null; hangOn = null; for (const k of Object.keys(seen)) delete seen[k]; };
const spec = (id, extra = {}) => ({ id, source_id: "hist-src", adapter: "fx", partitions: ["hist"], pages_per_invocation: 3, pages_hint: 10, gap_after: 2, rewind_pages: 2, ...extra });
async function runToEnd(env, id, { budget = 100, start = T, max = 40 } = {}) {
  let ticks = 0, now = start;
  const used = [];
  while (ticks < max) {
    const rep = await backfillReport(env, id);
    if (rep.status !== "running") break;
    const r = await runBackfillTick(env, { adapters: ADAPTERS, budget, now, owner: `o${ticks}` });
    used.push(r.subrequests);
    ticks++; now += 1;
  }
  return { ticks, used, report: await backfillReport(env, id) };
}

/* ---------- clean run: invocations, budget, completion ---------- */
let cleanExport;
{
  reset();
  const env = envOf();
  const plan = await planBackfill(env, spec("clean"), { now: T, adapters: ADAPTERS });
  check("dry run reports partitions and estimated calls", plan.dry_run.estimated_calls === 10 && plan.dry_run.invocations_per_partition === 4, plan.dry_run);
  check("a planned backfill does not run before start", (await runBackfillTick(env, { adapters: ADAPTERS, now: T })).outcome === "skipped" && served.length === 0);
  await controlBackfill(env, "clean", "start", { now: T });
  const { ticks, report } = await runToEnd(env, "clean");
  check("10 pages at 3 per invocation finish in ceil(10/3) = 4 invocations", ticks === 4 && report.status === "completed", { ticks, status: report.status });
  check("pages were requested 1..10 in order, never restarting from page 1",
    served.join() === Array.from({ length: 10 }, (_, i) => `hist:${i + 1}`).join(), served);
  check("the completion record has per-partition counts and no gaps", report.rows === 20 && report.partitions[0].pages_done === 10 && report.gaps.length === 0, report);
  cleanExport = await exportRows(env, "hist-src");

  /* 2. the whole backfill twice: byte-equal export */
  await planBackfill(env, spec("clean-again"), { now: T + DAY, adapters: ADAPTERS });
  await controlBackfill(env, "clean-again", "start");
  await runToEnd(env, "clean-again", { start: T + DAY });
  check("2: running the whole backfill twice gives a byte-equal export", await exportRows(env, "hist-src") === cleanExport);
}

/* ---------- budget per invocation ---------- */
{
  reset();
  const env = envOf();
  await planBackfill(env, spec("budget"), { now: T, adapters: ADAPTERS });
  await controlBackfill(env, "budget", "start");
  const { used, report } = await runToEnd(env, "budget", { budget: 2 });
  check("no invocation exceeds the configured subrequest budget (2)", used.every((u) => u <= 2) && report.status === "completed", used);
  check("a budget-limited run still ends with the same rows", await exportRows(env, "hist-src") === cleanExport);
}

/* ---------- 1. kill after page 4 ---------- */
{
  reset();
  const env = envOf();
  await planBackfill(env, spec("kill", { pages_per_invocation: 10 }), { now: T, adapters: ADAPTERS });
  await controlBackfill(env, "kill", "start");
  hangOn = (_p, page) => page === 5;
  // The killed invocation never returns: it is not awaited, and no code after the call runs.
  runBackfillTick(env, { adapters: ADAPTERS, now: T, owner: "a" });
  for (let i = 0; i < 200 && hangOn; i++) await new Promise((r) => setImmediate(r));
  const mid = await backfillReport(env, "kill");
  check("1: a kill at page 5 leaves the checkpoint at page 5", hangOn === null && mid.partitions[0].next_page === "5" && mid.partitions[0].pages_done === 4, mid.partitions[0]);
  const blocked = await runBackfillTick(env, { adapters: ADAPTERS, now: T + 1, owner: "b" });
  check("1: the killed invocation's lease is respected until it expires", blocked.pages === 0, blocked);
  await runBackfillTick(env, { adapters: ADAPTERS, now: T + LEASE, owner: "c" });
  check("1: the next invocation resumes at page 5, and rows equal a clean run",
    served.join() === "hist:1,hist:2,hist:3,hist:4,hist:5,hist:6,hist:7,hist:8,hist:9,hist:10" && await exportRows(env, "hist-src") === cleanExport, served);
}

/* ---------- 1b. an adapter that throws fails its partition, not the tick ---------- */
{
  reset();
  const env = envOf();
  await planBackfill(env, spec("throw", { pages_per_invocation: 10 }), { now: T, adapters: ADAPTERS });
  await controlBackfill(env, "throw", "start");
  throwOn = (_p, page) => page === 5;
  let threw = null, r = null;
  try { r = await quiet(() => runBackfillTick(env, { adapters: ADAPTERS, now: T, owner: "a" })); } catch (e) { threw = e; }
  const mid = await backfillReport(env, "throw");
  check("1b: an adapter throw does not escape the tick (forward ingestion's result survives)",
    !threw && r && r.plans.some((p) => p.error === "partition_threw"), threw ? String(threw) : r);
  check("1b: the checkpoint stays at page 5 and the plan is still running", mid.partitions[0].next_page === "5" && mid.status === "running", mid);
  const q = await env.HEALTH_DB.prepare("SELECT state, last_error_class FROM work_items WHERE job = 'backfill:throw'").first();
  check("1b: the partition's work item is retryable with the error class, not parked", q && q.state === "failed_retryable" && q.last_error_class === "partition_threw", q);
  for (let i = 1; i <= 3; i++) await runBackfillTick(env, { adapters: ADAPTERS, now: T + i * DAY, owner: "r" + i });
  check("1b: after backoff it resumes at page 5, and rows equal a clean run",
    served.join() === "hist:1,hist:2,hist:3,hist:4,hist:5,hist:6,hist:7,hist:8,hist:9,hist:10" && await exportRows(env, "hist-src") === cleanExport, served);
}

/* ---------- 1c. an unreadable or invalid cursor is parked, never guessed ---------- */
for (const [label, cursor, problem] of [
  ["corrupt JSON", "{not json", "cursor_unreadable"],
  ["non-numeric page", JSON.stringify({ page: "abc", state: "leased", gaps: [], pages_done: 4, attempts: 0, rewinds: 0, rows: 8 }), "cursor_page_invalid"],
  ["page 0", JSON.stringify({ page: "0", state: "leased", gaps: [], pages_done: 4, attempts: 0, rewinds: 0, rows: 8 }), "cursor_page_invalid"],
  ["deleted checkpoint", null, "cursor_missing"],
]) {
  reset();
  const env = envOf();
  await planBackfill(env, spec("bad", { partitions: ["hist", "other"] }), { now: T, adapters: ADAPTERS });
  await controlBackfill(env, "bad", "start");
  if (cursor == null) await env.HEALTH_DB.prepare("DELETE FROM job_checkpoints WHERE job = ? AND partition_key = ?").bind(BACKFILL_JOB, "bad:hist").run();
  else await env.HEALTH_DB.prepare("UPDATE job_checkpoints SET cursor = ? WHERE job = ? AND partition_key = ?").bind(cursor, BACKFILL_JOB, "bad:hist").run();
  let threw = null, r = null;
  try { r = await runBackfillTick(env, { adapters: ADAPTERS, now: T, owner: "a" }); } catch (e) { threw = e; }
  const rep = await backfillReport(env, "bad");
  const hist = rep.partitions.find((p) => p.partition === "hist");
  check(`1c ${label}: no throw, no request for that partition, reported invalid_cursor:${problem}`,
    !threw && !served.some((x) => x.startsWith("hist:")) && r.plans.some((p) => p.partition === "hist" && p.error === `invalid_cursor:${problem}`), threw ? String(threw) : { r, served });
  const q = await env.HEALTH_DB.prepare("SELECT state, last_error_class FROM work_items WHERE job = 'backfill:bad' AND subject_id = 'hist'").first();
  check(`1c ${label}: the partition is parked for an operator and shown as invalid_cursor`,
    q.state === "failed_parked" && hist.state === "invalid_cursor" && hist.problem === problem, { q, hist });
  for (let i = 1; i <= 5; i++) await runBackfillTick(env, { adapters: ADAPTERS, now: T + i * DAY, owner: "r" + i });
  const after = await backfillReport(env, "bad");
  check(`1c ${label}: the other partition completes, the plan is not marked completed`,
    after.partitions.find((p) => p.partition === "other").state === "done" && after.status === "running" && !served.some((x) => x.startsWith("hist:")), after);
}

/* ---------- 3. out of order, and one page twice ---------- */
{
  reset();
  const env = envOf();
  tweak = (p, n, count) => {
    if (n === 3) return { ...pageBody(p, 4), next_page: 4, block: pageBody(p, 3).block };
    if (n === 4) return { ...pageBody(p, 3), next_page: 5, block: pageBody(p, 4).block };
    if (n === 5 && count === 1) return { ...pageBody(p, 5), next_page: 5 };
    return null;
  };
  await planBackfill(env, spec("ooo"), { now: T, adapters: ADAPTERS });
  await controlBackfill(env, "ooo", "start");
  const { report } = await runToEnd(env, "ooo");
  check("3: out-of-order pages and a page delivered twice give the same rows", report.status === "completed" && await exportRows(env, "hist-src") === cleanExport && seen["hist:5"] === 2, { status: report.status, seen5: seen["hist:5"] });
}

/* ---------- 4. permanent error at page 7 ---------- */
{
  reset();
  const env = envOf();
  tweak = (_p, n) => (n === 7 ? "error" : null);
  await planBackfill(env, spec("gap"), { now: T, adapters: ADAPTERS });
  await controlBackfill(env, "gap", "start");
  const { report } = await runToEnd(env, "gap");
  const rows = JSON.parse(await exportRows(env, "hist-src"));
  check("4: completes with exactly one recorded gap at page 7, with its reason",
    report.status === "completed_with_gaps" && report.gaps.length === 1 && report.gaps[0].page === "7" && report.gaps[0].reason === "http_502", report.gaps);
  check("4: the other nine pages are present, and nothing is written for page 7",
    rows.length === 18 && !rows.some((r) => r.observed_at === T - 4 * DAY), rows.length);
  check("4: the failing page was tried gap_after (2) times before being recorded", served.filter((s) => s === "hist:7!").length === 2, served);
  const f = await backfillFindings(env, "gap");
  check("4: findings list the gap as kind missing, and nothing as restated",
    f.available && f.findings.length === 1 && f.findings[0].kind === "missing" && f.findings[0].page === "7" && f.findings[0].reason === "http_502", f);
}

/* ---------- 5. restatement on replay ---------- */
{
  reset();
  const env = envOf();
  await planBackfill(env, spec("r1"), { now: T, adapters: ADAPTERS });
  await controlBackfill(env, "r1", "start");
  await runToEnd(env, "r1");
  tweak = (p, n) => (n === 2 ? pageBody(p, 2, true) : null);
  await planBackfill(env, spec("r2"), { now: T + DAY, adapters: ADAPTERS });
  await controlBackfill(env, "r2", "start");
  await runToEnd(env, "r2", { start: T + DAY });
  const revs = (await env.HEALTH_DB.prepare(
    "SELECT value, ingested_at FROM ingest_staging WHERE subject_id = 'asset:hist:a' AND observed_at = ? ORDER BY ingested_at",
  ).bind(T - 9 * DAY).all()).results;
  check("5: a restated value keeps both revisions, with distinct ingestion times",
    revs.length === 2 && revs[0].value === "102.00" && revs[1].value === "999.00" && revs[0].ingested_at < revs[1].ingested_at, revs);
  const total = (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM ingest_staging").first()).n;
  check("5: unchanged values are not duplicated by the replay", total === 21, total);
  const f = await backfillFindings(env, "r2");
  const r = f.findings.filter((x) => x.kind === "restated");
  check("5: findings list the restated value as kind restated, with both revisions in ingestion order, and no missing finding",
    f.available && f.findings.length === 1 && r.length === 1 && r[0].subject_id === "asset:hist:a" && r[0].observed_at === T - 9 * DAY
    && r[0].revisions.map((x) => x.value).join() === "102.00,999.00", f);
}

/* ---------- 6. race for one partition ---------- */
{
  reset();
  const env = envOf();
  await planBackfill(env, spec("race"), { now: T, adapters: ADAPTERS });
  await controlBackfill(env, "race", "start");
  const [a, b] = await Promise.all([
    runBackfillTick(env, { adapters: ADAPTERS, now: T, owner: "racer-a" }),
    runBackfillTick(env, { adapters: ADAPTERS, now: T, owner: "racer-b" }),
  ]);
  const cp = await env.HEALTH_DB.prepare("SELECT version FROM job_checkpoints WHERE job = 'backfill' AND partition_key = 'race:hist'").first();
  check("6: two racing invocations: only one leases the partition", (a.pages > 0) !== (b.pages > 0) && a.pages + b.pages === 3, { a: a.pages, b: b.pages });
  check("6: no double advance (checkpoint version = 1 + pages, and pages fetched once)", cp.version === 4 && new Set(served).size === served.length, { version: cp.version, served });
}

/* ---------- 7. block-hash mismatch ---------- */
{
  reset();
  const env = envOf();
  tweak = (p, n, count) => (n === 6 && count === 1 ? { ...pageBody(p, 6), block: { number: 1006, hash: hashOf(1006, "f"), parent_hash: hashOf(1005, "f") } } : null);
  await planBackfill(env, spec("reorg"), { now: T, adapters: ADAPTERS });
  await controlBackfill(env, "reorg", "start");
  const { report } = await runToEnd(env, "reorg");
  check("7: a parent-hash mismatch rewinds the partition by rewind_pages (2)",
    report.partitions[0].rewinds === 1 && served.indexOf("hist:4", served.indexOf("hist:6")) > 0, { served, rewinds: report.partitions[0].rewinds });
  check("7: the rewritten pages are idempotent and the backfill completes", report.status === "completed" && await exportRows(env, "hist-src") === cleanExport, report.status);
}

/* ---------- controls ---------- */
{
  reset();
  const env = envOf();
  await planBackfill(env, spec("ctl"), { now: T, adapters: ADAPTERS });
  check("an invalid transition is refused", (await controlBackfill(env, "ctl", "resume")).error === "invalid_transition");
  await controlBackfill(env, "ctl", "start");
  await runBackfillTick(env, { adapters: ADAPTERS, now: T, owner: "x" });
  await controlBackfill(env, "ctl", "pause");
  const n = served.length;
  const paused = await runBackfillTick(env, { adapters: ADAPTERS, now: T + 1, owner: "y" });
  check("pause takes effect at the next invocation", paused.outcome === "skipped" && served.length === n && n === 3, { paused, n });
  await controlBackfill(env, "ctl", "resume");
  await runBackfillTick(env, { adapters: ADAPTERS, now: T + 2, owner: "z" });
  check("resume continues from the checkpoint", served[3] === "hist:4", served);
  await controlBackfill(env, "ctl", "cancel");
  check("cancel stops further work", (await runBackfillTick(env, { adapters: ADAPTERS, now: T + 3, owner: "w" })).outcome === "skipped" && (await backfillReport(env, "ctl")).status === "cancelled");
  check("planning the same id twice changes nothing", (await planBackfill(env, spec("ctl"), { now: T, adapters: ADAPTERS })).state === "exists");
}

/* ---------- forward ingestion keeps its share ---------- */
{
  reset();
  const env = envOf({ INGEST_SUBREQUEST_BUDGET: "3" });
  await planBackfill(env, spec("shared"), { now: T, adapters: ADAPTERS });
  await controlBackfill(env, "shared", "start");
  const fwdPages = { "fwd:1": { observations: [{ subject_id: "asset:fwd", quantity: "close_usd", value: "1", observed_at: T }], next_page: 2 }, "fwd:2": { observations: [], next_page: null } };
  tweak = (p, n) => fwdPages[`${p}:${n}`] || null;
  const r = await runScheduledIngest(env, null, { adapters: ADAPTERS, sources: [{ source_id: "fwd-src", adapter: "fx", partitions: ["fwd"] }, { source_id: "hist-src", adapter: "fx", partitions: [] }], now: T });
  check("with a backfill running, forward ingestion completes its partition first", served.slice(0, 2).join() === "fwd:1,fwd:2" && r.partitions[0].state === "fresh", { served, r });
  check("the backfill gets only what forward left (3 − 2 = 1 subrequest)", r.backfill?.subrequests === 1 && r.subrequests === 3, r.backfill);
}

check("dryRun is pure and needs no database", dryRun(spec("x")).estimated_calls === 10);

/* ---------- malformed specs are refused before anything is written ---------- */
{
  const env = envOf();
  const bad = {
    negative_pages: [spec("v1", { pages_hint: -5 }), "invalid_pages_hint"],
    nan_pages: [spec("v2", { pages_hint: "abc" }), "invalid_pages_hint"],
    duplicate_partitions: [spec("v3", { partitions: ["hist", "hist"] }), "duplicate_partition"],
    unknown_adapter: [spec("v4", { adapter: "nope" }), "unknown_adapter"],
    fractional_window: [spec("v5", { pages_per_invocation: 2.5 }), "invalid_pages_per_invocation"],
    empty_partition: [spec("v6", { partitions: [" "] }), "empty_partition"],
    negative_rewind: [spec("v7", { rewind_pages: -1 }), "invalid_rewind_pages"],
  };
  const wrong = [];
  for (const [label, [sp, reason]] of Object.entries(bad)) {
    const probs = specProblems(sp, { adapters: ADAPTERS });
    let threw = null;
    try { await planBackfill(env, sp, { now: T, adapters: ADAPTERS }); } catch (e) { threw = e.message; }
    if (!probs.includes(reason) || !threw || !threw.includes(reason)) wrong.push({ label, probs, threw });
  }
  const written = (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM job_checkpoints WHERE job = 'backfill'").first()).n;
  check("malformed specs (negative/non-integer pages, duplicate or empty partitions, unknown adapter, negative rewind) are refused with their reason",
    wrong.length === 0, wrong);
  check("…and a refused spec writes no plan, partition or work item", written === 0
    && (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM work_items WHERE job LIKE 'backfill:%'").first()).n === 0, written);
  check("the default spec in this suite has no problems", specProblems(spec("ok"), { adapters: ADAPTERS }).length === 0);
}

/* ---------- 8. the contract sink: backfill through applyBatch (#197) ---------- */
{
  const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
  const BASE = { licence_id: "synthetic-v1", raw_ref: null, status: "observed", source_id: "hist-src", locator: "fixture:backfill" };
  // One chain row per page (block 1000 + n), plus one market row.
  const chainRow = (n, alt = "", value = String(100 + n)) => ({ envelope: { ...BASE, evidence_type: "chain_state", sub_kind: "account_balance", subject_id: "synthetic-a",
    dataset: "native_balance", chain_id: 1, block_number: 1000 + n, block_hash: hashOf(1000 + n, alt), finality: "latest", observed_at: iso(T - (11 - n) * DAY), unit: "wei", value } });
  const marketRow = (n, value = `${200 + n}.00`) => ({ envelope: { ...BASE, evidence_type: "market_feed", sub_kind: "spot_price", subject_id: "synthetic-b",
    dataset: "price_usd", observed_at: iso(T - (11 - n) * DAY), unit: "USD", value } });
  let calls, body;
  const page = (n, observations, alt = "", parentAlt = alt) => ({ status: "ok", observations, nextCursor: n < 10 ? String(n + 1) : null, asOf: T - (11 - n) * DAY, subrequests: 1,
    block: { number: 1000 + n, hash: hashOf(1000 + n, alt), parent_hash: hashOf(999 + n, parentAlt) } });
  const clean = (n) => page(n, [chainRow(n), marketRow(n)]);
  const env1 = { env: { id: "env", costPerPage: 1, async fetchObservations(_s, _p, cursor) { const n = Number(cursor); calls[n] = (calls[n] || 0) + 1; return body(n, calls[n]); } } };
  const start = async (env, id, extra = {}) => { calls = {}; await planBackfill(env, spec(id, { adapter: "env", sink: "contract", ...extra }), { now: T, adapters: env1 }); await controlBackfill(env, id, "start"); };
  const run = async (env, id, { from = T, sinks, max = 30 } = {}) => {
    for (let i = 0; i < max && (await backfillReport(env, id)).status === "running"; i++) await quiet(() => runBackfillTick(env, { adapters: env1, budget: 100, now: from + i * LEASE, owner: `c${i}`, ...(sinks ? { sinks } : {}) }));
    return backfillReport(env, id);
  };
  const dump = (env) => exportRows(env, "hist-src", { sink: "contract" });
  const staged = async (env) => (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM ingest_staging").first()).n;

  body = clean;
  const envC = envOf();
  await start(envC, "c1");
  const c1 = await run(envC, "c1"), want = await dump(envC);
  check("8: a contract backfill stores every page in observations and nothing in staging", c1.status === "completed" && c1.rows === 20 && JSON.parse(want).length === 20 && await staged(envC) === 0, c1);
  await start(envC, "c2");
  const c2 = await run(envC, "c2", { from: T + DAY });
  check("8: the whole backfill run again leaves the export byte-equal", c2.status === "completed" && c2.rows === 0 && await dump(envC) === want, c2);

  const { contract } = (await import("../worker/handlers/ingest.js")).SINKS;
  let lose = true;
  const lossy = { contract: { ...contract, async write(e, a) { const w = await contract.write(e, a); if (a.page.cursor === "4" && lose) { lose = false; throw new Error("acknowledgement lost"); } return w; } } };
  const envL = envOf();
  await start(envL, "lost");
  const l = await run(envL, "lost", { sinks: lossy });
  check("8: a page stored before its acknowledgement was lost is read again and not stored twice", !lose && calls[4] === 2 && l.status === "completed" && await dump(envL) === want, { calls, l });

  body = (n) => (n === 2 ? page(n, [chainRow(n), marketRow(n, "999.00")]) : clean(n));
  await start(envC, "c3");
  await run(envC, "c3", { from: T + 2 * DAY });
  const f3 = await backfillFindings(envC, "c3");
  check("8: a restated value is a second revision, and findings list both in ingestion order",
    f3.findings.length === 1 && f3.findings[0].kind === "restated" && f3.findings[0].revisions.map((r) => r.value).join() === "202.00,999.00"
      && f3.findings[0].revisions[0].ingested_at < f3.findings[0].revisions[1].ingested_at, f3);

  body = (n) => (n === 3 ? page(n, [chainRow(n), { malformed: { reason: "malformed_record", detail: "row 2" } }]) : clean(n));
  const envD = envOf();
  await start(envD, "bad");
  const d = await run(envD, "bad"), fd = await backfillFindings(envD, "bad");
  check("8: a malformed record is a dead letter; the backfill never reads as cleanly completed",
    d.status === "completed_with_gaps" && d.rows === 19 && d.partitions[0].dead_letters === 1 && fd.findings.length === 1 && fd.findings[0].kind === "dead_letter" && fd.findings[0].records === 1, { d, fd });

  // Blocks 1003 and 1004 are replaced after page 4 was stored: page 5 no longer fits.
  let forked = false;
  body = (n, count) => {
    if (n === 5 && !forked) { forked = true; return page(n, [chainRow(n), marketRow(n)], "", "f"); }
    if (forked && (n === 3 || n === 4)) return page(n, [chainRow(n, "f", String(500 + n)), marketRow(n)], "f", n === 3 ? "" : "f");
    if (n === 5) return page(n, [chainRow(n), marketRow(n)], "", "f");
    return clean(n);
  };
  const envR = envOf();
  await start(envR, "reorg");
  const rr = await run(envR, "reorg"), once = await dump(envR);
  const chain = JSON.parse(once).filter((r) => r.unit === "wei");
  const at = (n) => chain.filter((r) => JSON.parse(r.envelope_json).block_number === 1000 + n).map((r) => `${r.value_text}:${r.state}`).sort().join();
  check("8: a reorganisation keeps the replaced rows, marked orphaned, and applies each replacement once",
    rr.status === "completed" && rr.partitions[0].rewinds === 1 && chain.length === 12 && at(3) === "103:orphaned,503:current" && at(4) === "104:orphaned,504:current" && at(2) === "102:current" && at(5) === "105:current",
    { rr, at: [2, 3, 4, 5].map(at) });
  const fr = await backfillFindings(envR, "reorg");
  check("8: findings list the orphaned rows with their reason", fr.findings.length === 2 && fr.findings.every((x) => x.kind === "orphaned" && /^reorg:/.test(x.reason)), fr);
  await start(envR, "reorg2");
  await run(envR, "reorg2", { from: T + DAY });
  check("8: replaying the re-read chain changes nothing", await dump(envR) === once);

  // The chain leaves the original branch at 1003 and then returns to it.
  let phase = 0;
  body = (n) => {
    if (n === 5 && phase === 0) { phase = 1; return page(n, [chainRow(n, "f")], "f"); }
    if (n === 5 && phase === 1) { phase = 2; return clean(n); }
    if (phase === 1 && (n === 3 || n === 4)) return page(n, [chainRow(n, "f", String(500 + n)), marketRow(n)], "f", n === 3 ? "" : "f");
    return clean(n);
  };
  const states = async (env, n) => JSON.parse(await dump(env)).filter((r) => r.unit === "wei" && JSON.parse(r.envelope_json).block_number === 1000 + n).map((r) => `${r.value_text}:${r.state}`).sort().join();
  const envB = envOf();
  await start(envB, "flip");
  const fl = await run(envB, "flip");
  check("8: a chain that returns to its first branch has those rows current again, and the fork's orphaned",
    fl.status === "completed" && fl.partitions[0].rewinds === 2 && await states(envB, 3) === "103:current,103:orphaned,503:orphaned" && await states(envB, 4) === "104:current,104:orphaned,504:orphaned", { fl, at: [await states(envB, 3), await states(envB, 4)] });

  // The replacement of block 1004 carries no chain observation at all.
  let gone = false;
  body = (n) => {
    if (n === 5 && !gone) { gone = true; return page(n, [chainRow(n)], "", "f"); }
    if (gone && n === 4) return page(n, [], "f", "");
    if (n === 5) return page(n, [chainRow(n)], "", "f");
    return clean(n);
  };
  const envE = envOf();
  await start(envE, "empty");
  const em = await run(envE, "empty");
  check("8: a replaced block with no observations still retires the old row", em.status === "completed" && await states(envE, 4) === "104:orphaned" && await states(envE, 3) === "103:current", { em, at: await states(envE, 4) });

  check("8: an unknown sink is refused when planning", ["nope", "constructor", ""].every((sink) => specProblems(spec("x", { sink }), { adapters: ADAPTERS }).includes("unknown_sink")));
  body = clean;
  const envU = envOf();
  await start(envU, "gone");
  const u = await runBackfillTick(envU, { adapters: env1, budget: 100, now: T, sinks: { staging: contract } });
  check("8: a plan whose sink no longer exists makes no call and writes nowhere", u.plans[0].error === "unknown_sink" && Object.keys(calls).length === 0 && await staged(envU) === 0 && await dump(envU) === "[]", u);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} backfill checks passed`);
process.exit(failed.length ? 1 : 0);
