/* Scheduled jobs write their state (#142, #148).
 *
 * Through the real worker.scheduled() dispatcher on the node:sqlite D1 shim
 * (migrations through 0016):
 *   - every cron invocation writes exactly one job_runs row per job and one
 *     structured `job_run` log line, including when the job fails or throws;
 *   - the alert scan stores its rule cursor in job_checkpoints, so with more
 *     active rules than the per-run cap the remainder is evaluated on the
 *     next tick instead of never (the 1001-rule fixture);
 *   - the daily prune applies job_runs retention.
 * Synthetic data only; third-party HTTP is refused.
 */
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { scanAlertRules } from "../worker/handlers/cron.js";
import { jobLag } from "../worker/lib/job-lag.js";
import { runScheduledJob } from "../worker/lib/scheduled-run.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

globalThis.fetch = async (input) => new Response("offline fixture", { status: 503 });

const freshEnv = () => ({ HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), RELEASE_SHA: "test-sha" });
const runs = async (env) => (await env.HEALTH_DB.prepare("SELECT job, outcome, error_class, release, finished_at FROM job_runs ORDER BY id").all()).results;

async function fire(env, cron) {
  const lines = [];
  const { log, warn, error } = console;
  console.log = (...a) => lines.push(a.join(" "));
  console.warn = console.error = () => {};
  const pending = [];
  try {
    await worker.scheduled({ cron, scheduledTime: 1_800_000_000_000 }, env, { waitUntil(p) { pending.push(p); } });
    await Promise.all(pending);
  } finally {
    Object.assign(console, { log, warn, error });
  }
  return lines.filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).filter((o) => o.evt === "job_run");
}

/* ---------- one row and one log line per job, healthy ---------- */
{
  const env = freshEnv();
  const expected = { "17 3 * * *": ["retention-prune", "sanctions-refresh", "review-queue", "report-drafts", "report-retention", "reconcile-registry", "evaluate-inclusion"], "*/5 * * * *": ["alert-scan"], "*/15 * * * *": ["rescore"] };
  for (const [cron, jobs] of Object.entries(expected)) {
    const before = (await runs(env)).length;
    const lines = await fire(env, cron);
    const added = (await runs(env)).slice(before);
    check(`${cron}: exactly one job_runs row per job (${jobs.join(", ")})`,
      JSON.stringify(added.map((r) => r.job).sort()) === JSON.stringify([...jobs].sort()) && added.every((r) => r.finished_at != null && r.release === "test-sha"), added);
    check(`${cron}: one job_run log line per job with its run id`,
      JSON.stringify(lines.map((l) => l.job).sort()) === JSON.stringify([...jobs].sort()) && lines.every((l) => l.run_id != null && l.duration_ms >= 0), lines);
  }
  const samples = (await env.HEALTH_DB.prepare("SELECT partition_key, cursor FROM job_checkpoints WHERE job = 'queue-samples'").all()).results;
  check("each scheduled job stores one queue sample for the weekly baseline", new Set(samples.map((x) => x.partition_key.split("|")[0])).size === 9 && samples.every((x) => JSON.parse(x.cursor).samples === 1), samples);
  const all = await runs(env);
  check("healthy runs record ok/skipped outcomes (no feed configured = skipped, not failed)",
    all.every((r) => ["ok", "skipped"].includes(r.outcome)) && all.find((r) => r.job === "sanctions-refresh").outcome === "skipped",
    all.map((r) => [r.job, r.outcome]));
}

/* ---------- each of the existing jobs failing still writes its row ---------- */
{
  const env = freshEnv();
  await env.HEALTH_DB.exec("DROP TABLE watched_wallets");   // rescore: db_query_failed
  await env.HEALTH_DB.exec("DROP TABLE intel_events");       // retention prune: partial failure (ok:false)
  await env.HEALTH_DB.exec("DROP TABLE alert_rules");        // alert scan: throws
  await fire(env, "*/15 * * * *");
  await fire(env, "*/5 * * * *");
  await fire(env, "17 3 * * *");
  const byJob = Object.fromEntries((await runs(env)).map((r) => [r.job, r]));
  check("re-score failing (watched set unreadable) → one failed row", byJob.rescore?.outcome === "failed", byJob.rescore);
  check("alert scan throwing → one failed row with the error class", byJob["alert-scan"]?.outcome === "failed" && byJob["alert-scan"].error_class, byJob["alert-scan"]);
  const prune = byJob["retention-prune"];
  check("retention prune reporting ok:false → one failed row", prune?.outcome === "failed", prune);
  check("still exactly one row per job", (await runs(env)).length === 9, (await runs(env)).map((r) => r.job));

  const lines = [];
  const { log } = console; console.log = (...a) => lines.push(a.join(" "));
  let rethrown = false;
  try { await runScheduledJob(env, "rescore", async () => { throw new RangeError("boom"); }); } catch (e) { rethrown = e.message === "boom"; }
  console.log = log;
  const last = (await runs(env)).at(-1);
  check("a throwing job is recorded as failed, logged once, and the error still propagates",
    rethrown && last.outcome === "failed" && last.error_class === "RangeError" && lines.length === 1 && JSON.parse(lines[0]).outcome === "failed", { last, lines });
}

