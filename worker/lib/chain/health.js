// worker/lib/chain/health.js
// ----------------------------------------------------------------------------
// Node and provider health telemetry (#209).
// Contract: docs/data-contracts/endpoint-health.md
//
// Per provider-chain endpoint (#204), from #205 result envelopes, periodic
// probes and the #208 checkpointer:
//   1. last verified block number + hash and when;
//   2. head lag vs the best verified head of the chain, and finalized lag;
//   3. observed reorg depth (latest and max in window) from #208 events;
//   4. p95 latency per operation class over a rolling window;
//   5. error counts by the closed #205 error set, and error rate;
//   6. source divergence: count and latest example (finalized-block result
//      differing from the reference endpoint);
//   7. fallback state: serving, standby, failed_over_from, failed_over_to,
//      quarantined, with the time of the last switch.
//
// Storage is rolling and bounded: fixed-size latency rings per op class and
// per-minute error buckets for the window only — never per-request rows.
// Evaluation: healthy / degraded / unhealthy / unknown, from thresholds held
// in the registry; metrics older than the probe interval are `unknown`,
// never `healthy`. Thresholds are data, set after baseline measurement.
//
// Nothing here returns a URL, credential or internal hostname: endpoints are
// named by registry id only.
// ----------------------------------------------------------------------------

import { ERROR_CODES } from "./interface.js";
import { targetPointer } from "./finality.js";

export const HEALTH_STATES = Object.freeze(["healthy", "degraded", "unhealthy", "unknown"]);
export const FALLBACK_STATES = Object.freeze(["serving", "standby", "failed_over_from", "failed_over_to", "quarantined"]);
export const OP_CLASSES = Object.freeze({
  identifyNetwork: "head", getHead: "head", getBlock: "block",
  callAt: "state", getBalanceAt: "state", getNonceAt: "state", getCodeAt: "state", getStorageAt: "state",
  getLogs: "logs", indexTokenHoldings: "index", indexTransfers: "index", indexFirstTransaction: "index",
});
/** The closed set of latency classes ("other" is an operation with no class). */
export const LATENCY_CLASSES = Object.freeze([...new Set(Object.values(OP_CLASSES)), "other"]);
/** The closed set of evaluation reasons, before any ":detail". */
export const REASON_CODES = Object.freeze(["stale_or_never_probed", "quarantined", "probe_failed", "divergence", "head_lag", "error_rate", "p95"]);
export const DEFAULTS = Object.freeze({ windowMs: 15 * 60 * 1000, ringSize: 256, probeIntervalMs: 150 * 1000 });

/** Nearest-rank p95 of a list of numbers (null for none). */
export function p95(samples) {
  if (!samples || !samples.length) return null;
  const s = [...samples].sort((a, b) => a - b);
  return s[Math.max(0, Math.ceil(0.95 * s.length) - 1)];
}

function ring(size) {
  const buf = new Array(size); let n = 0, i = 0;
  return {
    push(x) { buf[i] = x; i = (i + 1) % size; if (n < size) n++; },
    values() { return n < size ? buf.slice(0, n) : buf.slice(i).concat(buf.slice(0, i)); },
    get length() { return n; },
  };
}

/**
 * createHealthRecorder({ windowMs, ringSize, probeIntervalMs, clock, notify })
 * `notify(event)` receives operator notifications, once per incident.
 * `saved` is what dump() of an earlier recorder returned: the window continues
 * across processes. An entry that is not in that shape is left out, so its
 * endpoint starts unmeasured, never healthy.
 */
