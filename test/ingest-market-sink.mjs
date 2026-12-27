/* #162 market sources on the #144 scheduler (#354 ↔ #351).
 *
 * The recorded 25-subject fixture from #354 (test/fixtures/ingest-market/
 * run-25.json) is driven through runScheduledIngest() with the market
 * adapter and sink, and compared row for row with #354's own runMarketIngest()
 * on the same responses. Then: replay writes 0, a storage failure keeps the
 * checkpoint and is not backed off, 429 Retry-After is honoured, a gated
 * source sends nothing, a malformed record ends the cycle partial, the raw
 * body is stored once before its rows, and no default registration or cron
 * is added. Synthetic data; no network.
 */
import { licenceForTest } from "./lib/test-licences.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { runScheduledIngest, SINKS } from "../worker/handlers/ingest.js";
import { runMarketIngest } from "../worker/handlers/ingest-market.js";
import { jsonFeedAdapter } from "../worker/lib/sources/json-feed.js";
import { marketAdapter, marketSink, marketRegistrations } from "../worker/lib/ingest-market-sink.js";
import { ADAPTERS } from "../worker/lib/ingest-adapters.js";
import { latestPrice } from "../worker/lib/observations.js";
import { readCheckpoint } from "../worker/lib/jobs.js";
import { registrySubjects } from "../worker/lib/ingest-subjects.js";
import { createAsset, addMapping, closeRow } from "../worker/lib/registry.js";
import { mintRegistryId } from "../worker/lib/registry-lifecycle.js";
import { recordDecision } from "../worker/lib/inclusion.js";
import { d1LedgerStore, policy as lanePolicy } from "../worker/lib/workload-isolation.js";
import { runScheduledJob } from "../worker/lib/scheduled-run.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FX = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/ingest-market/run-25.json"), "utf8"));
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
globalThis.fetch = async (u) => { throw new Error("fail-closed: unexpected fetch " + u); };

const T = FX.observed_base_unix_s * 1000;
const NOW = T + 1000;
const freshDb = () => new D1(path.join(root, "migrations"));
const all = (db, sql, ...a) => db.db.prepare(sql).all(...a);
const one = (db, sql, ...a) => db.db.prepare(sql).get(...a);
const srcs = (extra = {}) => FX.sources.map((s) => jsonFeedAdapter({ ...s, recorded: true, datasets: ["price", "supply:circulating"], ...extra }));
function recordedTransport(extra = {}) {
  const byUrl = new Map(FX.recorded.map((r) => [r.url, r]));
  const t = async (req) => {
    t.calls.push(req.url);
    const r = extra[req.url] || byUrl.get(req.url);
    if (!r) { t.unexpected.push(req.url); return { status: 599, text: "" }; }
    return typeof r === "function" ? r(req) : r;
  };
  t.calls = []; t.unexpected = [];
  return t;
}
function memStore() {
  const m = new Map(); const order = [];
  // #377 createR2EvidenceBucket semantics: create-only, an existing key is
  // reported as success with created: false (the bytes are already there).
  return { m, order, put: async (k, v) => { if (m.has(k)) return { key: k, created: false }; m.set(k, v); order.push(k); return { key: k, created: true }; } };
}
const envFor = (db, extra = {}) => ({ HEALTH_DB: db, ENVIRONMENT: "production", INGEST_ENABLED: "1", INGEST_MAX_PAGES: "50", ...extra });
const rowsOf = (db) => ["price_observations", "supply_observations"].map((t) =>
  all(db, `SELECT * FROM ${t} ORDER BY source_id, subject_id, observed_at`).map(({ obs_id, ...r }) => r));
async function tick(db, reg, now = NOW, extraEnv = {}) {
  return quiet(() => runScheduledIngest(envFor(db, extraEnv), {}, { ...reg, now }));
}
const partState = async (db, key) => {
  const cp = await readCheckpoint({ HEALTH_DB: db }, "ingest", key);
  return cp.state === "present" ? { version: cp.version, ...JSON.parse(cp.cursor) } : null;
};

