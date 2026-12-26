/* Partial backfills and concurrent scheduled jobs on real workerd D1 (#145, #144, #197).
 *
 * test/backfill.mjs covers the backfill states on a node:sqlite D1. This suite
 * runs the same production modules through withJobRun() and
 * runScheduledIngest(), on workerd's own D1 (Miniflare, persisted to a
 * temporary folder) with every migration, and compares each recovery with an
 * uninterrupted run:
 *
 *   1. every storage call of a backfill tick fails once, before it acts and
 *      after it acted (a lost reply): later ticks reach the same rows;
 *   2. a run is killed inside a page, then a cold restart: the partition is
 *      taken over only after its lease, at the page it had reached;
 *   3. two scheduled jobs overlap, each with forward work and a backfill;
 *   4. forward work spends the budget first; the backfill gets what is left;
 *   5. a source is withdrawn half way, and later listed again;
 *   6. a page that stays unavailable is a recorded gap, and the partition's
 *      stored rows stay as they were;
 *   7. the run's own cost record agrees with the rows in the database.
 *
 * Offline; synthetic data only.
 *   node test/workerd-backfill-recovery.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as H from "../scripts/workerd-harness.mjs";
import { runScheduledIngest } from "../worker/handlers/ingest.js";
import { withJobRun } from "../worker/lib/jobs.js";
import { planBackfill, controlBackfill, backfillReport, exportRows } from "../worker/lib/backfill.js";

let pass = 0, total = 0;
const check = (name, ok, detail) => { total++; if (ok) pass++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail)?.slice(0, 900)}`}`); };
// Runs overlap here, so the console is muted by a counter, not swapped per run.
let muted = 0;
for (const k of ["log", "warn", "error"]) { const real = console[k].bind(console); console[k] = (...a) => { if (!muted) real(...a); }; }
const quiet = async (fn) => { muted++; try { return await fn(); } finally { muted--; } };
globalThis.fetch = async (u) => { throw new Error("fail-closed: unexpected fetch " + u); };

const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "workerd-backfill-"));
async function boot() {
  const mf = new Miniflare(convertV4MiniflareOptions({
    ...H.OFFLINE_RUNTIME_OPTIONS, name: "backfill", modules: true,
    script: "export default { fetch() { return new Response('backfill recovery'); } };",
    compatibilityDate: H.readProdConfig().compatibility_date,
    d1Databases: { HEALTH_DB: "local-health-db" },
    resourcePersistencePath: STATE, outboundService: () => new Response("outbound disabled", { status: 503 }),
  }));
  await mf.ready;
  return { mf, db: await mf.getD1Database("HEALTH_DB") };
}

/* ---------- one synthetic source: PAGES pages of 2 envelopes per partition ---------- */
const T = Date.UTC(2026, 11, 1), MIN = 60e3, DAY = 86400e3, LEASE = 5 * MIN + 1, PAGES = 4;
const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
const row = (source, partition, n, k) => ({ envelope: {
  evidence_type: "market_feed", sub_kind: "spot_price", source_id: source, licence_id: "synthetic-v1", raw_ref: null, locator: "fixture:backfill",
  subject_id: `synthetic-${partition}-${k}`, dataset: "price_usd", observed_at: iso(T - (PAGES + 1 - n) * DAY), unit: "USD", status: "observed", value: `${n}${k}.25`,
} });
function feed({ hang = null, down = () => false } = {}) {
  const a = { id: "env", costPerPage: 1, calls: [], async fetchObservations(source, partition, cursor) {
    const n = Number(cursor ?? 1), key = `${source}/${partition}:${n}`;
    a.calls.push(key);
    if (hang?.(n)) return new Promise(() => {});
    if (down(n)) return { observations: [], nextCursor: String(n), asOf: null, status: "unavailable", reason: "http_503", subrequests: 1 };
    return { observations: [1, 2].map((k) => row(source, partition, n, k)), nextCursor: n < PAGES ? String(n + 1) : null, asOf: T - (PAGES + 1 - n) * DAY, status: "ok", subrequests: 1 };
  } };
  return a;
}