export function createHealthRecorder({ windowMs = DEFAULTS.windowMs, ringSize = DEFAULTS.ringSize, probeIntervalMs = DEFAULTS.probeIntervalMs, clock = () => Date.now(), notify = () => {}, saved = null } = {}) {
  const eps = new Map();          // endpointId -> state
  const incidents = new Map();    // key -> open incident
  const notifications = [];

  const ep = (id, chainId) => {
    let s = eps.get(id);
    if (!s) {
      s = {
        id, chainId: chainId || null,
        lastVerified: null, head: null, finalized: null, lastProbeAt: null, probeOk: null, probeError: null,
        reorg: { latest: null, max: null, at: null },
        latency: {},                // opClass -> ring of { at, ms }
        errors: new Map(),          // minute -> { total, ok, byCode }
        divergence: { count: 0, latest: null },
        fallback: { state: "standby", since: null, lastSwitchAt: null, peer: null },
        quarantined: false,
      };
      eps.set(id, s);
    }
    if (chainId && !s.chainId) s.chainId = chainId;
    return s;
  };
  const minute = (t) => Math.floor(t / 60000);
  const prune = (s, now) => {
    const floor = minute(now - windowMs);
    for (const m of s.errors.keys()) if (m < floor) s.errors.delete(m);
  };

  function open(key, event) {
    if (incidents.has(key)) return false;
    incidents.set(key, { ...event, opened_at: clock() });
    const n = { ...event, at: clock() };
    notifications.push(n);
    notify(n);
    return true;
  }
  function close(key) { incidents.delete(key); }

  /** One #205 result envelope; `latencyMs` measured by the caller. */
  function record(result, { op, latencyMs = null, chainId = null } = {}) {
    if (!result || !result.endpointId) return;
    const s = ep(result.endpointId, chainId);
    const now = result.observedAt ?? clock();
    const cls = OP_CLASSES[op] || "other";
    if (latencyMs != null && Number.isFinite(latencyMs)) {
      (s.latency[cls] ||= ring(ringSize)).push({ at: now, ms: latencyMs });
    }
    const m = minute(now);
    const b = s.errors.get(m) || { total: 0, ok: 0, byCode: {} };
    b.total++;
    if (result.ok) b.ok++;
    else {
      const code = result.error && ERROR_CODES.includes(result.error.code) ? result.error.code : "unavailable";
      b.byCode[code] = (b.byCode[code] || 0) + 1;
    }
    s.errors.set(m, b);
    prune(s, now);
  }

  /** A probe of heads (#205 getHead latest/finalized), verified against the chain's identity by the caller. */
  function observeHeads(endpointId, chainId, { latest = null, finalized = null }, at = clock()) {
    const s = ep(endpointId, chainId);
    s.lastProbeAt = at; s.probeOk = true; s.probeError = null;
    if (latest) { s.head = { ...latest, at }; s.lastVerified = { number: latest.number, hash: latest.hash, at }; }
    if (finalized) s.finalized = { ...finalized, at };
  }
  // The best head of a chain now: over its endpoints that are not quarantined,
  // from observations inside the window. A single wrong or abandoned head must
  // not make every other endpoint look behind for good.
  const inWindow = (h, now) => (h && h.at >= now - windowMs ? h : null);
  function best(chainId, field, now) {
    let top = null;
    for (const s of eps.values()) {
      const h = s.chainId === chainId && !s.quarantined ? inWindow(s[field], now) : null;
      if (h && (top == null || h.number > top)) top = h.number;
    }
    return top;
  }
  function lagOf(s, field, now) {
    const mine = inWindow(s[field], now), top = best(s.chainId, field, now);
    return mine && top != null ? Math.max(0, top - mine.number) : null;
  }
  /** A probe that failed: the endpoint is reached no further than before; lastProbeAt still moves. */
  function probeFailed(endpointId, chainId, at = clock(), reason = null) { const s = ep(endpointId, chainId); s.lastProbeAt = at; s.probeOk = false; s.probeError = reason; }

  /**
   * Compare a finalized-block result with the reference endpoint's. One
   * notification per open incident. Without a hash on both sides nothing was
   * compared: the answer is null and an open incident stays open.
   */
  function compareFinalized(endpointId, chainId, { block, value, hash }, reference) {
    const s = ep(endpointId, chainId);
    if (!reference || !reference.hash || !hash) return null;
    const differs = (reference.hash !== hash || (value !== undefined && reference.value !== value));
    const key = "divergence:" + endpointId;
    if (differs) {
      s.divergence.count++;
      s.divergence.latest = { block, endpoint_hash: hash, reference_hash: reference.hash, reference_endpoint: reference.endpointId, at: clock() };
      open(key, { type: "divergence", endpoint_id: endpointId, chain_id: chainId, block });
    } else close(key);
    return differs;
  }

  /** Feed #208 checkpointer events (reorg, failover, failback, source_refused, halted). */
  function fromCheckpoint(chainId, status, events = [], at = clock()) {
    for (const e of events) {
      if (e.type === "reorg") {
        const s = ep(e.source, chainId);
        s.reorg.latest = e.depth; s.reorg.max = Math.max(s.reorg.max ?? 0, e.depth); s.reorg.at = at;
      }
      if (e.type === "failover" || e.type === "failback") {
        const from = ep(e.from, chainId), to = ep(e.to, chainId);
        from.fallback = { state: e.type === "failover" ? "failed_over_from" : "standby", since: at, lastSwitchAt: at, peer: e.to };
        to.fallback = { state: e.type === "failover" ? "failed_over_to" : "serving", since: at, lastSwitchAt: at, peer: e.from };
        if (e.type === "failover") open("failover:" + chainId + ":" + e.from, { type: "failover", chain_id: chainId, from: e.from, to: e.to, reason: e.reason });
        else {
          // Back on the preferred source: every failover on this chain is over.
          for (const key of [...incidents.keys()]) if (key.startsWith("failover:" + chainId + ":")) incidents.delete(key);
          for (const s of eps.values()) {
            if (s.chainId === chainId && s.id !== e.to && s.fallback.state.startsWith("failed_over_")) s.fallback = { ...s.fallback, state: "standby", since: at };
          }
        }
      }
    }
    if (status && status.serving) {
      const s = ep(status.serving, chainId);
      if (!["failed_over_to"].includes(s.fallback.state)) s.fallback = { ...s.fallback, state: "serving" };
    }
  }
  function setQuarantined(endpointId, on) { const s = ep(endpointId); s.quarantined = !!on; }

  /** The seven metric groups for one endpoint, as of `now`. */
  function metrics(endpointId, now = clock()) {
    const s = eps.get(endpointId);
    if (!s) return null;
    prune(s, now);
    const lat = {};
    for (const [cls, r] of Object.entries(s.latency)) {
      const vals = r.values().filter((x) => x.at >= now - windowMs).map((x) => x.ms);
      lat[cls] = { p95_ms: p95(vals), samples: vals.length };
    }
    let total = 0, ok = 0; const byCode = {};
    for (const b of s.errors.values()) { total += b.total; ok += b.ok; for (const [k, v] of Object.entries(b.byCode)) byCode[k] = (byCode[k] || 0) + v; }
    return {
      endpoint_id: s.id, chain_id: s.chainId,
      last_verified: s.lastVerified ? { ...s.lastVerified } : null,
      head_lag_blocks: lagOf(s, "head", now),
      finalized_lag_blocks: lagOf(s, "finalized", now),
      reorg_depth: { latest: s.reorg.latest, max: s.reorg.max },
      latency: lat,
      errors: { total: total - ok, by_code: byCode, rate: total ? (total - ok) / total : null, requests: total },
      divergence: { count: s.divergence.count, latest: s.divergence.latest },
      fallback: { state: s.quarantined ? "quarantined" : s.fallback.state, last_switch_at: s.fallback.lastSwitchAt },
      probed_at: s.lastProbeAt, probe_ok: s.probeOk, probe_error: s.probeError,
    };
  }

  /**
   * healthy / degraded / unhealthy / unknown. `t` = thresholds from the
   * registry; a null threshold is not evaluated. Stale metrics → unknown.
   *   { max_head_lag_blocks, degraded_head_lag_blocks, max_error_rate, degraded_error_rate, max_p95_ms: {cls: ms} }
   */
  function evaluate(endpointId, t = {}, now = clock()) {
    const m = metrics(endpointId, now);
    if (!m || m.probed_at == null || now - m.probed_at > probeIntervalMs) return { state: "unknown", reasons: ["stale_or_never_probed"], metrics: m };
    if (m.fallback.state === "quarantined") return { state: "unhealthy", reasons: ["quarantined"], metrics: m };
    const bad = [], warn = [];
    if (m.probe_ok === false) bad.push("probe_failed:" + (m.probe_error || "unavailable"));
    if (m.divergence.latest && incidents.has("divergence:" + endpointId)) bad.push("divergence");
    if (t.max_head_lag_blocks != null && m.head_lag_blocks != null && m.head_lag_blocks > t.max_head_lag_blocks) bad.push("head_lag");
    else if (t.degraded_head_lag_blocks != null && m.head_lag_blocks != null && m.head_lag_blocks > t.degraded_head_lag_blocks) warn.push("head_lag");
    if (t.max_error_rate != null && m.errors.rate != null && m.errors.rate > t.max_error_rate) bad.push("error_rate");
    else if (t.degraded_error_rate != null && m.errors.rate != null && m.errors.rate > t.degraded_error_rate) warn.push("error_rate");
    for (const [cls, limit] of Object.entries(t.max_p95_ms || {})) {
      const v = m.latency[cls] && m.latency[cls].p95_ms;
      if (limit != null && v != null && v > limit) warn.push("p95:" + cls);
    }
    const state = bad.length ? "unhealthy" : warn.length ? "degraded" : "healthy";
    const key = "unhealthy:" + endpointId;
    if (state === "unhealthy") open(key, { type: "unhealthy", endpoint_id: endpointId, chain_id: m.chain_id, reasons: bad });
    else close(key);
    return { state, reasons: bad.concat(warn), metrics: m };
  }

  /** Bounded-storage footprint: entries kept for one endpoint (no per-request rows). */
  function footprint(endpointId) {
    const s = eps.get(endpointId);
    if (!s) return { latency: 0, buckets: 0, total: 0 };
    const latency = Object.values(s.latency).reduce((a, r) => a + r.length, 0);
    return { latency, buckets: s.errors.size, total: latency + s.errors.size };
  }

  /** The window as plain JSON, one entry per endpoint: { endpoints: { id: … }, incidents: [[key, event]] }. */
  function dump(now = clock()) {
    const endpoints = {};
    for (const s of eps.values()) {
      prune(s, now);
      const { latency, errors, ...rest } = s;
      endpoints[s.id] = {
        ...rest,
        latency: Object.fromEntries(Object.entries(latency).map(([c, r]) => [c, r.values().filter((x) => x.at >= now - windowMs).map((x) => [x.at, x.ms])])),
        errors: [...errors],
      };
    }
    return JSON.parse(JSON.stringify({ endpoints, incidents: [...incidents] }));
  }
  const num = (v) => Number.isFinite(v), nat = (v) => Number.isSafeInteger(v) && v >= 0, opt = (f) => (v) => v === null || f(v);
  const head = opt((h) => nat(h?.number) && typeof h.hash === "string" && num(h.at));
  function restore(id, e) {
    const ok = e && e.id === id && typeof e.chainId === "string" && head(e.lastVerified) && head(e.head) && head(e.finalized) && opt(num)(e.lastProbeAt)
      && opt((v) => typeof v === "boolean")(e.probeOk) && opt((v) => typeof v === "string")(e.probeError) && typeof e.quarantined === "boolean"
      && opt(nat)(e.reorg.latest) && opt(nat)(e.reorg.max) && nat(e.divergence.count) && FALLBACK_STATES.includes(e.fallback.state)
      && Object.entries(e.latency).every(([c, l]) => LATENCY_CLASSES.includes(c) && l.every(([at, ms]) => num(at) && num(ms)))
      && e.errors.every(([m, b]) => nat(m) && nat(b.total) && nat(b.ok) && b.ok <= b.total && Object.entries(b.byCode).every(([c, n]) => ERROR_CODES.includes(c) && nat(n)));
    if (!ok) return;
    const s = ep(id, e.chainId);
    Object.assign(s, e, { latency: {}, errors: new Map(e.errors) });
    for (const [c, l] of Object.entries(e.latency)) for (const [at, ms] of l) (s.latency[c] ||= ring(ringSize)).push({ at, ms });
  }
  for (const [id, e] of Object.entries(saved?.endpoints ?? {})) { try { restore(id, e); } catch { /* unmeasured */ } }
  for (const i of Array.isArray(saved?.incidents) ? saved.incidents : []) if (typeof i?.[0] === "string" && i[1]) incidents.set(i[0], i[1]);

  return { record, observeHeads, probeFailed, compareFinalized, dump, fromCheckpoint, setQuarantined, metrics, evaluate, footprint, notifications, endpoints: () => [...eps.keys()] };
}