/* ---------- nothing registered by default; no second scheduler path ---------- */
{
  check("no market sink is registered by default (SINKS)", !("market" in SINKS), Object.keys(SINKS));
  check("no market adapter is registered by default (ADAPTERS)", !Object.keys(ADAPTERS).some((k) => k.startsWith("market")), Object.keys(ADAPTERS));
  const idx = fs.readFileSync(path.join(root, "worker/index.js"), "utf8");
  check("worker/index.js does not call #354's own market-ingest loop", !/scheduledMarketIngest|runMarketIngest|ingest-market/.test(idx));
  const dry = JSON.parse(fs.readFileSync(path.join(root, "scripts/dryrun-expected.json"), "utf8"));
  const crons = JSON.stringify(dry).match(/"[^"]*\*[^"]*"/g) || [];
  check("no cron added: the pinned dry-run crons are #351's four", crons.length === 4, crons);
  const mod = fs.readFileSync(path.join(root, "worker/lib/ingest-market-sink.js"), "utf8");
  check("the market adapter makes no direct fetch() of its own outside the scheduler's", !/globalThis\.fetch\(/.test(mod));
}

/* ---------- equivalence with #354's own loop on the same recorded responses ---------- */
const dbA = freshDb();
const trA = recordedTransport();
const rA = await quiet(() => runMarketIngest({ HEALTH_DB: dbA, MARKET_INGEST_ENABLED: "1" },
  { sources: srcs(), subjects: FX.subjects, allowRecorded: true, transport: trA, now: () => NOW, evidence: memStore() }));

const dbB = freshDb();
const trB = recordedTransport();
const storeB = memStore();
const metrics = {};
const reg = marketRegistrations(srcs(), { subjects: FX.subjects, allowRecorded: true, transport: trB, evidence: storeB, metrics });
const rB = await tick(dbB, reg);
{
  check("#354 loop completes on the fixture (baseline)", rA.outcome === "ok", rA.outcome);
  check("scheduler + market sink completes in one tick", rB.outcome === "ok" && rB.attempted === 4, rB);
  check("only recorded requests, the same set as #354's loop", trB.unexpected.length === 0 &&
    JSON.stringify([...trB.calls].sort()) === JSON.stringify([...trA.calls].sort()), { a: trA.calls.length, b: trB.calls.length, u: trB.unexpected });
  check("subrequests = recorded responses (8), each partition one page per batch", rB.subrequests === 8 && trB.calls.length === 8, rB.subrequests);
  const [pa, sa] = rowsOf(dbA), [pb, sb] = rowsOf(dbB);
  check("price rows identical to #354's loop (all columns but obs_id)", pa.length === 50 && JSON.stringify(pa) === JSON.stringify(pb), { a: pa.length, b: pb.length });
  check("supply rows identical to #354's loop (all columns but obs_id)", sa.length === 50 && JSON.stringify(sa) === JSON.stringify(sb), { a: sa.length, b: sb.length });
  check("written = rows in the #160 tables", rB.written === pb.length + sb.length, rB.written);
  check("no staging rows: the market source never falls back to the staging sink", one(dbB, "SELECT COUNT(*) n FROM ingest_staging").n === 0);
  const keys = ["src:feed-a:price", "src:feed-a:supply:circulating", "src:feed-b:price", "src:feed-b:supply:circulating"];
  const sts = await Promise.all(keys.map((k) => partState(dbB, k)));
  check("every partition ends the cycle fresh with cursor cleared", sts.every((s) => s && s.state === "fresh" && s.cursor == null), sts);
  check("as-of is the newest source time in the cycle, not the tick time", sts.every((s) => s.last_complete_as_of <= T && s.last_complete_as_of > T - 86400e3), sts.map((s) => s.last_complete_as_of));
  check("raw body stored once per page (8), before any row cites it", storeB.m.size === 8 && metrics.raw_stored === 8 &&
    [...pb, ...sb].every((r) => storeB.m.has(r.evidence_locator.replace("evidence://", ""))), storeB.m.size);
}

/* ---------- replay: a second cycle on the same responses writes 0 ---------- */
{
  const before = rowsOf(dbB);
  const r2 = await tick(dbB, reg, NOW + 3600e3);
  const after = rowsOf(dbB);
  check("replayed cycle: outcome ok, written 0, tables unchanged", r2.outcome === "ok" && r2.written === 0 &&
    JSON.stringify(before) === JSON.stringify(after), { o: r2.outcome, w: r2.written });
  check("replayed cycle: no new evidence object created (same content hash, same key)", storeB.order.length === 8, storeB.order.length);
}

/* ---------- a storage failure keeps the checkpoint and is re-read, not backed off ---------- */
{
  const db = freshDb();
  const tr = recordedTransport();
  const r0 = marketRegistrations(srcs().slice(0, 1), { evidence: { put: async () => {} }, subjects: FX.subjects, allowRecorded: true, transport: tr });
  const key = "src:feed-a:price";
  // Break the price table only: the supply partition still writes.
  db.db.exec("ALTER TABLE price_observations RENAME TO price_observations_away");
  const r1 = await tick(db, r0);
  const st1 = await partState(db, key);
  const part = r1.partitions.find((p) => p.partition === key);
  check("storage failure: partition reports sink_failed", part && part.state === "sink_failed" && part.reason === "sink_failed", part);
  check("storage failure: checkpoint not advanced, no backoff scheduled", st1 == null || (st1.cursor == null && !st1.next_attempt_at && st1.state !== "fresh"), st1);
  check("storage failure in one partition does not stop the other", r1.partitions.find((p) => p.partition === "src:feed-a:supply:circulating")?.state === "fresh", r1.partitions);
  db.db.exec("ALTER TABLE price_observations_away RENAME TO price_observations");
  const r2 = await tick(db, r0, NOW + 60e3);
  const st2 = await partState(db, key);
  check("after repair the page is read again and written once", st2.state === "fresh" &&
    one(db, "SELECT COUNT(*) n FROM price_observations WHERE source_id='src:feed-a'").n === 25, { st2, r2: r2.partitions });
}

/* ---------- 429 with Retry-After: typed, not a value, honoured as a floor ---------- */
{
  const db = freshDb();
  const url = FX.recorded[0].url; // feed-a price
  const tr = recordedTransport({ [url]: { status: 429, text: "slow", headers: { "retry-after": "7200" } } });
  const r = marketRegistrations(srcs().slice(0, 1), { evidence: { put: async () => {} }, subjects: FX.subjects, allowRecorded: true, transport: tr });
  await tick(db, r);
  const st = await partState(db, "src:feed-a:price");
  check("429: partition unavailable with reason rate-limited, no rows", st.state === "unavailable" && st.error === "rate-limited" &&
    one(db, "SELECT COUNT(*) n FROM price_observations").n === 0, st);
  check("429: Retry-After 7200 s is the floor for the next attempt", st.next_attempt_at >= NOW + 7200e3, st.next_attempt_at - NOW);
  const calls = tr.calls.length;
  await tick(db, r, NOW + 600e3);
  check("429: nothing is requested while backing off (the supply partition still runs)", tr.calls.filter((u) => u === url).length === 1 && tr.calls.length > calls, tr.calls);
}

/* ---------- empty-success and timeout stay failures, never verified_empty ---------- */
{
  const db = freshDb();
  const url = FX.recorded[0].url;
  const tr = recordedTransport({ [url]: { status: 200, text: '{"data":[]}' } });
  await tick(db, marketRegistrations(srcs().slice(0, 1), { evidence: { put: async () => {} }, subjects: FX.subjects, allowRecorded: true, transport: tr }));
  const st = await partState(db, "src:feed-a:price");
  check("empty-success: unavailable (reason empty-success), not verified_empty", st.state === "unavailable" && st.error === "empty-success", st);
  const db2 = freshDb();
  const tr2 = recordedTransport({ [url]: () => new Promise(() => {}) });
  await tick(db2, marketRegistrations(srcs().slice(0, 1), { evidence: { put: async () => {} }, subjects: FX.subjects, allowRecorded: true, transport: tr2, timeoutMs: 20 }));
  const st2 = await partState(db2, "src:feed-a:price");
  check("timeout: unavailable (reason timeout), last_complete_as_of unset", st2.state === "unavailable" && st2.error === "timeout" && st2.last_complete_as_of == null, st2);
}

/* ---------- a licence that ends while the adapter is in use ---------- */
{
  const end = licenceForTest(["src:feed-a"], { expires: "2099-01-01" });
  const tr = recordedTransport();
  const [src] = FX.sources.slice(0, 1).map((s) => jsonFeedAdapter({ ...s, recorded: false, licence_id: "lic-test-src:feed-a", redistribution: "api", datasets: ["price"] }));
  const ad = marketAdapter(src, { subjects: FX.subjects, transport: tr });
  const before = await ad.fetchObservations(null, "price", null, { now: Date.parse("2098-12-31T23:59:59Z") }), sent = tr.calls.length;
  const after = await ad.fetchObservations(null, "price", null, { now: Date.parse("2099-01-01T00:00:00Z") });
  check("a licensed live source is asked until its last second", sent === 1 && before.status !== "disabled", before);
  check("…and not once after it: disabled, with the reason, no request", tr.calls.length === sent && after.status === "disabled" && after.reason === "source_disabled:licence_expired", after);
  end();
}

/* ---------- a gated source sends nothing and says why ---------- */
{
  const db = freshDb();
  const tr = recordedTransport();
  // Not recorded and no licence: sourceGate refuses it.
  const live = FX.sources.slice(0, 1).map((s) => jsonFeedAdapter({ ...s, datasets: ["price"] }));
  const r = marketRegistrations(live, { evidence: { put: async () => {} }, subjects: FX.subjects, transport: tr });
  const res = await tick(db, r);
  const st = await partState(db, "src:feed-a:price");
  check("unlicensed live source: no request sent", tr.calls.length === 0 && res.subrequests === 0, tr.calls);
  check("unlicensed live source: partition shows source_disabled:unlicensed", st && st.error === "source_disabled:unlicensed", st);
  const rec = FX.sources.slice(0, 1).map((s) => jsonFeedAdapter({ ...s, recorded: true, datasets: ["price"] }));
  const tr2 = recordedTransport();
  await tick(freshDb(), marketRegistrations(rec, { evidence: { put: async () => {} }, subjects: FX.subjects, transport: tr2 }));
  check("recorded source outside tests: no request sent", tr2.calls.length === 0);
}

/* ---------- licence unknown, timeout and stale data stay three different answers (S07-N36) ---------- */
{
  const db = freshDb();
  const url = FX.recorded[0].url;
  // feed-a: recorded and licensed for tests, but its request times out.
  // feed-b: a live source with no recorded licence; the gate refuses it.
  const timedOut = jsonFeedAdapter({ ...FX.sources[0], recorded: true, datasets: ["price"] });
  const unlicensed = jsonFeedAdapter({ ...FX.sources[1], datasets: ["price"] });
  const tr = recordedTransport({ [url]: () => new Promise(() => {}) });
  const reg = marketRegistrations([timedOut, unlicensed], { evidence: { put: async () => {} }, subjects: FX.subjects, allowRecorded: true, transport: tr, timeoutMs: 20 });
  const res = await tick(db, reg);
  const a = await partState(db, "src:feed-a:price"), b = await partState(db, "src:feed-b:price");
  check("timeout: unavailable, attempt counted, backing off", a.state === "unavailable" && a.error === "timeout" && a.attempts === 1 && a.next_attempt_at > NOW, a);
  check("unknown licence: disabled with its reason, not an outage (no attempt, no backoff, no failing_since)",
    b && b.state === "disabled" && b.error === "source_disabled:unlicensed" && !b.attempts && b.next_attempt_at == null && b.failing_since == null, b);
  check("…the tick counts only the timeout as a failure; the licence refusal is reported separately",
    res.failed === 1 && res.attempted === 1 && res.errorClass === "timeout" &&
    res.partitions.find((p) => p.partition === "src:feed-b:price")?.state === "disabled", res);
  const later = await tick(db, reg, NOW + 7 * 24 * 3600e3);
  const b2 = await partState(db, "src:feed-b:price");
  check("a week of ticks later the unlicensed source is still disabled, never exhausted, and still sent nothing",
    later.failed <= 1 && b2.state === "disabled" && !b2.attempts && tr.calls.every((u) => !String(u.url ?? u).includes("feed-b.example")), { b2, calls: tr.calls });
  // Stale data is neither: a page that answers with an old as_of completes
  // the cycle (fresh, no error); whether it is stale is #146's freshness().
  const db2 = freshDb();
  const old = T - 30 * 24 * 3600e3;
  const ok = marketRegistrations([jsonFeedAdapter({ ...FX.sources[0], recorded: true, datasets: ["price"] })], { evidence: { put: async () => {} }, subjects: FX.subjects, allowRecorded: true, transport: recordedTransport() });
  await tick(db2, ok, old + 1000);
  const c = await partState(db2, "src:feed-a:price");
  check("stale data: the scheduler records a completed cycle with its as_of and no error, not unavailable or disabled",
    c.state === "fresh" && c.error == null && !c.attempts && Number.isFinite(c.last_complete_as_of), c);
}

/* ---------- a malformed record ends the cycle partial; the rest is written ---------- */
{
  const db = freshDb();
  const rec = FX.recorded[0];
  const body = JSON.parse(rec.text);
  body.data[3].price = "not-a-number";
  const tr = recordedTransport({ [rec.url]: { status: 200, text: JSON.stringify(body) } });
  await tick(db, marketRegistrations(srcs().slice(0, 1), { evidence: { put: async () => {} }, subjects: FX.subjects, allowRecorded: true, transport: tr }));
  const st = await partState(db, "src:feed-a:price");
  check("malformed record: cycle ends partial (malformed_records) and is not promoted", st.state === "partial" && st.error === "malformed_records" &&
    st.last_complete_as_of == null && st.last_partial_as_of != null, st);
  check("malformed record: the other 24 rows are written, no zero for the bad one",
    one(db, "SELECT COUNT(*) n FROM price_observations").n === 24 && one(db, "SELECT COUNT(*) n FROM price_observations WHERE price = '0'").n === 0);
}

/* ---------- an unknown sink is refused, never defaulted ---------- */
{
  const db = freshDb();
  const r = marketRegistrations(srcs().slice(0, 1), { evidence: { put: async () => {} }, subjects: FX.subjects, allowRecorded: true, transport: recordedTransport() });
  const res = await tick(db, { ...r, sinks: {} });
  check("market source with no registered sink: refused and reported, nothing written", res.skipped === "all_refused" && res.refused?.[0]?.reason === "unknown_sink:market" &&
    one(db, "SELECT COUNT(*) n FROM ingest_staging").n === 0 && one(db, "SELECT COUNT(*) n FROM price_observations").n === 0, res);
}

/* ---------- interrupted cycle resumes after the last batch (feed-b, batches of 10) ---------- */
{
  const db = freshDb();
  const tr = recordedTransport();
  const b = FX.sources.slice(1, 2).map((s) => jsonFeedAdapter({ ...s, recorded: true, datasets: ["price"] }));
  const r = marketRegistrations(b, { evidence: { put: async () => {} }, subjects: FX.subjects, allowRecorded: true, transport: tr });
  await tick(db, r, NOW, { INGEST_MAX_PAGES: "1" });
  const st1 = await partState(db, "src:feed-b:price");
  check("budget stop: cursor saved at the 10th subject", st1.cursor === FX.subjects.map((s) => s.subject_id).sort()[9], st1);
  await tick(db, r, NOW + 60e3, { INGEST_MAX_PAGES: "1" });
  await tick(db, r, NOW + 120e3, { INGEST_MAX_PAGES: "1" });
  const st3 = await partState(db, "src:feed-b:price");
  check("three budget-1 ticks finish the cycle: 25 rows, each batch requested once", st3.state === "fresh" && st3.cursor == null &&
    one(db, "SELECT COUNT(*) n FROM price_observations").n === 25 && new Set(tr.calls).size === 3 && tr.calls.length === 3, { st3, calls: tr.calls.length });
}

/* ---------- what a run cost is on its job_runs row (#162, #114) ---------- */
{
  const db = freshDb(), env = envFor(db);
  const r = marketRegistrations(srcs(), { evidence: memStore(), subjects: FX.subjects, allowRecorded: true, transport: recordedTransport() });
  let t = NOW;
  const run = (reg) => quiet(() => runScheduledJob(env, "ingest", () => runScheduledIngest(env, {}, { ...reg, now: NOW, clock: () => (t += 250) })));
  const last = () => one(db, "SELECT outcome, subrequests_used, detail FROM job_runs ORDER BY id DESC LIMIT 1");
  await run(r);
  const first = last(), d = JSON.parse(first.detail);
  const rows = one(db, "SELECT (SELECT COUNT(*) FROM price_observations) + (SELECT COUNT(*) FROM supply_observations) n").n;
  check("cost record: requests, rows read, rows written, wall time and bodies stored are on the run's row",
    first.outcome === "ok" && first.subrequests_used > 0 && d.rows_written === rows && rows === 100 && d.rows_read >= rows && d.wall_ms === 250 && d.raw_stored > 0, first);
  await run(r);
  const again = JSON.parse(last().detail);
  check("cost record: a replay reads rows and writes none", again.rows_written === 0 && again.rows_read > 0, again);
  // The evidence store fails at the second body of a source: the first page's rows are already in.
  const broken = freshDb(), mem = memStore();
  let bodies = 0;
  const failing = new Proxy(mem, { get: (o, k) => (k === "put" ? async (...a) => { if (++bodies === 2) throw new Error("r2 unavailable"); return o.put(...a); } : typeof o[k] === "function" ? o[k].bind(o) : o[k]) });
  const part = marketRegistrations(srcs(), { evidence: failing, subjects: FX.subjects, allowRecorded: true, transport: recordedTransport() });
  await quiet(() => runScheduledJob(envFor(broken), "ingest", () => runScheduledIngest(envFor(broken), {}, { ...part, now: NOW, clock: () => (t += 250) })));
  const row = one(broken, "SELECT outcome, detail FROM job_runs ORDER BY id DESC LIMIT 1");
  const inDb = one(broken, "SELECT (SELECT COUNT(*) FROM price_observations) + (SELECT COUNT(*) FROM supply_observations) n").n;
  check("cost record: a run in which one page failed still counts every row it stored, and is not ok",
    bodies >= 2 && row.outcome !== "ok" && inDb > 0 && JSON.parse(row.detail).rows_written === inDb, { row, inDb, bodies });
  const other = freshDb();
  const res = await tick(other, { sources: [{ source_id: "s", adapter: "a", sink: "plain", partitions: ["p"] }],
    adapters: { a: { id: "a", costPerPage: 1, fetchObservations: async () => ({ observations: [{}], nextCursor: null, asOf: NOW, status: "ok", subrequests: 1 }) } }, sinks: { plain: { id: "plain", write: async () => ({ written: 1 }) } } });
  check("cost record: a sink that does not count its reads leaves them null, not 0", JSON.parse(res.detail).rows_read === null && JSON.parse(res.detail).rows_written === 1, res);
}

/* ---------- which subjects are asked for comes from the registry (#162, #153, #154) ---------- */
{
  const db = freshDb(), DAY = 86400e3, T0 = NOW - 10 * DAY;
  let k = 0;
  const prov = (at) => ({ sourceRef: "steward", observedAt: at, recordedAt: at, recordedBy: "steward:fixture", evidenceLocator: "fixture://registry" });
  const ev = () => ({ reason: "fixture", eventKey: "subj:" + ++k });
  const make = async (decision, maps) => {
    const id = await mintRegistryId(db, "asset");
    await createAsset(db, { id, status: "active", validFrom: T0 }, prov(T0), ev());
    if (decision) await recordDecision(db, { subject: { subject_type: "asset", subject_id: id }, decided_at: T0, override: { decision, reason: "fixture", actor: "steward:fixture", expires_at: NOW + DAY } });
    for (const [provider, providerId] of maps) await addMapping(db, { provider, providerId, subjectId: id, method: "steward", validFrom: T0 }, prov(T0), ev());
    return id;
  };
  const both = await make("included", [["feed-a", "a-01"], ["feed-b", "b-01"]]);
  const unranked = await make("unranked", [["feed-a", "a-02"]]);
  const twice = await make("included", [["feed-a", "a-03"], ["feed-a", "a-03x"]]);
  const contested = await make("included", [["feed-a", "a-04"]]);
  const out = await Promise.all(["excluded", "pending", null].map((d, i) => make(d, [["feed-a", "a-1" + i]])));
  db.db.prepare("UPDATE registry_identifier_mappings SET state = 'disputed' WHERE provider_id = 'a-04'").run();
  const P = { "src:feed-a": "feed-a", "src:feed-b": "feed-b" };
  const got = await registrySubjects(db, P, { at: NOW });
  const at = (id) => got.subjects.find((x) => x.subject_id === id), why = (id, src) => got.skipped.find((x) => x.subject_id === id && x.source_id === src)?.reason;
  check("registry subjects: included and unranked assets are asked for, with each provider's own id",
    got.subjects.length === 2 && JSON.stringify(at(both).provider_ids) === '{"src:feed-a":"a-01","src:feed-b":"b-01"}' && JSON.stringify(at(unranked).provider_ids) === '{"src:feed-a":"a-02"}', got);
  check("registry subjects: excluded, pending and undecided assets are not", out.every((id) => !at(id) && !why(id, "src:feed-a")), got);
  check("registry subjects: two ids, a disputed one and a missing one are left out with the reason",
    !at(twice) && !at(contested) && why(twice, "src:feed-a") === "ambiguous" && why(contested, "src:feed-a") === "disputed" && why(unranked, "src:feed-b") === "unmapped", got.skipped);
  const row = one(db, "SELECT id FROM registry_identifier_mappings WHERE provider_id = 'b-01'");
  await closeRow(db, "registry_identifier_mappings", row.id, { validTo: NOW - DAY }, prov(NOW - DAY), ev());
  check("registry subjects: a closed mapping stops being used, and an earlier date still reads it",
    !("src:feed-b" in (await registrySubjects(db, P, { at: NOW })).subjects.find((x) => x.subject_id === both).provider_ids) &&
    (await registrySubjects(db, P, { at: NOW - 2 * DAY })).subjects.find((x) => x.subject_id === both).provider_ids["src:feed-b"] === "b-01");
  // Used by a real run: only the mapped subjects are requested and stored.
  const asked = [];
  const feed = async (req) => { asked.push(req.url); const r = FX.recorded.find((x) => new URL(x.url).host === "feed-a.example" && /price/.test(x.url)); return { status: 200, text: r.text }; };
  const reg = marketRegistrations([jsonFeedAdapter({ ...FX.sources[0], recorded: true, datasets: ["price"] })], { evidence: memStore(), subjects: got.subjects, allowRecorded: true, transport: feed });
  await tick(db, reg);
  check("registry subjects: a run stores prices for those subjects and no other",
    JSON.stringify(all(db, "SELECT DISTINCT subject_id FROM price_observations ORDER BY 1").map((r) => r.subject_id)) === JSON.stringify([both, unranked].sort()) && asked.length === 1 && !/a-03|a-04|a-1\d/.test(asked[0]), asked);
  let threw = null;
  try { await registrySubjects({ prepare() { throw new Error("D1 down"); } }, P, { at: NOW }); } catch (e) { threw = e; }
  check("registry subjects: a failed read throws, so it cannot pass for an empty list", /D1 down/.test(threw?.message));
}

/* ---------- overlapping runs: which answer is the later one (#162, #114) ---------- */
{
  const S1 = [FX.subjects[0]], src = () => jsonFeedAdapter({ ...FX.sources[0], recorded: true, datasets: ["price"] });
  const base = FX.recorded.find((r) => new URL(r.url).host === "feed-a.example" && /price/.test(r.url));
  const answer = (price) => ({ ...base, text: JSON.stringify(JSON.parse(base.text, (k, v) => (k === "price" || k === "price_usd" || k === "usd" ? price : v))) });
  const world = () => {
    const db = freshDb();
    const run = (transport, now) => tick(db, marketRegistrations([src()], { subjects: S1, allowRecorded: true, transport, evidence: memStore() }), now);
    const chain = () => all(db, "SELECT rowid AS n, obs_id, price, supersedes, ingested_at FROM price_observations ORDER BY rowid");
    return { db, run, chain, read: async (asOf) => (await latestPrice(db, S1[0], { asOf })).price };
  };
  const now2 = NOW + 60000;

  // A tick that started earlier can ask later. Its answer is then the newer one.
  const w = world();
  await w.run(async () => answer("1.5"), NOW);
  await w.run(async () => answer("1.75"), now2);
  const back = await w.run(async () => answer("1.5"), NOW + 1000); // the older tick, asking only now
  check("a later answer from an older tick is the current value, not hidden behind the one it corrects",
    back.outcome === "ok" && w.chain().length === 3 && await w.read(now2) === "1.5" && w.chain()[2].ingested_at === now2, w.chain());
  await w.run(async () => answer("1.5"), now2 + 1000);
  check("…and the next run finds nothing to restate", w.chain().length === 3, w.chain());

  // The database is restored while an answer is under way: row numbers start again.
  const x = world();
  await x.run(async () => answer("1.5"), NOW);
  await x.run(async () => answer("1.6"), NOW + 1000);
  await x.run(async () => answer("1.7"), NOW + 2000);
  const [first] = x.chain();
  const late = await x.run(async () => {
    x.db.db.exec("PRAGMA foreign_keys = OFF"); // restored to when only the first row existed
    for (const t of all(x.db, "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'price_observations'")) { x.db.db.exec(`DROP TRIGGER ${t.name}`); }
    x.db.db.prepare("DELETE FROM price_observations WHERE obs_id <> ?").run(first.obs_id);
    await x.run(async () => answer("1.9"), NOW + 4000); // a correction, in a row number used before
    return answer("1.8");
  }, NOW + 3000);
  check("a run from before a restore cannot undo what was stored after it", await x.read(NOW + 9000) === "1.9" && late.partitions[0].reason === "overtaken", { late: late.partitions, rows: x.chain() });

  // An overtaken page is not a storage fault, and the source is not backed off.
  const y = world();
  const beaten = await y.run(async () => { await y.run(async () => answer("1.75"), now2); return answer("1.5"); }, NOW);
  check("an overtaken page says so", beaten.errorClass === "overtaken" && beaten.partitions[0].state === "sink_failed" && await y.read(now2) === "1.75", beaten);
  check("…and is read again on the next tick", (await y.run(async () => answer("1.75"), now2 + 1000)).outcome === "ok" && y.chain().length === 1);

  // What the run cost is what it asked, whether or not the source answered.
  const cost = (r) => JSON.parse(r.detail ?? "{}");
  const z = world(), counted = { reads: 0 };
  const counting = { prepare: (sql) => { if (/^SELECT/.test(sql.trim()) && /price_observations/.test(sql)) counted.reads++; return z.db.prepare(sql); }, batch: (b) => z.db.batch(b) };
  const down = await tick(counting, marketRegistrations([src()], { subjects: S1, allowRecorded: true, transport: async () => ({ status: 503, text: "" }), evidence: memStore() }), NOW);
  check("a failed request still counts the read made before it", counted.reads === 1 && cost(down).rows_read === 1 && cost(down).rows_written === 0, { counted, down });
  const refusedLane = { calls: 0 };
  const lane = await quiet(() => runScheduledIngest(envFor(counting), {}, { ...marketRegistrations([src()], { subjects: S1, allowRecorded: true, transport: async () => { refusedLane.calls++; return answer("1.5"); }, evidence: memStore() }), now: NOW + 86400000,
    admission: { store: d1LedgerStore({ HEALTH_DB: z.db }, { readCheckpoint: async () => ({ available: false }), advanceCheckpoint: async () => ({ ok: false }) }), policy: lanePolicy({ providers: { "src:feed-a": { limit: 10 } } }) } }));
  check("a request that the lane refuses reads nothing", refusedLane.calls === 0 && counted.reads === 1 && /^lane:/.test(lane.partitions[0].reason), { lane, counted });
}

/* ---------- adapter contract shape ---------- */
{
  let threw = false;
  try { marketAdapter({ request() {}, parse() {}, kind: "nonsense", source_id: "x" }); } catch { threw = true; }
  check("a source kind outside #160 SOURCE_KINDS is refused at registration", threw);
  const sink = marketSink({ sources: {} });
  let err = null;
  try { await sink.write({ HEALTH_DB: freshDb() }, { source: "src:nope", partition: "price", observations: [{ evidence: {} }], now: NOW }); } catch (e) { err = e; }
  check("sink refuses rows from an unregistered source (throws: page kept for re-read)", err && /not registered/.test(err.message));
  err = null;
  try { await marketSink({ sources: { "src:a": { source_id: "src:a" } } }).write({ HEALTH_DB: freshDb() }, { source: "src:a", partition: "price", observations: [{ evidence: {} }], now: NOW }); } catch (e) { err = e; }
  check("sink without an evidence store refuses the write (#196)", err && /evidence_unavailable/.test(err.message), err?.message);
}

const failed = results.filter((r) => !r.ok);
console.log(`\ningest-market-sink: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