/* ---------- D1 that fails at one chosen call ---------- */
function faulty(real, { at = 0, after = false } = {}) {
  const s = { calls: 0, fired: null };
  const hit = async (what, act) => {
    const mine = ++s.calls === at;
    if (mine) s.fired = what;
    if (mine && !after) throw new Error("fixture: storage unavailable");
    const r = await act();
    if (mine) throw new Error("fixture: reply lost");
    return r;
  };
  const RAW = Symbol("raw");
  const wrap = (st) => ({ [RAW]: st, bind: (...a) => wrap(st.bind(...a)), first: (...a) => hit("first", () => st.first(...a)), all: () => hit("all", () => st.all()), run: () => hit("run", () => st.run()) });
  return { s, db: { prepare: (sql) => wrap(real.prepare(sql)), batch: (list) => hit("batch", () => real.batch(list.map((x) => x[RAW]))) } };
}

const envOf = (db, extra = {}) => ({ HEALTH_DB: db, ENVIRONMENT: "production", INGEST_ENABLED: "1", INGEST_SUBREQUEST_BUDGET: "50", ...extra });
// The source is listed for backfill only unless it has forward partitions.
const listed = (id, partitions = []) => ({ source_id: id, adapter: "env", sink: "contract", partitions });
async function rawJob(db, adapter, sources, now, extra) {
  const env = envOf(db, extra);
  try { return await withJobRun(env, "ingest", (run) => runScheduledIngest(env, {}, { adapters: { env: adapter }, sources, now, run }), { now, clock: () => now }); }
  catch (e) { return { outcome: "threw", error: e.message }; }
}
const job = (...a) => quiet(() => rawJob(...a));
async function plan(db, id, source, extra = {}) {
  await planBackfill(envOf(db), { id, source_id: source, adapter: "env", sink: "contract", partitions: ["a", "b"], pages_per_invocation: 2, pages_hint: PAGES, gap_after: 2, rewind_pages: 0, ...extra }, { now: T, adapters: { env: feed() } });
  await controlBackfill(envOf(db), id, "start", { now: T });
}
// Storage waits a lease, or a backoff, before a partition is taken again.
async function finish(db, id, adapter, sources, from, max = 12) {
  let n = 0;
  while ((await backfillReport(envOf(db), id)).status === "running" && n < max) { n++; await job(db, adapter, sources, from + n * (LEASE + 30 * MIN)); }
  return { n, rep: await backfillReport(envOf(db), id) };
}
const norm = async (db, id) => (await exportRows(envOf(db), id, { sink: "contract" })).replaceAll(id, "SRC").replace(/[0-9a-f]{64}/g, "HASH").replace(/"obs_key":"[^"]*"/g, '"obs_key":""');
const sorted = (text) => JSON.stringify(JSON.parse(text).map((r) => JSON.stringify(r)).sort());
const stored = async (db, id) => sorted(await norm(db, id));
const lastRun = async (db) => db.prepare("SELECT * FROM job_runs ORDER BY id DESC LIMIT 1").first();
const countRows = async (db) => Number(await db.prepare("SELECT COUNT(*) AS n FROM observations").first("n"));

