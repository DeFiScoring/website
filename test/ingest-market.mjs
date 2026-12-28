/* Scheduled price and supply ingestion (#162).
 *
 * Recorded/synthetic responses only (test/fixtures/ingest-market/run-25.json);
 * no network. Runs the real migrations on the node:sqlite D1 shim and drives
 * worker/handlers/ingest-market.js through the observation tables (#160) and
 * the job-state tables (#142).
 */
import REGISTER from "../docs/data-contracts/source-licences.json" with { type: "json" };
import { TERMS } from "./lib/test-licences.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { D1 } from "./d1.mjs";
import { runMarketIngest, scheduledMarketIngest, lastCompleteSet, ingestEnabled, DEFAULT_BUDGETS, JOB } from "../worker/handlers/ingest-market.js";
import { FAILURES, SUBJECT_OUTCOMES, sourceGate, callSource, parseExactJson, exactDecimal, exactInt } from "../worker/lib/sources/contract.js";
import { jsonFeedAdapter } from "../worker/lib/sources/json-feed.js";
import { latestPrice, latestSupply } from "../worker/lib/observations.js";
import { withJobRun } from "../worker/lib/jobs.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FX = JSON.parse(fs.readFileSync(path.join(root, "test/fixtures/ingest-market/run-25.json"), "utf8"));
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const T = FX.observed_base_unix_s * 1000;
const MIN = 60000;
const freshDb = () => new D1(path.join(root, "migrations"));
const envFor = (db, extra = {}) => ({ HEALTH_DB: db, MARKET_INGEST_ENABLED: "1", ...extra });
const adapters = (only) => FX.sources.filter((s) => !only || only.includes(s.source_id))
  .map((s) => jsonFeedAdapter({ ...s, recorded: true, datasets: ["price", "supply:circulating"] }));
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
function memStore() { const m = new Map(); return { m, put: async (k, v) => { m.set(k, v); } }; }
const all = (db, sql, ...a) => db.db.prepare(sql).all(...a);
const one = (db, sql, ...a) => db.db.prepare(sql).get(...a);
const dump = (db) => JSON.stringify(["price_observations", "supply_observations"].map((t) => all(db, `SELECT * FROM ${t} ORDER BY obs_id`)));
const clock = (start) => { let t = start; const f = () => t; f.set = (v) => { t = v; }; f.add = (d) => { t += d; }; return f; };

/* ---------- contract ---------- */
check("five distinct whole-batch failure kinds", new Set(FAILURES).size === 5 &&
  ["timeout", "http-error", "malformed", "rate-limited", "empty-success"].every((k) => FAILURES.includes(k)), FAILURES);
