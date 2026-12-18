// Node and provider health telemetry (#209), offline. Drives session 13's
// #206 simulator through the #205 adapter and the #208 checkpointer.
//
// Fixtures (issue #209): in-sync; lagging by N; stalled head; erroring at a
// fixed rate; slow; divergent at a finalized block; disconnect causing
// failover; probe not run.
import * as iface from "../worker/lib/chain/interface.js";
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulator205Adapter } from "./sim/adapter-205.mjs";
import { validatePolicy } from "../worker/lib/chain/finality.js";
import { createCheckpointer, logDataset } from "../worker/lib/chain/checkpoint.js";
import {
  createHealthRecorder, instrument, probeEndpoint, adminHealthView, freshness, sourceTrace, p95, HEALTH_STATES,
} from "../worker/lib/chain/health.js";

const results = [];
// Capture every console stream production modules could log to, for the leak scan below.
const logged = [];
for (const k of ["warn", "error", "info", "debug"]) { const orig = console[k].bind(console); console[k] = (...a) => { logged.push(a.map(String).join(" ")); orig(...a); }; }
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "PASS  " : "FAIL  ") + name + (cond ? "" : "  →  " + JSON.stringify(detail)));
}
const A = "0x" + "a1".repeat(20), B = "0x" + "b2".repeat(20);
const CH = "fx-health";

const chain = createChain({ profile: "evm", seed: "health" });
chain.fund(A, 1000n).mint(A, 10_000n).advance(1);
for (let i = 0; i < 60; i++) chain.transfer(A, B, BigInt(1 + (i % 5))).advance(1);
chain.finalize(50);
const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
const nowMs = () => chain.clock.now() * 1000;
const sent = [];
const rec = createHealthRecorder({ clock: nowMs, probeIntervalMs: 60_000, windowMs: 15 * 60_000, ringSize: 128, notify: (n) => sent.push(n) });

// Each fixture: an endpoint, its #205 adapter, instrumented with virtual latency.
const fx = {};
function make(id, opts = {}) {
  const e = createEndpoint(chain, { id, ...opts });
  const raw = createSimulator205Adapter(iface, e, { expected, timeoutMs: 10_000 });
  const adapter = instrument(raw, rec, { chainId: CH, clock: nowMs, latencyOf: { before: () => e.stats.virtualMs, after: (b) => e.stats.virtualMs - b } });
  fx[id] = { id, e, adapter };
  return fx[id];
}
make("in-sync");
make("lagging", { lag: 12 });
make("stalled", { stalledAt: 30 });
make("erroring", { errorRate: 0.25, errorKind: "server_error" });
make("slow", { latencyMs: (op, d) => 400 + Math.floor(d * 400) });
make("divergent", { divergeFrom: 45 });
make("failover-primary");
make("unprobed");

const probeAll = async (skip = ["unprobed"]) => {
  for (const f of Object.values(fx)) if (!skip.includes(f.id)) await probeEndpoint(rec, f.adapter, { chainId: CH, expected, at: nowMs() });
};

// Traffic: 40 balance reads per endpoint at finalized blocks.
async function traffic(n = 40) {
  for (const f of Object.values(fx)) {
    if (f.id === "unprobed") continue;
    for (let i = 0; i < n; i++) await f.adapter.getBalanceAt({ address: A, block: 20 + (i % 20) });
  }
}
await probeAll();
await traffic();

// Divergence check at a finalized block against the reference (in-sync).
async function divergenceRound(block) {
  const ref = await fx["in-sync"].adapter.getBalanceAt({ address: B, block });
  for (const f of Object.values(fx)) {
    if (["in-sync", "unprobed"].includes(f.id)) continue;
    const r = await f.adapter.getBalanceAt({ address: B, block });
    if (!r.ok) continue;
    rec.compareFinalized(f.id, CH, { block, value: r.value, hash: r.block.hash }, { value: ref.value, hash: ref.block.hash, endpointId: "in-sync" });
  }
}
await divergenceRound(48);
await divergenceRound(49);
await divergenceRound(50);

