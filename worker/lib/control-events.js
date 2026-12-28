// Protocol control-event collector (#508).
//
// Contract: docs/data-contracts/control-events.md (control-events/1).
//
// Reads event logs for catalogued deployments through a #205 chain adapter
// (worker/lib/chain/interface.js: getHead, getBlock, getLogs), classifies the
// published event families, and records each log once as an **observed
// event** in the #194 envelope (evidence_type chain_state, sub_kind
// event_log). It never produces anomaly, threat or incident classes.
//
// Per deployment a cursor { block, hash, recent[] } is the checkpoint (#142):
// it advances only over ranges whose logs were all read, and only to a block
// whose hash was read. A hash change at the cursor is a reorganisation: the
// collector rewinds to the last block in `recent` whose hash still matches
// and marks every event above it `superseded_by_reorg` (kept, never deleted),
// then reads again (#197). The same log delivered twice is counted as a
// duplicate and stored once (key: chain, block hash, log index).
//
// Coverage per deployment is explicit: monitored, lagging, not_monitored
// (with a reason) or source_unavailable. A provider failure never reads as
// "no events". Per-run source-to-observation delay is recorded.
//
// No I/O except through the adapter and store passed in. The memory store
// here fixes the shape; a D1 store needs a migration slot from #200.

import { keccak_256 } from "@noble/hashes/sha3.js";

export const CONTROL_EVENTS_VERSION = "control-events/1";
export const EVENT_CLASS = "observed_event";
export const COVERAGE_STATES = Object.freeze(["monitored", "lagging", "not_monitored", "source_unavailable"]);
export const EVENT_STATES = Object.freeze(["observed", "superseded_by_reorg"]);

// Published event families and the signatures that belong to each.
// Severity is provisional (#227 owns rule thresholds); it only decides which
// armed protocol_event rules an event can match.
export const FAMILIES = Object.freeze({
  implementation_change: { severity: "high", signatures: ["Upgraded(address)", "BeaconUpgraded(address)",
    // Aave V3: the address book of a market, and the tokens of a reserve.
    "PoolUpdated(address,address)", "PoolConfiguratorUpdated(address,address)", "AddressSet(bytes32,address,address)", "AddressSetAsProxy(bytes32,address,address,address)",
    "ATokenUpgraded(address,address,address)", "VariableDebtTokenUpgraded(address,address,address)"] },
  admin_change: { severity: "high", signatures: ["AdminChanged(address,address)", "ACLAdminUpdated(address,address)", "ACLManagerUpdated(address,address)"] },
  ownership_transfer: { severity: "high", signatures: ["OwnershipTransferred(address,address)", "SetOwner(address)"] }, // SetOwner: Morpho
  role_change: { severity: "medium", signatures: ["RoleGranted(bytes32,address,address)", "RoleRevoked(bytes32,address,address)"] },
  pause: { severity: "high", signatures: ["Paused(address)", "Unpaused(address)", "ReservePaused(address,bool)"] },
  timelock_operation: { severity: "medium", signatures: ["CallScheduled(bytes32,uint256,address,uint256,bytes,bytes32,uint256)", "CallExecuted(bytes32,uint256,address,uint256,bytes)"] },
  oracle_configuration: { severity: "high", signatures: ["AssetSourceUpdated(address,address)", "PriceOracleUpdated(address)", "PriceOracleUpdated(address,address)",
    "PriceOracleSentinelUpdated(address,address)", "FallbackOracleUpdated(address)"] },
});

const hex = (b) => "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
export const topicOf = (signature) => hex(keccak_256(new TextEncoder().encode(signature)));
export const TOPICS = Object.freeze(Object.fromEntries(
  Object.entries(FAMILIES).flatMap(([family, f]) => f.signatures.map((s) => [topicOf(s), { family, event: s.slice(0, s.indexOf("(")), signature: s }])),
));

// Asked of the source, so a busy contract's other events are neither sent nor looked up block by block.
const ANY_FAMILY = Object.freeze([Object.freeze(Object.keys(TOPICS))]);

