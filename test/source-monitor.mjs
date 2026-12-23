/* Read-only feed monitor (#201): probes over #332 replay datasets, per-source
 * state, data status, licence, retries, incident dedupe, probe budget, and
 * the guarantees that the monitor imports no product writer and stores no
 * credential or URL; then the source_probe_results store over the real
 * migrations. Offline: every fetch is a createReplay() fetch.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadDataset, createReplay } from "./lib/replay.mjs";
import {
  SOURCE_STATE, PROBE_ERROR, DATA_STATUS, probeOnce, aggregate, incidentUpdates, probeRequestsPerDay,
  conformance, divergenceBp, readOnlyProblem, READ_ONLY_RPC_METHODS,
} from "../worker/lib/source-monitor.js";
import { safeLocator } from "../worker/lib/evidence.js";
import { freshness as realFreshness, DATASETS } from "../worker/lib/freshness.js";
import { createHash } from "node:crypto";
import { D1, KV } from "./d1.mjs";
import { feedMonitorChecks } from "./lib/feed-monitor-checks.mjs";
import { probeResultsChecks } from "./lib/probe-results-checks.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}

const NOW = "2026-12-01T00:00:00Z";
const T = Date.parse(NOW);
const MIN = 60_000, HOUR = 60 * MIN;
// Stand-in for a chain-tip budget, in the #146 freshness() result shape:
// the registry has no chain-tip dataset yet (adding one is #146's call).
const TIP_STALE_AFTER = HOUR;
const freshnessStandIn = (ds, asOf, now) =>
  ds === "chain_tip_standin" ? { freshness: now - asOf < TIP_STALE_AFTER ? "fresh" : "stale" } : realFreshness(ds, asOf, now);
const CFG = { now: NOW, monitorLastRunAt: NOW, intervalMs: 15 * MIN, failAfter: 3, degradedLatencyMs: 5_000, divergenceTolBp: 200, freshness: freshnessStandIn };
// A key-shaped value built at run time; it must never reach a result row.
const KEY = ["MON", "ITOR", "KEY", String(123456)].join("-");
const replays = [];
// Every runTicks() result list, for the source_probe_results round trip (#201).
const RUNS = [];

// Deterministic clock: each fetch takes `latency` ms of simulated time.
function timed(fetchFn, clock, latency) {
  return async (u, i) => { clock.t += latency; return fetchFn(u, i); };
}
const urlOf = (id, { key = true } = {}) => "https://" + id.replace(/^GET /, "") + (key ? `&apikey=${KEY}` : "");
const requestOf = (ds, re) => ds.entries.map((e) => e.request).find((r) => re.test(r));

const ETHERSCAN = {
  shape: { status: "string", message: "string", result: "string" },
  value_path: "result",
  error_envelope: { path: "status", equals: "0", message_path: "result" },
};
const balanceProbe = (id, source_id = "etherscan_balance") => ({ source_id, probe_id: "balance", request: { url: urlOf(id) }, ...ETHERSCAN });
const tipProbe = (id, source_id = "etherscan_tip") => ({
  source_id, probe_id: "tip", request: { url: urlOf(id) },
  shape: { "result.hash": "string", "result.timestamp": "string" },
  data_time: { path: "result.timestamp", unit: "hex_seconds", dataset: "chain_tip_standin" },
});

async function runTicks(dataset, probes, ticks, { latency = 120, intervalMs = 15 * MIN, now = T, retries = 0 } = {}) {
  const rp = createReplay(dataset);
  replays.push(rp);
  const clock = { t: 0 };
  const out = [];
  for (let k = 0; k < ticks; k++) {
    clock.t = now - (ticks - 1 - k) * intervalMs;
    for (const p of probes) out.push(await probeOnce(timed(rp.fetch, clock, latency), p, { clock: () => clock.t, retries }));
  }
  RUNS.push(out);
  return { out, rp };
}
const one = (src, rows, cfg = CFG) => aggregate([{ configured: true, licence_class: "synthetic", ...src }], rows, cfg)[0];

/* ---------- 1. healthy (clean-cohort-25) ---------- */
{
  const ds = loadDataset("clean-cohort-25");
  const bal = requestOf(ds, /action=balance&/);
  const tip = requestOf(ds, /eth_getBlockByNumber/);
  const tipAt = parseInt(ds.entries.find((e) => e.request === tip).responses[0].json.result.timestamp, 16) * 1000;
  const now = tipAt + 5 * MIN;
  const { out, rp } = await runTicks(ds, [balanceProbe(bal), tipProbe(tip)], 3, { now });
  const cfg = { ...CFG, now: new Date(now).toISOString(), monitorLastRunAt: new Date(now).toISOString() };
  const rows = aggregate([
    { source_id: "etherscan_balance", configured: true, licence_class: ds.manifest.licence_class },
    { source_id: "etherscan_tip", configured: true, licence_class: ds.manifest.licence_class },
  ], out, cfg);
  check("[healthy] balance and tip sources ok", rows.every((r) => r.state === SOURCE_STATE.OK && r.reasons.length === 0), rows);
  check("[healthy] last success, latency, attempts and data status reported",
    Date.parse(rows[0].last_success) === now && rows[0].latest_latency_ms === 120 && rows[0].latest_attempts === 1 && rows[0].data_status === DATA_STATUS.OBSERVED, rows[0]);
  check("[healthy] tip data is fresh (5 min old)", rows[1].data_status === DATA_STATUS.OBSERVED && rows[1].data_age_ms === 5 * MIN, rows[1]);
  check("[healthy] licence carried from the dataset manifest", rows.every((r) => r.licence === "synthetic"), rows.map((r) => r.licence));
  check("[deterministic] exactly one request per probe per tick", rp.stats.subrequests === 6 && Object.values(rp.stats.byIdentity).every((n) => n === 3), rp.stats.byIdentity);
  const slow = await runTicks(ds, [balanceProbe(bal)], 1, { latency: 8_000 });
  check("a slow but successful probe is degraded", one({ source_id: "etherscan_balance" }, slow.out).state === SOURCE_STATE.DEGRADED);
}

