/* Observable queue lag per scheduled job (#148).
 *
 * worker/lib/job-lag.js over the real migrations (through 0016) with a fixed
 * clock, plus the admin health route: per-job depth, oldest due age, in
 * progress, parked, last invocation / success, recent runs, and ONE state per
 * job, with "cron not firing", "firing but failing" and "firing, succeeding,
 * backlog growing" as three different warnings. Synthetic data only.
 */
import fs from "node:fs";
import { D1, KV } from "./d1.mjs";
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { eip191Digest } from "../worker/lib/auth.js";
import worker from "../worker/index.js";
import { jobLag, allJobLag, JOB_CATALOG, runLogLine, publicDataAsOf, DEFAULT_THRESHOLDS, parseDisabledJobs, slotLedger, slotReport } from "../worker/lib/job-lag.js";
import { beginRun, finishRun, upsertWorkItem, claimDue, completeItem, withJobRun } from "../worker/lib/jobs.js";
import { runReviewQueueProducers } from "../worker/lib/review-queue-producers.js";
import { refreshSanctionsList } from "../worker/lib/sanctions.js";

import { slotCoverage } from "../worker/lib/reliability/slot-coverage.js";
import { publicStatusChecks } from "./lib/public-status-checks.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const MIN = 60_000, HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const fresh = () => ({ HEALTH_DB: new D1("./migrations") });
const addr = (i) => "0x" + i.toString(16).padStart(40, "0");

/* ---------- catalog pinned to wrangler.jsonc ---------- */
{
  const w = fs.readFileSync("wrangler.jsonc", "utf8");
  const crons = JSON.parse(w.match(/"crons"\s*:\s*(\[[^\]]*\])/)[1]);
  const catalogCrons = [...new Set(Object.values(JOB_CATALOG).map((j) => j.cron))].sort();
  check("job catalog covers exactly the configured cron triggers", JSON.stringify(catalogCrons) === JSON.stringify([...crons].sort()), { catalogCrons, crons });
}

/* ---------- depth / oldest / in progress / parked ---------- */
{
  const env = fresh();
  for (let i = 0; i < 10; i++) {
    await upsertWorkItem(env, "rescore", "wallet", addr(i), { partition: `p${i}`, dueAt: NOW - 3 * HOUR + i * MIN, now: NOW - 4 * HOUR });
  }
  for (let i = 10; i < 13; i++) await upsertWorkItem(env, "rescore", "wallet", addr(i), { partition: "q", dueAt: NOW - 5 * HOUR, now: NOW - 6 * HOUR });
  // Two of those parked, one in progress (claimed with an old clock so it is
  // not in the 10 due).
  const { items } = await claimDue(env, "rescore", { limit: 3, owner: "o", now: NOW - 5 * HOUR, subjectType: "wallet" });
  const qItems = items.filter((i) => i.partition_key === "q");
  for (const it of qItems.slice(0, 2)) {
    await completeItem(env, it, { ok: false, errorClass: "x", now: NOW - 5 * HOUR, parkAfter: 1 });
  }
  // Remaining q item stays in_progress with a lease far in the future.
  await env.HEALTH_DB.prepare("UPDATE work_items SET lease_expires_at = ? WHERE state = 'in_progress'").bind(NOW + HOUR).run();
  // Leave any accidentally claimed p-item due again.
  await env.HEALTH_DB.prepare("UPDATE work_items SET state = 'due', lease_owner = NULL WHERE state = 'in_progress' AND partition_key <> 'q'").run();
  const run = await beginRun(env, "rescore", { now: NOW - 10 * MIN });
  await finishRun(env, run, { outcome: "ok", attempted: 1, succeeded: 1, subrequests: 38, now: NOW - 9 * MIN });
  const lag = await jobLag(env, "rescore", { now: NOW });
  check("10 due (oldest 3 h), 2 parked, 1 in progress → exactly those numbers",
    lag.depth === 10 && lag.oldest_due_age_ms === 3 * HOUR && lag.parked === 2 && lag.in_progress === 1,
    { depth: lag.depth, oldest: lag.oldest_due_age_ms / HOUR, parked: lag.parked, in_progress: lag.in_progress });
  check("never-attempted and parked are separate counts: 10 never tried, 2 parked, 0 retrying",
    lag.never_attempted === 10 && lag.parked === 2 && lag.retrying === 0, { never: lag.never_attempted, parked: lag.parked, retrying: lag.retrying });
  {
    // One due item fails once and will be retried: it leaves never_attempted
    // and is counted as retrying, never as parked.
    const { items: one } = await claimDue(env, "rescore", { limit: 1, owner: "o2", now: NOW, subjectType: "wallet" });
    await completeItem(env, one[0], { ok: false, errorClass: "timeout", now: NOW, parkAfter: 5 });
    const l2 = await jobLag(env, "rescore", { now: NOW });
    check("a failed-and-retrying item is counted as retrying, not parked and not never-attempted",
      l2.retrying === 1 && l2.parked === 2 && l2.never_attempted === 9, { never: l2.never_attempted, parked: l2.parked, retrying: l2.retrying });
  }
  check("healthy when firing, succeeding and the oldest item is inside the lag budget",
    lag.state === "healthy" && lag.warning === null && lag.last_success_at === NOW - 9 * MIN && lag.recent_runs[0].subrequests === 38, lag);
  const late = await jobLag(env, "rescore", { now: NOW, thresholds: { lag_budget_ms: 2 * HOUR } });
  check("lagging: firing and succeeding but the backlog is older than the budget",
    late.state === "lagging" && /backlog is growing/.test(late.warning), late.warning);
}

