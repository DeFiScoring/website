/* Ingestion recovery on real workerd D1 and R2 (#144, #197, #199, #758).
 *
 * test/job-matrix.mjs and test/ingest-market-sink.mjs cover the failure states
 * on a node:sqlite D1 and an in-memory evidence store. This suite runs the
 * same production modules on workerd's own D1 and R2 (Miniflare, persisted to
 * a temporary folder), on every migration, and compares each recovery with an
 * uninterrupted run:
 *
 *   1. every storage call of a run fails once, before it acts and after it
 *      acted (a lost reply), and the next tick recovers;
 *   2. a run stopped by its budget resumes after a cold restart, without
 *      asking the source again for a page it already stored;
 *   3. two runs overlap;
 *   4. a response that echoes a key;
 *   5. more partitions than the budget covers, then an outage of every
 *      source: no partition starves and recovery sends no burst.
 *
 * After every run, also a failed one, each stored row must cite evidence that
 * R2 holds with the same hash. Offline; synthetic data only.
 *   node test/workerd-ingest-recovery.mjs
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as H from "../scripts/workerd-harness.mjs";
import { runScheduledIngest } from "../worker/handlers/ingest.js";
import { jsonFeedAdapter } from "../worker/lib/sources/json-feed.js";
import { marketRegistrations } from "../worker/lib/ingest-market-sink.js";
import { createR2EvidenceBucket, createD1EvidenceManifest, EVIDENCE_BUCKET_BINDING } from "../worker/lib/evidence-runtime.js";
import { evidenceCoverage } from "../worker/lib/raw-evidence.js";

let pass = 0, total = 0;
const check = (name, ok, detail) => { total++; if (ok) pass++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  →  ${JSON.stringify(detail)?.slice(0, 900)}`}`); };
// Runs overlap here, so the console is muted by a counter, not swapped per run.
let muted = 0;
for (const k of ["log", "warn", "error"]) { const real = console[k].bind(console); console[k] = (...a) => { if (!muted) real(...a); }; }
const quiet = async (fn) => { muted++; try { return await fn(); } finally { muted--; } };
globalThis.fetch = async (u) => { throw new Error("fail-closed: unexpected fetch " + u); };

const { Miniflare, convertV4MiniflareOptions } = await import(path.join(H.ROOT, "node_modules/miniflare/dist/src/index.js"));
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "workerd-ingest-"));
async function boot() {
  const mf = new Miniflare(convertV4MiniflareOptions({
    ...H.OFFLINE_RUNTIME_OPTIONS, name: "ingest", modules: true,
    script: "export default { fetch() { return new Response('ingest recovery'); } };",
    compatibilityDate: H.readProdConfig().compatibility_date,
    d1Databases: { HEALTH_DB: "local-health-db" }, r2Buckets: [EVIDENCE_BUCKET_BINDING],
    resourcePersistencePath: STATE, outboundService: () => new Response("outbound disabled", { status: 503 }),
  }));
  await mf.ready;
  return { mf, db: await mf.getD1Database("HEALTH_DB"), r2: await mf.getR2Bucket(EVIDENCE_BUCKET_BINDING) };
}

/* ---------- synthetic sources: 4 subjects, 2 per page, price and supply ---------- */
const NOW = Date.UTC(2026, 11, 1), OBS = NOW / 1000 - 60, N = 4;
const DATASETS = ["price", "supply:circulating"];
const subjectId = (i) => `ast_${String(i + 1).padStart(26, "0")}`;
const subjectsFor = (ids) => Array.from({ length: N }, (_, i) => ({ subject_type: "asset", subject_id: subjectId(i), provider_ids: Object.fromEntries(ids.map((s) => [s, `s-${i + 1}`])) }));
const source = (id, datasets = DATASETS) => jsonFeedAdapter({ source_id: id, base_url: `https://${id.replace(/[^a-z0-9]/g, "-")}.example/v1`, batch_size: 2, recorded: true, datasets });
function transport({ down = () => false, extra = null } = {}) {
  const t = async (req) => {
    t.calls.push(req.url);
    if (down()) return { status: 503, text: "" };
    const u = new URL(req.url), ids = u.searchParams.get("ids").split(","), price = u.pathname.endsWith("/price");
    return { status: 200, text: JSON.stringify({ feed: u.host, ...(extra?.() ?? {}), data: ids.map((id) => { const n = Number(id.slice(2)); return price ? { id, price: `${n}.25`, currency: "usd", ts: OBS } : { id, amount: `${n}000000000000000007`, decimals: 18, definition: "circulating", ts: OBS }; }) }) };
  };
  t.calls = [];
  return t;
}