// Failover via the #208 checkpointer: primary disconnects mid-range.
const policy = validatePolicy({ chain_id: CH, method: "finalized_tag", max_reorg_depth: 4, source_ref: "fixture reference", status: "approved", approved_by: "u_fixture", approved_at: 1 });
const cp = createCheckpointer({ chainId: CH, policy, expected, sources: [fx["failover-primary"], fx["in-sync"]], dataset: logDataset({ address: chain.token.address }), batch: 10 });
await cp.round(); await cp.round();
fx["failover-primary"].e.disconnect();
await cp.round();
await cp.round();
rec.fromCheckpoint(CH, cp.status(), cp.store.events, nowMs());
rec.fromCheckpoint(CH, cp.status(), cp.store.events, nowMs());   // replay of the same events: no second notification
await probeAll();

const T = { max_head_lag_blocks: 20, degraded_head_lag_blocks: 5, max_error_rate: 0.6, degraded_error_rate: 0.1, max_p95_ms: { state: 300 } };
const view = adminHealthView(rec, Object.keys(fx).map((id) => ({ id, provider_id: "p-" + id, chain_id: CH, enrollment_state: "serving", locator_ref: "bind:SECRET_URL_" + id })), () => T, nowMs());
const by = Object.fromEntries(view.map((v) => [v.endpoint_id, v]));

// ---- all seven fields per fixture ---------------------------------------------------------
const FIELDS = ["last_verified", "head_lag_blocks", "finalized_lag_blocks", "reorg_depth", "latency", "errors", "divergence", "fallback"];
for (const id of Object.keys(fx).filter((x) => x !== "unprobed")) {
  check(`${id}: admin row carries all seven metric groups`, FIELDS.every((k) => k in by[id].metrics), Object.keys(by[id].metrics || {}));
}