/* ---------- the failing threshold: 1 failed run is not failing, 2 are ---------- */
{
  const env = fresh();
  const r1 = await beginRun(env, "alert-scan", { now: NOW - 10 * MIN });
  await finishRun(env, r1, { outcome: "failed", errorClass: "db_query_failed", now: NOW - 10 * MIN + 1000 });
  const one = await jobLag(env, "alert-scan", { now: NOW - 6 * MIN });
  const r2 = await beginRun(env, "alert-scan", { now: NOW - 5 * MIN });
  await finishRun(env, r2, { outcome: "failed", errorClass: "db_query_failed", now: NOW - 5 * MIN + 1000 });
  const two = await jobLag(env, "alert-scan", { now: NOW - 4 * MIN });
  check("threshold is 2 (owner decision): one failed run is not failing, the second is",
    DEFAULT_THRESHOLDS.consecutive_failures === 2 && one.state !== "failing" && one.consecutive_failures === 1 && two.state === "failing" && two.consecutive_failures === 2,
    { one: [one.state, one.consecutive_failures], two: [two.state, two.consecutive_failures] });
}

/* ---------- failing, cleared by a success ---------- */
{
  const env = fresh();
  for (let i = 3; i >= 1; i--) {
    const r = await beginRun(env, "alert-scan", { now: NOW - i * 5 * MIN });
    await finishRun(env, r, { outcome: "failed", errorClass: "db_query_failed", now: NOW - i * 5 * MIN + 1000 });
  }
  const f = await jobLag(env, "alert-scan", { now: NOW });
  check("three consecutive failed runs → failing", f.state === "failing" && f.consecutive_failures === 3 && /firing but failing/.test(f.warning) && /db_query_failed/.test(f.warning), f);
  const ok = await beginRun(env, "alert-scan", { now: NOW });
  await finishRun(env, ok, { outcome: "ok", now: NOW + 1000 });
  const g = await jobLag(env, "alert-scan", { now: NOW + 2000 });
  check("one success clears it", g.state !== "failing" && g.consecutive_failures === 0, g.state);
}

/* ---------- stalled vs not firing vs unknown ---------- */
{
  const env = fresh();
  const u = await jobLag(env, "rescore", { now: NOW });
  check("no run recorded → unknown (never healthy)", u.state === "unknown" && /no run has been recorded/.test(u.warning), u.state);

  for (let i = 4; i >= 0; i--) await beginRun(env, "rescore", { now: NOW - i * 15 * MIN, leaseMs: 5 * MIN });
  const s = await jobLag(env, "rescore", { now: NOW + MIN });
  check("invocations recorded with no completion → stalled",
    s.state === "stalled" && /firing but not completing/.test(s.warning) && s.recent_runs.some((r) => r.status === "unfinished"), s);

  const env2 = fresh();
  const r = await beginRun(env2, "rescore", { now: NOW - 2 * HOUR });
  await finishRun(env2, r, { outcome: "ok", now: NOW - 2 * HOUR + 1000 });
  const nf = await jobLag(env2, "rescore", { now: NOW });
  check("last invocation older than 3 × schedule → not_firing", nf.state === "not_firing" && /cron not firing/.test(nf.warning), nf.state);

  const warnings = new Set([s.warning, nf.warning].map((w) => w.split(" — ")[0].replace(/^rescore: /, "")));
  check("'not firing', 'firing but failing' and 'backlog growing' are three different warnings",
    warnings.size === 2 && ![...warnings].some((w) => /failing|backlog/.test(w)), [...warnings]);
}

/* ---------- capped ---------- */
{
  const env = fresh();
  const r = await beginRun(env, "rescore", { now: NOW - MIN });
  await finishRun(env, r, { outcome: "aborted", now: NOW - MIN + 500 });
  const c = await jobLag(env, "rescore", { now: NOW });
  check("a run that stopped on its budget → capped, cap_hit flag set", c.state === "capped" && c.cap_hit === true, c.state);
}