/* ---------- 2. source outage: every read times out (provider-timeout) ---------- */
{
  const ds = loadDataset("provider-timeout");
  const bal = requestOf(ds, /action=balance&/);
  const { out } = await runTicks(ds, [balanceProbe(bal)], 3);
  const row = one({ source_id: "etherscan_balance" }, out);
  check("[outage] three consecutive timeouts: failing", row.state === SOURCE_STATE.FAILING && row.consecutive_failures === 3 && row.reasons[0].endsWith(PROBE_ERROR.TIMEOUT), row);
  check("[outage] no value and no data status on a failed probe", out.every((r) => r.value === null) && row.data_status === DATA_STATUS.NONE, row);
  check("[outage] a single timeout is degraded, not failing", one({ source_id: "etherscan_balance" }, out.slice(0, 1)).state === SOURCE_STATE.DEGRADED);
  const r = await runTicks(ds, [balanceProbe(bal)], 3, { retries: 2 });
  check("[outage] with 2 retries: still failing, 3 attempts per probe, exactly 9 requests",
    one({ source_id: "etherscan_balance" }, r.out).state === SOURCE_STATE.FAILING && r.out.every((x) => x.attempts === 3) && r.rp.stats.subrequests === 9, r.rp.stats.subrequests);
}

/* ---------- 3. rate limited is our budget, not their outage (partial) ---------- */
{
  const ds = loadDataset("partial");
  const limited = ds.manifest.expect.unavailable[0];
  const observed = ds.manifest.expect.observed[0];
  const lim = await runTicks(ds, [balanceProbe(requestOf(ds, new RegExp(`action=balance&address=${limited}`)))], 3);
  const row = one({ source_id: "etherscan_balance" }, lim.out);
  check("[rate-limit] three 429s: rate-limited, never failing", row.state === SOURCE_STATE.RATE_LIMITED && row.reasons[0] === "consecutive_failures:3:rate_limited", row);
  check("[rate-limit] Retry-After recorded, not slept on", lim.out.every((x) => x.retry_after_s === 30 && x.http_status === 429), lim.out[0]);
  const ok = await runTicks(ds, [balanceProbe(requestOf(ds, new RegExp(`action=balance&address=${observed}`)))], 3);
  check("[rate-limit] a subject that answered in the same dataset is ok", one({ source_id: "etherscan_balance" }, ok.out).state === SOURCE_STATE.OK);
  const mixed = [...lim.out.slice(0, 2), { ...ok.out[0], ok: false, error: PROBE_ERROR.TIMEOUT, at: new Date(T + MIN).toISOString() }];
  check("[rate-limit] a run of failures that is not all rate limits is failing", one({ source_id: "etherscan_balance" }, mixed).state === SOURCE_STATE.FAILING);
  // 200 with the error envelope: the upstream saying no, not schema drift.
  const id = "GET api.etherscan.io/v2/api?action=balance&address=0x0000000000000000000000000000000000000001&chainid=1&module=account&tag=latest";
  const env200 = await runTicks([{ request: id, responses: [{ json: { status: "0", message: "NOTOK", result: "Max rate limit reached" } }] }], [balanceProbe(id)], 1);
  check("[false positive] 200 + rate-limit envelope is rate_limited, not schema_drift", env200.out[0].error === PROBE_ERROR.RATE_LIMITED && env200.out[0].drift === null, env200.out[0]);
  const err200 = await runTicks([{ request: id, responses: [{ json: { status: "0", message: "NOTOK", result: "Error! Invalid address format" } }] }], [balanceProbe(id)], 1);
  check("[false positive] 200 + other error envelope is upstream_error, not schema_drift", err200.out[0].error === PROBE_ERROR.UPSTREAM, err200.out[0]);
}

