/* Cron invocation is not completion (#142, #148, #573; data and migration
 * track items 48-49).
 *
 * Through the real worker.scheduled() dispatcher on the node:sqlite D1 shim
 * (every migration), with a fixed clock:
 *   - a healthy daily tick sets the job's last success;
 *   - a later tick where ONE sub-task of the retention prune fails (its
 *     intel_events step) still runs the other sub-tasks, records the
 *     invocation and the finish, and does NOT move last_success_at — in
 *     jobSummary() and in the job-lag view;
 *   - the job beside it on the same tick (sanctions refresh) gets its own row
 *     regardless;
 *   - a job that is invoked and never finishes, one that finishes `partial`,
 *     and one that is `skipped` are invocations, never completions;
 *   - a later healthy tick moves last_success_at to that tick's finish.
 * Synthetic data only; outbound fetch is refused.
 */
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { jobSummary } from "../worker/lib/jobs.js";
import { jobLag } from "../worker/lib/job-lag.js";
import { runScheduledJob } from "../worker/lib/scheduled-run.js";
import { runRetentionPrune } from "../worker/lib/retention-prune.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

globalThis.fetch = async () => new Response("offline fixture", { status: 503 });
const realNow = Date.now;
let clock = Date.parse("2026-12-16T03:17:00Z");
Date.now = () => clock;
const HOUR = 3600e3, DAY = 24 * HOUR;

const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV({ now: () => clock }), RELEASE_SHA: "test-sha" };
const db = env.HEALTH_DB;

async function fire(cron, { advanceMs = 1000 } = {}) {
  const quiet = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  const pending = [];
  try {
    const scheduledTime = clock;
    // Each job "runs" for advanceMs: started at scheduledTime, finished after.
    await worker.scheduled({ cron, scheduledTime }, env, { waitUntil(p) { pending.push(p); } });
    clock += advanceMs;
    await Promise.all(pending);
  } finally { Object.assign(console, quiet); }
}
const rowsOf = async (job) => (await db.prepare("SELECT id, started_at, finished_at, outcome, error_class FROM job_runs WHERE job = ? ORDER BY id").bind(job).all()).results;
const oldHealth = async (wallet, at) => db.prepare("INSERT INTO health_scores (wallet, score, computed_at) VALUES (?, 500, ?)").bind(wallet, at).run();
const countHealth = async () => Number(await db.prepare("SELECT COUNT(*) AS n FROM health_scores").first("n"));