/* ---------- log line and public aggregate ---------- */
{
  const line = runLogLine({ job: "rescore", id: 7, release: "abc" }, { outcome: "partial", attempted: 2, succeeded: 1, failed: 1, subrequests: 80 }, { oldest_due_age_ms: 1000, depth: 3 });
  const o = JSON.parse(line);
  const keys = ["evt", "job", "run_id", "outcome", "attempted", "succeeded", "failed", "subrequests", "duration_ms", "lag_ms", "depth", "release"];
  check("one JSON log line per run with the required keys", keys.every((k) => k in o) && o.evt === "job_run" && !line.includes("\n"), o);

  const env = fresh();
  await upsertWorkItem(env, "rescore", "wallet", addr(0xabc), { now: NOW });
  const r = await beginRun(env, "rescore", { now: NOW });
  await finishRun(env, r, { outcome: "ok", now: NOW + 5 });
  const pub = await publicDataAsOf(env);
  check("public-safe aggregate carries only per-job as-of, no wallet address",
    pub.rescore === new Date(NOW + 5).toISOString() && pub["alert-scan"] === null && !JSON.stringify(pub).includes(addr(0xabc).slice(2)), pub);
}

/* ---------- old schema ---------- */
{
  const env = fresh();
  for (const t of ["job_runs", "work_items"]) await env.HEALTH_DB.exec(`DROP TABLE ${t}`);
  const all = await allJobLag(env, { now: NOW });
  check("without migration 0016 every job reports unknown/unavailable instead of throwing",
    all.length === Object.keys(JOB_CATALOG).length && all.every((j) => j.state === "unknown" && j.available === false), all);
}