check("subject outcomes include the issue's states",
  ["observed", "observed-zero", "unavailable", "malformed", "rate-limited", "stale", "unchanged"].every((k) => SUBJECT_OUTCOMES.includes(k)));
{
  const live = { source_id: "src:vendor", kind: "aggregator" };
  check("a live source without a licence is refused", sourceGate(live).reason === "unlicensed" && !sourceGate(live).enabled);
  check("'unregistered' licence is refused", sourceGate({ ...live, licence_id: "unregistered", redistribution: "x" }).reason === "unlicensed");
  check("a licence without a redistribution class is refused", sourceGate({ ...live, licence_id: "lic-1" }).reason === "redistribution-unrecorded");
  // Naming a licence is not having one: the register decides.
  const at = Date.parse("2026-12-20T00:00:00Z"), src = { ...live, licence_id: "lic-1", redistribution: "api" };
  const gate = (x = {}, s = src, now = at) => sourceGate(s, { now, register: { schema: "source-licences/1", licences: [{ licence_id: "lic-1", source: "src:vendor", state: "active", redistribution: "api", upstreams: ["src:vendor"], effective: "2026-01-01", expires: null, decision_ref: "fixture", terms: TERMS(), ...x }] } });
  check("a registered source in force, whose terms let the response be stored, is enabled", gate().enabled === true && gate().reason === null, gate());
  for (const [name, g, reason] of [
    ["a licence id nobody registered", sourceGate(src, { now: at }), "licence-not-in-register"],
    ["another source's licence", gate({ source: "src:other" }), "licence-of-another-source"],
    ["a wider class than the register's", gate({ redistribution: "display_only" }), "redistribution-differs-from-register"],
    ["a licence under review", gate({ state: "under_review" }), "licence_under_review"],
    ["a licence that has ended", gate({ expires: "2026-12-20" }), "licence_expired"],
    ["terms nobody read", gate({ terms: undefined }), "right_store_raw_not_read"],
    ["terms that do not settle storage", gate({ terms: TERMS({ store_raw: "unclear" }) }), "right_store_raw_unclear"],
    ["terms that refuse storage", gate({ terms: TERMS({ store_raw: "refused" }) }), "right_store_raw_refused"],
    ["an invalid register", gate({ decision_ref: null }), "register-invalid"],
  ]) check(`${name}: refused (${reason})`, g.enabled === false && g.state === "disabled" && g.reason === reason, g);
  for (const l of REGISTER.licences) check(`${l.licence_id}: no live request today`, sourceGate({ source_id: l.source, licence_id: l.licence_id, redistribution: l.redistribution }).enabled === false);
  check("operator switch disables a licensed source", sourceGate({ ...live, licence_id: "lic-1", redistribution: "c", enabled: false }).state === "disabled");
  check("recorded sources are refused outside tests", sourceGate({ ...live, recorded: true }).reason === "recorded-source-outside-test");
}
{
  const v = parseExactJson('{"p":12345678901234567890.123456789,"e":1e5,"n":-2,"s":"0.10"}');
  check("exact JSON keeps every digit of a numeric literal", exactDecimal(v.p) === "12345678901234567890.123456789", v.p);
  check("exponent and negative numbers are not decimals", exactDecimal(v.e) === null && exactDecimal(v.n) === null);
  check("string decimals pass, integers checked", exactDecimal(v.s) === "0.10" && exactInt({ exact: "1.5" }) === null);
}
check("ingestion is off unless MARKET_INGEST_ENABLED is \"1\"",
  !ingestEnabled({}) && !ingestEnabled({ MARKET_INGEST_ENABLED: "true" }) && ingestEnabled({ MARKET_INGEST_ENABLED: "1" }));