try {
  /* ---------- 1. healthy daily tick: invocation and completion ---------- */
  await oldHealth("0x" + "1".repeat(40), clock - 400 * DAY);
  const t1 = clock;
  await fire("17 3 * * *");
  const s1 = await jobSummary(env, "retention-prune", clock);
  check("healthy tick: retention-prune is invoked and completes; last_success_at is that run's finish",
    s1.last_invocation_at === t1 && s1.last_status === "ok" && s1.last_success_at === t1 + 1000 && s1.last_finished_at === t1 + 1000, s1);
  check("…and its work was done (the 400-day-old health_scores row is pruned)", (await countHealth()) === 0);
  const sanc1 = await jobSummary(env, "sanctions-refresh", clock);
  check("sanctions refresh with no feed configured is an invocation recorded `skipped`, not a completion",
    sanc1.last_invocation_at === t1 && sanc1.last_status === "skipped" && sanc1.last_success_at === null, sanc1);

  /* ---------- 2. one sub-task fails on the next tick ---------- */
  clock += DAY;
  await oldHealth("0x" + "2".repeat(40), clock - 400 * DAY);
  await db.exec("DROP TABLE intel_events");                   // the prune's first sub-task now fails
  const t2 = clock;
  await fire("17 3 * * *");
  const s2 = await jobSummary(env, "retention-prune", clock);
  const r2 = (await rowsOf("retention-prune")).at(-1);
  check("one sub-task failing: the invocation and its finish are recorded, as failed",
    s2.last_invocation_at === t2 && s2.last_finished_at === t2 + 1000 && s2.last_status === "failed" && r2.outcome === "failed", { s2, r2 });
  check("…the other sub-tasks still ran (the new old health_scores row is pruned)", (await countHealth()) === 0);
  check("…and last_success_at does NOT move: it is still the previous day's finish", s2.last_success_at === t1 + 1000, s2);
  const lag2 = await jobLag(env, "retention-prune", { now: clock });
  check("the job-lag view also dates the last success from the earlier healthy tick, not from this invocation",
    lag2.last_success_at === t1 + 1000 && lag2.last_invocation_at === t2, { last_success_at: lag2.last_success_at, last_invocation_at: lag2.last_invocation_at, state: lag2.state });
  const sancRows = await rowsOf("sanctions-refresh");
  check("the job beside it on the same tick still gets its own row (one per tick)",
    sancRows.length === 2 && sancRows[1].started_at === t2, sancRows);

  /* ---------- 3. invoked, never finished ---------- */
  const t3 = clock;
  let release;
  const hung = runScheduledJob(env, "rescore", () => new Promise((r) => { release = r; }), { scheduledTime: t3 });
  await new Promise((r) => setImmediate(r));
  clock += 20 * 60e3;                                         // past the 15-minute run lease
  const s3 = await jobSummary(env, "rescore", clock);
  check("a job invoked and never finished: invocation recorded, status `unfinished`, no success and no finish",
    s3.last_invocation_at === t3 && s3.last_status === "unfinished" && s3.last_success_at === null && s3.last_finished_at === null && s3.unfinished === 1, s3);
  const quiet = console.log; console.log = () => {};
  release({ outcome: "partial", attempted: 3, succeeded: 2, failed: 1 });
  await hung;
  console.log = quiet;
  const s3b = await jobSummary(env, "rescore", clock);
  check("when it does finish `partial` (one item of three failed), it is finished but still not a success",
    s3b.last_status === "partial" && s3b.last_finished_at === clock && s3b.last_success_at === null, s3b);

  /* ---------- 4. the next healthy tick completes ---------- */
  clock += DAY;
  await db.exec("CREATE TABLE intel_events (id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL)");
  const t4 = clock;
  await fire("17 3 * * *");
  const s4 = await jobSummary(env, "retention-prune", clock);
  check("a later tick where every sub-task succeeds moves last_success_at to its own finish",
    s4.last_status === "ok" && s4.last_success_at === t4 + 1000, s4);
  const runs = await rowsOf("retention-prune");
  check("retention-prune history: exactly one row per tick, outcomes ok → failed → ok",
    JSON.stringify(runs.map((r) => r.outcome)) === JSON.stringify(["ok", "failed", "ok"]), runs);

  /* ---------- 5. ingestion throws; alert scanning and re-scoring do not notice (#162) ---------- */
  // All three crons in one invocation window, once with ingestion off and once
  // with it on and throwing. The other jobs must do the same work both times.
  const worldAt = async (extra) => {
    const e = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV({ now: () => clock }), RELEASE_SHA: "test-sha", ENVIRONMENT: "production", ...extra };
    const pending = [], q = { log: console.log, warn: console.warn, error: console.error };
    console.log = console.warn = console.error = () => {};
    let escaped = null;
    try {
      const env2 = Object.defineProperty(e, "INGEST_SOURCES", { get() { throw new Error("forced ingestion failure"); }, enumerable: false });
      for (const cron of ["*/30 * * * *", "*/5 * * * *", "*/15 * * * *"]) await worker.scheduled({ cron, scheduledTime: clock }, env2, { waitUntil(p) { pending.push(p); } });
      await Promise.all(pending);
    } catch (err) { escaped = err; } finally { Object.assign(console, q); }
    const rows = (await e.HEALTH_DB.prepare("SELECT job, outcome, items_attempted a, items_succeeded s, items_failed f, error_class, detail FROM job_runs ORDER BY job").all()).results;
    return { escaped, ingest: rows.filter((r) => r.job === "ingest"), others: rows.filter((r) => r.job !== "ingest") };
  };
  const calm = await worldAt({}), broken = await worldAt({ INGEST_ENABLED: "1" });
  check("forced ingestion failure (#162): recorded as one failed run with its cause, and nothing escapes the dispatcher",
    calm.ingest[0].outcome === "skipped" && broken.ingest.length === 1 && broken.ingest[0].outcome === "failed" && /forced ingestion failure/.test(broken.ingest[0].detail) && !broken.escaped, broken.ingest);
  check("…alert scanning and re-scoring still run, with the same outcome and counts as without it",
    broken.others.map((r) => r.job).join() === "alert-scan,build-snapshot,control-events,rescore" && broken.others.every((r) => r.outcome !== "failed") && JSON.stringify(broken.others) === JSON.stringify(calm.others), { calm: calm.others, broken: broken.others });

  /* ---------- 6. the rank snapshot builder shares the ingestion trigger (#165) ---------- */
  const built = (w) => w.others.filter((r) => r.job === "build-snapshot");
  check("build-snapshot (#165): runs on the ingestion tick, is recorded once, and is skipped while its switch is off",
    built(calm).length === 1 && built(calm)[0].outcome === "skipped", built(calm));
  const on = await worldAt({ RANK_SNAPSHOT_JOB_ENABLED: "1" });
  check("build-snapshot (#165): switched on with nothing declared, it still builds nothing and disturbs no other job",
    built(on).length === 1 && built(on)[0].outcome === "skipped" && !on.escaped && JSON.stringify(on.others.filter((r) => r.job !== "build-snapshot")) === JSON.stringify(calm.others.filter((r) => r.job !== "build-snapshot")), on.others);

  /* ---------- 7. the registry jobs share the daily trigger (#154, #153) ---------- */
  // Anything a job would write, or ask a provider for, has to show up here.
  const daily = async (extra, drop = []) => {
    const e = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV({ now: () => clock }), RELEASE_SHA: "test-sha", ENVIRONMENT: "production", ...extra };
    for (const t of drop) await e.HEALTH_DB.exec(`DROP TABLE ${t}`);
    const pending = [], q = { log: console.log, warn: console.warn, error: console.error }, realFetch = globalThis.fetch;
    let escaped = null, calls = 0;
    console.log = console.warn = console.error = () => {};
    globalThis.fetch = async () => { calls++; throw new Error("no network in this test"); };
    try {
      await worker.scheduled({ cron: "17 3 * * *", scheduledTime: clock }, e, { waitUntil(p) { pending.push(p); } });
      await Promise.all(pending);
    } catch (err) { escaped = err; } finally { Object.assign(console, q); globalThis.fetch = realFetch; }
    const all = async (sql) => (await e.HEALTH_DB.prepare(sql).all()).results;
    return { escaped, calls, rows: await all("SELECT job, outcome, items_attempted a, items_succeeded s, items_failed f, error_class, detail FROM job_runs ORDER BY job"),
      written: drop.length ? null : (await all("SELECT (SELECT COUNT(*) FROM crosswalk_runs) + (SELECT COUNT(*) FROM inclusion_decisions) AS n"))[0].n };
  };
  const REGISTRY_JOBS = ["reconcile-registry", "evaluate-inclusion"];
  const of = (w, job) => w.rows.filter((r) => r.job === job), rest = (w) => JSON.stringify(w.rows.filter((r) => !REGISTRY_JOBS.includes(r.job)));
  const off = await daily({});
  check("registry jobs (#154, #153): each is recorded once on the daily tick, as skipped, while its switch is off",
    REGISTRY_JOBS.every((j) => of(off, j).length === 1 && of(off, j)[0].outcome === "skipped") && !off.escaped, off.rows);
  const live = await daily({ RECONCILE_ENABLED: "1", INCLUSION_JOB_ENABLED: "1" });
  check("…switched on without a licensed source, each says so, asks no provider, writes nothing and disturbs no other job",
    of(live, "reconcile-registry")[0]?.outcome === "skipped" && /no_sources/.test(of(live, "reconcile-registry")[0].detail) &&
    of(live, "evaluate-inclusion")[0]?.outcome === "skipped" && /no_source_register/.test(of(live, "evaluate-inclusion")[0].detail) &&
    live.calls === 0 && live.written === 0 && !live.escaped && rest(live) === rest(off), live);

  /* ---------- the prune deletes in blocks, up to a cap per run (#1732) ---------- */
  {
    const e = { HEALTH_DB: new D1("./migrations") }, sql = e.HEALTH_DB.db;
    const fill = (n, at, tag) => sql.prepare("WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?) INSERT INTO intel_events (id, hashed_wallet, event_type, created_at) SELECT ? || n, 'h', 'score_render', ? FROM i").run(n, tag, at);
    const left = (tag) => sql.prepare("SELECT COUNT(*) AS n FROM intel_events WHERE id LIKE ? || '%'").get(tag).n;
    fill(12000, clock - 181 * DAY, "old"); fill(300, clock - 179 * DAY, "new");
    const sizes = [], prepare = e.HEALTH_DB.prepare.bind(e.HEALTH_DB);
    e.HEALTH_DB.prepare = (text) => { const st = prepare(text); if (!/^DELETE FROM intel_events/.test(text)) return st;
      return { bind: (...b) => ({ run: async () => { const r = await st.bind(...b).run(); sizes.push(r.meta.changes); return r; } }) }; };
    const runs = [];
    for (let i = 0; i < 3; i++) { const s = await runRetentionPrune(e, { block: 2000, cap: 5000 }); runs.push([s.ok, s.deleted.intel_events, s.remaining.join(), left("old")]); }
    check("12,000 expired rows with a cap of 5,000 are gone after three runs, and each run says whether work is left",
      JSON.stringify(runs) === JSON.stringify([[true, 5000, "intel_events", 7000], [true, 5000, "intel_events", 2000], [true, 2000, "", 0]]), runs);
    check("no statement deletes more than one block, and no newer row is touched", Math.max(...sizes) === 2000 && left("new") === 300, { sizes, left: left("new") });

    fill(5000, clock - 181 * DAY, "again");
    let calls = 0;
    e.HEALTH_DB.prepare = (text) => { if (/^DELETE FROM intel_events/.test(text) && ++calls === 2) throw new Error("synthetic storage fault"); return prepare(text); };
    const half = await runRetentionPrune(e, { block: 2000, cap: 5000 });
    check("a fault in the second block fails the run and still counts the first", half.ok === false && half.intel_events_error === "retention_query_failed" && half.deleted.intel_events === 2000 && half.deleted.sessions === 0 && left("again") === 3000, half);
  }

  /* ---------- review usage figures are kept for 180 days (#802) ---------- */
  {
    const e = { HEALTH_DB: new D1("./migrations") }, sql = e.HEALTH_DB.db;
    const left = () => ["review_events", "review_decisions"].map((t) => sql.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n).join();
    for (const [n, days] of [["1", 181], ["2", 181], ["3", 179]]) {
      const at = new Date(clock - days * DAY).toISOString();
      sql.prepare("INSERT INTO review_events (tenant, event_id, type, workspace, review, decision, at, recorded_at) VALUES ('mb_0001', ?, 'disposition', 'bk_0001', 'rv_0001', 'dc_0001', ?, ?)").run(`e${n}`, at, at);
      sql.prepare("INSERT INTO review_decisions (tenant, decision, workspace, review, at, week, valid, withdrawn, retrievable, rebuilt_at) VALUES ('mb_0001', ?, 'bk_0001', 'rv_0001', ?, '2026-W01', 0, 0, 0, ?)").run(`dc_000${n}`, at, at);
    }
    const first = await runRetentionPrune(e, { block: 1, cap: 1 }), second = await runRetentionPrune(e);
    check("the daily job removes them after 180 days with recording off, and says when work is left", first.ok && first.deleted.review_events === 1 && first.remaining.includes("review_events") &&
      second.ok && second.deleted.review_events === 1 && !second.remaining.length && left() === "1,1", [first, second, left()]);
    sql.exec("DROP TABLE review_decisions");
    const half = await runRetentionPrune(e);
    check("a database without the two tables is no failure and names no count", half.ok === true && !("review_events" in half.deleted), half);
    const prepare = e.HEALTH_DB.prepare.bind(e.HEALTH_DB);
    e.HEALTH_DB.prepare = (text) => { if (/review_events/.test(text)) throw new Error("synthetic storage fault"); return prepare(text); };
    const down = await runRetentionPrune(e);
    check("a fault there fails the run by name, and the later tables are still pruned", down.ok === false && down.review_events_error === "retention_query_failed" && down.deleted.sessions === 0, down);
  }
} finally {
  Date.now = realNow;
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} cron-completion checks passed`);
process.exitCode = failed.length ? 1 : 0;
