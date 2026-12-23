/* Lane admission inside the scheduled ingest and backfill loops (#144, #145).
 *
 * runScheduledIngest and runBackfillTick take an optional
 * opts.admission = { store, policy }. Checked on the D1 shim with a counting
 * fixture adapter:
 *   - without admission, nothing changes;
 *   - forward ingestion stops at the background cap and leaves the customer
 *     reserve; the refused page is not fetched and is not an attempt;
 *   - customer pressure in the window sheds ingestion before any call;
 *   - backfill stops at its share and resumes from its checkpoint in the
 *     next window, with no gap recorded;
 *   - admission delays work but never changes data: staging rows after
 *     enough windows are byte-identical to a run without admission;
 *   - an adapter that throws is still charged; an unavailable ledger
 *     refuses background work (fail closed);
 *   - the shared D1 ledger rows coexist with ingest checkpoints.
 * Synthetic data only; the adapter makes no network call.
 */
import { D1, KV } from "./d1.mjs";
import { runScheduledIngest, ingestStatus } from "../worker/handlers/ingest.js";
import { planBackfill, controlBackfill, runBackfillTick, backfillFindings } from "../worker/lib/backfill.js";
import { readCheckpoint, advanceCheckpoint } from "../worker/lib/jobs.js";
import {
  policy, memoryStore, reserve, d1LedgerStore, opId, admitCall, settleCall, REASONS, LEDGER_JOB,
} from "../worker/lib/workload-isolation.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + String(JSON.stringify(detail)).slice(0, 1200)));
}
const quiet = async (fn) => {
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, { log, warn, error }); }
};

const T = 1_800_000_020_000; // 20 s into a 60 s window
const W = 60_000;
const PAGES = 4; // pages per partition

// Counting fixture adapter: PAGES pages per partition, one call per page.
function makeAdapter({ throwOn = null } = {}) {
  const calls = [];
  return {
    calls,
    costPerPage: 1,
    async fetchObservations(source, partition, cursor) {
      const page = Number(cursor ?? 1);
      calls.push(`${source}:${partition}:${page}`);
      if (throwOn && throwOn(source, partition, page)) throw new Error("fixture adapter threw");
      const at = 1_799_999_000_000;
      return {
        observations: [{ subject_id: `${partition}:s${page}`, quantity: "spot_price_usd", value: `${page}.00`, unit: "USD", status: "observed", observed_at: at }],
        nextCursor: page < PAGES ? String(page + 1) : null,
        asOf: at, status: "ok", subrequests: 1,
      };
    },
  };
}
const envOf = (extra = {}) => ({ HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ENVIRONMENT: "production", INGEST_ENABLED: "1", INGEST_MAX_PAGES: "50", INGEST_SUBREQUEST_BUDGET: "100", ...extra });
const sources = [{ source_id: "prov-a", adapter: "fx", partitions: ["p1", "p2", "p3"] }];
const POL = policy({ providers: { "prov-a": { limit: 10 } } }); // reserve 4, background 6, backfill 3, pressure 3
const ingest = (env, adapter, now, admission) => quiet(() => runScheduledIngest(env, {}, { adapters: { fx: adapter }, sources, now, backfill: false, ...(admission ? { admission } : {}) }));
const staging = async (env) => (await env.HEALTH_DB.prepare("SELECT source_id, subject_id, quantity, value, observed_at FROM ingest_staging ORDER BY subject_id, observed_at").all()).results;
const ingestCp = async (env, key) => { const c = await readCheckpoint(env, "ingest", key); return c.state === "present" ? JSON.parse(c.cursor) : null; };

/* ---------- 1. without admission: unchanged ---------- */
const base = envOf();
const baseAdapter = makeAdapter();
// Forward ingestion polls: a completed partition is read again next tick, so
// the comparison is one full pass (one unthrottled tick).
const baseRun = await ingest(base, baseAdapter, T);
const baseRows = await staging(base);
check("without admission: every partition is read to the end (3 × 4 pages), as before", baseAdapter.calls.length === 12 && baseRows.length === 12, { calls: baseAdapter.calls.length, rows: baseRows.length });
check("runScheduledIngest's report has no lane reasons when admission is off", !JSON.stringify(baseRun).includes("lane:"));