/* ---------- 1001 active rules: the cap no longer skips the tail ---------- */
{
  const env = freshEnv();
  const now = Date.now();
  await env.HEALTH_DB.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u1', '0x00000000000000000000000000000000000000f1', 1, 1)").run();
  await env.HEALTH_DB.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES ('u1', 'pro', 'active', 1, 1)").run();
  const wallets = Array.from({ length: 11 }, (_, i) => "0x" + (0xa00 + i).toString(16).padStart(40, "0"));
  const stmts = [];
  for (let i = 0; i < 1001; i++) {
    stmts.push(env.HEALTH_DB.prepare(
      "INSERT INTO alert_rules (id, user_id, wallet_address, kind, params_json, channels_json, is_active, created_at, updated_at) VALUES (?, 'u1', ?, 'score_change', '{\"delta\":30}', '[]', 1, ?, ?)",
    ).bind("r" + String(i).padStart(4, "0"), wallets[i % 11], now, now));
  }
  await env.HEALTH_DB.batch(stmts);
  const tail = () => env.HEALTH_DB.prepare("SELECT updated_at FROM alert_rules WHERE id = 'r1000'").first();
  const t0 = (await tail()).updated_at;

  const quietScan = async () => { const { warn, log } = console; console.warn = console.log = () => {}; try { return await scanAlertRules(env, {}); } finally { Object.assign(console, { warn, log }); } };
  const first = await quietScan();
  const cp = await env.HEALTH_DB.prepare("SELECT cursor FROM job_checkpoints WHERE job = 'alert-scan' AND partition_key = 'rules'").first();
  check("tick 1 stops at the cap, reports capped/aborted and stores its cursor in D1",
    first.processed === 1000 && first.capped && first.outcome === "aborted" && cp?.cursor === "r0999" && (await tail()).updated_at === t0, { first, cp });

  await new Promise((r) => setTimeout(r, 5));
  const second = await quietScan();
  check("tick 2 evaluates the 1001st rule (no rule is skipped indefinitely)",
    (await tail()).updated_at > t0 && !second.capped, { second });
  const cp2 = await env.HEALTH_DB.prepare("SELECT cursor FROM job_checkpoints WHERE job = 'alert-scan'").first();
  check("a full rotation clears the cursor", second.processed === 1001 && cp2 === null, { processed: second.processed, cp2 });

  // The lag view reports a capped run as capped, not healthy.
  const { log } = console; console.log = () => {};
  await runScheduledJob(env, "alert-scan", () => ({ ...first }));
  console.log = log;
  const lag = await jobLag(env, "alert-scan");
  check("a capped alert scan shows as capped in the lag view", lag.state === "capped" && lag.cap_hit, lag.state);
}

/* ---------- job_runs retention through the daily prune ---------- */
{
  const env = freshEnv();
  const old = Date.now() - 60 * 86400_000;
  for (const outcome of ["ok", "failed", "failed"]) {
    await env.HEALTH_DB.prepare("INSERT INTO job_runs (job, started_at, lease_expires_at, finished_at, outcome) VALUES ('rescore', ?, ?, ?, ?)").bind(old, old + 1, old + 1, outcome).run();
  }
  await fire(env, "17 3 * * *");
  const left = (await runs(env)).filter((r) => r.job === "rescore");
  check("the daily prune drops old job_runs but keeps the job's latest success",
    left.length === 1 && left[0].outcome === "ok", left);
}

/* ---------- #148: the log line carries the queue lag ---------- */
{
  const env = freshEnv(), now = Date.now(), wallet = "0x" + "b1".padStart(40, "0");
  await env.HEALTH_DB.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u1',?,?,?)").bind(wallet, now, now).run();
  await env.HEALTH_DB.prepare("INSERT INTO watched_wallets (id,user_id,wallet,created_at) VALUES ('w1','u1',?,?)").bind(wallet, now).run();
  const lines = [...await fire(env, "*/15 * * * *"), ...await fire(env, "*/30 * * * *")];
  check("#148 every recorded run logs its queue depth as a number", lines.length >= 2 && lines.every((l) => l.run_id !== null && Number.isInteger(l.depth)), lines);
}

/* ---------- rollback: with the job-state tables dropped, every cron still runs (#142) ---------- */
{
  const env = freshEnv();
  const now = Date.now();
  await env.HEALTH_DB.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u1','0x00000000000000000000000000000000000000b1',?,?)").bind(now, now).run();
  await env.HEALTH_DB.prepare("INSERT INTO watched_wallets (id,user_id,wallet,created_at) VALUES ('w1','u1','0x00000000000000000000000000000000000000b1',?)").bind(now).run();
  for (const t of ["work_items", "job_checkpoints", "job_runs", "jobs"]) await env.HEALTH_DB.prepare(`DROP TABLE IF EXISTS ${t}`).run();
  const fired = {};
  for (const cron of ["17 3 * * *", "*/5 * * * *", "*/15 * * * *", "*/30 * * * *"]) {
    let threw = null;
    try { fired[cron] = await fire(env, cron); } catch (e) { threw = String(e && e.message || e); }
    check(`rollback: ${cron} completes with the job-state tables dropped (no throw)`, threw === null, threw);
  }
  const rescoreLine = (fired["*/15 * * * *"] || []).find((l) => l.job === "rescore");
  // Providers are offline here (every fetch is a 503), so the scan itself
  // fails either way. What matters is that the legacy selector picked the
  // wallet and started its scan rather than stopping on the missing tables.
  check("rollback: re-score falls back to the legacy selector and scans the wallet (subrequests sent, no run id)",
    !!rescoreLine && rescoreLine.run_id === null && rescoreLine.subrequests > 0, rescoreLine);
  const alertLine = (fired["*/5 * * * *"] || []).find((l) => l.job === "alert-scan");
  check("rollback: the alert scan still runs and logs its run line", !!alertLine && alertLine.outcome !== "failed", alertLine);
  const tables = (await env.HEALTH_DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('work_items','job_checkpoints','job_runs','jobs')").all()).results;
  check("rollback: no cron recreated the dropped tables behind the migration's back", tables.length === 0, tables);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} scheduled-runs checks passed`);
process.exit(failed.length ? 1 : 0);
