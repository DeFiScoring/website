// The replica controller, the dispatch gate and the operator notices, as a
// Worker uses them (#259, #257, #214). worker/do/node-controller-do.js holds
// one host per chain; dispatchNodeRead() is what a Worker calls for a read.
//
// Nothing here is configured in production, and every missing part refuses:
//
//   from D1             the chain's expected network, its finalized checkpoint,
//                       endpoint states and hosting, credential states
//   NODE_TOPOLOGY       which connector runs on which machine and site; the
//                       registry does not record that, so it is reviewed
//                       configuration: { "<chain>": { nodes: [{ id, site }],
//                       instances: [{ id, node, version }], ... } } where an
//                       instance id is an endpoint id
//   NODE_RELAY          service binding that reaches the connectors
//   CP_DESIRED          the reviewed control-plane manifest (#257)
//   NODE_CONTROLLER     the Durable Object namespace
//   NOTICE_SENDER       service binding that delivers operator notices
import { createHaController, INDEPENDENCE } from "./ha-controller.js";
import { createD1HaStore } from "./ha-store-d1.js";
import { credentialState, withCredential } from "./credentials.js";
import { observeEffective, dispatchGate } from "./control-plane.js";
import { relayEndpointNotices, OutcomeUnknown } from "./endpoint-notices.js";
import { defineAdapter, ChainError, ERROR_CODES } from "./interface.js";
import { DEFAULT_LIMITS } from "./connector/protocol.js";

export class NodeHostError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

const isStr = (s) => typeof s === "string" && s.length > 0;
const isPos = (n) => Number.isSafeInteger(n) && n > 0;
const TAKES_TRAFFIC = new Set(["canary", "serving"]);
const VIA = { on_prem: "connector", private_vm: "connector", external_rpc: "https_relay" };
// The controller keeps these in memory for one process; a host may run for weeks.
const EVENTS_KEPT = 500;

const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };

/** One chain's topology from NODE_TOPOLOGY. Throws topology_missing or topology_invalid. */
export function topologyOf(env, chainId) {
  const all = isStr(env.NODE_TOPOLOGY) ? parse(env.NODE_TOPOLOGY) : null;
  const t = all && typeof all === "object" && Object.hasOwn(all, chainId) ? all[chainId] : null;
  if (!t) throw new NodeHostError("topology_missing");
  const nodes = Array.isArray(t.nodes) ? t.nodes : [], instances = Array.isArray(t.instances) ? t.instances : [];
  const distinct = (l) => new Set(l.map((x) => x?.id)).size === l.length;
  const known = new Set(nodes.map((n) => n?.id));
  const ok = nodes.length && instances.length && distinct(nodes) && distinct(instances)
    && nodes.every((n) => isStr(n?.id) && isStr(n.site))
    && instances.every((i) => isStr(i?.id) && known.has(i.node) && isPos(i.version))
    && (t.lease_seconds === undefined || isPos(t.lease_seconds))
    && (t.drain_requires === undefined || INDEPENDENCE.includes(t.drain_requires));
  if (!ok) throw new NodeHostError("topology_invalid");
  return { nodes, instances, leaseSeconds: t.lease_seconds ?? 150, drainRequires: t.drain_requires ?? "site" };
}