/* ---------- 4. malformed body: deterministic, not retried ---------- */
{
  const ds = loadDataset("malformed-body");
  const { out, rp } = await runTicks(ds, [balanceProbe(requestOf(ds, /action=balance&/))], 3, { retries: 2 });
  check("[malformed] failing with malformed_body", one({ source_id: "etherscan_balance" }, out).state === SOURCE_STATE.FAILING && out.every((r) => r.error === PROBE_ERROR.MALFORMED), out[0]);
  check("[malformed] a deterministic error is not retried (3 requests for 3 probes)", out.every((r) => r.attempts === 1) && rp.stats.subrequests === 3, rp.stats.subrequests);
}

/* ---------- 5. changed field name ---------- */
{
  const id = "GET api.etherscan.io/v2/api?action=balance&address=0x0000000000000000000000000000000000000002&chainid=1&module=account&tag=latest";
  const { out } = await runTicks([{ request: id, responses: [{ json: { status: "1", message: "OK", balance: "5" } }] }], [balanceProbe(id)], 1);
  const row = one({ source_id: "etherscan_balance" }, out);
  check("[schema-drift] a renamed field is schema-drift on the first probe", row.state === SOURCE_STATE.SCHEMA_DRIFT && row.schema_drift && row.reasons[0] === "schema_drift:result", row);
  check("conformance flags a wrong type too", conformance({ a: 1 }, { a: "string" }).wrong_type[0] === "a");
}

/* ---------- 6. answering for the wrong chain (wrong-chain) ---------- */
{
  const ds = loadDataset("wrong-chain");
  const id = requestOf(ds, /eth_chainId/);
  const probe = { source_id: "etherscan_chain", probe_id: "chain", request: { url: urlOf(id) }, shape: { result: "string" }, expect_value: { path: "result", equals: "0x1" } };
  const { out } = await runTicks(ds, [probe], 1);
  const row = one({ source_id: "etherscan_chain" }, out);
  check("[wrong-chain] a well-formed answer for chain 137 is misconfigured, not ok", row.state === SOURCE_STATE.MISCONFIGURED && row.reasons[0] === "wrong_answer:0x89", row);
  check("[wrong-chain] opens an incident", incidentUpdates({}, [row], { now: NOW }).notify[0]?.state === SOURCE_STATE.MISCONFIGURED);
}

