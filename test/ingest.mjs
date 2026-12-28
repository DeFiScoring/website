/* Asset ingestion scheduler (#144).
 *
 * The fixture adapter reads a synthetic paged endpoint, served here by a
 * stubbed fetch, in four shapes: a normal two-page partition, an empty page,
 * a malformed page and a timeout. Checked through the real scheduled()
 * dispatcher and the D1 shim (migrations through 0026):
 *   - off by default, and refused outside production;
 *   - pages are written once: replaying a tick leaves row counts unchanged;
 *   - malformed and timeout pages are unavailable, never empty, and a whole
 *     failed run leaves stored rows and their as-of in place;
 *   - the budget stops a tick as `aborted`, and the next tick resumes from
 *     the checkpoint;
 *   - an ingestion that throws does not change a re-score tick fired
 *     alongside it, and both write their job_runs rows;
 *   - a wallet scan writes nothing to the staging table.
 * Synthetic data only; any other request is refused.
 */
import fs from "node:fs";
import { D1, KV } from "./d1.mjs";
import worker from "../worker/index.js";
import { runScheduledIngest, ingestStatus } from "../worker/handlers/ingest.js";
import { FIXTURE_BASE } from "../worker/lib/ingest-adapters.js";

const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const T = 1_800_000_000_000;
const obs = (subject, v, t) => ({ subject_id: subject, quantity: "spot_price_usd", value: v, unit: "USD", observed_at: t });
const PAGES = {
  "p1:1": { observations: [obs("coingecko:alpha", "1.01", T - 60_000), obs("coingecko:beta", "2.02", T - 60_000), obs("coingecko:gamma", "3.03", T - 60_000)], next_page: 2, as_of: T - 60_000 },
  "p1:2": { observations: [obs("coingecko:delta", "4.04", T - 60_000), obs("coingecko:eps", "5.05", T - 60_000)], next_page: null, as_of: T - 60_000 },
  "empty:1": { observations: [], next_page: null, as_of: T - 30_000 },
};
let mode = "normal";
const requested = [];
globalThis.fetch = async (input) => {
  const url = typeof input === "string" ? input : input.url;
  if (!url.startsWith(FIXTURE_BASE)) return new Response("offline fixture", { status: 503 });
  const u = new URL(url);
  const key = `${u.searchParams.get("partition")}:${u.searchParams.get("page")}`;
  requested.push(key);
  if (mode === "down") { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }
  if (key.startsWith("slow:")) { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; }
  if (key.startsWith("bad:")) return new Response('{"observations":[{"subject_id":"x"', { status: 200, headers: { "content-type": "application/json" } });
  const body = PAGES[key];
  return body ? Response.json(body) : new Response("not found", { status: 404 });
};

const src = (...partitions) => [{ source_id: "fixture-prices", adapter: "fixture", partitions }];
const envOf = (extra = {}) => ({ HEALTH_DB: new D1("./migrations"), DEFI_CACHE: new KV(), ENVIRONMENT: "production", INGEST_ENABLED: "1", RELEASE_SHA: "t", ...extra });
const count = async (env) => (await env.HEALTH_DB.prepare("SELECT COUNT(*) AS n FROM ingest_staging").first()).n;
const quiet = async (fn) => {
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try { return await fn(); } finally { Object.assign(console, { log, warn, error }); }
};
async function fire(env, ...crons) {
  const pending = [];
  await quiet(async () => {
    for (const cron of crons) await worker.scheduled({ cron, scheduledTime: T }, env, { waitUntil(p) { pending.push(p); } });
    await Promise.allSettled(pending);
  });
}
const runs = async (env) => (await env.HEALTH_DB.prepare("SELECT job, outcome, error_class FROM job_runs ORDER BY id").all()).results;

