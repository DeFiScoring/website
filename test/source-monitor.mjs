/* Read-only feed monitor (#201): probes over #199 replay datasets, status
 * aggregation for the six fixtures, incident dedupe, probe budget, and the
 * guarantees that the monitor imports no product writer and stores no
 * credential or URL. Offline.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDataset, createReplayFetch } from "./lib/replay.mjs";
import {
  SOURCE_STATE, PROBE_ERROR, probeOnce, aggregate, incidentUpdates, probeRequestsPerDay, conformance, divergenceBp,
} from "../worker/lib/source-monitor.js";
import { identityKey, requestIdentity } from "../worker/lib/request-identity.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const DS = (n) => path.join(root, "test/datasets/replay", n);
const expectOf = (n) => JSON.parse(fs.readFileSync(path.join(DS(n), "expect.json"), "utf8"));
const SHAPE = { asset: "string", price_usd: "string", observed_at: "string" };
const NOW = "2026-11-30T12:00:00Z";
const T = Date.parse(NOW);

// Deterministic clock: each fetch takes `latency` ms of simulated time.
function timed(fetchFn, clock, latency = 120) {
  return async (u, i) => { clock.t += latency; return fetchFn(u, i); };
}
function probeFor(feed, subject) {
  const host = feed === "feed_a" ? "feed-a.synthetic.invalid" : "feed-b.synthetic.invalid";
  return {
    source_id: `synthetic_${feed}`, probe_id: "price_probe",
    request: { url: `https://${host}/v1/price?asset=${subject}${feed === "feed_a" ? "&apikey=MONITOR-KEY-123456" : ""}` },
    shape: SHAPE, value_path: "price_usd",
  };
}
async function runTicks(dataset, probes, ticks, { latency = 120, intervalMs = 15 * 60_000 } = {}) {
  const rf = createReplayFetch(dataset);
  const clock = { t: T - ticks * intervalMs };
  const out = [];
  for (let k = 0; k < ticks; k++) {
    clock.t = T - (ticks - 1 - k) * intervalMs;
    for (const p of probes) out.push(await probeOnce(timed(rf.fetch, clock, latency), p, { clock: () => clock.t }));
  }
  return out;
}
const CFG = { now: NOW, monitorLastRunAt: NOW, intervalMs: 15 * 60_000, failAfter: 3, degradedLatencyMs: 5_000, divergenceTolBp: 200 };
const SOURCES = [
  { source_id: "synthetic_feed_a", configured: true, corroborated_by: "synthetic_feed_b" },
  { source_id: "synthetic_feed_b", configured: true },
];
const stateOf = (rows, id) => rows.find((r) => r.source_id === id);

/* ---------- 1. healthy source ---------- */
let healthyRows;
{
  const ex = expectOf("clean");
  const s = ex.subjects[0];
  const res = await runTicks(loadDataset(DS("clean")), [probeFor("feed_a", s), probeFor("feed_b", s)], 3);
  healthyRows = aggregate(SOURCES, res, CFG);
  check("[healthy] both sources ok", stateOf(healthyRows, "synthetic_feed_a").state === SOURCE_STATE.OK && stateOf(healthyRows, "synthetic_feed_b").state === SOURCE_STATE.OK, healthyRows);
  check("[healthy] last success, latency and divergence reported", Date.parse(stateOf(healthyRows, "synthetic_feed_a").last_success) === T && stateOf(healthyRows, "synthetic_feed_a").latest_latency_ms === 120 && stateOf(healthyRows, "synthetic_feed_a").divergence_bp < 10, stateOf(healthyRows, "synthetic_feed_a"));
  const slow = await runTicks(loadDataset(DS("clean")), [probeFor("feed_b", s)], 1, { latency: 8_000 });
  check("a slow but successful probe is degraded", aggregate([SOURCES[1]], slow, CFG)[0].state === SOURCE_STATE.DEGRADED);
}

/* ---------- 2. timeout ---------- */
{
  const ex = expectOf("timeout");
  const s = ex.subjects.find((x) => ex.expect[x].feed_a_reason === "timeout");
  const res = await runTicks(loadDataset(DS("timeout")), [probeFor("feed_a", s)], 3);
  const row = aggregate([{ source_id: "synthetic_feed_a", configured: true }], res, CFG)[0];
  check("[timeout] three consecutive timeouts: failing", row.state === SOURCE_STATE.FAILING && row.consecutive_failures === 3 && row.reasons[0].endsWith(PROBE_ERROR.TIMEOUT), row);
  const one = aggregate([{ source_id: "synthetic_feed_a", configured: true }], res.slice(0, 1), CFG)[0];
  check("[timeout] a single timeout is degraded, not failing", one.state === SOURCE_STATE.DEGRADED, one);
}

/* ---------- 3. HTTP error ---------- */
{
  const ex = expectOf("partial");
  const s = ex.subjects.find((x) => ex.expect[x].feed_a_reason === "http_404");
  const res = await runTicks(loadDataset(DS("partial")), [probeFor("feed_a", s)], 3);
  const row = aggregate([{ source_id: "synthetic_feed_a", configured: true }], res, CFG)[0];
  check("[http-error] repeated 404s: failing with http_error", row.state === SOURCE_STATE.FAILING && res.every((r) => r.http_status === 404 && r.error === PROBE_ERROR.HTTP), row);
}

