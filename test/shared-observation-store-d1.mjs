// Shared observation jobs on D1 (#848; migration 0059, membership from 0056).
// Two tenants share one public read; projections stay per book; a book
// unlinked during a refresh is dropped without touching the other; the
// scheduler reserves capacity for risk alerts; the watchdog turns missed
// work into interruptions that no AI state can suppress; and a counted
// comparison of per-book polling against grouped collection at 100
// addresses × 20 assets (criterion 3).
//
// node:sqlite D1 shim over the real migrations. Every user, address, block
// and value is invented. The "source" is an in-process counter: no RPC, no
// Gateway, no billing, no inference.
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { D1PortfolioStore } from "../worker/lib/portfolio-store-d1.js";
import { D1MembershipStore } from "../worker/lib/membership-store-d1.js";
import { D1SharedObservationStore } from "../worker/lib/shared-observation-store-d1.js";
import { planTick, watchdog } from "../worker/lib/shared-observation.js";
import { loadDir, checkPopulatedUpgrade } from "./migrations-order.mjs";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const MIGRATION_NAME = "0059_shared_observations.sql";
const T0 = 1_780_000_000_000;
const MIN = 60e3, INTERVAL = 15 * MIN;
let now = T0;
let seed = 0;
const random = () => { const b = new Uint8Array(16); seed++; b[15] = seed & 255; b[14] = (seed >> 8) & 255; b[13] = (seed >> 16) & 255; return b; };
const hex = (n) => n.toString(16).padStart(40, "0");
const ADDR = (n) => "0x" + hex(n);
const SHARED = ADDR(0xa1);