// ---- expected values of all seven fields per fixture (#209 acceptance 1) -----------------------
// Derived from the fixture's own facts (chain, endpoint configuration and
// the reads this suite made), not from the recorder, then compared field by
// field. The six fixtures without virtual latency must show p95 = 0 for every
// op class; the slow fixture is checked against its configured latency band
// here and against an independent p95 reference below.
{
  const HEAD = chain.head.number, FIN = 50;
  const viewHead = { "in-sync": HEAD, lagging: HEAD - 12, stalled: 30, erroring: HEAD, slow: HEAD, divergent: HEAD, "failover-primary": HEAD };
  // Reads beyond an endpoint's own head fail as `unavailable`: traffic reads blocks 20..39 twice, divergence rounds read 48..50.
  const reads = [...Array(40)].map((_, i) => 20 + (i % 20)).concat([48, 49, 50]);
  const beyond = (id) => reads.filter((b) => b > viewHead[id]).length;
  const expect = (id) => ({
    last_verified: { number: viewHead[id], canonical: id !== "divergent" },
    head_lag_blocks: HEAD - viewHead[id],
    finalized_lag_blocks: FIN - Math.min(FIN, viewHead[id]),
    reorg_depth: { latest: null, max: null },
    latency_p95_zero: id !== "slow",
    errors: id === "erroring" ? "band" : id === "failover-primary" ? { total: 3, codes: ["unavailable"] } : { total: beyond(id), codes: beyond(id) ? ["unavailable"] : [] },
    divergence: id === "divergent" ? { count: 3, block: 50 } : { count: 0, block: null },
    fallback: id === "in-sync" ? "failed_over_to" : id === "failover-primary" ? "failed_over_from" : "standby",
  });
  const actual = (id) => {
    const m = by[id].metrics, cls = Object.values(m.latency);
    const lv = m.last_verified;
    return {
      last_verified: { number: lv.number, canonical: lv.hash === chain.blockByNumber(lv.number).hash },
      head_lag_blocks: m.head_lag_blocks,
      finalized_lag_blocks: m.finalized_lag_blocks,
      reorg_depth: m.reorg_depth,
      latency_p95_zero: cls.length > 0 && cls.every((c) => c.p95_ms === 0 && c.samples > 0),
      errors: id === "erroring" ? "band" : { total: m.errors.total, codes: Object.keys(m.errors.by_code).sort() },
      divergence: { count: m.divergence.count, block: m.divergence.latest?.block ?? null },
      fallback: m.fallback.state,
    };
  };
  for (const id of Object.keys(viewHead)) {
    const e = expect(id), a = actual(id);
    const diff = Object.keys(e).filter((k) => JSON.stringify(e[k]) !== JSON.stringify(a[k]));
    check(`${id}: all seven admin fields carry the expected values (last verified, lag, reorg depth, p95, errors, divergence, fallback)`, diff.length === 0,
      Object.fromEntries(diff.map((k) => [k, { expected: e[k], actual: a[k] }])));
  }
  const divHash = by.divergent.metrics.last_verified.hash;
  check("divergent: last verified hash is the endpoint's own block, not the canonical one", divHash !== chain.blockByNumber(HEAD).hash && (await fx.divergent.adapter.getBlock({ block: HEAD })).value?.hash === divHash, divHash);
  const sl = by.slow.metrics.latency;
  check("slow: p95 for head and state reads is at least the fixture's 400 ms floor and bounded (≤ 2400 ms, three reads at the 800 ms ceiling)", ["head", "state"].every((k) => sl[k] && sl[k].p95_ms >= 400 && sl[k].p95_ms <= 800 * 3), sl);
  check("erroring: the error total equals the sum of the counts by code",
    by.erroring.metrics.errors.total === Object.values(by.erroring.metrics.errors.by_code).reduce((x, y) => x + y, 0), by.erroring.metrics.errors);
}
check("in-sync: healthy, lag 0, last verified block = chain head", by["in-sync"].health === "healthy" && by["in-sync"].metrics.head_lag_blocks === 0 && by["in-sync"].metrics.last_verified.number === chain.head.number && by["in-sync"].metrics.last_verified.hash === chain.head.hash, by["in-sync"]);
check("lagging by 12: head lag 12 → degraded (above 5, below 20)", by.lagging.metrics.head_lag_blocks === 12 && by.lagging.health === "degraded" && by.lagging.reasons.includes("head_lag"), by.lagging);
check("stalled at 30: head lag = head − 30 → unhealthy", by.stalled.metrics.head_lag_blocks === chain.head.number - 30 && by.stalled.health === "unhealthy", by.stalled.metrics.head_lag_blocks);
const er = by.erroring.metrics.errors;
check("erroring: errors counted by the closed error set; rate within the fixture's band (25% per request, applied to identity and read: ≈44%)", er.total > 0 && Object.keys(er.by_code).every((c) => iface.ERROR_CODES.includes(c)) && er.rate > 0.25 && er.rate < 0.6 && by.erroring.health !== "healthy" && by.erroring.reasons.includes("error_rate"), { er, h: by.erroring.health });
const slowSamples = [];
{ // reference p95 from the endpoint's own virtual latencies, recomputed independently
  const e = createEndpoint(chain, { id: "slow", latencyMs: (op, d) => 400 + Math.floor(d * 400) });
  const ad = createSimulator205Adapter(iface, e, { expected, timeoutMs: 10_000 });
  for (let i = 0; i < 40; i++) { const b = e.stats.virtualMs; await ad.getBalanceAt({ address: A, block: 20 + (i % 20) }); slowSamples.push(e.stats.virtualMs - b); }
  const sorted = [...slowSamples].sort((a, b) => a - b);
  const ref = sorted[Math.ceil(0.95 * sorted.length) - 1];
  // the recorded state-class samples include the second divergence-round reads; compare on the same 40 traffic reads
  check("p95 helper matches a reference nearest-rank calculation", p95(slowSamples) === ref, { p95: p95(slowSamples), ref });
}
{ // #209: the recorder's own p95 equals an independent nearest-rank reference over exactly
  // the samples it should keep: inside the window and within the ring, nothing else.
  let t = 1_000_000_000;
  const r2 = createHealthRecorder({ clock: () => t, probeIntervalMs: 60_000, windowMs: 10 * 60_000, ringSize: 64, notify: () => {} });
  const lat = (i) => 50 + ((i * 7919) % 900);                         // spread, deterministic
  const kept = [];
  for (let i = 0; i < 60; i++) {
    t += 15_000;                                                       // 60 reads over 15 minutes
    r2.record({ ok: true, endpointId: "p95-ref", observedAt: t }, { op: "getBalanceAt", latencyMs: lat(i), chainId: CH });
    kept.push({ at: t, ms: lat(i) });
  }
  const inRing = kept.slice(-64).filter((x) => x.at >= t - 10 * 60_000).map((x) => x.ms).sort((a, b) => a - b);
  const ref = inRing[Math.ceil(0.95 * inRing.length) - 1];
  const got = r2.metrics("p95-ref").latency.state;
  check("p95 recorded by the recorder equals an independent reference over the in-window, in-ring samples only",
    got.p95_ms === ref && got.samples === inRing.length && inRing.length < 60, { got, ref, n: inRing.length });
}
check("slow: p95 for state reads recorded and above the 300 ms threshold → degraded", by.slow.metrics.latency.state.p95_ms > 300 && by.slow.health === "degraded" && by.slow.reasons.includes("p95:state"), by.slow.metrics.latency);
check("divergent at a finalized block: divergence counted with a latest example → unhealthy", by.divergent.metrics.divergence.count === 3 && by.divergent.metrics.divergence.latest.block === 50 && by.divergent.health === "unhealthy", by.divergent.metrics.divergence);
const divNotes = sent.filter((n) => n.type === "divergence");
check("divergence: exactly one operator notification for the incident (three divergent reads)", divNotes.length === 1 && divNotes[0].endpoint_id === "divergent", divNotes);
check("in-sync endpoints: no divergence", by.lagging.metrics.divergence.count === 0 && by.slow.metrics.divergence.count === 0);
check("disconnect → failover: fallback states failed_over_from / failed_over_to with switch time",
  by["failover-primary"].metrics.fallback.state === "failed_over_from" && by["in-sync"].metrics.fallback.state === "failed_over_to" && by["in-sync"].metrics.fallback.last_switch_at != null, [by["failover-primary"].metrics.fallback, by["in-sync"].metrics.fallback]);