/* ---------- the contract sink: live ingestion through applyBatch (#197) ---------- */
{
  const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
  const row = (i, value, at = T - 60_000) => ({ subject_id: `synthetic-${i}`, envelope: { licence_id: "synthetic-v1", raw_ref: null, status: "observed", unit: "USD",
    evidence_type: "market_feed", sub_kind: "spot_price", source_id: "synthetic_feed", subject_id: `synthetic-${i}`, dataset: "price_usd", observed_at: iso(at), value, locator: "fixture:contract-sink" } });
  let pages;
  const adapters = { env: { id: "env", costPerPage: 1, async fetchObservations(_s, _p, cursor) {
    const n = Number(cursor || 1), p = pages[n - 1];
    return { observations: p, status: "ok", nextCursor: n < pages.length ? String(n + 1) : null, asOf: T - 60_000, subrequests: 1 };
  } } };
  const sources = [{ source_id: "synthetic_feed", adapter: "env", partitions: ["p"], sink: "contract" }];
  const mk = () => envOf({ ENVIRONMENT: "production" });
  const tick = (env, now = T, extra = {}) => runScheduledIngest(env, null, { sources, adapters, now, ...extra });
  const dump = async (env) => JSON.stringify((await env.HEALTH_DB.prepare("SELECT * FROM observations ORDER BY obs_key, revision").all()).results);
  const dead = async (env) => (await env.HEALTH_DB.prepare("SELECT reason, run_id FROM observation_dead_letters").all()).results;
  const five = [1, 2, 3, 4, 5].map((i) => row(i, `${i}.00`));

  pages = [five.slice(0, 3), five.slice(3)];
  const env = mk();
  const first = await tick(env), clean = await dump(env);
  check("contract sink: two pages store five observations and nothing in staging", first.outcome === "ok" && first.written === 5 && JSON.parse(clean).length === 5 && await count(env) === 0, first);
  const again = [await tick(env, T + 1000), await tick(env, T + 2000)];
  check("contract sink: the same pages delivered three times leave the table byte-equal", again.every((r) => r.outcome === "ok" && r.written === 0) && await dump(env) === clean, again);

  // The write succeeds and the checkpoint does not: the acknowledgement is lost.
  const lost = mk();
  let first1 = true;
  const { contract } = (await import("../worker/handlers/ingest.js")).SINKS;
  const lossy = { contract: { id: "contract", async write(e, a) { const w = await contract.write(e, a); if (first1) { first1 = false; throw new Error("acknowledgement lost"); } return w; } } };
  const l1 = await tick(lost, T, { sinks: lossy }), l2 = await tick(lost, T, { sinks: lossy });
  check("contract sink: a page stored before its acknowledgement was lost is not stored twice", l1.partitions[0].reason === "sink_failed" && l2.outcome === "ok" && await dump(lost) === clean, { l1, l2 });

  pages = [[row(1, "1.50"), ...five.slice(1, 3)], five.slice(3)];
  const re = await tick(env, T + 3000);
  const revs = (await env.HEALTH_DB.prepare("SELECT revision, state, value_text, ingested_at FROM observations WHERE subject_id = 'synthetic-1' ORDER BY revision").all()).results;
  check("contract sink: a restated value is a second revision; the first is kept, superseded", re.written === 1 && revs.length === 2 && revs[0].value_text === "1.00" && revs[0].state === "superseded" &&
    revs[1].value_text === "1.50" && revs[1].state === "current" && revs[0].ingested_at !== revs[1].ingested_at, revs);

  pages = [[...Array(9)].map((_, i) => row(i + 1, `${i + 1}.00`)).concat({ malformed: { reason: "malformed_record", detail: "row 10" } })];
  const bad = mk(), p1 = await tick(bad), st = (await ingestStatus(bad, sources, adapters))[0];
  check("contract sink: one malformed record in ten → nine stored, one dead letter, and the run is partial, not ok",
    p1.outcome === "partial" && p1.written === 9 && p1.partitions[0].dead_letters === 1 && (await dead(bad)).map((d) => d.reason).join() === "malformed_record", { p1, d: await dead(bad) });
  check("contract sink: the partial cycle does not become the last complete as-of", st.state === "partial" && st.error === "dead_letters" && st.last_complete_as_of === null, st);
  const p2 = await tick(bad, T + 1000);
  check("contract sink: replaying it adds no second dead letter and still reads partial", p2.outcome === "partial" && p2.written === 0 && (await dead(bad)).length === 1, p2);

  // 5, then 6, then 5 again, with an unchanged as-of each time.
  const back = mk(), took = [];
  for (const [i, v] of ["5.00", "6.00", "5.00", "5.00"].entries()) { pages = [[row(1, v)]]; took.push((await tick(back, T + i * 1000)).written); }
  const backRows = JSON.parse(await dump(back)).map((r) => `${r.revision}:${r.value_text}:${r.state}`).join();
  check("contract sink: a value restated back to an earlier one is a third revision, and reading it again adds nothing", took.join() === "1,1,1,0" && backRows === "1:5.00:superseded,2:6.00:superseded,3:5.00:current", { took, backRows });

  const other = row(1, "1.00"); other.envelope.source_id = "another_source";
  pages = [[other]];
  const mix = mk(), rm = await tick(mix);
  check("contract sink: a row that names another source is a dead letter, not stored under it", rm.written === 0 && (await dead(mix))[0].reason === "source_mismatch" && await dump(mix) === "[]", rm);

  const hash = (c) => "0x" + c.repeat(64), chainAt = (c, value) => ({ envelope: { licence_id: "synthetic-v1", raw_ref: null, status: "observed", unit: "wei", evidence_type: "chain_state",
    sub_kind: "account_balance", source_id: "synthetic_feed", subject_id: "synthetic-a", dataset: "native_balance", chain_id: 1, block_number: 1000, block_hash: hash(c), finality: "latest",
    observed_at: iso(T - 60_000), value, locator: "fixture:contract-sink" } });
  const live = mk(), seen = [];
  for (const [i, c] of ["a", "b", "a"].entries()) {
    pages = [[chainAt(c, c === "a" ? "1" : "2")]];
    await tick(live, T + i * 1000);
    seen.push(JSON.parse(await dump(live)).filter((r) => r.state === "current").map((r) => r.value_text).join());
  }
  check("contract sink: live ingestion keeps one current row per height through a fork and back", seen.join("|") === "1|2|1", seen);

  pages = [[{ subject_id: "synthetic-1", quantity: "spot_price_usd", value: "1.25", unit: "USD", status: "observed", observed_at: T }]];
  const raw = mk(), r3 = await tick(raw);
  check("contract sink: a row without an envelope is a dead letter; no evidence type or licence is invented", r3.outcome === "partial" && r3.written === 0 && (await dead(raw))[0].reason === "missing_envelope" && await dump(raw) === "[]", r3);
}