check("budgets are provisional configuration", DEFAULT_BUDGETS.maxSubrequests > 0 && DEFAULT_BUDGETS.maxRowsWritten > 0);
{
  const src = fs.readFileSync(path.join(root, "worker/handlers/ingest-market.js"), "utf8") +
    fs.readdirSync(path.join(root, "worker/lib/sources")).map((f) => fs.readFileSync(path.join(root, "worker/lib/sources", f), "utf8")).join("");
  check("no new fetch() call site: every request goes through the injected transport", !/(?<![.\w])fetch\(/.test(src));
}

/* ---------- disabled by default ---------- */
{
  const db = freshDb();
  const r = await runMarketIngest({ HEALTH_DB: db }, { sources: adapters(), evidence: { put: async () => {} }, subjects: FX.subjects, transport: recordedTransport(), allowRecorded: true });
  check("disabled job: skipped, nothing requested, nothing written", r.outcome === "skipped" &&
    one(db, "SELECT COUNT(*) n FROM price_observations").n === 0 && one(db, "SELECT COUNT(*) n FROM job_runs").n === 0, r);
}

/* ---------- the 25-subject run ---------- */
const db = freshDb();
const env = envFor(db);
const now = clock(T + 1000);
const store = memStore();
const tr = recordedTransport();
const base = { sources: adapters(), subjects: FX.subjects, allowRecorded: true, evidence: store, now };
{
  // #196: with no evidence store nothing is fetched and nothing is written.
  const d = freshDb();
  let asked = 0;
  const r = await runMarketIngest(envFor(d), { ...base, evidence: undefined, transport: async () => { asked++; return { status: 200, text: "{}" }; } });
  const n = (await d.prepare("SELECT (SELECT COUNT(*) FROM price_observations) + (SELECT COUNT(*) FROM supply_observations) AS n").first()).n;
  check("no evidence store: the run fails as evidence_unavailable, with no request and no row",
    r.outcome === "failed" && r.errorClass === "evidence_unavailable" && asked === 0 && n === 0 && Object.values(r.sources).some((x) => x.reason === "evidence_unavailable"), { r, asked, n });
  const d2 = freshDb();
  let threw = false;
  try { await runMarketIngest(envFor(d2), { ...base, transport: recordedTransport(), evidence: { put: async () => { throw new Error("bucket down"); } } }); } catch { threw = true; }
  const n2 = (await d2.prepare("SELECT (SELECT COUNT(*) FROM price_observations) + (SELECT COUNT(*) FROM supply_observations) AS n").first()).n;
  const last = await d2.prepare("SELECT outcome FROM job_runs ORDER BY id DESC LIMIT 1").first();
  check("evidence store failing: no row is written and the run is recorded failed", n2 === 0 && last.outcome === "failed", { threw, n2, last });
}
const r1 = await runMarketIngest(env, { ...base, transport: tr });
{
  check("complete run: outcome ok", r1.outcome === "ok", r1);
  check("only recorded requests were made", tr.unexpected.length === 0, tr.unexpected);
  for (const t of ["price_observations", "supply_observations"]) {
    const per = all(db, `SELECT subject_id, source_id, COUNT(*) n FROM ${t} GROUP BY subject_id, source_id`);
    check(`${t}: exactly one row per subject and source (25 × 2)`, per.length === 50 && per.every((x) => x.n === 1), per.length);
  }
  const rows = [...all(db, "SELECT * FROM price_observations"), ...all(db, "SELECT * FROM supply_observations")];
  check("every row has observation time, ingestion time, source, unit and evidence hash", rows.every((x) =>
    Number.isInteger(x.observed_at) && x.ingested_at === T + 1000 && x.source_id &&
    (x.quote_currency === "USD" || x.decimals === 18) && /^[0-9a-f]{64}$/.test(x.evidence_hash) && x.evidence_locator.startsWith("evidence://market/")));
  const raw = JSON.parse(FX.recorded[0].text).data.find((d) => d.id === "a-07");
  const got = one(db, "SELECT price FROM price_observations WHERE source_id = 'src:feed-a' AND subject_id = ?", FX.subjects[6].subject_id).price;
  const lit = FX.recorded[0].text.match(/"id":"a-07","price":([0-9.]+)/)[1];
  check("prices are stored with every digit the source sent", got === lit && lit.length > 17, { got, lit, raw });
  const stale = all(db, "SELECT status, reason, observed_at FROM price_observations WHERE status = 'stale'");
  check("source times older than the price budget are stored as stale with a reason",
    stale.length > 0 && stale.every((x) => x.reason === "source-time-stale" && T + 1000 - x.observed_at >= 15 * MIN), stale.length);
  check("8 requests: 2 for the 25-batch source, 6 for the 10-batch source", r1.metrics.subrequests === 8 && tr.calls.length === 8, r1.metrics);
  check("8 raw bodies stored as evidence, keyed by content hash", store.m.size === 8 && [...store.m.keys()].every((k) => /^market\/src:feed-[ab]\/[0-9a-f]{64}\.json$/.test(k)));
  const run = one(db, "SELECT * FROM job_runs WHERE job = ? ORDER BY id DESC LIMIT 1", JOB);
  const d = JSON.parse(run.detail);
  check("run metrics recorded for #114: subrequests, rows read/written, wall time", run.outcome === "ok" && run.subrequests_used === 8 &&
    d.rows_written === 100 && d.rows_read === 100 + 8 && /* one read before each of the 8 requests */ Number.isInteger(d.wall_ms), { run, d });
  const lc = await lastCompleteSet(env, "src:feed-b", "price", T + 1000);
  check("each partition records its completed cycle", lc.cycle === 1 && lc.completed_at === T + 1000 && lc.in_progress_after === null, lc);
}

/* ---------- replay ---------- */
let replayAt;
{
  const before = dump(db);
  now.add(MIN);
  replayAt = now();
  const r2 = await runMarketIngest(env, { ...base, transport: recordedTransport() });
  check("replaying the same responses writes nothing", r2.outcome === "ok" && r2.metrics.rows_written === 0, r2.metrics);
  check("replay: observation tables are identical", dump(db) === before);
  check("replay: every subject reports unchanged", Object.values(r2.outcomes).every((per) => Object.values(per).every((o) => o === "unchanged")));
}

/* ---------- failure semantics on the populated database ---------- */
{
  const s7 = FX.subjects[6];
  const beforePrice = await latestPrice(db, s7, { asOf: now(), source_id: "src:feed-a" });
  now.add(6 * 3600000);
  const failing = async () => ({ status: 503, text: "unavailable" });
  const r3 = await runMarketIngest(env, { ...base, transport: failing });
  check("a run where every request fails is failed", r3.outcome === "failed", r3.outcome);
  check("…and degrades every source", Object.values(r3.sources).every((s) => s.state === "degraded"), r3.sources);
  const after = await latestPrice(db, s7, { asOf: now(), source_id: "src:feed-a" });
  check("the last complete observation set stays readable after a failed run", after.obs_id === beforePrice.obs_id, { after, beforePrice });
  const lc = await lastCompleteSet(env, "src:feed-a", "price", now());
  check("…and its age is reported (from the last complete cycle, not the failed run)", lc.completed_at === replayAt && lc.freshness.age_ms === now() - replayAt && lc.freshness.freshness !== "fresh", lc);
  check("no failed fetch wrote a row", one(db, "SELECT COUNT(*) n FROM price_observations").n === 50);
}

/* ---------- five failure fixtures ---------- */
const one1 = [FX.subjects[0]];
const ad1 = () => jsonFeedAdapter({ source_id: "src:feed-a", base_url: "https://feed-a.example/v1", recorded: true, datasets: ["price"], batch_size: 25 });
const kinds = {
  timeout: { transport: () => new Promise(() => {}), timeoutMs: 20 },
  "http-error": { transport: async () => ({ status: 500, text: "boom" }) },
  malformed: { transport: async () => ({ status: 200, text: "<html>not json" }) },
  "rate-limited": { transport: async () => ({ status: 429, text: "", headers: { "retry-after": "30" } }) },
  "empty-success": { transport: async () => ({ status: 200, text: '{"data":[]}' }) },
};
for (const [kind, o] of Object.entries(kinds)) {
  const d = freshDb();
  const r = await runMarketIngest(envFor(d), { sources: [ad1()], evidence: { put: async () => {} }, subjects: one1, allowRecorded: true, now: () => T, ...o });
  const outcome = r.outcomes[one1[0].subject_id]["src:feed-a|price"];
  const rows = one(d, "SELECT COUNT(*) n FROM price_observations").n + one(d, "SELECT COUNT(*) n FROM supply_observations").n;
  check(`${kind}: typed outcome, run failed, zero rows written`, outcome === kind && r.outcome === "failed" && rows === 0, { outcome, r: r.outcome, rows });
}
{
  const d = freshDb();
  const r = await callSource(async () => ({ status: 429, text: "", headers: { "retry-after": "30" } }), { url: "https://x.example/p?ids=a&api_key=SECRET" });
  check("rate limit keeps retry-after; locator drops the credential", r.failure === "rate-limited" && r.detail === "retry-after 30" && !r.locator.includes("SECRET"), r);
  void d;
}

/* ---------- per-subject outcomes inside a successful response ---------- */
{
  const d = freshDb();
  const subs = FX.subjects.slice(0, 5);
  const body = JSON.stringify({ data: [
    { id: "a-01", price: "0", currency: "usd", ts: FX.observed_base_unix_s },
    { id: "a-02", price: "abc", currency: "usd", ts: FX.observed_base_unix_s },
    { id: "a-03", price: "-1", currency: "usd", ts: FX.observed_base_unix_s },
    { id: "a-05", price: "2.5", currency: "usd", ts: FX.observed_base_unix_s },
  ] });
  const ad = jsonFeedAdapter({ source_id: "src:feed-a", base_url: "https://feed-a.example/v1", recorded: true, datasets: ["price"] });
  const r = await runMarketIngest(envFor(d), { sources: [ad], evidence: { put: async () => {} }, subjects: subs, allowRecorded: true, now: () => T, transport: async () => ({ status: 200, text: body }) });
  const o = (i) => r.outcomes[subs[i].subject_id]["src:feed-a|price"];
  check("a zero price is malformed, never stored", o(0) === "malformed" && !one(d, "SELECT 1 x FROM price_observations WHERE price = '0'"));
  check("non-numeric and negative prices are malformed", o(1) === "malformed" && o(2) === "malformed");
  check("a subject missing from the response is unavailable", o(3) === "unavailable");
  check("only the good record is written", o(4) === "observed" && one(d, "SELECT COUNT(*) n FROM price_observations").n === 1);

  const sbody = JSON.stringify({ data: [{ id: "a-01", amount: "0", decimals: 18, definition: "circulating", ts: FX.observed_base_unix_s },
    { id: "a-02", amount: "5", decimals: 18, definition: "total", ts: FX.observed_base_unix_s }] });
  const sad = jsonFeedAdapter({ source_id: "src:feed-a", base_url: "https://feed-a.example/v1", recorded: true, datasets: ["supply:circulating"] });
  const r2 = await runMarketIngest(envFor(d), { sources: [sad], evidence: { put: async () => {} }, subjects: subs.slice(0, 2), allowRecorded: true, now: () => T, transport: async () => ({ status: 200, text: sbody }) });
  check("a verified zero supply is observed-zero", r2.outcomes[subs[0].subject_id]["src:feed-a|supply:circulating"] === "observed-zero" &&
    one(d, "SELECT status FROM supply_observations WHERE subject_id = ?", subs[0].subject_id)?.status === "observed_zero");
  check("a supply of another definition is malformed, not stored as circulating", r2.outcomes[subs[1].subject_id]["src:feed-a|supply:circulating"] === "malformed");

  const unmapped = { subject_type: "asset", subject_id: "ast_" + "Z".repeat(26), provider_ids: {} };
  const t = recordedTransport();
  const r3 = await runMarketIngest(envFor(freshDb()), { sources: [ad], evidence: { put: async () => {} }, subjects: [unmapped], allowRecorded: true, now: () => T, transport: t });
  check("a subject without a provider mapping is unavailable and not requested", r3.outcomes[unmapped.subject_id]["src:feed-a|price"] === "unavailable" && t.calls.length === 0);
}

/* ---------- order, restatement, missing source time ---------- */
{
  const d = freshDb();
  const e = envFor(d);
  const s = [FX.subjects[0]];
  const ad = jsonFeedAdapter({ source_id: "src:feed-a", base_url: "https://feed-a.example/v1", recorded: true, datasets: ["price"] });
  const at = (ts, price) => async () => ({ status: 200, text: `{"data":[{"id":"a-01","price":"${price}","currency":"USD"${ts == null ? "" : `,"ts":${ts}`}}]}` });
  const go = (transport, t) => runMarketIngest(e, { sources: [ad], evidence: { put: async () => {} }, subjects: s, allowRecorded: true, now: () => t, transport });
  const ts0 = FX.observed_base_unix_s;
  await go(at(ts0, "2"), T + 1000);
  await go(at(ts0 - 600, "1"), T + 2000);
  check("an older observation arriving later is stored too", one(d, "SELECT COUNT(*) n FROM price_observations").n === 2);
  check("latest as of now is still the newer observation", (await latestPrice(d, s[0], { asOf: T + 3000 })).price === "2");
  check("the older observation keeps its own source time", one(d, "SELECT price FROM price_observations WHERE observed_at = ?", T - 600000)?.price === "1");

  await go(at(ts0, "2.5"), T + 4000);
  const rows = all(d, "SELECT obs_id, price, supersedes FROM price_observations WHERE observed_at = ? ORDER BY ingested_at", T);
  check("a restated value is a new row naming the one it supersedes", rows.length === 2 && rows[1].supersedes === rows[0].obs_id && rows[1].price === "2.5", rows);
  check("…and latest reads the restatement", (await latestPrice(d, s[0], { asOf: T + 5000 })).price === "2.5");

  // While one response is under way, another run stores a correction.
  const overtaken = await go(async () => { await go(at(ts0, "2.75"), T + 5000); return at(ts0, "2.5")(); }, T + 5000);
  const same = await go(async () => { await go(at(ts0, "2.8"), T + 5500); return at(ts0, "2.8")(); }, T + 5500);
  const now = async () => (await latestPrice(d, s[0], { asOf: T + 6000 })).price;
  check("a response overtaken by a correction writes nothing, and the subject is not completed", overtaken.outcome === "failed" && overtaken.partitions[0].lastFailure === "overtaken"
    && one(d, "SELECT COUNT(*) n FROM price_observations WHERE price = '2.5'").n === 1, overtaken.partitions);
  check("…one that agrees with it is only a repeat", same.partitions[0].lastFailure === "checkpoint-conflict" && one(d, "SELECT COUNT(*) n FROM price_observations WHERE price = '2.8'").n === 1 && await now() === "2.8", same.partitions);
  check("…while the original is still readable as of before", (await latestPrice(d, s[0], { asOf: T + 1500 })).price === "2");

  await go(at(null, "3"), T + 6000);
  const m = one(d, "SELECT observed_at, reason, status FROM price_observations WHERE reason = 'source-time-missing'");
  check("a price without a source time is stored at its receipt time, flagged", m && m.observed_at === T + 6000 && m.status === "observed", m);
  await go(at(null, "3"), T + 9000);
  check("the same untimed response replayed is not stored twice", one(d, "SELECT COUNT(*) n FROM price_observations WHERE reason = 'source-time-missing'").n === 1);
}

/* ---------- budgets and resumption ---------- */
{
  const d = freshDb();
  const e = envFor(d);
  const t = recordedTransport();
  const b = { sources: adapters(["src:feed-b"]), evidence: { put: async () => {} }, subjects: FX.subjects, allowRecorded: true, now: () => T + 1000, transport: t };
  const r1 = await runMarketIngest(e, { ...b, budgets: { maxSubrequests: 2 } });
  check("subrequest budget exhausted mid-run → partial", r1.outcome === "partial" && r1.budget === "subrequests", { o: r1.outcome, b: r1.budget });
  const cp = one(d, "SELECT cursor FROM job_checkpoints WHERE job = ? AND partition_key = 'src:feed-b|price'", JOB);
  check("checkpoint advanced exactly past the completed subjects", JSON.parse(cp.cursor).after === FX.subjects[19].subject_id, cp);
  check("rows written only for completed subjects", one(d, "SELECT COUNT(*) n FROM price_observations").n === 20);
  const r2 = await runMarketIngest(e, { ...b });
  check("the next run resumes and completes", r2.outcome === "ok", r2.outcome);
  const per = all(d, "SELECT subject_id, COUNT(*) n FROM price_observations GROUP BY subject_id");
  check("after resuming: every subject exactly once", per.length === 25 && per.every((x) => x.n === 1));
  check("the resumed run requested only the remaining price batch", t.calls.filter((u) => u.includes("/price")).length === 3);

  const d2 = freshDb();
  const r3 = await runMarketIngest(envFor(d2), { ...b, transport: recordedTransport(), budgets: { maxRowsWritten: 5 } });
  const cp2 = one(d2, "SELECT cursor FROM job_checkpoints WHERE partition_key = 'src:feed-b|price'");
  check("row budget: partial, five rows, checkpoint after the fifth subject", r3.outcome === "partial" && r3.budget === "rows" &&
    one(d2, "SELECT COUNT(*) n FROM price_observations").n === 5 && JSON.parse(cp2.cursor).after === FX.subjects[4].subject_id, { cp2, o: r3.outcome });
}

/* ---------- licensing gate in a run ---------- */
{
  const t = recordedTransport();
  const live = jsonFeedAdapter({ source_id: "src:vendor", base_url: "https://vendor.example/v1", datasets: ["price"] });
  const r = await runMarketIngest(envFor(freshDb()), { sources: [live], evidence: { put: async () => {} }, subjects: FX.subjects, now: () => T, transport: t });
  check("enabling an unlicensed live source is refused: skipped, not requested", r.outcome === "skipped" && r.sources["src:vendor"].reason === "unlicensed" && t.calls.length === 0, r);
}

/* ---------- failure isolation ---------- */
{
  const d = freshDb();
  const e = envFor(d);
  const broken = { ...ad1(), parse() { throw new TypeError("adapter bug"); } };
  let threw = false;
  try { await runMarketIngest(e, { sources: [broken], evidence: { put: async () => {} }, subjects: one1, allowRecorded: true, now: () => T, transport: async () => ({ status: 200, text: "{}" }) }); } catch { threw = true; }
  check("a programming error fails the run (recorded) …", threw && one(d, "SELECT outcome FROM job_runs WHERE job = ?", JOB).outcome === "failed");
  const r = await scheduledMarketIngest(e, { sources: [broken], evidence: { put: async () => {} }, subjects: one1, allowRecorded: true, now: () => T, transport: async () => ({ status: 200, text: "{}" }) });
  let after = null;
  await withJobRun(e, "rescore", async () => { after = "ran"; return { ok: true }; });
  check("… but scheduledMarketIngest never throws, and the next job still runs", r.outcome === "failed" && after === "ran" &&
    one(d, "SELECT outcome FROM job_runs WHERE job = 'rescore'").outcome === "ok", r);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} market-ingest checks passed`);
process.exit(failed.length ? 1 : 0);