check("failover: one operator notification even when events are replayed", sent.filter((n) => n.type === "failover").length === 1);
check("probe not run: unknown, never healthy", by.unprobed.health === "unknown" && by.unprobed.metrics === null, by.unprobed);
check("disconnected primary: failed probe → unhealthy (probe_failed), last verified block kept", by["failover-primary"].health === "unhealthy" && by["failover-primary"].reasons.some((r) => r.startsWith("probe_failed")) && by["failover-primary"].metrics.last_verified != null, by["failover-primary"]);
check("health states are the closed set", view.every((v) => HEALTH_STATES.includes(v.health)));

// ---- unknown when older than the probe interval -------------------------------------------
chain.clock.advance(61);
check("metrics older than the probe interval render as unknown, never healthy", rec.evaluate("in-sync", T, nowMs()).state === "unknown");
await probeAll();
check("a fresh probe brings it back", rec.evaluate("in-sync", T, nowMs()).state === "healthy");
check("unhealthy notification once per incident", sent.filter((n) => n.type === "unhealthy" && n.endpoint_id === "stalled").length === 1);

// ---- reorg depth from #208 events ---------------------------------------------------------
rec.fromCheckpoint(CH, null, [{ type: "reorg", depth: 2, source: "in-sync" }, { type: "reorg", depth: 1, source: "in-sync" }], nowMs());
const rd = rec.metrics("in-sync").reorg_depth;
check("reorg depth: latest and max in window from checkpoint events", rd.latest === 1 && rd.max === 2, rd);

// ---- user-visible staleness -------------------------------------------------------------
const budget = 120;
const headOf = async (f) => (await f.adapter.getBlock({ block: (await f.adapter.getHead({ tag: "latest" })).value.number })).value;
const syncHead = await headOf(fx["in-sync"]), lagHead = await headOf(fx.lagging);
const fresh = freshness({ block: syncHead, blockTime: syncHead.timestamp, now: nowMs(), budgetSeconds: budget });
const stale = freshness({ block: lagHead, blockTime: lagHead.timestamp, now: nowMs(), budgetSeconds: budget, servedBy: "lagging", preferred: "in-sync" });
check("freshness: in-sync → current with block number and time", fresh.status === "current" && fresh.block_number === syncHead.number && /T/.test(fresh.block_time), fresh);
check("freshness: lagging beyond budget → stale with block time and a plain-language fallback note", stale.status === "stale" && stale.block_number === lagHead.number && /backup data source/.test(stale.fallback_note), stale);
check("freshness: no budget configured → unavailable (never assumed current)", freshness({ block: syncHead, blockTime: syncHead.timestamp, now: nowMs(), budgetSeconds: null }).status === "unavailable");