/* ---------- storage that fails at one chosen call ---------- */
function faulty(rt, { at = 0, after = false } = {}) {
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
  const wrap = (st, sql) => ({ [RAW]: st, bind: (...a) => wrap(st.bind(...a), sql), first: (...a) => hit("first", () => st.first(...a)), all: () => hit("all", () => st.all()), run: () => hit("run", () => st.run()) });
  const db = { prepare: (sql) => wrap(rt.db.prepare(sql), sql), batch: (list) => hit("batch", () => rt.db.batch(list.map((x) => x[RAW]))) };
  const r2 = createR2EvidenceBucket(rt.r2);
  const bucket = { ...r2, put: (...a) => hit("r2.put", () => r2.put(...a)), head: (k) => hit("r2.head", () => r2.head(k)) };
  return { db, evidence: { bucket, manifest: createD1EvidenceManifest(db) }, s };
}

const tick = async (st, srcs, tr, now, env = {}) => quiet(async () => {
  const reg = marketRegistrations(srcs, { subjects: subjectsFor(srcs.map((s) => s.source_id)), allowRecorded: true, transport: tr, evidence: st.evidence });
  try { return await runScheduledIngest({ HEALTH_DB: st.db, ENVIRONMENT: "production", INGEST_ENABLED: "1", INGEST_MAX_PAGES: "100", ...env }, {}, { ...reg, now, backfill: false }); }
  catch (e) { return { outcome: "threw", error: e.message }; }
});
const strip = (rows, id) => rows.map(({ obs_id, ingested_at, ...r }) => JSON.stringify(r).replaceAll(id, "SRC").replace(/([0-9a-f]{2}\/)?[0-9a-f]{64}/g, "HASH")).sort();
async function rowsOf(rt, id) {
  const p = (await rt.db.prepare("SELECT * FROM price_observations WHERE source_id = ?").bind(id).all()).results, s = (await rt.db.prepare("SELECT * FROM supply_observations WHERE source_id = ?").bind(id).all()).results;
  return { rows: [...p, ...s], norm: JSON.stringify([strip(p, id), strip(s, id)]) };
}
async function uncited(rt, rows) {
  const bad = [], seen = new Map();
  for (const r of rows) {
    const key = r.evidence_locator.replace("evidence://", "");
    if (!seen.has(key)) { const o = await rt.r2.get(key); seen.set(key, o ? createHash("sha256").update(Buffer.from(await o.arrayBuffer())).digest("hex") : null); }
    if (seen.get(key) !== String(r.evidence_hash).replace(/^(sha256:|0x)/, "")) bad.push(key);
  }
  return bad;
}
const states = async (rt, id) => (await rt.db.prepare("SELECT * FROM job_checkpoints WHERE partition_key LIKE ?").bind(`${id}:%`).all()).results.map((r) => JSON.parse(r.cursor));
const settled = (sts) => sts.length === DATASETS.length && sts.every((s) => s.state === "fresh" && s.cursor === null);