/* ---------- 4. changed field name ---------- */
{
  const req = { url: "https://feed-a.synthetic.invalid/v1/price?asset=ast_drift&apikey=K" };
  const ds = { entries: [{ key: identityKey(requestIdentity(req)), response: { status: 200, body: { asset: "ast_drift", priceUsd: "1.00", observed_at: NOW } } }] };
  const res = await runTicks(ds, [{ ...probeFor("feed_a", "ast_drift"), request: req }], 1);
  const row = aggregate([{ source_id: "synthetic_feed_a", configured: true }], res, CFG)[0];
  check("[schema-drift] a renamed field is schema-drift on the first probe", row.state === SOURCE_STATE.SCHEMA_DRIFT && row.schema_drift && row.reasons[0] === "schema_drift:price_usd", row);
  check("conformance flags a wrong type too", conformance({ a: 1 }, { a: "string" }).wrong_type[0] === "a");
}

/* ---------- 5. primary and corroborating values diverging ---------- */
{
  const ex = expectOf("conflicting");
  const s = ex.subjects.find((x) => ex.expect[x].combined === "conflicting");
  const res = await runTicks(loadDataset(DS("conflicting")), [probeFor("feed_a", s), probeFor("feed_b", s)], 1);
  const rows = aggregate(SOURCES, res, CFG);
  const a = stateOf(rows, "synthetic_feed_a");
  check("[diverging] primary vs corroborating beyond tolerance: diverging", a.state === SOURCE_STATE.DIVERGING && a.diverging && a.divergence_bp === 800, a);
  check("divergenceBp is null without both values", divergenceBp(null, 1) === null);
}

/* ---------- 6. monitor not run for longer than its interval ---------- */
{
  const rows = aggregate(SOURCES, [], { ...CFG, monitorLastRunAt: "2026-11-30T11:00:00Z" });
  check("[monitor-stale] every configured source is unknown, never a stale ok", rows.every((r) => r.state === SOURCE_STATE.UNKNOWN && r.reasons[0] === "monitor_not_run_recently"), rows);
  const stale = aggregate(SOURCES, (await runTicks(loadDataset(DS("clean")), [probeFor("feed_b", expectOf("clean").subjects[0])], 1)), { ...CFG, monitorLastRunAt: null });
  check("[monitor-stale] a monitor that never ran is unknown even with old results", stale.every((r) => r.state === SOURCE_STATE.UNKNOWN));
  check("an unconfigured source is not-configured", aggregate([{ source_id: "x", configured: false }], [], CFG)[0].state === SOURCE_STATE.NOT_CONFIGURED);
}

/* ---------- incident dedupe: once per incident, not per probe ---------- */
{
  let incidents = {};
  const sent = [];
  const seq = [SOURCE_STATE.OK, SOURCE_STATE.FAILING, SOURCE_STATE.FAILING, SOURCE_STATE.SCHEMA_DRIFT, SOURCE_STATE.FAILING, SOURCE_STATE.OK, SOURCE_STATE.OK, SOURCE_STATE.FAILING];
  for (const [i, st] of seq.entries()) {
    const u = incidentUpdates(incidents, [{ source_id: "s", state: st }], { now: `t${i}` });
    incidents = u.incidents; sent.push(...u.notify);
  }
  check("operator notification fires once per incident (open, resolve, reopen)",
    JSON.stringify(sent.map((n) => n.kind)) === JSON.stringify(["opened", "resolved", "opened"]), sent);
  check("a change between alerting states updates the incident silently", sent.filter((n) => n.state === SOURCE_STATE.SCHEMA_DRIFT).length === 0);
}

/* ---------- probe budget ---------- */
const doc = fs.readFileSync(path.join(root, "docs/data-contracts/source-monitor.md"), "utf8");
{
  const plan = JSON.parse(doc.match(/```json probe-plan\n([\s\S]*?)```/)[1]);
  const perDay = probeRequestsPerDay(plan.probes);
  for (const [src, budget] of Object.entries(plan.daily_budget)) {
    check(`probe volume for ${src} (${perDay[src]}/day) is within its documented budget (${budget})`, perDay[src] <= budget, { perDay: perDay[src], budget });
    check(`documented per-day count for ${src} matches the computed one`, plan.expected_per_day[src] === perDay[src], { doc: plan.expected_per_day[src], computed: perDay[src] });
  }
}

/* ---------- isolation and secrecy ---------- */
{
  const src = fs.readFileSync(path.join(root, "worker/lib/source-monitor.js"), "utf8");
  const imports = [...src.matchAll(/^import[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  check("the monitor imports nothing but request identity (no observation, cohort, score or alert writer)", JSON.stringify(imports) === JSON.stringify(["./request-identity.js"]), imports);
  check("the monitor module contains no SQL and touches no binding", !/\b(INSERT|UPDATE|DELETE)\b|env\.\w+/.test(src));
  const res = await runTicks(loadDataset(DS("clean")), [probeFor("feed_a", expectOf("clean").subjects[0])], 1);
  const text = JSON.stringify(res);
  check("no credential or full request URL in stored results", !text.includes("MONITOR-KEY") && !text.includes("https://") && res[0].request.includes("apikey=[redacted]"), res[0].request);
}

/* ---------- states documented ---------- */
for (const s of Object.values(SOURCE_STATE)) check(`doc defines state ${s}`, doc.includes("`" + s + "`"), s);

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