/* ---------- 2. forward ingestion stops at the background cap ---------- */
{
  const env = envOf();
  const adapter = makeAdapter();
  const admission = { store: memoryStore(), policy: POL };
  const r = await ingest(env, adapter, T, admission);
  const laneReasons = r.partitions?.filter((p) => String(p.reason).startsWith("lane:")) ?? [];
  check("ingest under admission makes exactly `background` (6) calls in one window", adapter.calls.length === 6, adapter.calls);
  check("the next page is refused as customer_reserve_protected and not fetched", laneReasons.length >= 1 && laneReasons[0].reason === "lane:" + REASONS.RESERVE_PROTECTED, r.partitions);
  const cps = await Promise.all(["prov-a:p1", "prov-a:p2", "prov-a:p3"].map((k) => ingestCp(env, k)));
  check("a refused page is not an attempt: no partition is backing off or failing", cps.every((c) => !c || (!(c.attempts > 0) && c.next_attempt_at == null && c.failing_since == null)), cps);
  const win = await admission.store.get(`w:prov-a:${Math.floor(T / W)}`);
  check("the ledger booked exactly 6 ingest calls, none held open", win.spent.ingest === 6 && Object.keys(win.holds).length === 0, win);
  // A customer can still use the reserve in that window.
  const cus = await reserve(admission.store, POL, { op_id: "cus:after-ingest", lane: "customer", provider: "prov-a", cost: 4, now: T + 1 }, { origin: "request" });
  check("after ingestion, the customer reserve (4) is still fully available", cus.admitted, cus);

  // Next window: the half-read partition resumes from its cursor, then the
  // never-ingested one; the pass completes with the remaining 6 pages.
  await ingest(env, adapter, T + W, admission);
  const rows = await staging(env);
  check("admission delays but never changes data: staging rows are byte-identical to the run without admission",
    JSON.stringify(rows) === JSON.stringify(baseRows), { rows: rows.length, base: baseRows.length });
  check("one full pass over two windows: 12 calls for 12 distinct pages, none refetched", adapter.calls.length === 12 && new Set(adapter.calls).size === 12, adapter.calls);
}

/* ---------- 3. customer pressure sheds ingestion before any call ---------- */
{
  const env = envOf();
  const adapter = makeAdapter();
  const admission = { store: memoryStore(), policy: POL };
  await reserve(admission.store, POL, { op_id: "cus:busy", lane: "customer", provider: "prov-a", cost: 3, now: T }, { origin: "request" });
  const r = await ingest(env, adapter, T + 1, admission);
  check("customer use at the pressure threshold: ingestion makes no call this window", adapter.calls.length === 0, adapter.calls);
  check("…and reports shed_for_customer_pressure", r.partitions?.some((p) => p.reason === "lane:" + REASONS.CUSTOMER_PRESSURE), r.partitions);
  await ingest(env, adapter, T + W, admission);
  check("…and resumes in the next window", adapter.calls.length === 6, adapter.calls.length);
}

/* ---------- 4. backfill stops at its share and resumes ---------- */
{
  const env = envOf();
  const adapter = makeAdapter();
  const admission = { store: memoryStore(), policy: POL };
  await planBackfill(env, { id: "bf-lane", source_id: "prov-a", adapter: "fx", partitions: ["h1"], pages_per_invocation: 4, pages_hint: PAGES, gap_after: 2, rewind_pages: 0 }, { now: T, adapters: { fx: adapter } });
  await controlBackfill(env, "bf-lane", "start", { now: T });
  const r1 = await quiet(() => runBackfillTick(env, { adapters: { fx: adapter }, budget: 100, now: T, admission }));
  const part = r1.plans.find((p) => p.partition === "h1");
  check("backfill under admission fetches its share (3 pages) and stops", adapter.calls.length === 3 && part?.lane_refused === REASONS.BACKFILL_SHARE, { calls: adapter.calls, part });
  const r2 = await quiet(() => runBackfillTick(env, { adapters: { fx: adapter }, budget: 100, now: T + W, admission }));
  const findings = await backfillFindings(env, "bf-lane");
  const missing = findings.findings.filter((f) => f.kind === "missing");
  check("the next window resumes at page 4 from the checkpoint and finishes; no page refetched", JSON.stringify(adapter.calls) === JSON.stringify(["prov-a:h1:1", "prov-a:h1:2", "prov-a:h1:3", "prov-a:h1:4"]), adapter.calls);
  check("a lane refusal is not a gap: no missing pages recorded", missing.length === 0, findings);
  check("the plan completes", findings.status === "completed", findings.status);
}

/* ---------- 5. forward ingestion first, backfill on what is left ---------- */
{
  const env = envOf();
  const adapter = makeAdapter();
  const admission = { store: memoryStore(), policy: POL };
  await planBackfill(env, { id: "bf-both", source_id: "prov-a", adapter: "fx", partitions: ["h1"], pages_per_invocation: 4, pages_hint: PAGES, gap_after: 2, rewind_pages: 0 }, { now: T, adapters: { fx: adapter } });
  await controlBackfill(env, "bf-both", "start", { now: T });
  const r = await quiet(() => runScheduledIngest(env, {}, { adapters: { fx: adapter }, sources, now: T, admission }));
  const fwd = adapter.calls.filter((c) => !c.includes(":h1:")).length, bf = adapter.calls.filter((c) => c.includes(":h1:")).length;
  check("one tick with both: forward ingestion takes the background cap (6) and backfill gets nothing this window", fwd === 6 && bf === 0, { fwd, bf, backfill: r.backfill });
  const win = await admission.store.get(`w:prov-a:${Math.floor(T / W)}`);
  check("the window never exceeds limit − reserve for background work", win.spent.ingest + win.spent.backfill <= 6, win.spent);
}