/* ---------- admin route ---------- */
{
  const ORIGIN = "https://defiscoring.com";
  const env = { HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), SESSION_HMAC_KEY: "k", ALLOWED_ORIGINS: ORIGIN };
  const r = await beginRun(env, "rescore", { now: Date.now() - 60_000 });
  await finishRun(env, r, { outcome: "ok", now: Date.now() - 50_000 });
  await upsertWorkItem(env, "rescore", "wallet", addr(0xdef), { now: Date.now() });
  const anon = await worker.fetch(new Request(ORIGIN + "/api/admin/health", { headers: { origin: ORIGIN } }), env, { waitUntil() {} });
  const anonBody = await anon.text();
  check("signed-out request gets no job data", (anon.status === 401 || anon.status === 403) && !/job_queues|review_queue/.test(anonBody), anon.status);

  const key = new Uint8Array(32).fill(91);
  const a = "0x" + Buffer.from(keccak_256(secp256k1.getPublicKey(key, false).slice(1))).toString("hex").slice(-40);
  const fetchJ = (path, init = {}) => worker.fetch(new Request(ORIGIN + path, { ...init, headers: { origin: ORIGIN, ...(init.headers || {}) } }), env, { waitUntil() {} });
  const nonce = await (await fetchJ("/api/auth/nonce?address=" + a)).json();
  const msg = [
    "defiscoring.com wants you to sign in with your Ethereum account:", nonce.address_checksum, "",
    "Sign in to DeFi Scoring.", "", "URI: https://defiscoring.com/", "Version: 1", "Chain ID: 1",
    "Nonce: " + nonce.nonce, "Issued At: " + new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
  ].join("\n");
  const sig = secp256k1.sign(eip191Digest(msg), key);
  const signature = "0x" + Buffer.from(sig.toCompactRawBytes()).toString("hex") + (27 + sig.recovery).toString(16).padStart(2, "0");
  const v = await fetchJ("/api/auth/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ message: msg, signature }) });
  const cookie = (v.headers.get("set-cookie") || "").split(";")[0];

  const nonAdmin = await fetchJ("/api/admin/health", { headers: { cookie } });
  check("non-admin session gets no job data", nonAdmin.status === 403 && !/job_queues|review_queue/.test(await nonAdmin.text()), nonAdmin.status);

  await env.HEALTH_DB.prepare("UPDATE users SET is_admin = 1 WHERE primary_wallet = ?").bind(a).run();
  const reviewNow = Date.now();
  const insertReview = env.HEALTH_DB.prepare(`INSERT INTO review_queue_items
    (id,type,subject_id,cause_key,reason,source,created_at,due_at,state,version)
    VALUES (?, 'correction_request', 'fixture-private-subject', ?, 'fixture-private-reason',
            'fixture', ?, ?, ?, 1)`);
  for (const [state, age, due] of [["open", 300_000, -1], ["claimed", 60_000, 3_600_000], ["resolved", 900_000, -1]]) {
    await insertReview.bind(`rqi_${state}`, state, reviewNow - age, reviewNow + due, state).run();
  }
  const res = await fetchJ("/api/admin/health", { headers: { cookie } });
  const body = await res.json();
  const rq = (body.job_queues || []).find((j) => j.job === "rescore");
  check("admin health lists every job with depth, oldest due age, last invocation, last success and recent outcomes",
    res.status === 200 && body.job_queues.length === Object.keys(JOB_CATALOG).length && rq
      && ["depth", "oldest_due_age_ms", "last_invocation_at", "last_success_at", "recent_runs", "state"].every((k) => k in rq)
      && rq.depth === 1 && rq.recent_runs[0].status === "ok", body.job_queues);
  const ing = (body.job_queues || []).find((j) => j.job === "ingest");
  check("the ingest row is read from its partitions (job_checkpoints), not work_items (#144)",
    ing && ing.queue_detail?.available === true && "by_state" in ing.queue_detail, ing);
  check("legacy jobs{} keeps its fields; jobs with no run yet do not add top-level warnings",
    body.jobs && "scores_last_24h" in body.jobs && !body.warnings.some((w) => /no run has been recorded/.test(w)), body.warnings);
  check("no wallet address appears in the job section", !JSON.stringify(body.job_queues).includes(addr(0xdef).slice(2)));
  const q = body.review_queue?.correction_request;
  check("staff health reports queue counts and age of the oldest active item without item details",
    q?.open === 1 && q.claimed === 1 && q.resolved === 1 && q.dismissed === 0 && q.overdue === 1 &&
    q.oldest_active_age_ms === body.checked_at - reviewNow + 300_000 &&
    !JSON.stringify(body.review_queue).includes("fixture-private"), body.review_queue);
  check("an empty queue type reports zero counts and no age",
    body.review_queue?.override_expiring?.open === 0 && body.review_queue.override_expiring.oldest_active_age_ms === null);
  check("#753 with INGEST_ENABLED off, ingest reads disabled with its reason, and that shipped default is not a warning",
    ing.state === "disabled" && /INGEST_ENABLED/.test(ing.disabled.reason) && ing.slots === null && !body.warnings.some((w) => /^ingest:/.test(w)), { ing, w: body.warnings });
  check("#753 an enabled job carries its expected slots of the last 24 h", rq.slots && "oldest_due_slot" in rq.slots && rq.slots.window.to === body.checked_at, rq.slots);
  const fr = Object.fromEntries(body.freshness.map((x) => [x.dataset, x.freshness]));
  check("#146 a dataset with no stored value reads unknown-age, never fresh", ["wallet_score", "price_observation", "supply_observation"].every((d) => fr[d] === "unknown-age"), fr);
  await env.HEALTH_DB.prepare("INSERT INTO health_scores (wallet, score, computed_at) VALUES (?, 700, ?)").bind(addr(0xabc), Date.now() - 3 * 24 * HOUR).run();
  const aged = (await (await fetchJ("/api/admin/health", { headers: { cookie } })).json()).freshness.find((x) => x.dataset === "wallet_score");
  check("#146 a score three days old reads stale with its age", aged.freshness === "stale" && Math.abs(aged.age_ms - 3 * 24 * HOUR) < MIN, aged);
  const fm = (await (await fetchJ("/api/admin/health", { headers: { cookie } })).json()).feed_monitor;
  check("#201 the health view says the source monitor is off and names no source while its plan is empty",
    fm && fm.enabled === false && fm.last_run_at === null && Array.isArray(fm.sources) && fm.sources.length === 0, fm);
  const px = env.HEALTH_DB.prepare("INSERT INTO price_observations (obs_id, subject_type, subject_id, price, quote_currency, source_id, source_kind, observed_at, ingested_at, clock_skew, status, reason, evidence_locator) VALUES (?,'asset','synthetic-a',?,'USD','synthetic_feed','aggregator',?,?,0,?,?,'evidence://test')");
  await px.bind("p1", "1.00", Date.now() - 5 * 24 * HOUR, Date.now(), "observed", null).run();
  await px.bind("p2", null, Date.now() - MIN, Date.now(), "unavailable", "timeout").run();
  const price = (await (await fetchJ("/api/admin/health", { headers: { cookie } })).json()).freshness.find((x) => x.dataset === "price_observation");
  check("#146 a recorded outage does not make old prices read fresh, and the row says it is the newest stored value",
    price.freshness !== "fresh" && Math.abs(price.age_ms - 5 * 24 * HOUR) < MIN && price.basis === "newest_stored", price);
  const anonBase = await worker.fetch(new Request(ORIGIN + "/api/admin/health?view=baseline", { headers: { origin: ORIGIN } }), env, { waitUntil() {} });
  const base = await (await fetchJ("/api/admin/health?view=baseline", { headers: { cookie } })).json();
  check("#148 the one-week baseline is exported to staff only, and an unfilled week is not complete",
    (anonBase.status === 401 || anonBase.status === 403) && base.baseline.schema === "health-baseline/v1" && base.baseline.complete === false && base.baseline.jobs.ingest.enabled === false, { s: anonBase.status, base });
  {
    const put = (at, outcome) => env.HEALTH_DB.prepare("INSERT INTO job_runs (job, scheduled_at, started_at, lease_expires_at, finished_at, outcome) VALUES ('alert-scan',?,?,?,?,?)").bind(at, at, at + 1, at, outcome).run();
    const read = async () => { const b = await (await fetchJ("/api/admin/health", { headers: { cookie } })).json(); return { row: b.job_queues.find((j) => j.job === "alert-scan"), warned: b.warnings.filter((w) => /^alert-scan:/.test(w)), all: b }; };
    await put(Date.now() - 12 * MIN, "ok");
    const late = await read();
    check("#753 staff health warns after two intervals without a completed run, before the alarm at three",
      late.row.monitoring.state === "uncertain" && !["not_firing", "stalled"].includes(late.row.state) && late.warned.length === 1 && /not confirmed since \d{4}-/.test(late.warned[0]), late);
    check("#753 a job that is off, or was never recorded, adds no such warning",
      late.all.job_queues.find((j) => j.job === "ingest").monitoring === null && !late.all.warnings.some((w) => /not confirmed since null/.test(w)), late.all.warnings);
    await put(Date.now(), "ok");
    const back = await read();
    check("#753 one completed run ends the warning", back.row.monitoring.state === "measured" && back.warned.length === 0, back);
  }
  await env.HEALTH_DB.exec("DROP TABLE review_queue_items");
  const partial = await fetchJ("/api/admin/health", { headers: { cookie } });
  const partialBody = await partial.json();
  check("an unreadable review queue stays unknown while the rest of staff health stays available",
    partial.status === 200 && partialBody.review_queue === null && partialBody.job_queues.length > 0);

}

