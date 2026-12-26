// The scheduled probe of a chain's nodes (#209), and whether routing listens
// to it. NodeControllerDO runs it on its alarm and keeps the measurement window
// in its own storage, so p95 and the error rate cover the whole window.
//
// Read-only towards the nodes. In D1 it writes the day's health row (#1667) and,
// when a node is on another network or another fork, the automatic guard's
// quarantine (#214), which also gives the operator a notice.
import { createHealthRecorder, probeEndpoint, instrument, adminHealthView, healthGate, DEFAULTS } from "./health.js";
import { createD1HealthStore, recordHealthSnapshot } from "./health-store-d1.js";
import { guard } from "./enrollment.js";
import { topologyOf, relayAdapter, NodeHostError } from "./node-host.js";

/**
 * NODE_HEALTH_ROUTING, an owner decision (#209):
 *   unset             health is measured, and routing ignores it
 *   "allow_unknown"   unhealthy nodes are not used; an unmeasured one still is
 *   "refuse_unknown"  only a node measured as healthy or degraded is used
 * Any other value refuses, so that a typing error does not switch it off.
 */
export function healthRouting(env) {
  const v = env.NODE_HEALTH_ROUTING;
  if (v === undefined || v === "") return { enabled: false };
  if (v === "allow_unknown") return { enabled: true, unknown: "allow" };
  if (v === "refuse_unknown") return { enabled: true, unknown: "refuse" };
  throw new NodeHostError("health_routing_invalid");
}

/** isHealthy for the controller, over the last probe's rows. Rows that are too old count as unknown. */
export function routingHealth(env, latest, { clock = () => Date.now() } = {}) {
  const mode = healthRouting(env);
  if (!mode.enabled) return null;
  return (id) => {
    const { rows, at } = latest() ?? { rows: [], at: -Infinity };
    return healthGate(clock() - at <= DEFAULTS.probeIntervalMs ? rows : [], mode).isHealthy(id);
  };
}

/**
 * probeNodes(env, chainId, { saved, clock, timeoutMs })
 *   → { rows, at, saved, stored, guarded: [{ endpoint_id, signal }], checkpoint_unconfirmed }
 *
 * One round over the endpoints in the topology that are registered and not
 * retired. `saved` is the previous round's `saved`. `rows` are admin-view rows,
 * `stored` is recordHealthSnapshot's answer. Throws NodeHostError when the
 * topology or the chain's identity is missing: then nothing can be judged.
 */
export async function probeNodes(env, chainId, { saved = null, clock = () => Date.now(), timeoutMs } = {}) {
  const db = env.HEALTH_DB, { instances } = topologyOf(env, chainId);
  const marks = instances.map(() => "?").join(", ");
  const [c, p, e] = await db.batch([
    db.prepare("SELECT expected_network_id, expected_genesis_hash FROM chains WHERE id = ?").bind(chainId),
    db.prepare("SELECT number, hash FROM chain_checkpoints WHERE chain_id = ?").bind(chainId),
    db.prepare(`SELECT id, provider_id, chain_id, enrollment_state, max_head_lag_blocks FROM provider_endpoints WHERE chain_id = ? AND enrollment_state <> 'retired' AND id IN (${marks})`)
      .bind(chainId, ...instances.map((i) => i.id)),
  ]);
  const chain = c.results[0], checkpoint = p.results[0] ?? null, endpoints = e.results;
  if (!chain?.expected_genesis_hash) throw new NodeHostError("network_not_recorded");

  // An endpoint that left the topology or was retired leaves the window too, so
  // its last head is not what the others are measured against.
  const kept = Object.fromEntries(Object.entries(saved?.endpoints ?? {}).filter(([id]) => endpoints.some((x) => x.id === id)));
  const recorder = createHealthRecorder({ clock, saved: { endpoints: kept, incidents: saved?.incidents } });
  const expected = { networkId: chain.expected_network_id, genesisHash: chain.expected_genesis_hash };
  const signals = new Map();
  let confirmed = 0;
  await Promise.all(endpoints.map(async (x) => {
    recorder.setQuarantined(x.id, x.enrollment_state === "quarantined");
    const node = instances.find((i) => i.id === x.id).node;
    const adapter = instrument(relayAdapter(env, node, { id: x.id, instance: x.id, clock, timeoutMs }), recorder, { chainId, clock });
    const r = await probeEndpoint(recorder, adapter, { chainId, expected, at: clock() });
    if (r.reason === "wrong_network") signals.set(x.id, "wrong_network");
    if (!r.ok || !checkpoint) return;
    // The finalized checkpoint is the reference: every node must have that very block.
    const b = await adapter.getBlock({ block: checkpoint.number });
    if (!b.ok || b.value.number !== checkpoint.number) return;
    if (recorder.compareFinalized(x.id, chainId, { block: checkpoint.number, hash: b.value.hash }, { endpointId: "checkpoint", hash: checkpoint.hash })) signals.set(x.id, "finalized_divergence");
    else confirmed++;
  }));
  // If no node has the checkpoint's block, the checkpoint may be what is wrong.
  // The nodes then read as unhealthy, but none is quarantined: only a person can undo that.
  const unconfirmed = !confirmed && [...signals.values()].includes("finalized_divergence");
  if (unconfirmed) for (const [id, s] of signals) if (s === "finalized_divergence") signals.delete(id);

  const at = clock();
  // Only the threshold the registry holds is applied; the others wait for a baseline.
  const thresholdsFor = (x) => ({ max_head_lag_blocks: x.max_head_lag_blocks });
  const stored = await recordHealthSnapshot({ recorder, endpoints, thresholdsFor, store: createD1HealthStore(db), now: at });
  const guarded = [];
  for (const [endpoint_id, signal] of signals) {
    try { if (!(await guard(env, endpoint_id, signal, {}, { now: at })).unchanged) guarded.push({ endpoint_id, signal }); }
    catch (err) { console.error("node probe guard", endpoint_id, err?.code ?? err?.message); }   // tried again next round
  }
  return { rows: adminHealthView(recorder, endpoints, thresholdsFor, at), at, saved: recorder.dump(at), stored, guarded, checkpoint_unconfirmed: unconfirmed };
}
