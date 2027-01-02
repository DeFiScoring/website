// Live HA controller for external node connectors (#259, runtime slice).
//
// Per-chain routing among connector instances attached to external nodes:
// fencing epochs, leases, persisted and cancellable drain, verified failback,
// sticky per-credential revocation and restore with routing disabled.
// Session 13's executable specification (test/sim/ha-oracle.mjs, PR #374)
// states the rules; this module is the implementation the Worker would run,
// and test/ha-controller.mjs drives it through the same scenario timelines
// and invariants.
//
// Differences from the oracle, by design:
//   - node access is only through #205 adapters (identifyNetwork, getHead,
//     getBlock, callAt), and identity is compared with the registry's
//     expected network and genesis, not merely "answered";
//   - the checkpoint comes from the #208 checkpointer (`checkpoint()` →
//     { number, hash }), and failback evidence is compared with that
//     canonical hash as well as with the serving node;
//   - revocation is read from the credential store (#210) on every connect,
//     reply and failback, so a revocation made elsewhere is enforced here;
//   - state that must survive a restart (route, epoch, preferred, drains,
//     sessions) lives in `store`, a small key/value interface (memory here,
//     a Durable Object or D1 row later, via a #200 slot).
//
// The controller never talks to a node host directly and holds no secrets.

const ROUTE_EVENTS = Object.freeze(["promoted", "failback", "no_eligible_instance"]);
export { ROUTE_EVENTS };

/** In-memory store; the Worker would back this with Durable Object storage. */
export function createMemoryStore(seed = {}) {
  const m = new Map(Object.entries(JSON.parse(JSON.stringify(seed))));
  return {
    get: (k) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : undefined),
    put: (k, v) => { m.set(k, JSON.parse(JSON.stringify(v))); },
    dump: () => Object.fromEntries([...m].map(([k, v]) => [k, JSON.parse(JSON.stringify(v))])),
  };
}

/**
 * createHaController(options)
 *   nodes            [{ id, site, adapter }]  adapter: #205 adapter for that node (via its connector)
 *   instances        [{ id, node, cred, version }]
 *   expected         { networkId, genesisHash } from the registry
 *   checkpoint       () => { number, hash }   verified finalized checkpoint (#208)
 *   credentialState  (credRef) => "active" | "revoked" | ...   (#210)
 *   readValue        async (adapter, key, block, { instance, session, epoch }) => envelope
 *                    the scored read (e.g. callAt balanceOf), through that instance's session
 *   clock            () => seconds
 *   minVersion, leaseSeconds, maxStandbyLag
 *   drainRequires    "process" | "machine" | "site" (default): how independent a
 *                    spare must be for a drain to keep coverage (#423 topology data)
 *   store            createMemoryStore()
 *   isHealthy        optional (instanceId) => boolean (#209). Without it health plays no part. With it an
 *                    unhealthy instance keeps its session but is not promoted, and tick moves the route off it.
 */
export const INDEPENDENCE = Object.freeze(["process", "machine", "site"]);