/**
 * Admin view rows for registry endpoints: registry ids, states and metrics
 * only. Never a locator, credential or hostname — those fields are not read.
 */
export function adminHealthView(recorder, registryRows, thresholdsFor = () => ({}), now) {
  return registryRows.map((r) => {
    const ev = recorder.evaluate(r.id, thresholdsFor(r) || {}, now);
    return { endpoint_id: r.id, provider_id: r.provider_id, chain_id: r.chain_id, enrollment_state: r.enrollment_state, health: ev.state, reasons: ev.reasons, metrics: ev.metrics };
  });
}

/**
 * Health-aware routing eligibility, in the shape of the router's `isHealthy`
 * option (router.js). Off by default: then every endpoint is eligible and the
 * registry order alone decides, as today. NOT wired to a live router.
 *
 *   healthGate(rows, { enabled, unknown })   rows: admin-view rows, already aged
 *   → { isHealthy(endpointId), refused: [ids], unmeasured: [ids] }
 *
 * On, an unhealthy endpoint is refused and a degraded one is kept. An endpoint
 * that is unknown or has no row is kept with `unknown: "allow"` (a stopped probe
 * must not stop every source) or refused with "refuse". The caller must choose:
 * there is no default, because it is an owner decision.
 */
export function healthGate(rows, { enabled = false, unknown } = {}) {
  if (enabled !== true) return { isHealthy: () => true, refused: [], unmeasured: [] };
  if (unknown !== "allow" && unknown !== "refuse") throw new TypeError("healthGate: unknown must be \"allow\" or \"refuse\"");
  const state = new Map((rows || []).map((r) => [r.endpoint_id, r.health]));
  const isHealthy = (id) => {
    const s = state.get(id);
    return s === "healthy" || s === "degraded" || (s !== "unhealthy" && unknown === "allow");
  };
  const ids = [...state.keys()];
  return { isHealthy, refused: ids.filter((id) => !isHealthy(id)), unmeasured: ids.filter((id) => !["healthy", "degraded", "unhealthy"].includes(state.get(id))) };
}