/** In-memory store with the shape a D1 store must keep. */
export function createMemoryControlEventStore() {
  const cursors = new Map(), events = new Map(), coverage = new Map(), runs = [], taken = new Map();
  return {
    async getCursor(id) { const c = cursors.get(id); return c ? JSON.parse(JSON.stringify(c)) : null; },
    async setCursor(id, c) { cursors.set(id, JSON.parse(JSON.stringify(c))); },
    async hasEvent(key) { return events.has(key); },
    async restoreEvent(key) {
      const e = events.get(key);
      if (!e || e.state !== "superseded_by_reorg") return false;
      const { superseded_at, ...rest } = e;
      events.delete(key); events.set(key, { ...rest, state: "observed" }); // last in order, as if just recorded
      for (const seen of taken.values()) seen.delete(key);
      return true;
    },
    async putEvent(rec) { if (events.has(rec.key)) return false; events.set(rec.key, rec); return true; },
    async supersedeAbove(deploymentId, number, at) {
      let n = 0;
      for (const e of events.values()) {
        if (e.deployment_id === deploymentId && e.state === "observed" && e.envelope.block_number > number) { e.state = "superseded_by_reorg"; e.superseded_at = at; n++; }
      }
      return n;
    },
    async putCoverage(id, row) { coverage.set(id, { ...row }); },
    async getCoverage(id) { return coverage.has(id) ? { ...coverage.get(id) } : null; },
    async putRun(r) { runs.push({ ...r }); },
    async listEvents() { return [...events.values()].map((e) => ({ ...e })); },
    async takeNew(consumer) {
      const seen = taken.get(consumer) || new Set();
      taken.set(consumer, seen);
      const out = [...events.values()].filter((e) => e.state === "observed" && !seen.has(e.key));
      for (const e of out) seen.add(e.key);
      return out.map((e) => ({ ...e }));
    },
    get runs() { return runs.map((r) => ({ ...r })); },
    async listRuns() { return runs.map((r) => ({ ...r })); },
  };
}

/**
 * One collection run.
 *   deployments: [{ id, protocol, chain_id, address, start_block, monitored?: false, reason? }]
 *   adapter: a #205 adapter for that chain, or a map { [chain_id]: adapter }
 *   opts: { now, source_id, licence_id, confirmations, finality, maxRange, maxRangesPerRun, reorgWindow }
 */
export async function collectControlEvents({ deployments, adapter, store, now = Date.now(), source_id = "node:unnamed", licence_id = "unregistered",
  confirmations = 0, finality = "latest", maxRange = 1000, maxRangesPerRun = 10, reorgWindow = 64 }) {
  const run = { version: CONTROL_EVENTS_VERSION, at: new Date(now).toISOString(), deployments: 0, new_events: 0, duplicates: 0, superseded: 0, restored: 0, unclassified_logs: 0, delays_ms: [], coverage: {} };
  const listed = new Map();
  for (const d of deployments) {
    run.deployments++;
    // A log is stored once, under one deployment. A second entry for the same contract would read as monitored with no events.
    const contract = `${d.chain_id}:${String(d.address).toLowerCase()}`, first = listed.get(contract);
    if (first === undefined && d.monitored !== false) listed.set(contract, d.id);
    const cov = await collectOne(first !== undefined && d.monitored !== false ? { ...d, monitored: false, reason: `contract_listed_as:${first}` } : d,
      answering(typeof adapter?.getLogs === "function" ? adapter : adapter?.[d.chain_id]), store,
      { now, source_id, licence_id, confirmations, finality, maxRange, maxRangesPerRun, reorgWindow }, run);
    await store.putCoverage(d.id, cov);
    run.coverage[d.id] = cov.state;
  }
  const delays = run.delays_ms.sort((a, b) => a - b);
  const summary = {
    ...run, delays_ms: undefined,
    delay_ms: delays.length ? { count: delays.length, max: delays[delays.length - 1], median: delays[(delays.length - 1) >> 1] } : { count: 0, max: null, median: null },
  };
  delete summary.delays_ms;
  await store.putRun(summary);
  return summary;
}

/** The adapter's three reads, with a thrown error returned as a failed read: one bad source must not stop the run or leave old coverage standing. */
function answering(adapter) {
  if (!adapter) return adapter;
  const read = (op) => async (q) => { try { return (await adapter[op](q)) || { ok: false, error: { code: "no_answer" } }; } catch { return { ok: false, error: { code: "threw" } }; } };
  return { getHead: read("getHead"), getBlock: read("getBlock"), getLogs: read("getLogs") };
}