let rt = await boot();
try {
  const mig = await H.applyMigrations(rt.db, H.migrationFiles());
  check("every migration applies on workerd D1", !mig.failedAt && mig.applied.length === H.migrationFiles().length, mig.failedAt);

  /* ---------- the run every recovery is compared with ---------- */
  const clean = feed();
  await plan(rt.db, "clean", "src-clean");
  const first = await job(rt.db, clean, [listed("src-clean")], T + MIN);
  const c = await finish(rt.db, "clean", clean, [listed("src-clean")], T);
  const want = await stored(rt.db, "src-clean");
  check(`an uninterrupted backfill reads ${2 * PAGES} pages once each and stores ${4 * PAGES} rows`, first.outcome === "ok" && c.rep.status === "completed" && c.rep.rows === 4 * PAGES && JSON.parse(want).length === 4 * PAGES && clean.calls.length === 2 * PAGES && new Set(clean.calls).size === 2 * PAGES, [first, c, clean.calls]);

  /* ---------- 1. every storage call of a tick fails once ---------- */
  const single = { partitions: ["a"] }, cf = faulty(rt.db), one1 = feed();
  await plan(rt.db, "one", "src-one", single);
  await job(cf.db, one1, [listed("src-one")], T + MIN);
  const ops = cf.s.calls;
  await finish(rt.db, "one", one1, [listed("src-one")], T);
  const wantOne = await stored(rt.db, "src-one");
  for (const after of [false, true]) {
    const wrong = [], kinds = {}, broken = [], quietOk = [];
    const one = async (at) => {
      const id = `${after ? "lost" : "fail"}-${at}`, src = `src-${id}`, a = feed();
      await plan(rt.db, id, src, single);
      const f = faulty(rt.db, { at, after });
      const r = await job(f.db, a, [listed(src)], T + MIN);
      kinds[f.s.fired] = (kinds[f.s.fired] || 0) + 1;
      // A tick whose partition failed is not a success of the job.
      if (r.backfill?.plans?.some((x) => x.error) && r.outcome === "ok") quietOk.push([at, f.s.fired]);
      if (r.outcome === "threw") broken.push([at, f.s.fired, r.error]);
      const { n, rep } = await finish(rt.db, id, a, [listed(src)], T + MIN);
      if (rep.status !== "completed" || rep.gaps.length || rep.rows > 2 * PAGES || await stored(rt.db, src) !== wantOne) wrong.push([at, f.s.fired, r.outcome, rep.status, n, rep.gaps.length, rep.rows, JSON.parse(await stored(rt.db, src)).length]);
    };
    // Each case has its own source and plan, so a few can run side by side.
    let next = 0;
    await Promise.all(Array.from({ length: 6 }, async () => { while (next < ops) await one(++next); }));
    const what = after ? "acts and its reply is lost" : "fails before it acts";
    check(`each of the ${ops} storage calls of a tick ${what}: later ticks complete the backfill with the same rows and no gap`, wrong.length === 0, wrong);
    check("…and a tick in which the only partition failed is never recorded as ok", quietOk.length === 0, quietOk);
    check(`…reads, writes and batches were all hit (${JSON.stringify(kinds)})`, !kinds.null && kinds.batch > 0 && kinds.run > 0 && (kinds.first || 0) + (kinds.all || 0) > 0, { kinds, broken });
  }

  /* ---------- 2. killed inside a page, then a cold restart ---------- */
  {
    const unfinished = async () => Number(await rt.db.prepare("SELECT COUNT(*) AS n FROM job_runs WHERE finished_at IS NULL AND outcome IS NULL").first("n")), open = await unfinished();
    let kill = true; const a = feed({ hang: (n) => kill && n === 2 });
    await plan(rt.db, "killed", "src-killed", { partitions: ["a"], pages_per_invocation: 4 });
    void rawJob(rt.db, a, [listed("src-killed")], T + MIN);        // never returns
    for (let i = 0; i < 400 && a.calls.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    const before = (await backfillReport(envOf(rt.db), "killed")).partitions[0];
    await rt.mf.dispose(); rt = await boot(); kill = false;
    const early = await job(rt.db, a, [listed("src-killed")], T + 2 * MIN);
    check("a run killed inside page 2 has page 1 saved; before its lease ends no other run takes the partition", before.next_page === "2" && before.pages_done === 1 && a.calls.length === 2, [before, early, a.calls]);
    await job(rt.db, a, [listed("src-killed")], T + MIN + LEASE);
    const rep = await backfillReport(envOf(rt.db), "killed");
    check("after the cold restart and the lease it resumes at page 2, reads page 1 once, and completes", rep.status === "completed" && rep.rows === 2 * PAGES && a.calls.join() === ["1", "2", "2", "3", "4"].map((n) => `src-killed/a:${n}`).join(), [rep, a.calls]);
    check("…and the killed run is still an unfinished run, never a success", await unfinished() === open + 1, [open, await unfinished()]);
  }

  /* ---------- 3. two scheduled jobs at the same time ---------- */
  {
    const bad = [];
    for (let i = 0; i < 6; i++) {
      const src = `src-overlap-${i}`, id = `overlap-${i}`, a = feed();
      await plan(rt.db, id, src);
      const [x, y] = await Promise.all([1, 2].map(() => job(rt.db, a, [listed(src, ["live"])], T + MIN)));
      const { rep } = await finish(rt.db, id, a, [listed(src, ["live"])], T + MIN);
      const pagesOf = (p) => a.calls.filter((k) => k.startsWith(`${src}/${p}:`));
      const rows = JSON.parse(await exportRows(envOf(rt.db), src, { sink: "contract" }));
      const once = new Set(rows.map((r) => r.obs_key)).size === rows.length && rows.length === 6 * PAGES;
      if (rep.status !== "completed" || rep.rows !== 4 * PAGES || !once || pagesOf("a").length !== PAGES || pagesOf("b").length !== PAGES) bad.push([i, x.outcome, y.outcome, rep, rows.length, a.calls]);
    }
    check("two scheduled jobs at the same time: every backfill page is read once, and every observation, live or backfilled, is stored once", bad.length === 0, bad);
  }

  /* ---------- 4. forward work first; the backfill gets the rest ---------- */
  {
    const src = "src-budget", a = feed(), per = [];
    await plan(rt.db, "budget", src);
    const tick = async (n) => { const before = a.calls.length; const r = await job(rt.db, a, [listed(src, ["live"])], T + n * (LEASE + 30 * MIN), { INGEST_SUBREQUEST_BUDGET: String(PAGES) }); per.push([a.calls.length - before, a.calls.slice(before).filter((k) => k.includes("/live:")).length, r.backfill?.outcome]); };
    await tick(1);
    const starved = a.calls.every((k) => k.includes("/live:"));
    for (let n = 2; n <= 3; n++) await tick(n);
    check("forward work that spends the whole budget leaves none for the backfill, which stays running with nothing lost", starved && per.every(([all, live]) => all === PAGES && live === PAGES) && (await backfillReport(envOf(rt.db), "budget")).status === "running", per);
    const { rep } = await finish(rt.db, "budget", a, [listed(src)], T + DAY);
    check("…and once there is budget again it completes with the same rows", rep.status === "completed" && rep.rows === 4 * PAGES, rep);
  }

  /* ---------- 5. the source is withdrawn half way ---------- */
  {
    const src = "src-withdrawn", a = feed();
    await plan(rt.db, "withdrawn", src);
    await job(rt.db, a, [listed(src)], T + MIN, { INGEST_SUBREQUEST_BUDGET: "2" });
    const half = await stored(rt.db, src), calls = a.calls.length, results = [];
    for (const list of [[], [{ ...listed(src), enabled: false }]]) for (let i = 1; i <= 3; i++) results.push((await job(rt.db, a, list, T + i * DAY)).outcome);
    check("a source taken off the list, or switched off, is not asked again, and its stored rows stay", calls === 2 && a.calls.length === calls && await stored(rt.db, src) === half && JSON.parse(half).length === 4 && results.every((o) => o === "skipped"), [results, a.calls]);
    const { rep } = await finish(rt.db, "withdrawn", a, [listed(src)], T + 4 * DAY);
    check("…and listed again, the backfill goes on where it stopped and asks for no page twice", rep.status === "completed" && a.calls.length === 2 * PAGES && new Set(a.calls).size === 2 * PAGES && await stored(rt.db, src) === want, [rep, a.calls]);
  }

  /* ---------- 6. a page that stays unavailable ---------- */
  {
    const src = "src-gap", a = feed({ down: (n) => n === 3 });
    await plan(rt.db, "gap", src);
    const { rep } = await finish(rt.db, "gap", a, [listed(src)], T);
    const rows = JSON.parse(await stored(rt.db, src));
    check("a page that stays unavailable is a gap with its reason: the backfill is never reported complete, and no row stands in for it", rep.status === "completed_with_gaps" && rep.gaps.map((g) => `${g.partition}:${g.page}:${g.reason}`).sort().join() === "a:3:http_503,b:3:http_503" && rows.length === 4 * (PAGES - 1) && !rows.some((r) => r.includes("unavailable")), [rep, rows.length]);
    await plan(rt.db, "gap-again", src);
    const again = await finish(rt.db, "gap-again", feed(), [listed(src)], T + 9 * DAY);
    check("…and a second backfill adds only the missing rows", again.rep.status === "completed" && again.rep.rows === 4 && await stored(rt.db, src) === want, again.rep);
  }

  /* ---------- 7. the cost record ---------- */
  {
    const src = "src-cost", a = feed();
    await plan(rt.db, "cost", src);
    const seen = [];
    for (let i = 1; i <= 4; i++) {
      const rows = await countRows(rt.db), calls = a.calls.length;
      await job(rt.db, a, [listed(src, i === 1 ? ["live"] : [])], T + i * DAY);
      const r = await lastRun(rt.db), d = r.detail?.startsWith("{") ? JSON.parse(r.detail) : null;
      seen.push({ calls: a.calls.length - calls, used: r.subrequests_used, rows: await countRows(rt.db) - rows, detail: d ?? r.detail });
    }
    check("the run's row counts the requests and the rows of the backfill too, as many as the source and the database saw", seen.some((s) => s.rows > 0 && s.calls > 0) && seen.every((s) => s.calls === s.used && (s.calls === 0 || s.detail?.rows_written === s.rows)), seen);
  }
} finally {
  await rt.mf.dispose();
  fs.rmSync(STATE, { recursive: true, force: true });
}
console.log(`\n${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;