async function fresh() {
  const db = new D1(MIGRATIONS);
  db.db.exec(`INSERT INTO users (id, primary_wallet, created_at, last_login_at) VALUES
    ('usr_a', '0x00000000000000000000000000000000000000a1', 1, 1), ('usr_b', '0x00000000000000000000000000000000000000b2', 1, 1),
    ('usr_c', '0x00000000000000000000000000000000000000c3', 1, 1)`);
  const clock = () => now;
  const ports = new D1PortfolioStore(db, { clock, random });
  const members = new D1MembershipStore(db, { clock, random });
  const store = new D1SharedObservationStore(db, members, { clock, random, interval_ms: INTERVAL });
  return { db, ports, members, store };
}
const count = (db, t, where = "1") => db.db.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${where}`).get().n;
async function book(ports, user, name) { return (await ports.createPortfolio(user, { name })).portfolio.portfolio_id; }
async function join(members, user, pid, address, extra = {}) {
  // A book holds only wallets the account already watches (#1024).
  await members.db.prepare("INSERT INTO subscriptions (user_id, tier, status, created_at, updated_at) VALUES (?, 'plus', 'active', 1, 1) ON CONFLICT DO NOTHING").bind(user).run();
  await members.db.prepare("INSERT INTO watched_wallets (id, user_id, wallet, created_at) VALUES (?, ?, ?, 1) ON CONFLICT DO NOTHING").bind(user + address, user, address.toLowerCase()).run();
  const v = (await members.loadBook(user, pid)).book.version;
  const r = await members.applyChange(user, pid, { op: "join", chain: 1, address, source: "watched", effective_at: now, known_at: now, ...extra }, { expected_version: v });
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r;
}
const fires = (obs) => obs.kind === "chain_read" && Number(obs.value?.hf) < 1;

/* ---------- criterion 1: two tenants, one public read, two isolated evaluations ---------- */
{
  now = T0;
  const { db, ports, members, store } = await fresh();
  const pa = await book(ports, "usr_a", "A"), pb = await book(ports, "usr_b", "B");
  await join(members, "usr_a", pa, SHARED);
  await join(members, "usr_a", pa, ADDR(0xaa));                       // A's private holding
  await join(members, "usr_b", pb, SHARED.toUpperCase().replace("0X", "0x"));
  await join(members, "usr_b", pb, ADDR(0xbb));                       // B's private holding
  await store.syncBook("usr_a", pa, { alerting: true });
  await store.syncBook("usr_b", pb);
  check("two tenants watching one address share one job; private holdings get their own", count(db, "shared_observation_jobs") === 3
    && db.db.prepare(`SELECT COUNT(*) n FROM shared_observation_subscriptions s JOIN shared_observation_jobs j USING (job_id) WHERE j.address = ?`).get(SHARED).n === 2);
  const cols = ["shared_observation_jobs", "shared_observations"].flatMap((t) => db.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name));
  check("jobs and observations have no tenant, book, rule or payer column", !cols.some((c) => /user|tenant|portfolio|book|rule|payer|plan/i.test(c)), cols);
  const job = db.db.prepare(`SELECT * FROM shared_observation_jobs WHERE address = ?`).get(SHARED);
  check("the shared job is in the alert lane because one subscriber alerts", job.lane === "risk_alert");
  const lease = await store.leaseTick({ capacity: 10 });
  check("every due job is leased once", lease.ok && lease.leased.length === 3);
  const rec = await store.recordObservation(job.job_id, { kind: "chain_read", height: 100, value: { hf: "0.9" } });
  const replay = await store.recordObservation(job.job_id, { kind: "chain_read", height: 100, value: { hf: "0.9" } });
  check("one reusable public observation; a replay converges on it", rec.ok && replay.obs_id === rec.obs_id && replay.replay && count(db, "shared_observations") === 1);
  const ctx = async (u) => u === "usr_a"
    ? { rules: [{ rule_id: "r_hf", permitted: true, fires }], ai: { authorized: true, payer_id: "pay_a", balance_nano: 5_000_000 } }
    : { rules: [{ rule_id: "r_hf", permitted: false, fires }], ai: { authorized: false } };
  const p = await store.projectObservation(rec.obs_id, ctx);
  const of = (pid) => p.outcomes.find((o) => o.book_id === pid);
  check("two isolated evaluations: A alerts under its own rule, B's unpermitted rule does not", of(pa).alerts.length === 1 && of(pb).alerts.length === 0, p.outcomes);
  check("the AI run request names A's own payer; B gets none", of(pa).ai_run?.payer_id === "pay_a" && of(pb).ai_run === null);
  await store.projectObservation(rec.obs_id, ctx);
  check("projecting twice writes nothing more", count(db, "shared_observation_projections") === 2);
  const fromA = await store.projectionsFor("usr_a", pa), crossed = await store.projectionsFor("usr_b", pa);
  check("each tenant reads only its own projection", fromA.length === 1 && fromA[0].alerts.length === 1 && crossed.length === 0);
  check("no payer was assigned to ingestion", !JSON.stringify(db.db.prepare(`SELECT * FROM shared_observations`).all()).includes("pay_"));
}

/* ---------- a partial read is not a complete one (#760, #848) ---------- */
{
  now = T0;
  const { ports, members, store } = await fresh();
  const pa = await book(ports, "usr_a", "A");
  await join(members, "usr_a", pa, SHARED); await store.syncBook("usr_a", pa, { alerting: true });
  const { leased: [job] } = await store.leaseTick({ capacity: 5 });
  const ruled = [];
  // A rule that treats an asset the read did not reach as gone.
  const gone = (o) => { ruled.push(o); return !o.value.held.includes("ast_eth"); };
  const ctx = async () => ({ rules: [{ rule_id: "r_gone", permitted: true, fires: gone }], ai: { authorized: true, payer_id: "pay_a", balance_nano: 9 } });
  const part = await store.recordObservation(job.job_id, { kind: "chain_read", height: 300, value: { held: [] }, partial: true });
  const p = (await store.projectObservation(part.obs_id, ctx)).outcomes[0];
  check("a partial read reaches no rule, raises no alert and starts no paid run", ruled.length === 0 && p.alerts.length === 0 && p.ai_run === null && p.ai_skipped === "partial_read", p);
  const full = await store.recordObservation(job.job_id, { kind: "chain_read", height: 300, value: { held: [] } });
  const f = (await store.projectObservation(full.obs_id, ctx)).outcomes[0];
  check("the complete read at the same height is a new observation and does alert", full.obs_id !== part.obs_id && f.alerts.length === 1 && f.ai_run?.payer_id === "pay_a", f);
  const seen = await store.projectionsFor("usr_a", pa);
  check("the owner's list says which observation was partial", seen.length === 2 && seen.find((x) => x.obs_id === part.obs_id).partial === true && seen.find((x) => x.obs_id === full.obs_id).partial === false, seen);
}

/* ---------- criterion 2: unlink one book during a refresh ---------- */
{
  now = T0;
  const { db, ports, members, store } = await fresh();
  const pa = await book(ports, "usr_a", "A"), pb = await book(ports, "usr_b", "B");
  await join(members, "usr_a", pa, SHARED); await join(members, "usr_b", pb, SHARED);
  await store.syncBook("usr_a", pa, { alerting: true }); await store.syncBook("usr_b", pb, { alerting: true });
  const { leased } = await store.leaseTick({ capacity: 5 });
  // While the read is in flight, A removes the address.
  const v = (await members.loadBook("usr_a", pa)).book.version;
  await members.applyChange("usr_a", pa, { op: "remove", chain: 1, address: SHARED, effective_at: now, known_at: now }, { expected_version: v });
  const rec = await store.recordObservation(leased[0].job_id, { kind: "chain_read", height: 200, value: { hf: "0.8" } });
  const ctx = async (u) => ({ rules: [{ rule_id: "r", permitted: true, fires }], ai: { authorized: true, payer_id: "pay_" + u.slice(4), balance_nano: 9 } });
  const p = await store.projectObservation(rec.obs_id, ctx);
  const a = p.outcomes.find((o) => o.book_id === pa), b = p.outcomes.find((o) => o.book_id === pb);
  check("the unlinked book's pending alert and AI run are rechecked and dropped", a.dropped === "not_subscribed_at_projection" && a.alerts.length === 0 && a.ai_run === null, a);
  check("the other book is not cancelled", b.alerts.length === 1 && b.ai_run?.payer_id === "pay_b", b);
  check("the drop is recorded with its reason", db.db.prepare(`SELECT outcome, dropped_reason FROM shared_observation_projections WHERE portfolio_id = ?`).get(pa).outcome === "dropped");
  const s = await store.syncBook("usr_a", pa);
  check("the next sync unsubscribes A; the job stays active for B", s.unsubscribed === 1 && (await store.job(leased[0].job_id)).active === 1);
  await ports.deletePortfolio("usr_b", pb);
  const sw = await store.sweepJobs();
  check("with no subscriber left the job is deactivated, not deleted", sw.deactivated === 1 && (await store.job(leased[0].job_id)).active === 0);
  check("the observation is kept as evidence after both books leave", count(db, "shared_observations") === 1
    && (() => { try { db.db.exec("DELETE FROM shared_observations"); return false; } catch (e) { return /evidence/.test(e.message); } })());
  check("a deleted book's projections go with it", count(db, "shared_observation_projections", `portfolio_id='${pb}'`) === 0);
  db.db.exec("DELETE FROM users WHERE id = 'usr_a'");
  check("deleting a user deletes their subscriptions and projections", count(db, "shared_observation_subscriptions", "user_id='usr_a'") === 0 && count(db, "shared_observation_projections", "user_id='usr_a'") === 0);
}

/* ---------- scheduler: reserved alert capacity, leases, partial reads, backoff ---------- */
{
  const jobs = [
    ...Array.from({ length: 6 }, (_, i) => ({ job_id: `obs_bg${i}`, lane: "background", next_due_at: T0 - 100 + i })),
    { job_id: "obs_al1", lane: "risk_alert", next_due_at: T0 }, { job_id: "obs_al2", lane: "risk_alert", next_due_at: T0 },
    { job_id: "obs_busy", lane: "background", next_due_at: T0 - 1000, lease_until: T0 + 1 },
  ];
  const plan = planTick(jobs, { now: T0, capacity: 4, alert_reserve: 2 });
  check("a background backlog cannot take the slots reserved for alerts", plan.run.filter((j) => j.lane === "risk_alert").length === 2 && plan.run.length === 4, plan.run);
  const quiet = planTick(jobs.filter((j) => j.lane !== "risk_alert"), { now: T0, capacity: 4, alert_reserve: 2 });
  check("with no alert due, background still keeps the reserve free", quiet.run.length === 2 && quiet.deferred.length === 4);
  check("a job under lease elsewhere is skipped", !plan.run.some((j) => j.job_id === "obs_busy") && !plan.deferred.some((j) => j.job_id === "obs_busy"));
  check("the plan is deterministic", JSON.stringify(planTick([...jobs].reverse(), { now: T0, capacity: 4, alert_reserve: 2 })) === JSON.stringify(plan));

  now = T0;
  const { ports, members, store } = await fresh();
  const pa = await book(ports, "usr_a", "A");
  for (let i = 1; i <= 3; i++) await join(members, "usr_a", pa, ADDR(0x100 + i));
  await store.syncBook("usr_a", pa);
  const [x, y] = await Promise.all([store.leaseTick({ capacity: 10 }), store.leaseTick({ capacity: 10 })]);
  const ids = [...x.leased, ...y.leased].map((j) => j.job_id);
  check("two schedulers on one tick never lease a job twice", ids.length === 3 && new Set(ids).size === 3, ids);
  const j0 = x.leased[0] || y.leased[0];
  await store.recordObservation(j0.job_id, { kind: "chain_read", height: 5, value: { hf: "1.5" }, partial: true });
  check("a partial read stays due now and does not count as success", (await store.job(j0.job_id)).next_due_at === now && (await store.job(j0.job_id)).last_success_at === null);
  const j1 = ids.find((id) => id !== j0.job_id);
  const f1 = await store.recordFailure(j1), f2 = await store.recordFailure(j1);
  check("failures back off, doubling", f1.next_due_at - now === 30e3 && f2.next_due_at - now === 60e3);
}

/* ---------- criterion 4: interruptions and alerts are never suppressed by AI state ---------- */
{
  now = T0;
  const { db, ports, members, store } = await fresh();
  const pa = await book(ports, "usr_a", "A"), pb = await book(ports, "usr_b", "B");
  await join(members, "usr_a", pa, SHARED); await join(members, "usr_b", pb, SHARED);
  await store.syncBook("usr_a", pa, { alerting: true }); await store.syncBook("usr_b", pb);
  const ctx = async (u) => u === "usr_a"
    ? { rules: [{ rule_id: "r", permitted: true, fires }], ai: { authorized: true, payer_id: "pay_a", balance_nano: 0 } }   // zero balance
    : { rules: [{ rule_id: "r", permitted: true, fires }], ai: { authorized: false } };                                  // assistant blocked
  const job = db.db.prepare(`SELECT job_id FROM shared_observation_jobs`).get().job_id;
  await store.leaseTick({ capacity: 5 });
  const rec = await store.recordObservation(job, { kind: "chain_read", height: 1, value: { hf: "0.7" } });
  const p = await store.projectObservation(rec.obs_id, ctx);
  check("a zero AI balance never suppresses the deterministic alert", p.outcomes.every((o) => o.alerts.length === 1) && p.outcomes.find((o) => o.book_id === pa).ai_skipped === "ai_balance_zero");
  check("a blocked assistant never suppresses it either", p.outcomes.find((o) => o.book_id === pb).alerts.length === 1 && p.outcomes.find((o) => o.book_id === pb).ai_run === null);
  const com = await store.recordObservation(job, { kind: "community", value: { posts: 400 } });
  const pc = await store.projectObservation(com.obs_id, async () => ({ rules: [], ai: { authorized: true, payer_id: "pay_x", balance_nano: 1e9 } }));
  check("community activity alone cannot create a paid run", pc.outcomes.every((o) => o.ai_run === null && o.ai_skipped === "community_activity_cannot_start_paid_run"));
  now += INTERVAL + 2 * MIN;                                 // no success since T0
  check("within the grace period nothing is flagged", (await store.watchdogTick(ctx, { grace_ms: 5 * MIN })).interruptions.length === 0);
  now += 10 * MIN;
  const w = await store.watchdogTick(ctx, { grace_ms: 5 * MIN });
  check("missed expected work becomes one monitoring interruption", w.interruptions.length === 1 && w.interruptions[0].new);
  check("it reaches every subscribed book, whatever its AI balance or assistant state",
    w.interruptions[0].outcomes.length === 2 && w.interruptions[0].outcomes.every((o) => o.alerts.some((a) => a.kind === "monitoring_interruption")));
  const again = await store.watchdogTick(ctx, { grace_ms: 5 * MIN });
  check("running the watchdog again in the same window adds nothing", again.interruptions[0].new === false && count(db, "shared_observations", "kind='interruption'") === 1);
  check("the pure watchdog ignores inactive and unsubscribed jobs", watchdog([{ job_id: "obs_x", active: 0, subscribers: 1, interval_ms: 1, created_at: 0 }, { job_id: "obs_y", active: 1, subscribers: 0, interval_ms: 1, created_at: 0 }], { now: 1e9 }).length === 0);
}

/* ---------- criterion 3: per-book polling vs grouped collection, 100 addresses × 20 assets ---------- */
// A counted model, not a measurement of any live provider. Three books hold
// 150 subscriptions over 100 distinct addresses. Each tick covers 600 blocks.
// Polling: one balance read per (subscription, asset). Grouped: one log-range
// read per job for all assets, split at max_range = 500 blocks. A fixed set of
// calls fails once (retried); one job fails twice in tick 2 (partial interval,
// re-read in tick 3: recovery overhead).
async function simulate() {
  now = T0; seed = 0;
  const { ports, members, store } = await fresh();
  const books = [["usr_a", 0, 60], ["usr_b", 40, 100], ["usr_c", 50, 80]]; // 60 + 60 + 30 = 150 subs, 100 distinct
  for (const [u, from, to] of books) {
    const pid = await book(ports, u, u);
    for (let i = from; i < to; i++) await join(members, u, pid, ADDR(0x1000 + i));
    await store.syncBook(u, pid, { alerting: u === "usr_a" });
  }
  const ASSETS = 20, BLOCKS = 600, MAX_RANGE = 500, TICKS = 3;
  const subs = books.reduce((n, [, f, t]) => n + (t - f), 0);
  const failOnce = new Set([7, 61, 133]);                              // call ordinals that fail once
  const grouped = { calls: 0, retries: 0, range_splits: 0, partial_intervals: 0, recovery_calls: 0, jobs: 0 };
  let ordinal = 0, flaky = null, recovering = new Set();
  for (let t = 1; t <= TICKS; t++) {
    const { leased } = await store.leaseTick({ capacity: 200, alert_reserve: 20 });
    if (t === 1) grouped.jobs = leased.length;
    if (t === 2) flaky = leased[3].job_id;
    for (const j of leased) {
      const pieces = Math.ceil(BLOCKS * (recovering.has(j.job_id) ? 2 : 1) / MAX_RANGE);
      grouped.range_splits += pieces - 1;
      let partial = false;
      for (let k = 0; k < pieces; k++) {
        const call = () => { ordinal++; grouped.calls++; if (recovering.has(j.job_id)) grouped.recovery_calls++; };
        call();
        const firstFails = failOnce.has(ordinal) || (t === 2 && j.job_id === flaky && k === 0);
        if (firstFails) {
          grouped.retries++; call();
          if (t === 2 && j.job_id === flaky && k === 0) { partial = true; break; }   // retry fails too
        }
      }
      if (partial) { grouped.partial_intervals++; recovering.add(j.job_id); await store.recordObservation(j.job_id, { kind: "chain_read", height: t * BLOCKS, value: { t }, partial: true }); }
      else { recovering.delete(j.job_id); await store.recordObservation(j.job_id, { kind: "chain_read", height: t * BLOCKS, value: { t } }); }
    }
    now += INTERVAL;
  }
  // Polling (per book, per asset) with the same three one-off failures. Its
  // partial intervals and recovery are not modelled, which favours polling.
  const polling = { calls: subs * ASSETS * TICKS, retries: failOnce.size, range_splits: 0, partial_intervals: 0, recovery_calls: 0 };
  polling.calls += polling.retries;
  return { grouped, polling, subs, distinct: grouped.jobs, ASSETS, flaky };
}
{
  const r1 = await simulate();
  const r2 = await simulate();
  console.log("criterion 3 model  " + JSON.stringify({ subscriptions: r1.subs, distinct_addresses: r1.distinct, assets: r1.ASSETS, polling: r1.polling, grouped: r1.grouped }));
  check("150 subscriptions over 100 addresses become 100 shared jobs", r1.distinct === 100 && r1.subs === 150);
  // 600 = 3 ticks × 100 jobs × 2 pieces; + 4 retries; − 1 piece the partial
  // tick never reached; + 1 piece for the 1,200-block recovery range.
  check("grouped collection: 3 × 100 × 2 range pieces, + 4 retries, − 1 unread piece, + 1 recovery piece", r1.grouped.calls === 604 && r1.grouped.retries === 4 && r1.grouped.range_splits === 301, r1.grouped);
  check("grouped collection makes about 15× fewer calls than per-book polling in this model", r1.polling.calls / r1.grouped.calls > 14);
  check("polling needs 150 × 20 × 3 balance reads plus retries", r1.polling.calls === 9000 + 3);
  check("partial intervals and recovery overhead are counted, not hidden", r1.grouped.partial_intervals === 1 && r1.grouped.recovery_calls === 3, r1.grouped);
  check("the comparison is deterministic over two runs", JSON.stringify(r1) === JSON.stringify(r2));
}

/* ---------- migration on a populated database ---------- */
{
  const files = loadDir(MIGRATIONS);
  check("the schema is in migrations/ as " + MIGRATION_NAME, files.some((f) => f.name === MIGRATION_NAME));
  const r = checkPopulatedUpgrade(files);
  const mine = r.steps.find((s) => s.name === MIGRATION_NAME);
  check("populated upgrade: 0059 applies after the earlier migrations with no lost row or changed probe", mine?.ok && !r.errors.length, { mine, errors: r.errors });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