/** One request to a node through the relay. Bounded in time and size; never throws. */
async function ask(env, body, { credential = null, timeoutMs = DEFAULT_LIMITS.requestTimeoutMs } = {}) {
  const fail = (code, detail) => ({ ok: false, error: { code, detail } });
  if (typeof env.NODE_RELAY?.fetch !== "function") return fail("unavailable", "relay_not_bound");
  let timer;
  const late = new Promise((r) => { timer = setTimeout(() => r(fail("timeout")), timeoutMs); });
  const asked = (async () => {
    const r = await env.NODE_RELAY.fetch("https://node-relay.invalid/", {
      method: "POST", headers: credential ? { authorization: credential } : {}, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return fail("unavailable", "relay_status_" + r.status);
    const text = await r.text();
    const m = text.length <= DEFAULT_LIMITS.maxMessageBytes ? parse(text) : null;
    if (m?.ok === false) return fail(ERROR_CODES.includes(m.error?.code) ? m.error.code : "unavailable");
    return m?.ok === true ? m : fail("malformed");
  })().catch(() => fail("unavailable"));
  try { return await Promise.race([asked, late]); } finally { clearTimeout(timer); }
}

/** A #205 adapter that reads one node through the relay, as `id`; `instance` picks the connector. */
export function relayAdapter(env, node, { id = node, instance, clock, ...opts } = {}) {
  const op = (name, pinned) => async (request) => {
    const r = await ask(env, { node, ...(instance ? { instance } : {}), op: name, ...request }, opts);
    if (!r.ok) throw new ChainError(r.error.code, r.error.detail);
    return { value: r.value, ...(pinned ? { block: r.value } : {}) };
  };
  return defineAdapter({ id, clock, operations: { identifyNetwork: op("identify", false), getHead: op("head", true), getBlock: op("block", true) } });
}

/**
 * openNodeHost(env, chainId, { persist, isHealthy, clock, timeoutMs }) → host
 *
 *   persist(result, { sql, binds }) → a D1 statement that stores one accepted
 *     read and carries the fence condition. Its table needs a unique key per
 *     (key, checkpoint). Without persist the host answers no reads: a result
 *     that is not stored under the fence proves nothing.
 *
 * host.run(op, args) is the only way in. Anything but a read is an operator or
 * session-layer action: the caller authorizes it (#214) before it calls.
 * Throws NodeHostError, or HaStoreError("version_conflict") when another host
 * has the chain; the caller must then drop this host and open a new one.
 */
export async function openNodeHost(env, chainId, { persist = null, isHealthy = null, clock = () => Math.floor(Date.now() / 1000), timeoutMs } = {}) {
  const db = env.HEALTH_DB, topology = topologyOf(env, chainId);
  const ids = topology.instances.map((i) => i.id), marks = ids.map(() => "?").join(", ");
  let chain = null, checkpoint = null, endpoints = new Map(), creds = new Map();

  async function refresh() {
    const [c, p, e, k] = await db.batch([
      db.prepare("SELECT expected_network_id, expected_genesis_hash, status FROM chains WHERE id = ?").bind(chainId),
      db.prepare("SELECT number, hash FROM chain_checkpoints WHERE chain_id = ?").bind(chainId),
      db.prepare(`SELECT id, enrollment_state, traffic_bps FROM provider_endpoints WHERE chain_id = ? AND id IN (${marks})`).bind(chainId, ...ids),
      db.prepare(`SELECT ref, endpoint_id, state, expires_at FROM chain_credentials WHERE endpoint_id IN (${marks})`).bind(...ids),
    ]);
    const row = c.results[0];
    if (!row?.expected_genesis_hash) throw new NodeHostError("network_not_recorded");
    if (chain && (chain.expected_network_id !== row.expected_network_id || chain.expected_genesis_hash !== row.expected_genesis_hash)) throw new NodeHostError("network_changed");
    if (!p.results[0]) throw new NodeHostError("no_checkpoint");
    chain = row;
    checkpoint = { number: p.results[0].number, hash: p.results[0].hash };
    endpoints = new Map(e.results.map((x) => [x.id, x]));
    creds = new Map(k.results.map((x) => [x.ref, x]));
  }
  await refresh();
  const missing = ids.filter((id) => !endpoints.has(id));
  if (missing.length) throw new NodeHostError("endpoint_not_registered", { missing });

  // Usable only while the credential lives, the endpoint may take traffic and the chain is active.
  const usable = (ref) => {
    const c = creds.get(ref), e = c && endpoints.get(c.endpoint_id);
    return !!e && chain.status === "active" && TAKES_TRAFFIC.has(e.enrollment_state) && e.traffic_bps > 0
      && ["active", "retiring"].includes(credentialState(c, clock() * 1000));
  };
  const refOf = (id) => [...creds.values()].find((c) => c.endpoint_id === id && c.state === "active")?.ref ?? "cred:none";

  const durable = createD1HaStore(db, chainId), store = await durable.load();
  const co = createHaController({
    nodes: topology.nodes.map((n) => ({ id: n.id, site: n.site, adapter: relayAdapter(env, n.id, { timeoutMs }) })),
    instances: topology.instances.map((i) => ({ id: i.id, node: i.node, version: i.version, cred: refOf(i.id) })),
    expected: { networkId: chain.expected_network_id, genesisHash: chain.expected_genesis_hash },
    checkpoint: () => checkpoint,
    credentialState: (ref) => (usable(ref) ? "active" : "revoked"),
    readValue: async (adapter, key, block, { instance }) => {
      let r;
      try { r = await withCredential(env, instance, (credential) => ask(env, { node: adapter.id, op: "call", key, block, instance }, { credential, timeoutMs })); }
      catch (e) { r = { ok: false, error: { code: e.detail?.reason || e.code || "unavailable" } }; }
      await refresh();   // before the controller checks the reply
      if (!r.ok) return r;
      return isStr(r.value) && Number.isSafeInteger(r.block?.number) && isStr(r.block.hash) ? r : { ok: false, error: { code: "malformed" } };
    },
    clock, leaseSeconds: topology.leaseSeconds, drainRequires: topology.drainRequires, store, isHealthy,
  });

  let saved = null;   // the epoch this host last committed
  const commit = async () => { const epoch = co.route.epoch; await durable.commit(store); saved = epoch; };
  function trim() {
    if (co.events.length > EVENTS_KEPT) co.events.splice(0, co.events.length - EVENTS_KEPT);
    for (const m of [co.observations, co.acceptCount]) for (const k of m.keys()) if (!k.endsWith("@" + checkpoint.number)) m.delete(k);
  }

  async function read(key) {
    if (!isStr(key)) return { ok: false, reason: "key_required" };
    if (!persist) return { ok: false, reason: "no_result_store" };
    const r = await co.read(key);
    if (!r.ok) return r;
    try {
      // An epoch that is not saved yet could be handed out again after a crash.
      if (saved === null || r.epoch > saved) await commit();
      const [w] = await durable.fencedBatch((fence) => [persist(r, fence)]);
      return { ...r, stored: w.meta.changes === 1 };
    } catch (e) {
      // Not stored, so not accepted either: the same read may be tried again.
      co.observations.delete(`${r.key}@${r.checkpoint}`);
      throw e;
    }
  }

  const connect = ({ id, version }) => {
    // A new session starts with the credential that is active now.
    const i = co.instances.get(id);
    if (i) i.cred = refOf(id);
    return co.connect(id, { version });
  };
  const known = (fn) => (a) => (co.instances.has(a.id) ? fn(a) : { ok: false, reason: "unknown_instance" });
  const actions = {
    connect: known(connect), heartbeat: known((a) => co.heartbeat(a.id)), disconnect: known((a) => co.disconnect(a.id)), tick: () => co.tick(),
    drain: known(({ id, reason, force }) => co.startDrain(id, { reason, force: force === true })), cancel: known((a) => co.cancelDrain(a.id)),
    complete: known((a) => co.completeDrain(a.id)), failback: known((a) => co.failback(a.id)), state: () => null,
  };
  return {
    controller: co, durable, store,
    async run(op, args = {}) {
      if (op !== "read" && !Object.hasOwn(actions, op)) throw new NodeHostError("unknown_operation");
      await refresh();
      try {
        if (op === "read") return await read(args.key);
        const r = (await actions[op](args)) ?? { ok: true };
        if (op !== "state" && op !== "heartbeat") await commit();
        return { ...r, route: { ...co.route }, version: durable.version, events: co.events.map((e) => e.type) };
      } finally { trim(); }
    },
  };
}

/** Send the operator notices that are due. Without a sender they stay in D1, where unresolvedNotices lists them. */
export async function runNotices(env, opts = {}) {
  if (typeof env.NOTICE_SENDER?.fetch !== "function") return { state: "no_sender" };
  const sender = {
    async send(m) {
      // 2xx took it and 4xx refused it. Anything else may have taken it: nobody knows.
      let r;
      try { r = await env.NOTICE_SENDER.fetch("https://notice-sender.invalid/", { method: "POST", body: JSON.stringify(m) }); }
      catch { throw new OutcomeUnknown(); }
      if (r.ok) return;
      if (r.status >= 400 && r.status < 500) throw new Error("refused " + r.status);
      throw new OutcomeUnknown();
    },
  };
  return { state: "ran", ...(await relayEndpointNotices(env.HEALTH_DB, { sender, ...opts })) };
}

/** What this Worker is, beside the reviewed manifest: bindings, credentials and the endpoints in the topology. */
export async function observeNodes(env, desired, { now = Date.now() } = {}) {
  const all = isStr(env.NODE_TOPOLOGY) ? parse(env.NODE_TOPOLOGY) : null;
  const ids = Object.keys(all ?? {}).flatMap((c) => topologyOf(env, c).instances.map((i) => i.id));
  if (!ids.length) throw new NodeHostError("topology_missing");
  const marks = ids.map(() => "?").join(", "), db = env.HEALTH_DB;
  const [e, k] = await db.batch([
    db.prepare(`SELECT e.id, e.hosting, p.kind FROM provider_endpoints e JOIN providers p ON p.id = e.provider_id WHERE e.id IN (${marks}) AND e.enrollment_state IN ('canary', 'serving')`).bind(...ids),
    db.prepare(`SELECT ref, state, expires_at FROM chain_credentials WHERE endpoint_id IN (${marks})`).bind(...ids),
  ]);
  const environment = parse(env.CP_DEPLOYMENT ?? "")?.environment ?? "unknown";
  return observeEffective(env, {
    desired, migrationsBinding: "HEALTH_DB",
    credentialStates: Object.fromEntries(k.results.map((c) => [c.ref, credentialState(c, now)])),
    targets: e.results.map((x) => ({ endpoint: `ep:${environment}/${x.id}`, via: x.kind === "simulator" ? "simulator" : VIA[x.hosting] ?? "not_recorded" })),
  });
}

/**
 * dispatchNodeRead(env, { chain, key }) → { ok: true, value, stored, … } or { ok: false, reason }
 * The gate first, then the chain's host. Never throws, and never falls back:
 * the caller decides what to do without an answer.
 */
export async function dispatchNodeRead(env, { chain, key, holder = chain }, { afterGate = null } = {}) {
  const no = (reason, more) => ({ ok: false, reason, ...more });
  if (typeof env.NODE_CONTROLLER?.idFromName !== "function") return no("controller_not_bound");
  const desired = isStr(env.CP_DESIRED) ? parse(env.CP_DESIRED) : null;
  if (!desired) return no("no_reviewed_manifest");
  let gate;
  try { gate = dispatchGate(await observeNodes(env, desired), desired); }
  catch (e) { return no("gate_closed", { gate: { allowed: false, reasons: [e instanceof NodeHostError ? e.code : "not_observed"] } }); }
  if (!gate.allowed) return no("gate_closed", { gate });
  if (afterGate) await afterGate();
  try {
    const stub = env.NODE_CONTROLLER.get(env.NODE_CONTROLLER.idFromName(holder));
    const r = await stub.fetch("https://node-controller.invalid/", { method: "POST", body: JSON.stringify({ op: "read", chain, key }) });
    return await r.json();
  } catch { return no("controller_unavailable"); }
}