export function createHaController({
  nodes, instances, expected, checkpoint, credentialState, readValue, clock,
  minVersion = 2, leaseSeconds = 30, maxStandbyLag = 2, store = createMemoryStore(), drainRequires = "site", isHealthy = null,
}) {
  if (!INDEPENDENCE.includes(drainRequires)) throw new Error("drainRequires must be one of " + INDEPENDENCE.join("/"));
  const N = new Map(nodes.map((n) => [n.id, n]));
  const I = new Map(instances.map((i) => [i.id, { ...i, state: "offline", session: null, leaseUntil: 0, inFlight: new Set() }]));
  const events = [];
  const observations = new Map();
  const acceptCount = new Map();
  const requests = new Map();
  const revokedSeen = new Set();       // credential refs observed as revoked (exposed for checks)
  const log = (type, d = {}) => events.push({ t: clock(), type, ...d });

  // ---- persisted state -------------------------------------------------------------
  const route = store.get("route") || { serving: null, epoch: 0, preferred: instances[0]?.id ?? null, routing: "enabled" };
  // The stored route identifies the last serving instance. Connector sessions
  // are process-local, so a restarted controller must await a verified connect.
  if (route.serving !== null) {
    route.serving = null;
    route.epoch++;
  }
  const drains = store.get("drains") || {};
  let seq = store.get("session_seq") || 0, reqSeq = 0;
  const persist = () => { store.put("route", route); store.put("drains", drains); store.put("session_seq", seq); };
  persist();

  const isRevoked = (cred) => {
    const r = credentialState(cred) !== "active";
    if (r) revokedSeen.add(cred);
    return r;
  };
  const siteOf = (id) => N.get(I.get(id).node).site;
  // Independence of instance a from instance b: another site, another machine
  // (node) on the same site, or another process on the same machine.
  const independence = (a, b) => (siteOf(a) !== siteOf(b) ? "site" : I.get(a).node !== I.get(b).node ? "machine" : "process");
  const atLeast = (level, need) => INDEPENDENCE.indexOf(level) >= INDEPENDENCE.indexOf(need);
  const draining = (id) => drains[id] && drains[id].state === "draining";
  // Drained (or its drain cancelled) and not verified since: it may not serve.
  // Owner decision of 2026-12-26, docs/decisions/replica-failback-259.md.
  const held = (id) => { const d = drains[id]; return !!d && d.state !== "draining" && (d.state !== "returned" || !!d.refused); };

  async function identityOk(nodeId) {
    const r = await N.get(nodeId).adapter.identifyNetwork({});
    if (!r.ok) return { ok: false, reason: r.error.code };
    if (r.value.networkId !== expected.networkId || String(r.value.genesisHash).toLowerCase() !== String(expected.genesisHash).toLowerCase()) return { ok: false, reason: "wrong_network" };
    return { ok: true };
  }
  async function finalizedOf(nodeId) {
    const r = await N.get(nodeId).adapter.getHead({ tag: "finalized" });
    return r.ok ? r.value : null;
  }
  async function hashAt(nodeId, n) {
    const r = await N.get(nodeId).adapter.getBlock({ block: n });
    return r.ok ? r.value.hash : null;
  }
  // A lease that has run out is over, whether or not tick() has seen it yet.
  const leased = (i) => i.leaseUntil >= clock();
  // Connected, permitted and healthy. A held instance can be this without being eligible.
  function able(id) {
    const i = I.get(id);
    return !!i && i.state === "online" && leased(i) && !isRevoked(i.cred) && !draining(id) && (!isHealthy || isHealthy(id));
  }
  const eligible = (id) => able(id) && !held(id);

  /** Failback evidence of one node, read now: { checkpoint, hash }, or { reason }. */
  async function evidenceOf(nodeId) {
    const idr = await identityOk(nodeId);
    if (!idr.ok) return { reason: "identity_" + idr.reason };
    const cp = checkpoint();
    const f = await finalizedOf(nodeId);
    if (!f || f.number < cp.number) return { reason: "not_caught_up" };
    const hash = await hashAt(nodeId, cp.number), now = checkpoint();
    if (!hash || hash !== cp.hash || (now.number === cp.number && now.hash !== hash)) return { reason: "parity_mismatch" };
    return { checkpoint: cp.number, hash };
  }
  const returned = (id, ev) => { const { reason, requested, forced } = drains[id]; drains[id] = { state: "returned", reason, requested, forced, checkpoint: ev.checkpoint, hash: ev.hash }; };
  /**
   * Check a drained instance as a failback would. Only then may it serve or
   * count as a spare. A refusal is recorded once per reason, and the check can
   * be repeated at any time.
   */
  async function verifyReturn(id) {
    const d = drains[id], session = I.get(id).session?.id, was = held(id);
    const ev = await evidenceOf(I.get(id).node);
    if (!able(id) || I.get(id).session?.id !== session) return false;   // gone, or another session, meanwhile
    if (drains[id] !== d) return !held(id);                              // another check, or a new drain, was faster
    if (ev.reason) {
      if (d.refused !== ev.reason) {
        drains[id] = { ...d, refused: ev.reason }; persist();
        log("return_refused", { instance: id, reason: ev.reason });
      }
      return false;
    }
    returned(id, ev); persist();
    if (was) log("returned", { instance: id, evidence: ev });
    return true;
  }
  async function standbyFresh(id) {
    // A drained instance needs its evidence again each time, so there is no age for it to have.
    if (drains[id]) return verifyReturn(id);
    const f = await finalizedOf(I.get(id).node);
    return !!f && f.number >= checkpoint().number - maxStandbyLag;
  }

  async function promote(reason, { exclude = new Set() } = {}) {
    const prev = route.serving;
    // Freshness reads take time. If another promotion settled the route in the
    // meantime and its instance still stands, this one has nothing left to do.
    const startEpoch = route.epoch;
    const settled = () => {
      if (route.epoch === startEpoch || !route.serving || exclude.has(route.serving) || !eligible(route.serving)) return false;
      log("promotion_superseded", { reason, serving: route.serving, epoch: route.epoch });
      return true;
    };
    const prevSite = prev ? siteOf(prev) : null;
    const prevNode = prev ? I.get(prev).node : null;
    const cands = [...I.keys()].filter((id) => !exclude.has(id) && able(id));   // a held one is checked first
    // preferred first, then the same node as before (warm), then id order
    const rank = (id) => [id === route.preferred ? 0 : 1, I.get(id).node === prevNode ? 0 : 1];
    cands.sort((a, b) => { const x = rank(a), y = rank(b); return x[0] - y[0] || x[1] - y[1] || (a < b ? -1 : 1); });
    for (const id of cands) {
      const fresh = await standbyFresh(id);
      if (settled()) return route.serving;
      if (!fresh) { if (!drains[id]) log("standby_stale", { instance: id }); continue; }
      // The read took time: the instance or the routing may have changed.
      if (route.routing !== "enabled") break;
      if (!eligible(id)) { log("standby_lost", { instance: id }); continue; }
      route.serving = id; route.epoch++;
      I.get(id).session.epoch = route.epoch;
      persist();
      log("promoted", { instance: id, from: prev, epoch: route.epoch, reason, same_failure_domain: prev != null && siteOf(id) === prevSite, independence: prev != null ? independence(id, prev) : null });
      return id;
    }
    if (settled()) return route.serving;
    route.serving = null; route.epoch++;
    persist();
    log("no_eligible_instance", { from: prev, reason, epoch: route.epoch });
    return null;
  }

  function offline(id, reason) {
    const i = I.get(id);
    if (i.state !== "online") return false;
    i.state = "offline";
    log("disconnected", { instance: id, session: i.session.id, ...(reason ? { reason } : {}) });
    return true;
  }

  /** Check, read and check again: the outcome of one dispatched request. */
  async function answer(req, i) {
    const okKey = `${req.key}@${req.checkpoint}`;
    const refusal = () => {
      // A draining instance may finish the reads it already holds in its own session.
      const drainingOwnSession = draining(req.instance) && i.session && i.session.id === req.session;
      if (req.epoch !== route.epoch && !drainingOwnSession) return { reason: "fenced_epoch", epoch: req.epoch, current: route.epoch };
      if (!i.session || i.session.id !== req.session || i.state !== "online") return { reason: "session_closed" };
      if (!leased(i)) return { reason: "lease_expired" };
      if (isRevoked(i.cred)) return { reason: "credential_revoked" };
      if (observations.has(okKey)) return { reason: "duplicate" };
      return null;
    };
    const rejected = (d) => { log("reply_rejected", { request: req.id, ...d }); return { ok: false, reason: d.reason }; };
    const before = refusal();
    if (before) return rejected(before);
    const r = await readValue(N.get(req.node).adapter, req.key, req.checkpoint, { instance: req.instance, session: req.session, epoch: req.epoch });
    if (!r.ok) return { ok: false, reason: r.error.code };
    // Everything above can change while the node answers, so it is checked again.
    const after = refusal();
    if (after) return rejected(after);
    // The reply must be pinned to the canonical block the read was sent for, not
    // merely to its number, and also when the checkpoint has moved on since.
    const cp = checkpoint();
    if (r.block.hash !== req.checkpoint_hash || (cp.number === req.checkpoint && r.block.hash !== cp.hash)) return rejected({ reason: "checkpoint_hash_mismatch" });
    const obs = { key: req.key, checkpoint: req.checkpoint, checkpoint_hash: r.block.hash, value: r.value, node: req.node, instance: req.instance, session: req.session, epoch: req.epoch };
    observations.set(okKey, obs); acceptCount.set(okKey, (acceptCount.get(okKey) || 0) + 1);
    return { ok: true, ...obs };
  }

  const api = {
    events, observations, acceptCount, route, instances: I,
    /** credential refs seen revoked (the store is the source of truth) */
    revoked: { has: (cred) => isRevoked(cred), seen: revokedSeen },
    store,

    async connect(id, { version } = {}) {
      const i = I.get(id);
      if (!i) return { ok: false, reason: "unknown_instance" };
      const v = version ?? i.version;
      if (isRevoked(i.cred)) { log("connect_refused", { instance: id, reason: "credential_revoked" }); return { ok: false, reason: "credential_revoked" }; }
      if (!(v >= minVersion)) { log("connect_refused", { instance: id, reason: "incompatible_version" }); return { ok: false, reason: "incompatible_version" }; }
      const idr = await identityOk(i.node);
      if (!idr.ok) { log("connect_refused", { instance: id, reason: idr.reason }); return { ok: false, reason: idr.reason }; }
      // The identity read took time: the credential may be gone by now.
      if (isRevoked(i.cred)) { log("connect_refused", { instance: id, reason: "credential_revoked" }); return { ok: false, reason: "credential_revoked" }; }
      i.version = v; i.state = "online"; i.session = { id: `${id}/s${++seq}`, epoch: null }; i.leaseUntil = clock() + leaseSeconds;
      persist();
      log("connected", { instance: id, session: i.session.id });
      // A new session on the serving instance needs a new epoch: the old one is fenced.
      if (route.routing === "enabled" && (!route.serving || route.serving === id)) await promote(route.serving ? "reconnected" : "first_eligible");
      return { ok: true, session: i.session.id };
    },
    heartbeat(id) { const i = I.get(id); if (i.state === "online" && leased(i)) i.leaseUntil = clock() + leaseSeconds; },
    /** Evaluate leases and credentials at the current clock (the caller's clock has already moved). */
    async tick() {
      for (const [id, i] of I) {
        if (i.state === "online" && i.leaseUntil < clock()) {
          i.state = "lost"; log("lease_expired", { instance: id, session: i.session.id });
          if (route.serving === id) await promote("lease_expired");
        }
        // Revoked elsewhere: without this its heartbeats would keep the route on
        // it while every reply is refused.
        if (i.state === "online" && isRevoked(i.cred)) {
          offline(id, "credential_revoked");
          if (route.serving === id) await promote("credential_revoked");
        }
      }
      // Drained instances that are back: check them, and use one if nothing serves.
      let back = false;
      for (const id of I.keys()) if (held(id) && able(id) && (await verifyReturn(id))) back = true;
      if (route.routing === "enabled") {
        if (route.serving && held(route.serving)) await promote("return_refused");
        else if (back && !route.serving) await promote("returned");
      }
      if (!isHealthy || route.routing !== "enabled") return;
      if (route.serving && !isHealthy(route.serving)) await promote("unhealthy");
      else if (!route.serving && [...I.keys()].some(eligible)) await promote("healthy_again");
    },
    async disconnect(id) {
      if (!offline(id)) return;
      if (route.serving === id) await promote("disconnect");
    },
    /** Every instance on the site lost its connection (reported by the session layer). */
    async siteLoss(site) {
      log("site_lost", { site });
      for (const id of I.keys()) if (siteOf(id) === site) offline(id);
      if (route.serving && I.get(route.serving).state !== "online") await promote("site_loss");
      const live = [...I.keys()].filter((id) => eligible(id));
      if (live.length <= 1) log("redundancy_exhausted", { remaining: live });
    },
    siteRestored(site) { log("site_restored", { site }); },
    /** A whole machine was lost: its node and every connector on it go at once. */
    async hostLoss(nodeId) {
      log("host_lost", { node: nodeId });
      for (const id of I.keys()) if (I.get(id).node === nodeId) offline(id);
      if (route.serving && I.get(route.serving).state !== "online") await promote("host_loss");
      const live = [...I.keys()].filter((id) => eligible(id));
      if (live.length <= 1) log("redundancy_exhausted", { remaining: live });
    },
    hostRestored(nodeId) { log("host_restored", { node: nodeId }); },

    dispatch(key) {
      const id = route.serving;
      if (!id) return { ok: false, reason: "no_eligible_instance" };
      const i = I.get(id);
      const cp = checkpoint();
      const req = { id: `r${++reqSeq}`, key, instance: id, node: i.node, session: i.session.id, epoch: i.session.epoch, checkpoint: cp.number, checkpoint_hash: cp.hash };
      requests.set(req.id, req); i.inFlight.add(req.id);
      return { ok: true, ...req };
    },
    async deliver(reqId) {
      const req = requests.get(reqId);
      if (!req) return { ok: false, reason: "unknown_request" };
      requests.delete(reqId);
      const i = I.get(req.instance);
      // In flight until the node has answered: a drain must not complete before.
      try { return await answer(req, i); } finally { i.inFlight.delete(reqId); }
    },
    async read(key) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const d = api.dispatch(key); if (!d.ok) return d;
        const r = await api.deliver(d.id);
        if (r.ok || r.reason === "duplicate") return r;
      }
      return { ok: false, reason: "exhausted" };
    },

    async startDrain(id, { reason = "maintenance", force = false } = {}) {
      if (!I.has(id)) return { ok: false, reason: "unknown_instance" };
      // Refused before anything changes: a drain without a reason cannot be
      // stored, and would then block every later commit of this controller.
      // SQLite ends a text at a NUL, so one in the reason can make it empty.
      if (typeof reason !== "string" || !reason.trim() || reason.includes("\0")) return { ok: false, reason: "drain_reason_required" };
      const sp = [...I.keys()].filter((x) => x !== id && eligible(x))
        .map((x) => { const level = independence(x, id); return { id: x, independence: level, independent: atLeast(level, drainRequires) }; });
      const fresh = [];
      for (const s of sp) if (s.independent && (await standbyFresh(s.id))) fresh.push(s.id);
      // The reads took time: a spare may have started draining, or gone, meanwhile.
      for (const x of [...fresh]) if (!eligible(x)) fresh.splice(fresh.indexOf(x), 1);
      const preview = { instance: id, requires: drainRequires, spares: sp, fresh_independent_spares: fresh, coverage_loss: fresh.length === 0 };
      if (preview.coverage_loss && !force) { log("drain_blocked", { instance: id, reason: "no_independent_spare" }); return { ok: false, reason: "no_independent_spare", preview }; }
      drains[id] = { state: "draining", reason, requested: clock(), forced: !!force };
      persist();
      log("drain_started", { instance: id, reason, coverage_loss: preview.coverage_loss, forced: !!force });
      if (route.serving === id) await promote("drain", { exclude: new Set([id]) });
      return { ok: true, preview };
    },
    cancelDrain(id) {
      if (!draining(id)) return { ok: false, reason: "not_draining" };
      drains[id] = { ...drains[id], state: "cancelled" }; persist();
      log("drain_cancelled", { instance: id });
      return { ok: true };
    },
    completeDrain(id) {
      if (!draining(id)) return { ok: false, reason: "not_draining" };
      // The handover to the next instance is not over yet.
      if (route.serving === id) return { ok: false, reason: "still_serving" };
      const n = I.get(id)?.inFlight.size;
      if (n) return { ok: false, reason: "in_flight", count: n };
      drains[id] = { ...drains[id], state: "complete" }; persist();
      log("drain_complete", { instance: id });
      return { ok: true };
    },
    async failback(id) {
      const i = I.get(id);
      if (!i) return { ok: false, reason: "unknown_instance" };
      if (route.routing !== "enabled") { log("failback_refused", { instance: id, reason: "routing_disabled" }); return { ok: false, reason: "routing_disabled" }; }
      if (!able(id)) return { ok: false, reason: isRevoked(i.cred) ? "credential_revoked" : "not_eligible" };
      const ev = await evidenceOf(i.node);
      const servingHash = !ev.reason && route.serving ? await hashAt(I.get(route.serving).node, ev.checkpoint) : null;
      const reason = ev.reason ?? (servingHash != null && servingHash !== ev.hash ? "parity_mismatch" : null);
      if (reason) { log("failback_refused", { instance: id, reason }); return { ok: false, reason }; }
      if (route.routing !== "enabled" || !able(id)) { log("failback_refused", { instance: id, reason: "changed_during_check" }); return { ok: false, reason: "changed_during_check" }; }
      if (drains[id]) returned(id, ev);
      const prev = route.serving; route.serving = id; route.epoch++; i.session.epoch = route.epoch;
      persist();
      log("failback", { instance: id, from: prev, epoch: route.epoch, evidence: ev });
      return { ok: true, evidence: ev };
    },
    /** Revocation recorded in the credential store; enforce it here now. */
    async revoke(ref) {
      log("revoked", { ref });
      for (const [id, i] of I) if (i.cred === ref) offline(id, "credential_revoked");
      if (route.serving && isRevoked(I.get(route.serving).cred)) await promote("credential_revoked");
    },
    /** Configuration snapshot: preferred instance and versions. Revocations are not configuration. */
    snapshot() { return { preferred: route.preferred, instances: [...I].map(([id, i]) => ({ id, version: i.version })) }; },
    /** Restore a configuration: routing starts disabled, revocations (in the credential store) are untouched. */
    async restore(snap) {
      // Checked before anything changes, so a refused restore leaves no half of it.
      const unknown = [snap.preferred, ...snap.instances.map((s) => s.id)].filter((x) => x != null && !I.has(x));
      if (unknown.length) throw new Error("restore names unknown instances: " + [...new Set(unknown)].join(", "));
      route.preferred = snap.preferred;
      for (const s of snap.instances) I.get(s.id).version = s.version;
      route.serving = null; route.epoch++; route.routing = "disabled";
      persist();
      log("restored", { routing: "disabled", revocations_kept: [...I.values()].map((i) => i.cred).filter((c) => isRevoked(c)) });
    },
    async enableRouting() { route.routing = "enabled"; persist(); return promote("restore_enabled"); },
  };
  return api;
}
