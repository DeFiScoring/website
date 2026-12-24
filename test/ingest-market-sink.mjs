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
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { runScheduledIngest, SINKS } from "../worker/handlers/ingest.js";
import { runMarketIngest } from "../worker/handlers/ingest-market.js";
import { jsonFeedAdapter } from "../worker/lib/sources/json-feed.js";
import { marketAdapter, marketSink, marketRegistrations } from "../worker/lib/ingest-market-sink.js";
import { ADAPTERS } from "../worker/lib/ingest-adapters.js";
import { readCheckpoint } from "../worker/lib/jobs.js";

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