/**
 * Envelope fields for a chain-derived response (#209 §5):
 *   { block_number, block_time, status: current|stale|unavailable, fallback_note }
 * `budgetSeconds` is the chain's freshness budget (#109); null → status "unavailable".
 */
export function freshness({ block, blockTime, now, budgetSeconds, servedBy = null, preferred = null }) {
  if (!block || blockTime == null || budgetSeconds == null) {
    return { block_number: block ? block.number : null, block_time: blockTime ?? null, status: "unavailable", fallback_note: null };
  }
  const age = Math.max(0, Math.floor(now / 1000) - Math.floor(blockTime));
  const note = servedBy && preferred && servedBy !== preferred
    ? "Served from a backup data source while the usual source is unavailable."
    : null;
  return { block_number: block.number, block_time: new Date(blockTime * 1000).toISOString(), status: age > budgetSeconds ? "stale" : "current", age_seconds: age, fallback_note: note };
}

export const FRESHNESS_STATES = Object.freeze(["current", "stale", "unavailable"]);
const BUDGET_KEYS = Object.freeze([
  ["age", "seconds"], ["head_lag", "head_lag_blocks"], ["finalized_lag", "finalized_lag_blocks"],
]);

/**
 * The public stale envelope for one chain-derived value (#209 §5). Pure: no
 * clock, store or registry reads; the caller passes everything.
 *
 *   staleEnvelope({
 *     block: { number, hash }, blockTime,           // the block the value was read at (unix seconds)
 *     now,                                          // ms
 *     budget: { seconds, head_lag_blocks, finalized_lag_blocks },  // the chain's freshness budget (#109)
 *     lag: { head_lag_blocks, finalized_lag_blocks },               // from the health recorder
 *     servedBy, preferred,                          // endpoint ids, for the fallback note
 *   })
 *   → { block_number, block_time, status, age_seconds, stale_on, fallback_note }
 *
 * Budget values are set after baseline measurement; a null entry is not
 * checked. With no budget entry at all, or no block, the status is
 * `unavailable` (never assumed current). `stale` when any checked dimension
 * is over its budget, or cannot be measured: an unknown lag is reported as
 * `<dimension>_unknown` in `stale_on`, never read as current. The block number
 * and time are carried whatever the status, so a stale value always says how
 * old it is. No endpoint id, URL or host appears in the envelope.
 */