/* ---------- 6. adapter throws; ledger unavailable ---------- */
{
  const env = envOf();
  const adapter = makeAdapter({ throwOn: (s, p, page) => p === "p1" && page === 1 });
  const admission = { store: memoryStore(), policy: POL };
  await ingest(env, adapter, T, admission);
  const win = await admission.store.get(`w:prov-a:${Math.floor(T / W)}`);
  check("an adapter that throws is still charged (the call may have been spent)", win.spent.ingest === adapter.calls.length && adapter.calls.includes("prov-a:p1:1"), { spent: win.spent, calls: adapter.calls });

  const envB = envOf();
  const adB = makeAdapter({ throwOn: (s, p) => p === "h1" });
  const admB = { store: memoryStore(), policy: POL };
  await planBackfill(envB, { id: "bf-throw", source_id: "prov-a", adapter: "fx", partitions: ["h1"], pages_per_invocation: 4, pages_hint: PAGES, gap_after: 2, rewind_pages: 0 }, { now: T, adapters: { fx: adB } });
  await controlBackfill(envB, "bf-throw", "start", { now: T });
  await quiet(() => runBackfillTick(envB, { adapters: { fx: adB }, budget: 100, now: T, admission: admB }));
  const winB = await admB.store.get(`w:prov-a:${Math.floor(T / W)}`);
  check("a backfill adapter that throws is charged and leaves no hold open", winB.spent.backfill === 1 && Object.keys(winB.holds).length === 0 && adB.calls.length === 1, { winB, calls: adB.calls });

  const env2 = envOf();
  const adapter2 = makeAdapter();
  const down = { store: d1LedgerStore(env2, { readCheckpoint: async () => ({ available: false }), advanceCheckpoint }), policy: POL };
  const r = await ingest(env2, adapter2, T, down);
  check("ledger unavailable: background ingestion is refused before any call (fail closed)", adapter2.calls.length === 0 && r.partitions?.some((p) => p.reason === "lane:" + REASONS.LEDGER_UNAVAILABLE), r.partitions);
  const cps = await Promise.all(["prov-a:p1", "prov-a:p2", "prov-a:p3"].map((k) => ingestCp(env2, k)));
  check("…and no partition is marked failing", cps.every((c) => !c || !(c.attempts > 0)), cps);
}

/* ---------- 7. the shared D1 ledger beside ingest checkpoints ---------- */
{
  const env = envOf();
  const adapter = makeAdapter();
  const admission = { store: d1LedgerStore(env, { readCheckpoint, advanceCheckpoint }), policy: POL };
  await ingest(env, adapter, T, admission);
  const jobs = (await env.HEALTH_DB.prepare("SELECT job, COUNT(*) AS n FROM job_checkpoints GROUP BY job ORDER BY job").all()).results;
  check("with the D1 ledger: 6 calls, and lane-ledger rows sit beside ingest checkpoints", adapter.calls.length === 6 && jobs.some((j) => j.job === LEDGER_JOB) && jobs.some((j) => j.job === "ingest"), jobs);
  const status = await ingestStatus(env, sources, { fx: adapter });
  check("ingestStatus still reads the ingest partitions only", JSON.stringify(status).includes("prov-a:p1") && !JSON.stringify(status).includes("w:prov-a"), status);
}

/* ---------- 8. helpers ---------- */
{
  check("admitCall without admission returns null (callers proceed unchanged)", (await admitCall(null, { lane: "ingest", provider: "prov-a", cost: 1, now: T, op: "ingest:x" })) === null);
  check("settleCall is a no-op without admission or for a refused decision",
    (await settleCall(null, { admitted: true }, { now: T, used: 1 })) === null && (await settleCall({ store: memoryStore(), policy: POL }, { admitted: false }, { now: T, used: 1 })) === null);
  const id = opId("ingest", "Prov-A:P1", "page/2", T);
  check("opId makes a valid, lower-case, bounded id from any parts", /^[a-z0-9][a-z0-9:._-]{2,127}$/.test(id) && id === `ingest:prov-a:p1:page-2:${T}` && opId("x".repeat(300)).length === 128, id);
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