/* ---------- off by default, and production only ---------- */
{
  const wr = fs.readFileSync("wrangler.jsonc", "utf8");
  check("wrangler.jsonc schedules */30 for ingestion and ships INGEST_ENABLED off",
    /"crons":\s*\[[^\]]*"\*\/30 \* \* \* \*"/.test(wr) && /"INGEST_ENABLED":\s*"0"/.test(wr));
  const env = envOf({ INGEST_ENABLED: "0" });
  await fire(env, "*/30 * * * *");
  const r = await runs(env);
  check("the */30 branch records one run each of ingest, build-snapshot and control-events, all skipped while disabled", r.length === 3 && r.map((x) => x.job).sort().join() === "build-snapshot,control-events,ingest" && r.every((x) => x.outcome === "skipped"), r);
  const pre = await runScheduledIngest(envOf({ ENVIRONMENT: "preview" }), null, { sources: src("p1"), now: T });
  check("a non-production deployment refuses to ingest", pre.skipped === "non_production" && requested.length === 0, pre);
  // #144: a missing name is not evidence of production. wrangler.jsonc sets none, so any deployment of it is refused.
  for (const [label, extra] of [["unset", { ENVIRONMENT: undefined }], ["empty", { ENVIRONMENT: "" }], ["different case", { ENVIRONMENT: "Production" }]]) {
    const r = await runScheduledIngest(envOf(extra), null, { sources: src("p1"), now: T });
    check(`ENVIRONMENT ${label}: ingestion refuses, with no request`, r.skipped === "non_production" && requested.length === 0, r);
  }
  const iso = await runScheduledIngest(envOf({ ENVIRONMENT: "loadtest", INGEST_ALLOW_NON_PRODUCTION: "1" }), null, { sources: src("p1"), now: T });
  check("an isolated database with INGEST_ALLOW_NON_PRODUCTION=1 still ingests", iso.skipped === undefined && iso.outcome !== "skipped", iso);
  requested.length = 0;
  const unknown = [];
  const w = console.warn;
  console.warn = (...a) => unknown.push(a.join(" "));
  await worker.scheduled({ cron: "1 2 3 4 5" }, env, { waitUntil() {} });
  console.warn = w;
  check("the unknown-cron warning path still works", unknown.some((l) => /unknown cron pattern/.test(l)), unknown);
}