/* ---------- #753: disabled vs stalled; the 48-slot ledger ---------- */
{
  // Same history twice: invocations whose last run never finished. Without
  // a disable record it is stalled; with one it is disabled, never stalled.
  const mkStalled = async () => {
    const env = fresh();
    const r = await beginRun(env, "rescore", { now: NOW - 5 * HOUR });
    await finishRun(env, r, { outcome: "ok", attempted: 1, succeeded: 1, now: NOW - 5 * HOUR + 1000 });
    await beginRun(env, "rescore", { now: NOW - 10 * MIN });
    await upsertWorkItem(env, "rescore", "wallet", addr(0x753), { dueAt: NOW - 3 * HOUR, now: NOW - 3 * HOUR });
    return env;
  };
  const stalled = await jobLag(await mkStalled(), "rescore", { now: NOW });
  const disabled = await jobLag(await mkStalled(), "rescore", { now: NOW, disabled: { reason: "maintenance", since: NOW - HOUR } });
  check("#753 the same history: no disable record → stalled", stalled.state === "stalled", stalled.state);
  check("#753 with a disable record → disabled, distinguishable from stalled", disabled.state === "disabled" && disabled.disabled.reason === "maintenance", disabled);
  check("#753 a disabled job still reports its due work and age (fact age not reset)",
    disabled.depth === stalled.depth && disabled.oldest_due_age_ms === stalled.oldest_due_age_ms && disabled.depth >= 1, { d: disabled.depth, s: stalled.depth });
  check("#753 a disabled job that is still being invoked says so", /still being recorded/.test(disabled.warning), disabled.warning);
  const quiet = await jobLag(fresh(), "rescore", { now: NOW, disabled: { reason: "off" } });
  check("#753 a disabled job with no runs is disabled, not unknown or healthy", quiet.state === "disabled", quiet.state);
  const p = parseDisabledJobs("rescore=maintenance window; nosuchjob=x; garbage ;ingest=awaiting #199");
  check("#753 parseDisabledJobs keeps catalogued jobs and reports the rest as ignored",
    JSON.stringify(Object.keys(p).sort()) === '["ingest","rescore"]' && p.ingest.reason === "awaiting #199" && p.ignored.length === 2, { p, ignored: p.ignored });
  check("#753 parseDisabledJobs(unset) disables nothing", Object.keys(parseDisabledJobs(undefined)).length === 0);
  const all = await allJobLag(fresh(), { now: NOW, disabled: { ingest: { reason: "r" } } });
  check("#753 allJobLag applies the disable map to that job only",
    all.find((j) => j.job === "ingest").state === "disabled" && all.filter((j) => j.state === "disabled").length === 1, all.map((j) => [j.job, j.state]));

  // The served slot report: recording began 3 days ago; rescore missed two slots; the daily job missed yesterday.
  {
    const env = fresh(), Q = 15 * MIN, D = 24 * HOUR, cur = Math.floor(NOW / Q) * Q;
    const put = (job, at, outcome = "ok") => env.HEALTH_DB.prepare(
      "INSERT INTO job_runs (job, scheduled_at, started_at, lease_expires_at, finished_at, outcome) VALUES (?,?,?,?,?,?)")
      .bind(job, at, at, at + HOUR, outcome ? at + 1000 : null, outcome).run();
    check("#753 slotReport: nothing recorded yet → null, not a list of missed runs", (await slotReport(env, { now: NOW })) === null);
    await put("retention-prune", NOW - 3 * D);
    for (let t = cur - 96 * Q; t < cur; t += Q) if (t !== cur - 5 * Q && t !== cur - 9 * Q) await put("rescore", t);
    await put("rescore", cur - 4 * Q);            // a duplicate next to the gap does not fill it
    await put("rescore", cur, null);              // the current run is still going
    const rep = await slotReport(env, { now: NOW });
    check("#753 slotReport: two missed slots stay due, the duplicate fills neither, the running slot is open",
      rep.rescore.counts.missing === 2 && !rep.rescore.counts.failed && rep.rescore.duplicates === 1 && rep.rescore.oldest_due_slot === cur - 9 * Q && (NOW === cur || rep.rescore.counts.open === 1), rep.rescore);
    check("#753 slotReport: a daily job that did not run yesterday has a missed slot", rep["retention-prune"].counts.missing === 1, rep["retention-prune"]);
    const young = fresh();
    await young.HEALTH_DB.prepare("INSERT INTO job_runs (job, scheduled_at, started_at, lease_expires_at, finished_at, outcome) VALUES ('rescore',?,?,?,?,'ok')").bind(cur - Q, cur - Q, NOW, cur - Q + 1).run();
    check("#753 slotReport: slots before recording began are not missed", !(await slotReport(young, { now: NOW })).rescore.counts.missing);
    const idle = fresh();
    for (let i = 4; i >= 1; i--) await idle.HEALTH_DB.prepare("INSERT INTO job_runs (job, scheduled_at, started_at, lease_expires_at, finished_at, outcome) VALUES ('rescore',?,?,?,?,?)")
      .bind(cur - i * Q, cur - i * Q, i === 1 ? NOW + HOUR : cur, i === 1 ? null : cur, i === 1 ? null : i === 2 ? "failed" : "skipped").run();
    const calm = (await slotReport(idle, { now: NOW })).rescore;
    check("#753 slotReport: a skipped run and a run still inside its lease are not failures; a failed one is",
      calm.counts.skipped === 2 && calm.counts.running === 1 && calm.counts.failed === 1 && calm.oldest_due_slot === cur - 2 * Q, calm);
    const none = fresh();
    for (const t of ["work_items", "job_checkpoints", "job_runs", "jobs"]) await none.HEALTH_DB.prepare(`DROP TABLE IF EXISTS ${t}`).run();
    check("#753 slotReport: without migration 0016 → null", (await slotReport(none, { now: NOW })) === null);
  }

  // 48 hourly slots: drop slot 10, duplicate slot 20, fail slot 30, then a stale rerun lands in slot 40.
  const from = Date.UTC(2026, 11, 1), to = from + 48 * HOUR;
  const runs = [];
  for (let i = 0; i < 48; i++) {
    if (i === 10) continue;
    runs.push({ scheduled_at: from + i * HOUR + 60_000, outcome: i === 30 ? "failed" : "ok" });
    if (i === 20) runs.push({ scheduled_at: from + i * HOUR + 120_000, outcome: "ok" });
  }
  runs.push({ scheduled_at: from + 40 * HOUR + 300_000, outcome: "ok" }); // a late duplicate, not a fill for slot 10
  const L = slotLedger({ intervalMs: HOUR, from, to, runs });
  check("#753 48 slots are listed", L.slots.length === 48);
  check("#753 the dropped slot stays due (missing), the failed slot stays due",
    JSON.stringify(L.due) === JSON.stringify([from + 10 * HOUR, from + 30 * HOUR]) && L.oldest_due_slot === from + 10 * HOUR, L.due);
  check("#753 duplicates are counted, never fill another slot", L.duplicates === 2 && L.counts.satisfied === 46 && L.counts.missing === 1 && L.counts.failed === 1, L.counts);
  const open = slotLedger({ intervalMs: HOUR, from, to: from + 2 * HOUR + 1, runs: [{ scheduled_at: from, outcome: "ok" }, { scheduled_at: from + HOUR, outcome: "ok" }] });
  check("#753 the current slot is open, not missing", open.slots.at(-1).status === "open" && open.due.length === 0, open);
  // The served ledger against slot-coverage.js, a second calculation that shares no code with it.
  let seed = 753;
  const rnd = (k) => (seed = (seed * 48271) % 2147483647) % k;
  const differ = [];
  for (let round = 0; round < 300; round++) {
    const mixed = Array.from({ length: 30 + rnd(40) }, () => ({ slot: rnd(48), outcome: ["ok", "ok", "ok", "failed"][rnd(4)] }));
    const served = slotLedger({ intervalMs: HOUR, from, to, runs: mixed.map((r) => ({ scheduled_at: from + r.slot * HOUR + rnd(HOUR), outcome: r.outcome })) });
    const iso = (i) => new Date(from + i * HOUR).toISOString();
    const second = slotCoverage(Array.from({ length: 48 }, (_, i) => iso(i)), mixed.map((r, i) => ({
      run_id: `r${i}`, slot: iso(r.slot), invoked: true, status: r.outcome === "ok" ? "completed" : "failed",
      assets: { a: { observed_at: iso(r.slot), written_at: iso(r.slot) } },
    })), { now: to, grace_ms: -1, assets: ["a"] });
    if (JSON.stringify(served.due.map((t) => new Date(t).toISOString())) !== JSON.stringify(second.still_due)
      || (served.counts.satisfied || 0) !== second.counts.covered || (served.counts.missing || 0) !== second.counts.due) differ.push(round);
  }
  check("#753 300 random 48-slot histories: the served ledger and slot-coverage.js name the same due slots", differ.length === 0, differ.slice(0, 5));
  check("#753 an empty run list over 48 slots is 48 due slots, never satisfied", slotLedger({ intervalMs: HOUR, from, to, runs: [] }).due.length === 48);
}