async function collectOne(d, adapter, store, o, run) {
  const base = { deployment_id: d.id, protocol: d.protocol, chain_id: d.chain_id, address: d.address, checked_at: new Date(o.now).toISOString() };
  if (d.monitored === false) return { ...base, state: "not_monitored", reason: d.reason || "not_in_collector_catalog" };
  if (!adapter) return { ...base, state: "not_monitored", reason: "no_adapter_for_chain" };
  const unavailable = (reason, cursor) => ({ ...base, state: "source_unavailable", reason, cursor_block: cursor?.block ?? null });

  const head = await adapter.getHead({ tag: "latest" });
  if (!head.ok) return unavailable(`head:${head.error?.code || "error"}`, await store.getCursor(d.id));
  const target = head.value.number - o.confirmations;
  let cursor = (await store.getCursor(d.id)) || { block: d.start_block - 1, hash: null, recent: [] };

  // Reorganisation check at the cursor.
  if (cursor.hash) {
    const b = await adapter.getBlock({ block: cursor.block });
    if (!b.ok) return unavailable(`block:${b.error?.code || "error"}`, cursor);
    if (b.value.hash !== cursor.hash) {
      let ancestor = null;
      for (const r of [...cursor.recent].sort((a, c) => c.number - a.number)) {
        if (r.number >= cursor.block) continue;
        const rb = await adapter.getBlock({ block: r.number });
        if (!rb.ok) return unavailable(`block:${rb.error?.code || "error"}`, cursor);
        if (rb.value.hash === r.hash) { ancestor = r; break; }
      }
      // Every hash since the start is still in the window: re-reading from
      // the start is safe. Once the window has dropped hashes, it is not.
      if (!ancestor && !cursor.truncated) ancestor = { number: d.start_block - 1, hash: null };
      if (!ancestor) return unavailable("reorg_deeper_than_window", cursor);
      run.superseded += await store.supersedeAbove(d.id, ancestor.number, new Date(o.now).toISOString());
      cursor = { block: ancestor.number, hash: ancestor.hash, recent: cursor.recent.filter((r) => r.number <= ancestor.number), truncated: !!cursor.truncated };
      await store.setCursor(d.id, cursor);
    }
  }

  let ranges = 0, span = o.maxRange;
  while (cursor.block < target && ranges < o.maxRangesPerRun) {
    const from = cursor.block + 1, to = Math.min(target, cursor.block + span);
    const logs = await adapter.getLogs({ fromBlock: from, toBlock: to, address: d.address, topics: ANY_FAMILY });
    // A source that takes fewer blocks at a time is asked for half as many, for the rest of the run.
    if (logs.error?.code === "range_too_large" && to > from) { span = Math.floor((to - from + 1) / 2); continue; }
    if (!logs.ok) return unavailable(`logs:${logs.error?.code || "error"}`, cursor);
    const end = await adapter.getBlock({ block: to });
    if (!end.ok) return unavailable(`block:${end.error?.code || "error"}`, cursor);
    // Block times and hashes of the blocks that carry logs: the hash a log
    // names must be the hash read for its number, or the range is not used.
    const times = new Map([[to, end.value]]);
    for (const n of [...new Set(logs.value.map((l) => l.blockNumber))]) {
      if (n < from || n > to) return unavailable("logs:out_of_range", cursor);
      if (!times.has(n)) { const b = await adapter.getBlock({ block: n }); if (!b.ok) return unavailable(`block:${b.error?.code || "error"}`, cursor); times.set(n, b.value); }
    }
    if (logs.value.some((l) => times.get(l.blockNumber).hash !== l.blockHash)) return unavailable("logs:block_hash_mismatch", cursor);
    const fresh = [];
    for (const l of logs.value) {
      const t = TOPICS[String(l.topics?.[0] || "").toLowerCase()];
      if (!t) { run.unclassified_logs++; continue; }
      if (l.address && d.address && String(l.address).toLowerCase() !== String(d.address).toLowerCase()) { run.unclassified_logs++; continue; }
      const key = `${d.chain_id}:${l.blockHash}:${l.logIndex}`;
      if (fresh.some((f) => f.key === key)) { run.duplicates++; continue; }
      if (await store.hasEvent(key)) {
        // A block that a reorganisation removed can come back. Its event is on the chain again.
        if (await store.restoreEvent(key)) run.restored++; else run.duplicates++;
        continue;
      }
      const blk = times.get(l.blockNumber);
      const observedAt = new Date(blk.timestamp * 1000).toISOString();
      fresh.push({
        key, deployment_id: d.id, protocol: d.protocol, family: t.family, state: "observed",
        envelope: {
          evidence_type: "chain_state", sub_kind: "event_log", source_id: o.source_id, licence_id: o.licence_id,
          observed_at: observedAt, ingested_at: new Date(o.now).toISOString(), unit: "event",
          locator: `eth_getLogs chain:${d.chain_id} ${String(d.address).toLowerCase()} block:${l.blockNumber}`,
          raw_ref: null, status: "observed", subject_id: d.id,
          chain_id: d.chain_id, block_number: l.blockNumber, block_hash: l.blockHash, finality: o.finality,
          value: { class: EVENT_CLASS, family: t.family, event: t.event, protocol: d.protocol, address: l.address ?? d.address, tx_hash: l.transactionHash ?? null, log_index: l.logIndex, topics: l.topics, data: l.data ?? null },
        },
      });
      run.delays_ms.push(Math.max(0, o.now - blk.timestamp * 1000));
    }
    for (const rec of fresh) if (await store.putEvent(rec)) run.new_events++;
    const all = [...cursor.recent, ...[...times.values()].map((b) => ({ number: b.number, hash: b.hash }))]
      .filter((r, i, a) => a.findIndex((x) => x.number === r.number) === i).sort((a, b) => a.number - b.number);
    cursor = { block: to, hash: end.value.hash, recent: all.slice(-o.reorgWindow), truncated: !!cursor.truncated || all.length > o.reorgWindow };
    await store.setCursor(d.id, cursor);
    ranges++;
  }
  const lag = head.value.number - cursor.block;
  return { ...base, state: cursor.block >= target ? "monitored" : "lagging", cursor_block: cursor.block, head_block: head.value.number, lag_blocks: lag };
}