/* ---------- normal + empty pages, replay idempotency ---------- */
{
  const env = envOf();
  const r1 = await runScheduledIngest(env, null, { sources: src("p1", "empty"), now: T });
  check("normal and empty pages: outcome ok, five rows written across two pages", r1.outcome === "ok" && r1.written === 5 && await count(env) === 5, r1);
  const st = await ingestStatus(env, src("p1", "empty"));
  const e = st.find((s) => s.partition.endsWith(":empty"));
  check("p1 is fresh; the empty partition is verified_empty (evidence, with its as-of), not unavailable",
    st.find((s) => s.partition.endsWith(":p1")).state === "fresh" && e.state === "verified_empty" &&
    e.last_complete_as_of === T - 30_000 && e.observed_empty_at === T && e.attempts === 0 && e.next_attempt_at === null, st);
  const r2 = await runScheduledIngest(env, null, { sources: src("p1", "empty"), now: T });
  check("replaying the same tick leaves row counts unchanged", r2.outcome === "ok" && r2.written === 0 && await count(env) === 5, r2);
  const row = await env.HEALTH_DB.prepare("SELECT source_id, observed_at, locator, status FROM ingest_staging WHERE subject_id = 'coingecko:alpha'").first();
  check("rows carry source, observation time, status and a credential-free locator",
    row.source_id === "fixture-prices" && row.observed_at === T - 60_000 && row.status === "observed" && row.locator.startsWith("GET ingest-fixture.invalid/v1/observations?"), row);

  /* ---------- whole run fails: stored rows and as-of survive ---------- */
  mode = "down";
  const r3 = await runScheduledIngest(env, null, { sources: src("p1", "empty"), now: T + 3_600_000 });
  mode = "normal";
  const after = await ingestStatus(env, src("p1", "empty"));
  check("a run where every page times out is failed, and its partitions unavailable", r3.outcome === "failed" && after.every((s) => s.state === "unavailable" && s.error === "timeout"), { r3, after });
  check("previously stored observations stay readable with their original as-of",
    await count(env) === 5 && after.find((s) => s.partition.endsWith(":p1")).last_complete_as_of === T - 60_000);
}

/* ---------- malformed and timeout pages ---------- */
{
  const env = envOf();
  const r = await runScheduledIngest(env, null, { sources: src("p1", "bad", "slow"), now: T });
  const st = Object.fromEntries((await ingestStatus(env, src("p1", "bad", "slow"))).map((s) => [s.partition.split(":")[1], s]));
  check("malformed page: unavailable (malformed), no rows", st.bad.state === "unavailable" && st.bad.error === "malformed");
  check("timeout page: unavailable (timeout), no rows", st.slow.state === "unavailable" && st.slow.error === "timeout");
  check("one good partition and two failed ones make the run partial", r.outcome === "partial" && r.succeeded === 1 && r.failed === 2 && await count(env) === 5, r);
}

/* ---------- budget: aborted, then resume from the checkpoint ---------- */
{
  const env = envOf({ INGEST_SUBREQUEST_BUDGET: "1" });
  requested.length = 0;
  const r1 = await runScheduledIngest(env, null, { sources: src("p1"), now: T });
  const cp = await ingestStatus(env, src("p1"));
  check("a tick that would exceed its budget stops at it and records aborted", r1.outcome === "aborted" && r1.subrequests === 1 && requested.join() === "p1:1", { r1, requested });
  check("the checkpoint holds the next page", cp[0].cursor === "2" && cp[0].state === "never_ingested", cp);
  const r2 = await runScheduledIngest(env, null, { sources: src("p1"), now: T + 1 });
  check("the next tick resumes at page 2 and completes the cycle",
    requested.join() === "p1:1,p1:2" && r2.outcome === "ok" && await count(env) === 5 && (await ingestStatus(env, src("p1")))[0].state === "fresh", { r2, requested });
}