/* ---------- #753 criterion 3: uncertain within two intervals ---------- */
{
  const put = (env, job, at, outcome = "ok", lease = at + 1) => env.HEALTH_DB.prepare(
    "INSERT INTO job_runs (job, scheduled_at, started_at, lease_expires_at, finished_at, outcome) VALUES (?,?,?,?,?,?)")
    .bind(job, at, at, lease, outcome ? at : null, outcome).run();
  const wrong = [];
  for (const [job, { interval_ms: I }] of Object.entries(JOB_CATALOG)) {
    const env = fresh(), t0 = NOW - 10 * I;
    await put(env, job, t0);
    // Time since the run in tenths of an interval; the expected answer is arithmetic, not a call into the module.
    for (const tenths of [0, 10, 19, 20, 29, 30, 31, 60]) {
      const l = await jobLag(env, job, { now: t0 + (tenths * I) / 10 });
      const want = { mon: tenths >= 20 ? "uncertain" : "measured", alarm: tenths > 30 };
      if (l.monitoring.state !== want.mon || (l.state === "not_firing") !== want.alarm || l.monitoring.last_good_at !== new Date(t0).toISOString()) wrong.push([job, tenths, l.state, l.monitoring]);
    }
    const edge = await jobLag(env, job, { now: t0 + 2 * I - 1 });
    if (edge.monitoring.state !== "measured") wrong.push([job, "2 intervals less 1 ms", edge.monitoring]);
  }
  check("every job: measured until 1 ms before two intervals, uncertain from two, alarm only after three", wrong.length === 0, wrong.slice(0, 3));

  const I = JOB_CATALOG.rescore.interval_ms;
  const empty = (await jobLag(fresh(), "rescore", { now: NOW })).monitoring;
  check("no run recorded: uncertain, never evaluated, no invented time", empty.state === "uncertain" && empty.last_good_at === null && empty.age_ms === null && empty.reasons.join() === "never_evaluated", empty);

  const failing = fresh();
  await put(failing, "rescore", NOW - 2 * I);
  await put(failing, "rescore", NOW - I, "failed");
  const f = (await jobLag(failing, "rescore", { now: NOW })).monitoring;
  check("a failed run is no evidence: uncertain, with the failure as the reason", f.state === "uncertain" && f.reasons.join() === "evaluation_failed", f);

  const hung = fresh();
  await put(hung, "rescore", NOW - 2 * I);
  await put(hung, "rescore", NOW - I, null);
  check("a run that never finished is no evidence", (await jobLag(hung, "rescore", { now: NOW })).monitoring.reasons.join() === "evaluation_failed");
  const going = fresh();
  await put(going, "rescore", NOW - I);
  await put(going, "rescore", NOW - MIN, null, NOW + HOUR);
  check("a run still inside its lease changes nothing", (await jobLag(going, "rescore", { now: NOW })).monitoring.state === "measured");

  const burst = fresh();
  await put(burst, "rescore", NOW - 10 * MIN);
  for (let i = 0; i < 8; i++) await put(burst, "rescore", NOW - 9 * MIN + i * MIN, "failed");
  const b = await jobLag(burst, "rescore", { now: NOW });
  check("more failures than the recent runs read do not hide the last completed run; the state still says failing",
    b.state === "failing" && b.monitoring.state === "measured" && b.monitoring.age_ms === 10 * MIN, b);
  const skip = async (env, job, at, detail) => { await put(env, job, at, "skipped"); await env.HEALTH_DB.prepare("UPDATE job_runs SET detail = ? WHERE job = ? AND finished_at = ?").bind(detail, job, at).run(); };
  for (const [detail, want] of [["all_fresh", "measured"], ["no_watched_wallets", "measured"], ["disabled", "measured"], ["feature_disabled", "measured"], ["non_production", "measured"],
    ["kv_unavailable", "uncertain"], ["review_queue_tables_missing", "uncertain"], ["no_sources", "uncertain"], ["true", "uncertain"], [null, "uncertain"]]) {
    const e = fresh();
    for (let i = 7; i >= 0; i--) await skip(e, "rescore", NOW - MIN - i * I, detail);
    const m = (await jobLag(e, "rescore", { now: NOW })).monitoring;
    check(`runs skipped with reason ${detail}: ${want}`, m.state === want && (want === "measured" || (m.last_good_at === null && m.reasons.join() === "evaluation_failed")), m);
  }
  const old = fresh();
  await put(old, "rescore", NOW - 20 * I); await skip(old, "rescore", NOW - 19 * I, "all_fresh");
  for (let i = 18; i >= 0; i--) await skip(old, "rescore", NOW - i * I, "kv_unavailable");
  const o = (await jobLag(old, "rescore", { now: NOW })).monitoring;
  check("the last completed run is found behind many skips that did no work", o.state === "uncertain" && o.last_good_at === new Date(NOW - 19 * I).toISOString(), o);
  // Two real jobs, run as the cron does, in a deployment that lacks what they need.
  for (const [job, run] of [["sanctions-refresh", (e) => refreshSanctionsList({ ...e, DEFI_CACHE: undefined, OFAC_LIST_URL: "https://feed.example/list" }, NOW)], ["review-queue", (e) => runReviewQueueProducers(e, { now: NOW })]]) {
    const e = fresh(); await e.HEALTH_DB.prepare("DROP TABLE IF EXISTS review_queue_items").run(); await withJobRun(e, job, () => run(e), { now: NOW - MIN, clock: () => NOW - MIN });
    const l = await jobLag(e, job, { now: NOW });
    const why = (await e.HEALTH_DB.prepare("SELECT detail FROM job_runs WHERE job = ?").bind(job).first()).detail;
    check(`${job}: the recorded run names why it did no work`, ["kv_unavailable", "review_queue_tables_missing"].includes(why), why);
    check(`${job} that cannot work is not confirmed`, l.recent_runs[0].status === "skipped" && l.monitoring.state === "uncertain", l);
  }
  const alone = fresh(); await put(alone, "rescore", NOW - MIN, null, NOW + HOUR);
  const only = (await jobLag(alone, "rescore", { now: NOW })).monitoring;
  check("a run still inside its lease, on its own, is no completed run", only.state === "uncertain" && only.last_good_at === null, only);
  const bare = fresh(); await bare.HEALTH_DB.prepare("DROP TABLE job_runs").run();
  const gone = await jobLag(bare, "rescore", { now: NOW });
  check("without the job tables the monitoring is uncertain, not missing", gone.available === false && gone.monitoring?.state === "uncertain", gone);
  for (const outcome of ["partial", "aborted"]) {
    const e = fresh();
    await put(e, "rescore", NOW - MIN, outcome);
    check(`a run that ended as ${outcome} completed`, (await jobLag(e, "rescore", { now: NOW })).monitoring.state === "measured");
  }
  await put(hung, "rescore", NOW);
  const healed = (await jobLag(hung, "rescore", { now: NOW + 1 })).monitoring;
  check("one completed run restores measured, with no reasons left", healed.state === "measured" && healed.reasons.length === 0, healed);
  const future = fresh();
  await put(future, "rescore", NOW + HOUR);
  check("a run dated in the future is no evidence", (await jobLag(future, "rescore", { now: NOW })).monitoring.state === "uncertain");
  check("a job that is off has no monitoring verdict", (await jobLag(going, "rescore", { now: NOW, disabled: { reason: "off" } })).monitoring === null);
}

await publicStatusChecks(check); // #820: what the public may read of this

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} job-lag checks passed`);
process.exit(failed.length ? 1 : 0);