/* ---------- 7. primary and corroborating values diverging (conflicting-sources) ---------- */
{
  const ds = loadDataset("conflicting-sources");
  const cg = requestOf(ds, /coingecko\.com/), ll = requestOf(ds, /llama\.fi/);
  const probes = [
    { source_id: "coingecko", probe_id: "eth_usd", request: { url: urlOf(cg, { key: false }) }, shape: { "ethereum.usd": "number" }, value_path: "ethereum.usd" },
    { source_id: "defillama", probe_id: "eth_usd", request: { url: urlOf(ll, { key: false }) }, shape: { "coins.coingecko:ethereum.price": "number" }, value_path: "coins.coingecko:ethereum.price" },
  ];
  const { out } = await runTicks(ds, probes, 1);
  const rows = aggregate([
    { source_id: "coingecko", configured: true, corroborated_by: "defillama", licence_class: "synthetic" },
    { source_id: "defillama", configured: true, licence_class: "synthetic" },
  ], out, CFG);
  check("[diverging] beyond tolerance: diverging, 800 bp (manifest spread 0.08)",
    rows[0].state === SOURCE_STATE.DIVERGING && rows[0].divergence_bp === Math.round(ds.manifest.expect.spread * 10_000), rows[0]);
  check("[diverging] the corroborating source itself stays ok", rows[1].state === SOURCE_STATE.OK, rows[1]);
  check("divergenceBp is null without both values", divergenceBp(null, 1) === null);
  // Data status through the real #146 freshness() (price_observation budget),
  // on DefiLlama's own timestamp: fresh just after, stale past the budget.
  const llProbe = { ...probes[1], data_time: { path: "coins.coingecko:ethereum.timestamp", unit: "seconds", dataset: "price_observation" } };
  const ts = ds.entries.find((e) => e.request === ll).responses[0].json.coins["coingecko:ethereum"].timestamp * 1000;
  const at = (ms) => ({ ...CFG, now: new Date(ms).toISOString(), monitorLastRunAt: new Date(ms).toISOString(), freshness: realFreshness });
  const f1 = await runTicks(ds, [llProbe], 1, { now: ts + MIN });
  check("[data status, real #146 freshness()] fresh price within budget", one({ source_id: "defillama" }, f1.out, at(ts + MIN)).data_status === DATA_STATUS.OBSERVED);
  const late = ts + DATASETS.price_observation.withhold_after_ms - MIN;
  const f2 = await runTicks(ds, [llProbe], 1, { now: late });
  const r2 = one({ source_id: "defillama" }, f2.out, at(late));
  check("[data status, real #146 freshness()] past the stale budget: source ok, data stale", r2.state === SOURCE_STATE.OK && r2.data_status === DATA_STATUS.STALE, r2);
}

/* ---------- 8. verified empty is data, not a failure (verified-empty) ---------- */
{
  const ds = loadDataset("verified-empty");
  const { out } = await runTicks(ds, [balanceProbe(requestOf(ds, /action=balance&/))], 3);
  const row = one({ source_id: "etherscan_balance" }, out);
  check("[false positive] a zero balance is ok with data_status observed_zero", row.state === SOURCE_STATE.OK && row.data_status === DATA_STATUS.OBSERVED_ZERO && out[2].value === 0, row);
  check("[false positive] verified empty opens no incident", incidentUpdates({}, [row], { now: NOW }).notify.length === 0);
}

/* ---------- 9. stale data from a healthy source (stale) ---------- */
{
  const ds = loadDataset("stale");
  const clock = ds.manifest.expect.clock * 1000;
  const { out } = await runTicks(ds, [tipProbe(requestOf(ds, /eth_getBlockByNumber/))], 3, { now: clock });
  const iso = new Date(clock).toISOString();
  const row = one({ source_id: "etherscan_tip" }, out, { ...CFG, now: iso, monitorLastRunAt: iso });
  check("[stale data] source is ok (it answered); data_status stale with the manifest's tip age",
    row.state === SOURCE_STATE.OK && row.data_status === DATA_STATUS.STALE && row.data_age_ms === ds.manifest.expect.tip_age_seconds * 1000, row);
  check("[stale data] reason names the age; no incident (data freshness is #146's, not an outage)",
    row.reasons.includes(`data_stale:${ds.manifest.expect.tip_age_seconds}s`) && incidentUpdates({}, [row], { now: iso }).notify.length === 0, row.reasons);
}