export function staleEnvelope({ block, blockTime, now, budget = {}, lag = {}, servedBy = null, preferred = null } = {}) {
  const b = budget || {}, l = lag || {};
  const checked = BUDGET_KEYS.filter(([, k]) => b[k] != null);
  const note = servedBy && preferred && servedBy !== preferred
    ? "Served from a backup data source while the usual source is unavailable."
    : null;
  const known = !!block && blockTime != null && Number.isFinite(Number(blockTime));
  const out = {
    block_number: block ? block.number : null,
    block_time: known ? new Date(Number(blockTime) * 1000).toISOString() : null,
    status: "unavailable",
    age_seconds: known ? Math.max(0, Math.floor(now / 1000) - Math.floor(Number(blockTime))) : null,
    stale_on: [],
    fallback_note: note,
  };
  if (!known || !checked.length) return out;
  const measured = { age: out.age_seconds, head_lag: l.head_lag_blocks, finalized_lag: l.finalized_lag_blocks };
  for (const [dim, key] of checked) {
    const v = measured[dim];
    if (v == null || !Number.isFinite(v)) out.stale_on.push(dim + "_unknown");
    else if (v > b[key]) out.stale_on.push(dim);
  }
  out.status = out.stale_on.length ? "stale" : "current";
  return out;
}

