/* Job, run, checkpoint and work-item state (#142).
 *
 * Runs the real migrations on the node:sqlite D1 shim and exercises
 * worker/lib/jobs.js: migration 0016 on a populated previous schema,
 * compare-and-set checkpoints, unfinished runs, leases, fairness, backoff,
 * parking, retention, and tolerance of the tables being absent (one release
 * of old-schema compatibility; rollback = drop the tables).
 *
 * Synthetic subjects only; nothing here describes a customer wallet.
 */
import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import * as jobs from "../worker/lib/jobs.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migDir = path.join(root, "migrations");

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const NEW_TABLES = ["jobs", "job_runs", "job_checkpoints", "work_items"];

/* ---------- migration on a populated previous schema ---------- */
{
  const files = readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
  const mine = files.find((f) => /_job_state\.sql$/.test(f));
  check("job-state migration exists and is numbered 0016 (slot registered in #200)", mine === "0016_job_state.sql", files);
  const nums = files.map((f) => f.slice(0, 4));
  check("no two migrations share a number", new Set(nums).size === nums.length, nums);

  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  for (const f of files.filter((f) => f < mine)) db.exec(readFileSync(path.join(migDir, f), "utf8"));
  const before = db.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table','index') ORDER BY name").all();
  db.prepare("INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES ('u1', '0x00000000000000000000000000000000000000a1', 1, 1)").run();
  db.prepare("INSERT INTO health_scores (wallet, score, computed_at) VALUES ('0x00000000000000000000000000000000000000a1', 700, 5)").run();
  db.prepare("INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES ('w1', 'u1', '0x00000000000000000000000000000000000000b2', 1)").run();
  const rowsBefore = ["users", "health_scores", "watched_wallets"].map((t) => db.prepare(`SELECT * FROM ${t}`).all());

  const sql = readFileSync(path.join(migDir, mine), "utf8");
  check("migration is additive: only CREATE TABLE/INDEX IF NOT EXISTS statements",
    !/\b(ALTER|DROP|DELETE|UPDATE|INSERT)\b/i.test(sql.replace(/--.*$/gm, "")), null);
  db.exec(sql);
  db.exec(sql); // re-applying is a no-op
  const after = db.prepare("SELECT name, sql FROM sqlite_master WHERE type IN ('table','index') ORDER BY name").all();
  const unchanged = before.every((b) => after.some((a) => a.name === b.name && a.sql === b.sql));
  check("existing tables and indexes are untouched", unchanged);
  check("existing rows survive the migration",
    JSON.stringify(["users", "health_scores", "watched_wallets"].map((t) => db.prepare(`SELECT * FROM ${t}`).all())) === JSON.stringify(rowsBefore));
  const names = after.map((r) => r.name);
  check("the four job-state tables exist", NEW_TABLES.every((t) => names.includes(t)), names);
  db.close();
}

function freshEnv() { return { HEALTH_DB: new D1(migDir) }; }