/* ---------- 10. a retry that recovers ---------- */
{
  const id = "GET api.etherscan.io/v2/api?action=balance&address=0x0000000000000000000000000000000000000003&chainid=1&module=account&tag=latest";
  const flaky = () => [{ request: id, responses: [{ fault: "timeout" }, { json: { status: "1", message: "OK", result: "7" } }] }];
  const r = await runTicks(flaky(), [balanceProbe(id)], 1, { retries: 1 });
  const row = one({ source_id: "etherscan_balance" }, r.out);
  check("[retry] recovered on the second attempt: ok, not a failure", row.state === SOURCE_STATE.OK && row.consecutive_failures === 0 && r.out[0].attempts === 2 && r.out[0].value === 7, row);
  check("[retry] the recovery is visible in reasons", row.reasons.includes("recovered_after_retry:2"), row.reasons);
  const n = await runTicks(flaky(), [balanceProbe(id)], 1);
  check("[retry] without retries the same timeout is one failure (degraded)", one({ source_id: "etherscan_balance" }, n.out).state === SOURCE_STATE.DEGRADED);
}

/* ---------- 11. licence unknown is reported, never an outage ---------- */
{
  const ds = loadDataset("clean-cohort-25");
  const { out } = await runTicks(ds, [balanceProbe(requestOf(ds, /action=balance&/))], 1);
  const row = one({ source_id: "etherscan_balance", licence_class: undefined }, out);
  check("[licence] unknown licence: state ok, licence unknown, reason licence_unknown", row.state === SOURCE_STATE.OK && row.licence === "unknown" && row.reasons.includes("licence_unknown"), row);
  check("[licence] no incident for an unknown licence", incidentUpdates({}, [row], { now: NOW }).notify.length === 0);
}

/* ---------- 12. monitor not run for longer than its interval ---------- */
{
  const sources = [{ source_id: "a", configured: true, licence_class: "synthetic" }, { source_id: "b", configured: true, licence_class: "synthetic" }];
  const rows = aggregate(sources, [], { ...CFG, monitorLastRunAt: "2026-11-30T23:00:00Z" });
  check("[monitor-stale] every configured source is unknown, never a stale ok", rows.every((r) => r.state === SOURCE_STATE.UNKNOWN && r.reasons[0] === "monitor_not_run_recently"), rows);
  const ds = loadDataset("clean-cohort-25");
  const { out } = await runTicks(ds, [balanceProbe(requestOf(ds, /action=balance&/))], 1);
  check("[monitor-stale] a monitor that never ran is unknown even with old results", one({ source_id: "etherscan_balance" }, out, { ...CFG, monitorLastRunAt: null }).state === SOURCE_STATE.UNKNOWN);
  check("an unconfigured source is not-configured", aggregate([{ source_id: "x", configured: false }], [], CFG)[0].state === SOURCE_STATE.NOT_CONFIGURED);
}

/* ---------- incident dedupe: once per incident, not per probe ---------- */
{
  let incidents = {};
  const sent = [];
  const seq = [SOURCE_STATE.OK, SOURCE_STATE.FAILING, SOURCE_STATE.FAILING, SOURCE_STATE.SCHEMA_DRIFT, SOURCE_STATE.FAILING, SOURCE_STATE.OK, SOURCE_STATE.DEGRADED, SOURCE_STATE.RATE_LIMITED, SOURCE_STATE.RATE_LIMITED];
  for (const [i, st] of seq.entries()) {
    const u = incidentUpdates(incidents, [{ source_id: "s", state: st }], { now: `t${i}` });
    incidents = u.incidents; sent.push(...u.notify);
  }
  check("operator notification fires once per incident (open, resolve, reopen as rate-limited)",
    JSON.stringify(sent.map((n) => `${n.kind}:${n.state}`)) === JSON.stringify(["opened:failing", "resolved:ok", "opened:rate-limited"]), sent);
  check("a change between alerting states updates the incident silently", sent.filter((n) => n.state === SOURCE_STATE.SCHEMA_DRIFT).length === 0);
}

