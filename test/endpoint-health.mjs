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
  staleEnvelope, responseFreshness, withFreshness, FRESHNESS_STATES,
} from "../worker/lib/chain/health.js";
import { createD1HealthStore, dayOf, HealthStoreError } from "../worker/lib/chain/health-store-d1.js";
import { D1 } from "./d1.mjs";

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
// ---- expected values for all seven fields, per fixture (#209 acceptance 1) ------------------
// Each expectation follows from the fixture's definition, not from a recorded run:
// head 61, finalized 50; lagging views the chain 12 blocks behind; stalled stops at 30;
// traffic reads blocks 20..39 twice; the divergence rounds read blocks 48, 49 and 50.
const canon = (n) => chain.blockByNumber(n).hash;
const H = chain.head.number, F = chain.finalizedNumber;
const switchAt = by["in-sync"].metrics.fallback.last_switch_at;
const noReorg = (m) => m.reorg_depth.latest === null && m.reorg_depth.max === null;
const zeroLatency = (m) => Object.values(m.latency).every((c) => c.p95_ms === 0) && m.latency.state.samples === 43;
const codesOnly = (m, codes) => Object.keys(m.errors.by_code).every((c) => codes.includes(c));
const VALUES = {
  "in-sync": {
    last_verified: (m) => m.last_verified.number === H && m.last_verified.hash === canon(H),
    lag: (m) => m.head_lag_blocks === 0 && m.finalized_lag_blocks === 0,
    reorg_depth: noReorg, latency: zeroLatency,
    errors: (m) => m.errors.total === 0 && m.errors.rate === 0,
    divergence: (m) => m.divergence.count === 0 && m.divergence.latest === null,
    fallback: (m) => m.fallback.state === "failed_over_to" && Number.isFinite(m.fallback.last_switch_at),
  },
  lagging: {
    last_verified: (m) => m.last_verified.number === H - 12 && m.last_verified.hash === canon(H - 12),
    lag: (m) => m.head_lag_blocks === 12 && m.finalized_lag_blocks === F - Math.min(F, H - 12),
    reorg_depth: noReorg, latency: zeroLatency,
    // only the block-50 divergence read is above its head (49)
    errors: (m) => m.errors.total === 1 && m.errors.by_code.unavailable === 1,
    divergence: (m) => m.divergence.count === 0,
    fallback: (m) => m.fallback.state === "standby" && m.fallback.last_switch_at === null,
  },
  stalled: {
    last_verified: (m) => m.last_verified.number === 30 && m.last_verified.hash === canon(30),
    lag: (m) => m.head_lag_blocks === H - 30 && m.finalized_lag_blocks === F - 30,
    reorg_depth: noReorg, latency: zeroLatency,
    // traffic blocks 31..39 twice (18) + three divergence reads above 30
    errors: (m) => m.errors.total === 18 + 3 && m.errors.by_code.unavailable === 21,
    divergence: (m) => m.divergence.count === 0,
    fallback: (m) => m.fallback.state === "standby",
  },
  erroring: {
    last_verified: (m) => m.last_verified === null || m.last_verified.hash === canon(m.last_verified.number),
    lag: (m) => m.head_lag_blocks === null || m.head_lag_blocks === H - m.last_verified.number,
    reorg_depth: noReorg, latency: (m) => Object.values(m.latency).every((c) => c.p95_ms === 0),
    errors: (m) => m.errors.total > 0 && codesOnly(m, ["unavailable"]) && m.errors.rate > 0.25 && m.errors.rate < 0.6,
    divergence: (m) => m.divergence.count === 0,
    fallback: (m) => m.fallback.state === "standby",
  },
  slow: {
    last_verified: (m) => m.last_verified.number === H && m.last_verified.hash === canon(H),
    lag: (m) => m.head_lag_blocks === 0 && m.finalized_lag_blocks === 0,
    reorg_depth: noReorg,
    // virtual latency 400..800 ms per node call; a balance read is three calls (identity, block, balance)
    latency: (m) => m.latency.state.p95_ms >= 1200 && m.latency.state.p95_ms <= 2400 && m.latency.state.samples === 43,
    errors: (m) => m.errors.total === 0,
    divergence: (m) => m.divergence.count === 0,
    fallback: (m) => m.fallback.state === "standby",
  },
  divergent: {
    last_verified: (m) => m.last_verified.number === H && m.last_verified.hash !== canon(H),
    lag: (m) => m.head_lag_blocks === 0 && m.finalized_lag_blocks === 0,
    reorg_depth: noReorg, latency: zeroLatency,
    errors: (m) => m.errors.total === 0,
    divergence: (m) => m.divergence.count === 3 && m.divergence.latest.block === 50 && m.divergence.latest.reference_endpoint === "in-sync" &&
      m.divergence.latest.reference_hash === canon(50) && m.divergence.latest.endpoint_hash !== canon(50),
    fallback: (m) => m.fallback.state === "standby",
  },
  "failover-primary": {
    last_verified: (m) => m.last_verified.number === H && m.last_verified.hash === canon(H),   // kept from before the disconnect
    lag: (m) => m.head_lag_blocks === 0,
    reorg_depth: noReorg, latency: (m) => Object.values(m.latency).every((c) => c.p95_ms === 0),
    errors: (m) => m.errors.total >= 1 && codesOnly(m, ["unavailable"]),
    divergence: (m) => m.divergence.count === 0,
    fallback: (m) => m.fallback.state === "failed_over_from" && m.fallback.last_switch_at === switchAt,
  },
};
for (const [id, want] of Object.entries(VALUES)) {
  const m = by[id].metrics;
  const wrong = Object.entries(want).filter(([, f]) => { try { return !f(m); } catch { return true; } }).map(([k]) => k);
  check(`${id}: admin row shows the expected value in each of the seven fields`, Object.keys(want).length === 7 && wrong.length === 0, { wrong, m });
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
{ // #209: a window that is saved and loaded again is the same window; a damaged entry is no measurement.
  const T1 = 2_000_000_000, make = (saved) => createHealthRecorder({ clock: () => T1, saved });
  const a = make();
  for (const id of ["e1", "e2"]) {
    a.observeHeads(id, CH, { latest: { number: id === "e1" ? 9 : 7, hash: "h" }, finalized: { number: 5, hash: "f" } }, T1);
    for (let i = 0; i < 300; i++) a.record({ ok: i % 10 !== 0, error: { code: "timeout" }, endpointId: id, observedAt: T1 - i * 1000 }, { op: "getHead", latencyMs: i, chainId: CH });
  }
  a.compareFinalized("e2", CH, { block: 5, hash: "x" }, { hash: "y", endpointId: "e1" });
  const saved = JSON.parse(JSON.stringify(a.dump())), b = make(saved), same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
  check("a saved window gives the same metrics and health after loading", ["e1", "e2"].every((id) => same(a.metrics(id), b.metrics(id)) && same(a.evaluate(id, { max_head_lag_blocks: 1 }), b.evaluate(id, { max_head_lag_blocks: 1 }))) && b.evaluate("e2").reasons.includes("divergence"), b.evaluate("e2"));
  check("…and an incident that was already open is not announced again", b.compareFinalized("e2", CH, { block: 5, hash: "x" }, { hash: "y", endpointId: "e1" }) === true && !b.notifications.some((n) => n.type === "divergence"), b.notifications);
  const damage = [(e) => { e.head.number = "9"; }, (e) => { e.probeOk = "yes"; }, (e) => { e.errors[0][1].ok = 1e6; }, (e) => { e.latency.head[0] = [T1, "1"]; }, (e) => { e.latency.shell = []; }, (e) => { e.fallback.state = "best"; }, (e) => { delete e.divergence; }, (e) => { e.id = "e2"; }];
  const left = damage.map((f) => { const s = structuredClone(saved); f(s.endpoints.e1); const r = make(s); return [r.evaluate("e1").state, r.evaluate("e2").metrics?.errors.requests]; });
  check("a damaged entry reads unknown, and the other endpoint is kept", left.every(([x, n]) => x === "unknown" && n === 300), left);
  check("nothing saved, or not an object: an empty recorder", [null, undefined, {}, "x", { endpoints: null, incidents: "x" }].every((s) => make(s).endpoints().length === 0));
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

// The public stale envelope (pure): age, head lag and finalized lag against the chain's budget.
// Budget values are fixture values; real ones follow baseline measurement (#109).
const BUDGET = { seconds: 120, head_lag_blocks: 5, finalized_lag_blocks: 2 };
const lagOf = (id) => ({ head_lag_blocks: rec.metrics(id).head_lag_blocks, finalized_lag_blocks: rec.metrics(id).finalized_lag_blocks });
const pubSync = withFreshness({ chain: CH, address: B, balance: "fixture" },
  staleEnvelope({ block: syncHead, blockTime: syncHead.timestamp, now: nowMs(), budget: BUDGET, lag: lagOf("in-sync"), servedBy: "in-sync", preferred: "in-sync" }));
const pubLag = withFreshness({ chain: CH, address: B, balance: "fixture" },
  staleEnvelope({ block: lagHead, blockTime: lagHead.timestamp, now: nowMs(), budget: BUDGET, lag: lagOf("lagging"), servedBy: "lagging", preferred: "in-sync" }));
check("public envelope: in-sync → current, no stale marker, block number and time carried",
  pubSync.freshness.status === "current" && pubSync.freshness.stale_on.length === 0 && pubSync.freshness.block_number === syncHead.number &&
  pubSync.freshness.block_time === new Date(syncHead.timestamp * 1000).toISOString() && pubSync.freshness.fallback_note === null, pubSync.freshness);
check("public envelope: lagging beyond budget → stale on age and head lag, with its block time and the fallback note",
  pubLag.freshness.status === "stale" && pubLag.freshness.stale_on.includes("age") && pubLag.freshness.stale_on.includes("head_lag") &&
  pubLag.freshness.block_number === lagHead.number && pubLag.freshness.block_time === new Date(lagHead.timestamp * 1000).toISOString() &&
  /backup data source/.test(pubLag.freshness.fallback_note), pubLag.freshness);
check("public envelope: the body is unchanged and the envelope names no endpoint, URL or host",
  pubLag.balance === "fixture" && !/lagging|in-sync|https?:|bind:/.test(JSON.stringify(pubLag.freshness)), pubLag);
const lagOnly = staleEnvelope({ block: syncHead, blockTime: syncHead.timestamp, now: nowMs(), budget: { head_lag_blocks: 5 }, lag: { head_lag_blocks: 12 } });
check("public envelope: head lag alone over budget makes a recent block stale", lagOnly.status === "stale" && JSON.stringify(lagOnly.stale_on) === '["head_lag"]', lagOnly);
const finOnly = staleEnvelope({ block: syncHead, blockTime: syncHead.timestamp, now: nowMs(), budget: { finalized_lag_blocks: 2 }, lag: { finalized_lag_blocks: lagOf("stalled").finalized_lag_blocks } });
check("public envelope: finalized lag over budget (stalled fixture, 20 blocks) → stale on finalized_lag", finOnly.status === "stale" && JSON.stringify(finOnly.stale_on) === '["finalized_lag"]', finOnly);
const unknownLag = staleEnvelope({ block: syncHead, blockTime: syncHead.timestamp, now: nowMs(), budget: BUDGET, lag: lagOf("in-sync") && { head_lag_blocks: null, finalized_lag_blocks: 0 } });
check("public envelope: a budgeted lag that cannot be measured is stale (head_lag_unknown), never current", unknownLag.status === "stale" && unknownLag.stale_on.includes("head_lag_unknown"), unknownLag);
const noBudget = staleEnvelope({ block: syncHead, blockTime: syncHead.timestamp, now: nowMs(), budget: {}, lag: lagOf("in-sync") });
const noBlock = staleEnvelope({ block: null, blockTime: null, now: nowMs(), budget: BUDGET });
check("public envelope: no budget or no block → unavailable; the block is still carried when known",
  noBudget.status === "unavailable" && noBudget.block_number === syncHead.number && noBlock.status === "unavailable" && noBlock.block_number === null, [noBudget, noBlock]);
check("public envelope: statuses are the closed user-facing set", [pubSync, pubLag].every((x) => FRESHNESS_STATES.includes(x.freshness.status)) && FRESHNESS_STATES.join() === "current,stale,unavailable");
const env0 = staleEnvelope({ block: lagHead, blockTime: lagHead.timestamp, now: nowMs(), budget: BUDGET, lag: lagOf("lagging") });
check("public envelope: pure — same input, same output, input not mutated", JSON.stringify(env0) === JSON.stringify(staleEnvelope({ block: lagHead, blockTime: lagHead.timestamp, now: nowMs(), budget: BUDGET, lag: lagOf("lagging") })) && BUDGET.seconds === 120);

// Per-field staleness: one envelope per chain-derived field; the response takes the worst.
const fieldArgs = {
  "balance.fx-health": { block: syncHead, blockTime: syncHead.timestamp, now: nowMs(), budget: BUDGET, lag: lagOf("in-sync") },
  "balance.fx-lagging": { block: lagHead, blockTime: lagHead.timestamp, now: nowMs(), budget: BUDGET, lag: lagOf("lagging"), servedBy: "lagging", preferred: "in-sync" },
};
const two = responseFreshness(fieldArgs);
check("per-field: a response with one current and one stale field is stale, naming the stale field; each field keeps its own block and time",
  two.status === "stale" && JSON.stringify(two.stale_fields) === '["balance.fx-lagging"]' && two.fields["balance.fx-health"].status === "current" &&
  two.fields["balance.fx-lagging"].block_number === lagHead.number && two.oldest_block_time === new Date(lagHead.timestamp * 1000).toISOString(), two);
const three = responseFreshness({ ...fieldArgs, "balance.fx-unbudgeted": { block: syncHead, blockTime: syncHead.timestamp, now: nowMs(), budget: {} } });
check("per-field: a field with no budget is unavailable and the response reports it, never current",
  three.status === "unavailable" && JSON.stringify(three.unavailable_fields) === '["balance.fx-unbudgeted"]' && three.stale_fields.length === 1, three);
check("per-field: all current → current; no fields → unavailable",
  responseFreshness({ a: fieldArgs["balance.fx-health"] }).status === "current" && responseFreshness({}).status === "unavailable");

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

// ---- D1 storage (migration 0089, on the shim over the real migrations) ---------------------------
const hdb = new D1("./migrations");
const hstore = createD1HealthStore(hdb);
const T0 = Date.UTC(2026, 11, 15, 10, 0, 0);
await hstore.recordSnapshot(view, T0);
const SEVEN = ["last_verified", "head_lag_blocks", "finalized_lag_blocks", "reorg_depth", "latency", "errors", "divergence", "fallback", "probed_at", "probe_ok"];
const pick = (m) => JSON.stringify(Object.fromEntries(SEVEN.map((k) => [k, m[k]])));
const stored = {};
for (const v of view.filter((x) => x.metrics)) stored[v.endpoint_id] = await hstore.latest(v.endpoint_id);
const mismatch = Object.keys(stored).filter((id) => pick(stored[id].metrics) !== pick(by[id].metrics) || stored[id].health !== by[id].health);
check(`D1 store: every fixture's seven metric groups and health round-trip exactly (${Object.keys(stored).length} endpoints)`, Object.keys(stored).length === 7 && mismatch.length === 0, mismatch);
const unprobedRow = await hstore.latest("unprobed");
check("D1 store: a never-probed endpoint is stored as unknown with no metrics, never healthy", unprobedRow.health === "unknown" && unprobedRow.metrics.last_verified === null && unprobedRow.metrics.head_lag_blocks === null, unprobedRow);
// Bounded growth: 500 snapshots in one day stay one row per endpoint; three days → three rows.
for (let i = 1; i <= 500; i++) await hstore.recordSnapshot(view.filter((v) => v.endpoint_id === "lagging"), T0 + i * 60_000);
check("D1 store: 500 more snapshots in one day keep one row per endpoint per day (snapshots counted, not rows)",
  (await hstore.footprint("lagging")) === 1 && (await hstore.latest("lagging")).snapshots === 501, await hstore.footprint("lagging"));
for (const d of [1, 2]) for (let i = 0; i < 50; i++) await hstore.recordSnapshot(view, T0 + d * 86_400_000 + i * 1000);
const days = await hstore.history("lagging");
const rowsPerEp = await hdb.prepare("SELECT endpoint_id, COUNT(*) AS n FROM endpoint_health_daily GROUP BY endpoint_id").all();
check("D1 store: growth is one row per endpoint per day whatever the snapshot rate (3 days → 3 rows each)",
  days.map((d) => d.day).join() === [0, 1, 2].map((d) => dayOf(T0 + d * 86_400_000)).join() && rowsPerEp.results.every((r) => r.n === 3), rowsPerEp.results);
// Order: a late snapshot cannot move latest values back, but folds into the day's maxima and worst health.
const D2 = T0 + 2 * 86_400_000;
const lateSnap = { ...by.lagging, health: "unhealthy", reasons: ["head_lag"], metrics: { ...by.lagging.metrics, head_lag_blocks: 40, finalized_lag_blocks: 30, latency: { state: { p95_ms: 9000, samples: 1 } } } };
await hstore.recordSnapshot([lateSnap], D2 + 10);   // earlier than the snapshots already folded into day 2
const afterLate = (await hstore.history("lagging", { fromDay: dayOf(D2) }))[0];
check("D1 store: a late snapshot leaves the latest values alone and folds into the day's maxima and worst health",
  afterLate.metrics.head_lag_blocks === 12 && afterLate.health === "degraded" && afterLate.day_max.head_lag_blocks === 40 &&
  afterLate.day_max.finalized_lag_blocks === 30 && afterLate.day_max.p95_ms.state === 9000 && afterLate.worst_health === "unhealthy", afterLate);
await hstore.recordSnapshot([by.lagging], D2 + 200_000);
const afterNewer = (await hstore.history("lagging", { fromDay: dayOf(D2) }))[0];
check("D1 store: a newer snapshot with a smaller lag updates the latest values but not the day's maxima or worst health",
  afterNewer.metrics.head_lag_blocks === 12 && afterNewer.observed_at === D2 + 200_000 && afterNewer.day_max.head_lag_blocks === 40 &&
  afterNewer.day_max.p95_ms.state === 9000 && afterNewer.worst_health === "unhealthy" && afterNewer.health === "degraded", afterNewer);
await Promise.all([hstore.recordSnapshot([by.slow], D2 + 100_000), hstore.recordSnapshot([by.slow], D2 + 100_001)]);
check("D1 store: concurrent snapshots both fold (atomic upsert, no lost count)", (await hstore.latest("slow")).snapshots === 52, (await hstore.latest("slow")).snapshots);
// Retention: the duration is an owner decision (#193), so the caller must pass one.
let noRet = null;
try { await hstore.prune({ now: D2 }); } catch (e) { noRet = e.code; }
const pr = await hstore.prune({ retentionDays: 2, now: D2 });
check("D1 store: prune requires an explicit retention (no default) and keeps exactly the window",
  noRet === "retention_days_required" && pr.deleted === 8 && (await hstore.history("lagging")).length === 2 && pr.kept_from === dayOf(T0 + 86_400_000), { noRet, pr });
// No location ever reaches storage.
let refused = null;
try { await hstore.recordSnapshot([{ ...by["in-sync"], endpoint_id: "https://node.example.invalid/rpc" }], D2); } catch (e) { refused = e instanceof HealthStoreError ? e.code : String(e); }
let schemaRefused = false;
try { await hdb.prepare("INSERT INTO endpoint_health_daily (endpoint_id, day, snapshots, health, worst_health, observed_at) VALUES (?, ?, 1, 'healthy', 'healthy', 0)").bind("https://node.example.invalid", "2026-12-15").run(); } catch { schemaRefused = true; }
check("D1 store: a URL-shaped endpoint id is refused by the store and again by the schema", refused === "location_shaped_id" && schemaRefused, { refused, schemaRefused });
const allRows = JSON.stringify((await hdb.prepare("SELECT * FROM endpoint_health_daily").all()).results);
check("D1 store: stored rows carry registry ids only: no locator, URL or hostname", !/SECRET_URL|bind:|https?:\/\/|127\.0\.0\.1|localhost/.test(allRows), null);

// ---- no URL, credential or hostname --------------------------------------------------------
const dump = JSON.stringify({ view, sent, tr, fresh, stale, pubSync, pubLag, two, three });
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

// ---- lag, divergence and failover state after things change ----
{
  let t = 0; const h = createHealthRecorder({ clock: () => t, windowMs: 900_000 });
  const head = (n) => ({ number: n, hash: "h" + n });
  h.observeHeads("bad", "x", { latest: head(9_000_000) });
  h.observeHeads("ok", "x", { latest: head(100), finalized: head(90) });
  const during = h.metrics("ok").head_lag_blocks;
  h.setQuarantined("bad", true);
  check("lag: a quarantined endpoint's head stops counting", during === 8_999_900 && h.metrics("ok").head_lag_blocks === 0, { during, after: h.metrics("ok").head_lag_blocks });
  h.observeHeads("other", "y", { latest: head(500) });
  check("lag: another chain's head never counts", h.metrics("ok").head_lag_blocks === 0);
  h.observeHeads("ahead", "x", { latest: head(150) });
  const behind = h.metrics("ok").head_lag_blocks;
  t = 900_001; h.observeHeads("ok", "x", { latest: head(200), finalized: null }, t);
  const m = h.metrics("ok", t);
  check("lag: heads older than the window stop counting", behind === 50 && m.head_lag_blocks === 0, { behind, after: m.head_lag_blocks });
  check("lag: a finalized head that is no longer answered is unknown (null), not 0", m.finalized_lag_blocks === null, m.finalized_lag_blocks);

  h.compareFinalized("ok", "x", { block: 1, hash: "q" }, { hash: "r" });
  const none = [h.compareFinalized("ok", "x", { block: 2 }, {}), h.compareFinalized("ok", "x", { block: 2, hash: "q" }, null)];
  check("divergence: a comparison without both hashes says nothing and leaves the incident open", none.every((x) => x === null) && h.evaluate("ok", {}, t).reasons.includes("divergence"), none);
  check("divergence: a real match closes it", h.compareFinalized("ok", "x", { block: 3, hash: "q" }, { hash: "q" }) === false && !h.evaluate("ok", {}, t).reasons.includes("divergence"));

  const notes = [], g = createHealthRecorder({ clock: () => t, notify: (e) => notes.push(`${e.from}>${e.to}`) });
  const f = (type, from, to) => g.fromCheckpoint("x", null, [{ type, from, to }]);
  f("failover", "A", "B"); f("failover", "B", "C"); f("failback", "C", "A");
  check("failback: an endpoint passed through on the way is standby again", g.metrics("B").fallback.state === "standby", g.metrics("B").fallback);
  f("failover", "A", "B"); f("failover", "B", "C");
  check("failback: a second outage notifies again for every step", notes.join() === "A>B,B>C,A>B,B>C", notes);
}

const failed = results.filter((x) => !x.ok);
console.log(`\nendpoint-health: ${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