/* ---------- runs ---------- */
{
  const env = freshEnv();
  const T0 = 1_800_000_000_000;
  const run = await jobs.beginRun(env, "rescore", { now: T0, leaseMs: 60_000, release: "abc123" });
  check("beginRun opens a run", run.available && run.id > 0, run);
  const row = await env.HEALTH_DB.prepare("SELECT * FROM job_runs WHERE id = ?").bind(run.id).first();
  check("an open run is 'running' inside its lease", jobs.runStatus(row, T0 + 59_999) === "running");
  check("beginRun without finishRun is 'unfinished' after its lease, never a success",
    jobs.runStatus(row, T0 + 60_000) === "unfinished");

  const s1 = await jobs.jobSummary(env, "rescore", T0 + 120_000);
  check("summary: invocation recorded, no success, one unfinished",
    s1.last_invocation_at === T0 && s1.last_success_at === null && s1.unfinished === 1 && s1.last_status === "unfinished", s1);

  const closed = await jobs.finishRun(env, run, { outcome: "partial", attempted: 3, succeeded: 2, failed: 1, subrequests: 41, errorClass: "rate_limited", now: T0 + 1000 });
  const again = await jobs.finishRun(env, run, { outcome: "ok", now: T0 + 2000 });
  const row2 = await env.HEALTH_DB.prepare("SELECT * FROM job_runs WHERE id = ?").bind(run.id).first();
  check("finishRun closes a run exactly once", closed.closed && !again.closed && row2.outcome === "partial" && row2.subrequests_used === 41, row2);
  let threwOutcome = false;
  try { await jobs.finishRun(env, run, { outcome: "great" }); } catch { threwOutcome = true; }
  check("finishRun rejects an outcome outside the contract", threwOutcome);

  // withJobRun: exactly one row per invocation, including when the job throws.
  const count = async (job) => (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM job_runs WHERE job = ?").bind(job).first()).n;
  await jobs.withJobRun(env, "alert-scan", async () => ({ ok: true, attempted: 4, succeeded: 4 }));
  await jobs.withJobRun(env, "alert-scan", async () => ({ ok: true, skipped: "no_active_rules" }));
  await jobs.withJobRun(env, "alert-scan", async () => ({ ok: false, error: "db_query_failed" }));
  let rethrown = false;
  try { await jobs.withJobRun(env, "alert-scan", async () => { throw new TypeError("boom"); }); } catch (e) { rethrown = e.message === "boom"; }
  const runs = (await env.HEALTH_DB.prepare("SELECT outcome, error_class, detail FROM job_runs WHERE job = 'alert-scan' ORDER BY id").all()).results;
  check("withJobRun writes one row per invocation, also when the job throws (and re-throws)",
    (await count("alert-scan")) === 4 && rethrown, runs);
  check("withJobRun maps ok / skipped / ok:false / throw to ok / skipped / failed / failed",
    JSON.stringify(runs.map((r) => r.outcome)) === JSON.stringify(["ok", "skipped", "failed", "failed"])
      && runs[3].error_class === "TypeError" && runs[1].detail === "no_active_rules", runs);
  const s2 = await jobs.jobSummary(env, "alert-scan");
  check("summary distinguishes 'firing but failing' from 'never fired'",
    s2.last_status === "failed" && s2.last_success_at !== null && (await jobs.jobSummary(env, "never-ran")).last_invocation_at === null, s2);

  // Retention keeps each job's latest success.
  const old = Date.now() - 90 * 86400_000;
  await env.HEALTH_DB.prepare("UPDATE job_runs SET started_at = ?").bind(old).run();
  const pr = await jobs.pruneJobRuns(env, { retentionDays: 30 });
  const left = (await env.HEALTH_DB.prepare("SELECT job, outcome FROM job_runs ORDER BY job").all()).results;
  check("pruneJobRuns deletes old runs but keeps each job's latest success",
    pr.deleted > 0 && JSON.stringify(left) === JSON.stringify([{ job: "alert-scan", outcome: "ok" }]), left);
}

/* ---------- checkpoints ---------- */
{
  const env = freshEnv();
  const absent = await jobs.readCheckpoint(env, "backfill", "chain:1");
  check("an absent checkpoint is reported as absent, not as cursor zero", absent.state === "absent" && absent.cursor === undefined, absent);

  const [a, b] = await Promise.all([
    jobs.advanceCheckpoint(env, "backfill", "chain:1", { expectedVersion: null, cursor: "100", asOf: 1 }),
    jobs.advanceCheckpoint(env, "backfill", "chain:1", { expectedVersion: null, cursor: "200", asOf: 2 }),
  ]);
  check("two concurrent first advances: exactly one wins", [a, b].filter((x) => x.ok).length === 1, { a, b });

  const cur = await jobs.readCheckpoint(env, "backfill", "chain:1");
  const [c, d] = await Promise.all([
    jobs.advanceCheckpoint(env, "backfill", "chain:1", { expectedVersion: cur.version, cursor: "300" }),
    jobs.advanceCheckpoint(env, "backfill", "chain:1", { expectedVersion: cur.version, cursor: "400" }),
  ]);
  const winner = [c, d].find((x) => x.ok);
  const loser = [c, d].find((x) => !x.ok);
  check("two concurrent advances from the same version: exactly one succeeds, the other gets 'conflict' and the current state",
    winner && loser && loser.state === "conflict" && loser.current.version === cur.version + 1, { c, d });
  const end = await jobs.readCheckpoint(env, "backfill", "chain:1");
  check("the winner's cursor is stored", end.cursor === (winner === c ? "300" : "400") && end.version === 2, end);
  check("partitions are independent", (await jobs.readCheckpoint(env, "backfill", "chain:10")).state === "absent");
}

/* ---------- work items: leases, fairness, backoff, parking ---------- */
{
  const env = freshEnv();
  const T = 1_800_000_000_000;
  // Account A watches 20 wallets, account B one; all due.
  for (let i = 0; i < 20; i++) await jobs.upsertWorkItem(env, "rescore", "wallet", `0xa${String(i).padStart(2, "0")}`, { partition: "acct:A", dueAt: T - 1000 + i, now: T - 5000 });
  await jobs.upsertWorkItem(env, "rescore", "wallet", "0xb00", { partition: "acct:B", dueAt: T, now: T - 5000 });
  const seedAgain = await jobs.upsertWorkItem(env, "rescore", "wallet", "0xb00", { partition: "acct:B", dueAt: T + 999, now: T });
  const bRow = await env.HEALTH_DB.prepare("SELECT due_at FROM work_items WHERE subject_id = '0xb00'").first();
  check("seeding is idempotent and keeps an existing item's schedule", !seedAgain.changed && bRow.due_at === T, bRow);

  const first = await jobs.claimDue(env, "rescore", { limit: 2, owner: "inv-1", now: T });
  check("fairness: the single wallet of account B is served in the first cycle alongside account A",
    first.items.length === 2 && first.items.some((i) => i.subject_id === "0xb00") && first.items.some((i) => i.partition_key === "acct:A"),
    first.items.map((i) => i.subject_id));

  // One claim per tick: account A (20 older items) and account C (one newer
  // item) alternate instead of A taking twenty ticks in a row.
  {
    const envF = freshEnv();
    for (let i = 0; i < 20; i++) await jobs.upsertWorkItem(envF, "rescore", "wallet", `0xa${String(i).padStart(2, "0")}`, { partition: "acct:A", dueAt: T - 100_000 + i });
    await jobs.upsertWorkItem(envF, "rescore", "wallet", "0xc00", { partition: "acct:C", dueAt: T - 10 });
    const served = [];
    for (let tick = 0; tick < 4; tick++) {
      const { items } = await jobs.claimDue(envF, "rescore", { limit: 1, owner: `t${tick}`, now: T + tick * 900_000 });
      served.push(items[0].partition_key);
      await jobs.completeItem(envF, items[0], { ok: true, now: T + tick * 900_000, nextDueAt: T + 86400_000 });
    }
    check("one claim per tick: a partition is not served twice in a row while another has a due item",
      served.slice(0, 2).includes("acct:C") && served[0] !== served[1], served);
  }

  const second = await jobs.claimDue(env, "rescore", { limit: 50, owner: "inv-2", now: T });
  const overlap = second.items.filter((i) => first.items.some((f) => f.subject_id === i.subject_id));
  check("overlapping invocations never lease the same item", overlap.length === 0 && second.items.length === 19, { overlap, n: second.items.length });

  // A completion from someone who no longer holds the lease is refused.
  const item = first.items.find((i) => i.subject_id === "0xb00");
  const stolen = await jobs.completeItem(env, { ...item, lease_owner: "inv-x" }, { ok: true, now: T + 1 });
  check("only the lease holder can complete an item", !stolen.completed);

  // Expired leases are reclaimable.
  const later = await jobs.claimDue(env, "rescore", { limit: 50, owner: "inv-3", now: T + jobs.DEFAULTS.itemLeaseMs });
  check("an expired lease is reclaimed by the next invocation", later.items.length === 21, later.items.length);

  // Backoff: each failure pushes due_at further, capped; park after N.
  const env2 = freshEnv();
  await jobs.upsertWorkItem(env2, "rescore", "wallet", "0xbad", { partition: "acct:C", dueAt: T });
  await jobs.upsertWorkItem(env2, "rescore", "wallet", "0xgood", { partition: "acct:C", dueAt: T + 1 });
  const backoff = { baseMs: 60_000, capMs: 8 * 60_000, jitter: 0.2 };
  let now = T;
  const delays = [];
  let parked = null;
  const ticks = [];
  for (let tick = 0; tick < 12; tick++) {
    const { items } = await jobs.claimDue(env2, "rescore", { limit: 1, owner: `tick-${tick}`, now });
    ticks.push(items.map((i) => i.subject_id)[0] || "-");
    for (const it of items) {
      if (it.subject_id === "0xbad") {
        await jobs.completeItem(env2, it, { ok: false, errorClass: "rate_limited", now, parkAfter: 5, backoff, rand: () => 0 });
        const r = await env2.HEALTH_DB.prepare("SELECT * FROM work_items WHERE subject_id = '0xbad'").first();
        delays.push(r.due_at - now);
        if (r.state === "failed_parked") parked = r;
      } else {
        await jobs.completeItem(env2, it, { ok: true, now, nextDueAt: now + 20 * 3600_000 });
      }
    }
    now += 15 * 60_000;
  }
  check("a failing subject never blocks the healthy one: both are attempted in the first two ticks",
    ticks[0] !== ticks[1] && ticks.slice(0, 2).includes("0xgood") && ticks.slice(0, 2).includes("0xbad"), ticks);
  check("each failure moves the next attempt later, up to the cap",
    delays.every((d, i) => i === 0 || d >= delays[i - 1]) && Math.max(...delays) <= backoff.capMs && delays[0] === backoff.baseMs, delays);
  check("parked after the configured consecutive failures, with a visible reason",
    parked && parked.attempts === 5 && /5 consecutive failures; last: rate_limited/.test(parked.parked_reason), parked);
  const afterPark = await jobs.claimDue(env2, "rescore", { limit: 5, owner: "x", now: now + 365 * 86400_000 });
  check("a parked item is never claimed", !afterPark.items.some((i) => i.subject_id === "0xbad"), afterPark.items);
  await jobs.unparkItem(env2, "rescore", "wallet", "0xbad", { now });
  const re = await jobs.claimDue(env2, "rescore", { limit: 5, owner: "y", now });
  await jobs.completeItem(env2, re.items.find((i) => i.subject_id === "0xbad"), { ok: true, now, nextDueAt: now + 1 });
  const healed = await env2.HEALTH_DB.prepare("SELECT * FROM work_items WHERE subject_id = '0xbad'").first();
  check("success after failures resets the streak", healed.state === "succeeded" && healed.attempts === 0 && healed.total_attempts === 6 && healed.last_error_class === null, healed);

  const j = [0, 0.5, 1].map((r) => jobs.backoffMs(3, { baseMs: 1000, capMs: 1e9, jitter: 0.2 }, () => r));
  check("backoffMs: base·2^(n-1) with downward jitter only", JSON.stringify(j) === JSON.stringify([4000, 3600, 3200]), j);
}

/* ---------- old schema / rollback ---------- */
{
  const env = freshEnv();
  for (const t of NEW_TABLES) await env.HEALTH_DB.exec(`DROP TABLE ${t}`);
  const origError = console.error; let logged = 0; console.error = () => { logged++; };
  const b = await jobs.beginRun(env, "rescore");
  const f = await jobs.finishRun(env, b, { outcome: "ok" });
  const c = await jobs.readCheckpoint(env, "x", "y");
  const q = await jobs.claimDue(env, "x", { owner: "o" });
  let ran = false;
  const r = await jobs.withJobRun(env, "rescore", async () => { ran = true; return { ok: true }; });
  console.error = origError;
  check("without the tables (old schema or rolled back) every call reports unavailable instead of throwing",
    !b.available && !f.available && !c.available && !q.available, { b, f, c, q });
  check("without the tables withJobRun still runs the job", ran && r.ok);
  check("the missing-table condition is logged", logged > 0);
  let other = false;
  try { await jobs.beginRun({ HEALTH_DB: { prepare() { throw new Error("D1_ERROR: disk I/O"); } } }, "x"); } catch { other = true; }
  check("errors other than a missing table are not swallowed", other);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} job-state checks passed`);
process.exit(failed.length ? 1 : 0);