// ---- drill-down to the actual source --------------------------------------------------------
const obsKeys = [...cp.store.observations.keys()];
const late = obsKeys.map((k) => cp.store.observations.get(k)).sort((a, b) => b.number - a.number)[0];
const tr = sourceTrace(cp.store, late.number, late.index);
check("drill-down: a published observation names the endpoint, attempt and checkpoint that supplied it", tr && tr.endpoint_id === "in-sync" && tr.attempt_id && tr.canonical_at_checkpoint && tr.checkpoint.number >= late.number, tr);
const early = cp.store.observations.get(obsKeys.sort()[0]);
check("drill-down: earlier rows still name the original source after failover", sourceTrace(cp.store, early.number, early.index).endpoint_id === "failover-primary");
check("drill-down: unknown observation → null", sourceTrace(cp.store, 999999, 0) === null);

// ---- non-EVM: confirmation-depth finality (no finalized tag) ---------------------------------
{
  const u = createChain({ profile: "utxo", seed: "health-utxo", confirmations: 3 });
  for (let i = 0; i < 12; i++) u.advance(1);
  const uExp = { networkId: u.networkId, genesisHash: u.genesisHash };
  const uA = createSimulator205Adapter(iface, createEndpoint(u, { id: "u-a", capabilities: { finalized_block: false } }), { expected: uExp });
  const uB = createSimulator205Adapter(iface, createEndpoint(u, { id: "u-b", lag: 2, capabilities: { finalized_block: false } }), { expected: uExp });
  const uPolicy = validatePolicy({ chain_id: "fx-utxo", method: "confirmation_depth", depth: 3, max_reorg_depth: 3, source_ref: "fixture", status: "approved", approved_by: "u_fixture", approved_at: 1 });
  const uRec = createHealthRecorder({ clock: nowMs });
  const noTag = await probeEndpoint(uRec, uA, { chainId: "fx-utxo", expected: uExp, at: nowMs() });
  check("non-EVM without a policy: the probe succeeds but finalized is unknown (the source has no finalized tag)", noTag.ok && noTag.finalized === null, noTag);
  const pa = await probeEndpoint(uRec, uA, { chainId: "fx-utxo", expected: uExp, at: nowMs(), policy: uPolicy });
  const pb = await probeEndpoint(uRec, uB, { chainId: "fx-utxo", expected: uExp, at: nowMs(), policy: uPolicy });
  check("non-EVM with a confirmation_depth policy: finalized = head − depth, with that block's hash, from the same source",
    pa.ok && pa.finalized?.number === u.head.number - 3 && pa.finalized?.hash === u.blockByNumber(u.head.number - 3).hash && !pa.finalized?.hash.startsWith("0x"), pa);
  check("non-EVM: the recorder measures finalized lag for the lagging source (2 blocks), not unknown",
    uRec.metrics("u-b").finalized_lag_blocks === 2 && uRec.metrics("u-a").finalized_lag_blocks === 0, [uRec.metrics("u-a").finalized_lag_blocks, uRec.metrics("u-b").finalized_lag_blocks]);
  check("non-EVM: a lagging source's finalized pointer trails by its lag", pb.ok && pb.finalized != null && pb.finalized?.number === pa.finalized?.number - 2, [pa.finalized, pb.finalized]);
}

// ---- no URL, credential or hostname --------------------------------------------------------
const dump = JSON.stringify({ view, sent, tr, fresh, stale });
check("admin/public payloads carry registry ids only: no locator, URL or hostname", !/SECRET_URL|bind:|https?:\/\/|127\.0\.0\.1|localhost/.test(dump));
check("console output captured during the suite (warn/error/info/debug) carries no locator, URL or hostname",
  !/SECRET_URL|bind:|https?:\/\/|127\.0\.0\.1|localhost/.test(logged.join("\n")), logged.slice(0, 5));

// ---- bounded storage ------------------------------------------------------------------------
const before = rec.footprint("in-sync");
for (let i = 0; i < 2000; i++) { await fx["in-sync"].adapter.getBalanceAt({ address: A, block: 20 + (i % 20) }); if (i % 50 === 0) chain.clock.advance(60); }
const after = rec.footprint("in-sync");
const classes = Object.keys(rec.metrics("in-sync").latency).length;
check(`storage: latency rings capped at ringSize per op class (${after.latency} ≤ ${128 * classes}) after 2000 more requests`, after.latency <= 128 * classes && after.latency >= before.latency, { before, after });
check(`storage: error buckets limited to the 15-minute window (${after.buckets} ≤ 16) over ~40 simulated minutes`, after.buckets <= 16, after);
check("storage: no per-request rows (total entries independent of request count)", after.total <= 128 * classes + 16, after);

const failed = results.filter((x) => !x.ok);
console.log(`\nendpoint-health: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