/* ---------- probe budget, counting every retry ---------- */
const doc = fs.readFileSync(path.join(root, "docs/data-contracts/source-monitor.md"), "utf8");
{
  const plan = JSON.parse(doc.match(/```json probe-plan\n([\s\S]*?)```/)[1]);
  const perDay = probeRequestsPerDay(plan.probes);
  for (const [src, budget] of Object.entries(plan.daily_budget)) {
    check(`worst-case probe volume for ${src} (${perDay[src]}/day) is within its documented budget (${budget})`, perDay[src] <= budget, { perDay: perDay[src], budget });
    check(`documented per-day count for ${src} matches the computed one`, plan.expected_per_day[src] === perDay[src], { doc: plan.expected_per_day[src], computed: perDay[src] });
  }
}

/* ---------- isolation and secrecy ---------- */
{
  const src = fs.readFileSync(path.join(root, "worker/lib/source-monitor.js"), "utf8");
  const imports = [...src.matchAll(/^import[^;]*from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  check("the monitor imports only the #194 locator (no observation, cohort, score or alert writer)", JSON.stringify(imports) === JSON.stringify(["./evidence.js"]), imports);
  check("the monitor module contains no SQL and touches no binding", !/\b(INSERT|UPDATE|DELETE)\b|env\.\w+/.test(src));
  const ds = loadDataset("clean-cohort-25");
  const bal = requestOf(ds, /action=balance&/);
  const { out } = await runTicks(ds, [balanceProbe(bal)], 1);
  const text = JSON.stringify(out);
  check("no credential or full request URL in stored results", !text.includes(KEY) && !text.includes("https://") && out[0].request === bal && out[0].request === safeLocator("GET", urlOf(bal)), out[0].request);
}

/* ---------- isolation, observed: a full tick leaves the real schema untouched ---------- */
{
  // The real migrations in the D1 shim. Every table (and the schema itself)
  // is hashed before and after one complete replay tick driven only through
  // the module's public functions: probeOnce -> aggregate -> incidentUpdates.
  // The env is handed to every call that takes options, and every binding is
  // wrapped to count use, so a monitor that started writing could not hide.
  const db = new D1(path.join(root, "migrations"));
  const tables = db.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
  const snapshot = () => {
    const h = createHash("sha256");
    const counts = {};
    h.update(JSON.stringify(db.db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all()));
    for (const t of tables) {
      const rows = db.db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all();
      counts[t] = rows.length;
      h.update(t + "\0" + JSON.stringify(rows, (k, v) => (typeof v === "bigint" ? String(v) : v)));
    }
    return { hash: h.digest("hex"), counts };
  };
  const touched = [];
  const watch = (name, obj) => new Proxy(obj, { get(o, k) { if (typeof o[k] === "function") touched.push(`${name}.${String(k)}`); return o[k]; } });
  const env = { HEALTH_DB: watch("HEALTH_DB", db), DEFI_CACHE: watch("DEFI_CACHE", new KV()) };
  const before = snapshot();

  const ds = loadDataset("clean-cohort-25");
  const bal = requestOf(ds, /action=balance&/);
  const tip = requestOf(ds, /eth_getBlockByNumber/);
  const tipAt = parseInt(ds.entries.find((e) => e.request === tip).responses[0].json.result.timestamp, 16) * 1000;
  const now = tipAt + 5 * MIN;
  const rp = createReplay(ds);
  replays.push(rp);
  const clock = { t: now };
  const out = [];
  for (const p of [balanceProbe(bal), tipProbe(tip)]) out.push(await probeOnce(timed(rp.fetch, clock, 120), p, { clock: () => clock.t, retries: 1, env }));
  const iso = new Date(now).toISOString();
  const rows = aggregate([
    { source_id: "etherscan_balance", configured: true, licence_class: ds.manifest.licence_class },
    { source_id: "etherscan_tip", configured: true, licence_class: ds.manifest.licence_class },
  ], out, { ...CFG, now: iso, monitorLastRunAt: iso, env });
  const inc = incidentUpdates({}, rows, { now: iso, env });
  const after = snapshot();

  check("[isolation] the tick really ran (two probe results, two source rows)", out.length === 2 && rows.length === 2 && inc && typeof inc === "object", { out: out.length, rows: rows.length });
  check(`[isolation] the real migrations loaded (${tables.length} tables)`, tables.length > 0, tables);
  const changed = tables.filter((t) => before.counts[t] !== after.counts[t]);
  check("[isolation] every table's row count is unchanged by a full monitor tick", changed.length === 0, changed.map((t) => [t, before.counts[t], after.counts[t]]));
  check("[isolation] the hash of the schema and all table contents is unchanged", before.hash === after.hash, { before: before.hash, after: after.hash });
  check("[isolation] the monitor never touched the D1 or KV binding it was handed", touched.length === 0, touched);
}

/* ---------- read-only by construction: write methods are refused before any request ---------- */
{
  let sent = 0;
  const counting = async () => { sent++; return new Response("{}", { status: 200 }); };
  const base = { source_id: "synthetic", probe_id: "p", shape: {} };
  const refusals = [
    [{ url: "https://feed.invalid/x", method: "PUT" }, "method_not_allowed"],
    [{ url: "https://feed.invalid/x", method: "DELETE" }, "method_not_allowed"],
    [{ url: "https://feed.invalid/x", method: "POST", body: { a: 1 } }, "post_not_json_rpc"],
    [{ url: "https://rpc.invalid/", method: "POST", body: { jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: ["0x00"] } }, "rpc_method_not_read_only"],
    [{ url: "https://rpc.invalid/", method: "POST", body: [{ jsonrpc: "2.0", id: 1, method: "eth_chainId" }, { jsonrpc: "2.0", id: 2, method: "personal_sign" }] }, "rpc_method_not_read_only"],
    [{ url: "https://feed.invalid/x", method: "GET", body: "x" }, "body_on_read"],
  ];
  for (const [request, reason] of refusals) {
    const r = await probeOnce(counting, { ...base, request }, { clock: () => T });
    check(`[read-only] ${request.method} ${request.body?.method ?? (Array.isArray(request.body) ? "batch" : "")} is refused (${reason}) with no request sent`, r.error === PROBE_ERROR.NOT_READ_ONLY && r.refused === reason && r.attempts === 0, r);
  }
  check("[read-only] no refused probe sent a request", sent === 0, sent);
  check("[read-only] GET, HEAD and read-only JSON-RPC (single and batch) are allowed",
    readOnlyProblem({ url: "u" }) === null && readOnlyProblem({ url: "u", method: "head" }) === null
    && readOnlyProblem({ method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["latest", false] }) }) === null
    && readOnlyProblem({ method: "POST", body: READ_ONLY_RPC_METHODS.map((m, i) => ({ jsonrpc: "2.0", id: i, method: m })) }) === null, null);
  check("[read-only] no write-like method is in the read-only RPC list", READ_ONLY_RPC_METHODS.every((m) => !/send|sign|submit|personal_|admin_|debug_|miner_|unlock/i.test(m)), READ_ONLY_RPC_METHODS);
}

/* ---------- replay hygiene: no unmatched or exhausted request anywhere ---------- */
check("every replay in this suite matched every request", replays.every((r) => r.problems().length === 0), replays.flatMap((r) => r.problems()));
for (const r of replays) r.close();

/* ---------- vocabulary documented ---------- */
for (const s of Object.values(SOURCE_STATE)) check(`doc defines state ${s}`, doc.includes("`" + s + "`"), s);
for (const e of Object.values(PROBE_ERROR)) check(`doc defines probe error ${e}`, doc.includes("`" + e + "`"), e);
for (const d of Object.values(DATA_STATUS)) check(`doc defines data status ${d}`, doc.includes("`" + d + "`"), d);

/* ---------- persistence: source_probe_results (migration 0062), test/lib/probe-results-checks.mjs ---------- */
await probeResultsChecks(check, { runs: RUNS, cfg: CFG, safeLocator, key: KEY });

/* ---------- the scheduled tick, worker/handlers/feed-monitor.js ---------- */
await feedMonitorChecks(check);

const nfail = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - nfail}/${results.length} passed`);
process.exit(nfail ? 1 : 0);