/**
 * Events for the alert evaluator's state.protocol_events (worker/lib/alerts.js),
 * each once per consumer: a run that finds nothing new hands over nothing,
 * so an armed rule does not fire twice on one event.
 */
export async function protocolEventsForAlerts(store, consumer = "alert-scan") {
  return (await store.takeNew(consumer)).map((e) => ({
    protocol: e.protocol, kind: e.family, class: EVENT_CLASS, severity: FAMILIES[e.family].severity,
    evidence_ref: e.key, chain_id: e.envelope.chain_id, block_number: e.envelope.block_number,
    tx_hash: e.envelope.value.tx_hash, observed_at: e.envelope.observed_at,
  }));
}

/**
 * Coverage for rule creation (#227): a protocol is monitored only if one of its deployments is.
 * A stored state is what the last run saw. `checked_at` says when; with `now` and `max_age_ms`,
 * a monitored or lagging state older than that reads source_unavailable (`coverage_stale`).
 */
export async function protocolCoverage(store, protocol, deployments, { now = Date.now(), max_age_ms = null } = {}) {
  if (max_age_ms !== null && !(Number.isFinite(max_age_ms) && max_age_ms > 0)) throw new TypeError("max_age_ms must be a positive number, or null when no limit is set");
  const rows = [];
  for (const d of deployments.filter((x) => x.protocol === protocol)) rows.push((await store.getCoverage(d.id)) || { deployment_id: d.id, state: d.monitored === false ? "not_monitored" : "unknown", reason: d.monitored === false ? (d.reason || "not_in_collector_catalog") : "never_collected" });
  if (!rows.length) return { protocol, state: "not_monitored", reason: "no_deployment_in_catalog", deployments: [] };
  if (max_age_ms !== null) {
    for (const r of rows) if ((r.state === "monitored" || r.state === "lagging") && !(now - Date.parse(r.checked_at) <= max_age_ms)) Object.assign(r, { state: "source_unavailable", reason: "coverage_stale" });
  }
  const monitored = rows.filter((r) => r.state === "monitored" || r.state === "lagging");
  if (monitored.length) return { protocol, state: monitored.every((r) => r.state === "monitored") ? "monitored" : "lagging", checked_at: monitored.map((r) => r.checked_at).sort()[0], deployments: rows };
  const unavailable = rows.find((r) => r.state === "source_unavailable");
  return { protocol, state: unavailable ? "source_unavailable" : "not_monitored", reason: (unavailable || rows[0]).reason, deployments: rows };
}