let rt = await boot();
try {
  const mig = await H.applyMigrations(rt.db, H.migrationFiles());
  check("every migration applies on workerd D1", !mig.failedAt && mig.applied.length === H.migrationFiles().length, mig.failedAt);

  /* ---------- the run every recovery is compared with ---------- */
  const clean = faulty(rt), tr0 = transport();
  const r0 = await tick(clean, [source("src:clean")], tr0, NOW);
  const want = await rowsOf(rt, "src:clean");
  check("an uninterrupted run stores 8 rows from 4 pages, each citing evidence in R2", r0.outcome === "ok" && want.rows.length === 8 && tr0.calls.length === 4 && (await uncited(rt, want.rows)).length === 0, [r0, want.rows.length]);
  const ops = clean.s.calls;
  await tick(faulty(rt), [source("src:clean")], transport(), NOW + 3600e3);
  check("a repeated run adds no row", (await rowsOf(rt, "src:clean")).norm === want.norm);

  /* ---------- 1. every storage call fails once ---------- */
  for (const after of [false, true]) {
    const wrong = [], kinds = {}; let worst = 0;
    for (let at = 1; at <= ops; at++) {
      const id = `src:${after ? "lost" : "fail"}-${at}`, src = [source(id)], tr = transport();
      const st = faulty(rt, { at, after });
      const first = await tick(st, src, tr, NOW);
      kinds[st.s.fired] = (kinds[st.s.fired] || 0) + 1;
      const mid = await rowsOf(rt, id);
      if ((await uncited(rt, mid.rows)).length) wrong.push([at, st.s.fired, "a row cites evidence R2 does not hold"]);
      let n = 0;
      while (!settled(await states(rt, id)) && n < 5) { n++; await tick(faulty(rt), src, tr, NOW + n * 60e3); }
      worst = Math.max(worst, n);
      const end = await rowsOf(rt, id);
      if (!settled(await states(rt, id)) || end.norm !== want.norm) wrong.push([at, st.s.fired, first.outcome, end.rows.length]);
    }
    const what = after ? "acts and its reply is lost" : "fails before it acts";
    check(`each of the ${ops} storage calls ${what}: later ticks reach the same rows, none twice`, wrong.length === 0, wrong);
    check(`…reads, D1 writes and R2 writes were all hit, and one more tick was enough (${JSON.stringify(kinds)})`, kinds["r2.put"] > 0 && (kinds.batch || kinds.run) > 0 && (kinds.first || kinds.all) > 0 && !kinds.null && worst === 1, { kinds, worst });
  }

  /* ---------- 2. the budget ends mid-cycle, then a cold restart ---------- */
  {
    const src = [source("src:restart")], tr = transport();
    const a = await tick(faulty(rt), src, tr, NOW, { INGEST_SUBREQUEST_BUDGET: "1" });
    const saved = await states(rt, "src:restart");
    check("the budget stops the run after one page and saves its place", a.outcome === "aborted" && tr.calls.length === 1 && saved.length === 1 && saved[0].cursor !== null, [a.outcome, saved]);
    await rt.mf.dispose(); rt = await boot();
    const b = await tick(faulty(rt), src, tr, NOW + 60e3);
    check("after a cold restart the run finishes with the same rows and asks for no page twice", b.outcome === "ok" && tr.calls.length === 4 && new Set(tr.calls).size === 4 && (await rowsOf(rt, "src:restart")).norm === want.norm, [b.outcome, tr.calls.length]);
  }

  /* ---------- 3. two runs overlap ---------- */
  {
    const bad = [];
    for (let i = 0; i < 5; i++) {
      const id = `src:overlap-${i}`, src = [source(id)];
      const [a, b] = await Promise.all([tick(faulty(rt), src, transport(), NOW), tick(faulty(rt), src, transport(), NOW)]);
      const end = await rowsOf(rt, id);
      if (end.norm !== want.norm || !settled(await states(rt, id))) bad.push([i, a.outcome, b.outcome, end.rows.length]);
    }
    check("two runs at the same time store each observation once", bad.length === 0, bad);

    // The same time, two different values. Whichever response was asked for
    // before the other's rows were stored writes nothing, and its page is read
    // again: no value is replaced by one that may be older.
    const id = "src:overlap-differs", src = [source(id, ["price"])], alt = (t) => Object.assign(async (r) => { const x = await t(r); return { ...x, text: x.text.replaceAll(".25", ".75") }; }, { calls: t.calls });
    await Promise.all([tick(faulty(rt), src, transport(), NOW), tick(faulty(rt), src, alt(transport()), NOW)]);
    const { rows } = await rowsOf(rt, id), heads = rows.filter((r) => !rows.some((x) => x.supersedes === r.obs_id));
    const both = rows.filter((r) => r.supersedes).length;
    check("two runs with different values: a second value restates the first, and each subject has one current row", heads.length === N && new Set(heads.map((r) => r.subject_id)).size === N && rows.length === N + both, rows.map((r) => [r.subject_id.slice(-1), r.price, r.supersedes]));

    // The run that asked first is answered with .25, then held. The source corrects
    // itself to .75, and a second run stores that. The first must not undo it.
    {
      const id = "src:overtaken", src = [source(id, ["price"])], heads = async () => { const { rows } = await rowsOf(rt, id); return rows.filter((r) => !rows.some((x) => x.supersedes === r.obs_id)).map((r) => r.price).sort().join(); };
      const old = [1, 2, 3, 4].map((n) => `${n}.25`).join(), now75 = old.replaceAll(".25", ".75");
      let release, asked; const held = new Promise((r) => { release = r; }), reached = new Promise((r) => { asked = r; });
      const slowTr = transport(), slow = Object.assign(async (r) => { const x = await slowTr(r); asked(); await held; return x; }, { calls: slowTr.calls });
      const first = tick(faulty(rt), src, slow, NOW);
      await reached;
      await tick(faulty(rt), src, alt(transport()), NOW + 1000);
      release();
      const r = await first;
      check("a response overtaken by a correction does not replace it, and its run says so", await heads() === now75 && r.partitions?.[0]?.reason === "sink_failed" && (await rowsOf(rt, id)).rows.length === N, [await heads(), r]);
      await tick(faulty(rt), src, transport(), NOW + 3600e3);
      check("…while a later response that goes back to the old value restates it", await heads() === old && (await rowsOf(rt, id)).rows.length === 2 * N, await heads());
    }

    // No source time: the response's own hash is the key.
    const nid = "src:overlap-notime", nsrc = [source(nid, ["price"])], noTime = () => { const t = transport(); return Object.assign(async (r) => { const x = await t(r); return { ...x, text: x.text.replace(/,"ts":\d+/g, "") }; }, { calls: t.calls }); };
    await Promise.all([tick(faulty(rt), nsrc, noTime(), NOW), tick(faulty(rt), nsrc, noTime(), NOW)]);
    const nrows = (await rowsOf(rt, nid)).rows;
    check("two runs without a source time store each observation once", nrows.length === N && nrows.every((r) => r.reason === "source-time-missing"), nrows.length);
  }

  /* ---------- 4. the release check, and a response that carries a key ---------- */
  {
    const cov = await evidenceCoverage(rt.db);
    check("every price and supply row so far has an evidence manifest row (#196)", cov.state === "complete" && cov.rows > 100, cov);
    let leak = true; const KEY = ["SYNTHETIC", "echoed", "KEY0123456789"].join("-");
    const id = "src:echo", src = [source(id, ["price"])], tr = transport({ extra: () => (leak ? { request: `https://feed.example/v1?api_key=${KEY}` } : {}) });
    const r = await tick(faulty(rt), src, tr, NOW), st = await states(rt, id);
    check("a response that echoes a key is not stored: no row, and the partition backs off with the reason",
      r.outcome === "failed" && (await rowsOf(rt, id)).rows.length === 0 && st[0]?.state === "unavailable" && st[0]?.error === "evidence_credential_in_body" && st[0]?.next_attempt_at > NOW, [r, st]);
    const stored = (await rt.db.prepare("SELECT COUNT(*) n FROM evidence_objects WHERE source_id = ?").bind(id).first()).n, calls = tr.calls.length;
    await tick(faulty(rt), src, tr, NOW + 1000);
    check("…nothing reached the evidence store, and the source is not asked again before its time", stored === 0 && tr.calls.length === calls, [stored, tr.calls.length, calls]);
    leak = false;
    await tick(faulty(rt), src, tr, NOW + 3600e3);
    check("…once the response is clean the partition recovers", (await rowsOf(rt, id)).rows.length === N && (await states(rt, id))[0].state === "fresh", await states(rt, id));
  }

  /* ---------- 5. saturation, an outage of every source, recovery ---------- */
  {
    const ids = Array.from({ length: 12 }, (_, i) => `src:load-${String(i).padStart(2, "0")}`), src = ids.map((s) => source(s, ["price"]));
    let down = false; const tr = transport({ down: () => down });
    const env = { INGEST_SUBREQUEST_BUDGET: "5" }, per = [];
    const step = async (now) => { const before = tr.calls.length; const r = await tick(faulty(rt), src, tr, now, env); per.push(tr.calls.length - before); return r; };
    const count = async () => (await Promise.all(ids.map(async (s) => (await rowsOf(rt, s)).rows.length))).filter((n) => n === N).length;
    let t = NOW, n = 0;
    while (await count() < ids.length && n < 10) { await step(t += 60e3); n++; }
    check("24 pages on a budget of 5 a tick finish in 5 ticks, so no partition starves", n === 5 && Math.max(...per) <= 5, { n, per });
    per.length = 0; down = true;
    for (let i = 0; i < 40; i++) await step(t += 60e3);
    const during = per.reduce((x, y) => x + y, 0);
    const sick = (await Promise.all(ids.map((s) => states(rt, s)))).flat();
    check("an outage of every source: each partition backs off and keeps its last complete time", sick.every((s) => ["unavailable", "exhausted"].includes(s.state) && s.last_complete_as_of === OBS * 1000) && Math.max(...per) <= 5 && during < 40 * 5, { during, states: sick.map((s) => s.state) });
    per.length = 0; down = false; n = 0;
    const well = async () => (await Promise.all(ids.map((s) => states(rt, s)))).flat().every((s) => s.state === "fresh");
    while (!(await well()) && n < 400) { await step(t += 60e3); n++; }
    check("recovery stays inside the budget on every tick, and every partition is fresh again without a new row", await well() && Math.max(...per) <= 5 && await count() === ids.length, { ticks: n, max: Math.max(...per) });
  }
} finally {
  await rt.mf.dispose();
  fs.rmSync(STATE, { recursive: true, force: true });
}
console.log(`\n${pass}/${total} passed`);
if (pass !== total) process.exitCode = 1;