/**
 * Per-field staleness for a response built from several chain-derived values
 * (for example one per chain): each field gets its own envelope, and the
 * response status is the worst of them (unavailable > stale > current), so one
 * stale field is never hidden behind a current one.
 *   responseFreshness({ [field]: staleEnvelope args }) →
 *     { status, stale_fields, unavailable_fields, oldest_block_time, fields: { [field]: envelope } }
 */
export function responseFreshness(fields = {}) {
  const rank = { current: 0, stale: 1, unavailable: 2 };
  const out = { status: "unavailable", stale_fields: [], unavailable_fields: [], oldest_block_time: null, fields: {} };
  const names = Object.keys(fields).sort();
  let worst = -1;
  for (const name of names) {
    const env = staleEnvelope(fields[name]);
    out.fields[name] = env;
    if (env.status === "stale") out.stale_fields.push(name);
    if (env.status === "unavailable") out.unavailable_fields.push(name);
    if (env.block_time && (!out.oldest_block_time || env.block_time < out.oldest_block_time)) out.oldest_block_time = env.block_time;
    worst = Math.max(worst, rank[env.status]);
  }
  if (worst >= 0) out.status = FRESHNESS_STATES[worst];
  return out;
}

/** Attach a freshness envelope to a response body without changing the body. */
export function withFreshness(body, envelope) {
  return Object.freeze({ ...body, freshness: envelope });
}

/**
 * Drill-down: which endpoint, attempt and checkpoint supplied a published
 * observation (from the #208 checkpoint store). → null when unknown.
 */
export function sourceTrace(store, number, index = 0) {
  const o = store.observations.get(number + ":" + index);
  if (!o) return null;
  const b = store.blocks.get(number);
  return {
    block: { number, hash: o.blockHash }, endpoint_id: o.endpoint_id, attempt_id: o.attempt_id,
    canonical_at_checkpoint: !!(b && b.hash === o.blockHash), checkpoint: store.checkpoint ? { ...store.checkpoint } : null,
    supplied_block_by: b ? b.endpoint_id : null,
  };
}

/** Wrap a #205 adapter so every call is recorded (latency from `latencyOf` or the clock). */
export function instrument(adapter, recorder, { chainId, clock = () => Date.now(), latencyOf = null } = {}) {
  const out = {};
  for (const op of Object.keys(OP_CLASSES)) {
    out[op] = async (req, ctx) => {
      const t0 = clock();
      const before = latencyOf ? latencyOf.before() : null;
      const r = await adapter[op](req, ctx);
      const ms = latencyOf ? latencyOf.after(before) : clock() - t0;
      recorder.record(r, { op, latencyMs: ms, chainId });
      return r;
    };
  }
  out.id = adapter.id; out.supports = adapter.supports;
  return Object.freeze(out);
}

/**
 * Periodic probe of one endpoint: identity, then latest and finalized heads.
 * A wrong network or failed read counts as a failed probe (no verified head).
 * `policy` (#208, optional): on a confirmation_depth chain (e.g. a UTXO
 * network with no finalized tag) the finalized head is head − depth from the
 * same source, so finalized lag is measured instead of left unknown.
 */
export async function probeEndpoint(recorder, adapter, { chainId, expected, at, policy = null }) {
  const id = await adapter.identifyNetwork({});
  if (!id.ok || (expected && (id.value.networkId !== expected.networkId || String(id.value.genesisHash).toLowerCase() !== String(expected.genesisHash).toLowerCase()))) {
    const reason = id.ok ? "wrong_network" : id.error.code;
    recorder.probeFailed(adapter.id, chainId, at, reason);
    return { ok: false, reason };
  }
  const h = await adapter.getHead({ tag: "latest" });
  if (!h.ok) { recorder.probeFailed(adapter.id, chainId, at, h.error.code); return { ok: false, reason: h.error.code }; }
  let f;
  if (policy && policy.method === "confirmation_depth") {
    const t = await targetPointer(adapter, policy, "published");
    f = t.ok ? { ok: true, value: { number: t.number, hash: t.hash } } : { ok: false, error: t.error };
  } else f = await adapter.getHead({ tag: "finalized" });
  recorder.observeHeads(adapter.id, chainId, { latest: h.value, finalized: f.ok ? f.value : null }, at);
  return { ok: true, latest: h.value, finalized: f.ok ? f.value : null };
}