/* ---------- isolation from the re-score tick ---------- */
{
  const baseline = envOf({ INGEST_ENABLED: "0" });
  await fire(baseline, "*/15 * * * *");
  const env = envOf({ INGEST_SOURCES: JSON.stringify(src("p1")) });
  const batch = env.HEALTH_DB.batch.bind(env.HEALTH_DB);
  env.HEALTH_DB.batch = async (stmts) => {
    if (stmts.some((s) => /ingest_staging/.test(s.sql))) throw new Error("synthetic ingest write failure");
    return batch(stmts);
  };
  await fire(env, "*/30 * * * *", "*/15 * * * *");
  const r = await runs(env);
  const base = await runs(baseline);
  check("an ingestion that throws records ingest=failed with its own row",
    r.some((x) => x.job === "ingest" && x.outcome === "failed"), r);
  check("the re-score tick fired alongside it has the same outcome as without ingestion",
    r.filter((x) => x.job === "rescore").map((x) => x.outcome).join() === base.filter((x) => x.job === "rescore").map((x) => x.outcome).join() && base.some((x) => x.job === "rescore"), { r, base });
}

/* ---------- reverse isolation: a broken wallet re-score leaves ingestion unchanged (#144) ---------- */
{
  const rows = async (env) => (await env.HEALTH_DB.prepare("SELECT source_id, subject_id, value, observed_at, status FROM ingest_staging ORDER BY subject_id").all()).results;
  const baseline = envOf({ INGEST_SOURCES: JSON.stringify(src("p1", "empty")) });
  await fire(baseline, "*/30 * * * *");
  const env = envOf({ INGEST_SOURCES: JSON.stringify(src("p1", "empty")) });
  // Break the wallet side: no watched-wallet table, and the re-score tick fired in the same instant.
  await env.HEALTH_DB.prepare("DROP TABLE watched_wallets").run();
  await fire(env, "*/15 * * * *", "*/30 * * * *");
  const r = await runs(env);
  const base = await runs(baseline);
  check("with the wallet tables broken, the re-score run records its own non-ok outcome",
    r.some((x) => x.job === "rescore") && !r.some((x) => x.job === "rescore" && x.outcome === "ok"), r);
  check("ingestion fired alongside it has the same outcome as on its own",
    r.filter((x) => x.job === "ingest").map((x) => x.outcome).join() === base.filter((x) => x.job === "ingest").map((x) => x.outcome).join() && base.some((x) => x.job === "ingest" && x.outcome === "ok"), { r, base });
  check("and writes exactly the same staging rows", JSON.stringify(await rows(env)) === JSON.stringify(await rows(baseline)) && (await rows(env)).length === 5, null);
}

/* ---------- separation: budgets and writers ---------- */
{
  const ing = fs.readFileSync("worker/handlers/ingest.js", "utf8");
  check("ingestion has its own budget variable and imports nothing from the wallet jobs",
    /INGEST_SUBREQUEST_BUDGET/.test(ing) && !/RESCORE_|rescore\.js|cron\.js/.test(ing));
  const writers = [];
  const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = `${d}/${f.name}`; if (f.isDirectory()) walk(p); else if (p.endsWith(".js") && /INSERT[^;]*ingest_staging|UPDATE\s+ingest_staging|DELETE\s+FROM\s+ingest_staging/is.test(fs.readFileSync(p, "utf8"))) writers.push(p); } };
  walk("worker");
  check("only the ingestion handler writes ingest_staging", writers.length === 1 && writers[0] === "worker/handlers/ingest.js", writers);
  const env = envOf();
  const ORIGIN = "https://defiscoring.com";
  await quiet(() => worker.fetch(new Request(`${ORIGIN}/api/wallet-score?wallet=0x${"ab".repeat(20)}`, { headers: { origin: ORIGIN } }), env, { waitUntil() {}, passThroughOnException() {} }));
  check("a wallet scan performs zero writes to the staging table", await count(env) === 0);
  // #144: not only staging; every observation table the migrations create stays empty.
  const tables = (await env.HEALTH_DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE '%observations%' OR name = 'ingest_staging') ORDER BY name").all()).results.map((r) => r.name);
  const rows = {};
  for (const t of tables) rows[t] = (await env.HEALTH_DB.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first()).n;
  check("a wallet scan performs zero writes to any observation table (#144)",
    tables.length >= 8 && ["price_observations", "supply_observations", "cap_observations", "observations"].every((t) => tables.includes(t)) && Object.values(rows).every((n) => n === 0), rows);
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} ingest checks passed`);
process.exit(failed.length ? 1 : 0);
