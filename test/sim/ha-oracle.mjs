// HA reference model for external node connectors (#259, simulator slice).
//
// An executable SPECIFICATION used to check the declarative scenario timelines
// in test/sim/scenarios/ha/*.json. It is not the coordinator: session 08 owns
// the live controller. Any controller exposing the same verbs (see DRIVER_VERBS
// in test/node-ha.mjs) can be driven through the same timelines.
//
// Model:
//   site          failure domain (premises or cloud region)
//   node          one chain client on one site (a fixture-chain endpoint view)
//   instance      a connector process attached to one node; two instances on the
//                 same node share the node's (and site's) failure domain
//   independence  of a spare relative to an instance: "process" (same machine),
//                 "machine" (another machine, same site) or "site" (another site).
//                 Two connectors on one machine survive a process crash but not a
//                 host loss; two machines on one site survive a host loss but not
//                 a site loss.
//   session       one authenticated connection of an instance; carries the
//                 route's fencing epoch at the time it was promoted
//   route         the per-chain serving assignment: { serving, epoch }
//
// Rules the oracle enforces:
//   * identity, protocol version and credential are checked on every connect;
//   * a lease that is not renewed expires; the instance is lost;
//   * promoting a new serving instance increments the epoch; any reply carrying
//     an older epoch is rejected (fenced), and the read is re-dispatched;
//   * an observation is accepted once per (key, checkpoint), recording node,
//     instance, session, epoch and checkpoint hash;
//   * drain is persisted and cancellable: new reads move to a spare, in-flight
//     reads on the draining instance are still accepted, and the drain cannot
//     complete until they finish. With no independent spare, drain is blocked
//     unless forced, and a forced drain records the coverage loss. The level a
//     spare must reach (`drainRequires`, default "site") is topology data;
//   * failback to a preferred instance needs fresh evidence: reverified identity,
//     a node caught up to the checkpoint and the same block hash there;
//   * an instance whose drain ended, completed or cancelled, stays off the route
//     until that same evidence has been read from its node since. A tick reads it,
//     and so does a promotion that considers the instance, every time;
//   * revocation is per credential reference and sticky across restore.
import { createEndpoint } from "./endpoints.mjs";
import { createSimulatorAdapter } from "./adapter.mjs";

export const INDEPENDENCE = Object.freeze(["process", "machine", "site"]);

export function createOracle({ chain, sites, nodes, instances, minVersion = 2, leaseSeconds = 30, maxStandbyLag = 2, drainRequires = "site" }) {
  if (!INDEPENDENCE.includes(drainRequires)) throw new Error("drainRequires must be one of " + INDEPENDENCE.join("/"));
  const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
  const N = new Map(nodes.map((n) => {
    const ep = createEndpoint(chain, { id: n.id, ...(n.endpoint || {}) });
    return [n.id, { ...n, ep, ad: createSimulatorAdapter(ep, { expected }) }];
  }));
  const I = new Map(instances.map((i) => [i.id, { ...i, state: "offline", session: null, leaseUntil: 0, inFlight: new Set(), drain: null }]));
  const revoked = new Set();
  const route = { serving: null, epoch: 0, preferred: instances[0]?.id ?? null };
  const requests = new Map();              // reqId -> { key, instance, session, epoch, checkpoint }
  const observations = new Map();          // `${key}@${checkpoint}` -> observation
  const acceptCount = new Map();
  const events = [];
  let seq = 0, reqSeq = 0;
  const now = () => chain.clock.now();
  const log = (type, d = {}) => events.push({ t: now(), type, ...d });
  const siteOf = (i) => N.get(I.get(i).node).site;
  const independence = (a, b) => (siteOf(a) !== siteOf(b) ? "site" : I.get(a).node !== I.get(b).node ? "machine" : "process");
  const atLeast = (level, need) => INDEPENDENCE.indexOf(level) >= INDEPENDENCE.indexOf(need);

  async function nodeHead(nodeId) {
    const r = await N.get(nodeId).ad.head();
    return r.ok ? r.value : null;
  }
  async function hashAt(nodeId, n) {
    const r = await N.get(nodeId).ad.block({ number: n });
    return r.ok ? r.value.hash : null;
  }
  const checkpoint = () => chain.finalizedNumber;

  function eligible(id, { forServing = false } = {}) {
    const i = I.get(id);
    if (!i || i.state !== "online" || revoked.has(i.cred)) return false;
    if (i.drain && i.drain.state !== "returned") return false;
    if (forServing && N.get(i.node).ep.state() === "disconnected") return false;
    return true;
  }
  // Drained and connected: it may be looked at, but not used.
  const waiting = (id) => {
    const i = I.get(id);
    return i.state === "online" && !revoked.has(i.cred) && !!i.drain && ["complete", "cancelled"].includes(i.drain.state);
  };
  async function parity(nodeId) {
    const idr = await N.get(nodeId).ad.identifyNetwork();
    if (!idr.ok) return "identity_" + idr.error;
    const h = await nodeHead(nodeId);
    if (!h || !h.finalized || h.finalized.number < checkpoint()) return "not_caught_up";
    return (await hashAt(nodeId, checkpoint())) === chain.blockByNumber(checkpoint()).hash ? null : "parity_mismatch";
  }
  async function comeBack(id) {
    const i = I.get(id), why = await parity(i.node);
    if (why && i.drain.refused !== why) log("return_refused", { instance: id, reason: why });
    if (!why && i.drain.state !== "returned") log("returned", { instance: id });
    // A replica that fails later than its first return is out again.
    i.drain = why ? { ...i.drain, state: i.drain.state === "returned" ? "complete" : i.drain.state, refused: why } : { ...i.drain, state: "returned", refused: null };
    return !why;
  }
  async function standbyFresh(id) {
    if (I.get(id).drain) return comeBack(id);
    const h = await nodeHead(I.get(id).node);
    return !!h && h.finalized && h.finalized.number >= checkpoint() - maxStandbyLag;
  }
  // Promote the best eligible instance: the preferred instance first, then a
  // sibling on the same machine (same node data, so no parity question), then
  // other machines. Whatever is chosen, the event records its independence.
  async function promote(reason, { exclude = new Set() } = {}) {
    const prev = route.serving;
    const prevSite = prev ? siteOf(prev) : null;
    const cands = [...I.keys()].filter((id) => !exclude.has(id) && (waiting(id) || eligible(id, { forServing: true })));
    const order = (id) => [id === route.preferred ? 0 : 1, I.get(id).node === (prev && I.get(prev).node) ? 0 : 1];
    cands.sort((a, b) => { const x = order(a), y = order(b); return x[0] - y[0] || x[1] - y[1] || (a < b ? -1 : 1); });
    for (const id of cands) {
      if (!(await standbyFresh(id))) { if (!I.get(id).drain) log("standby_stale", { instance: id }); continue; }
      route.serving = id; route.epoch++;
      I.get(id).session.epoch = route.epoch;
      log("promoted", { instance: id, from: prev, epoch: route.epoch, reason, same_failure_domain: prev != null && siteOf(id) === prevSite, independence: prev != null ? independence(id, prev) : null });
      return id;
    }
    route.serving = null; route.epoch++;
    log("no_eligible_instance", { from: prev, reason, epoch: route.epoch });
    return null;
  }
  function spares(excludeId) {
    const ex = I.get(excludeId);
    return [...I.keys()].filter((id) => id !== excludeId && eligible(id, { forServing: true }))
      .map((id) => { const level = independence(id, excludeId); return { id, independence: level, independent: atLeast(level, drainRequires) }; });
  }

  const api = {
    events, observations, acceptCount, route, instances: I, revoked,
    /** Fixture control only (stall or diverge a node's view); a live controller does not need it. */
    fixtureNodes: N,

    async connect(id, { version } = {}) {
      const i = I.get(id);
      const v = version ?? i.version;
      if (revoked.has(i.cred)) { log("connect_refused", { instance: id, reason: "credential_revoked" }); return { ok: false, reason: "credential_revoked" }; }
      if (v < minVersion) { log("connect_refused", { instance: id, reason: "incompatible_version" }); return { ok: false, reason: "incompatible_version" }; }
      const idr = await N.get(i.node).ad.identifyNetwork();
      if (!idr.ok) { log("connect_refused", { instance: id, reason: idr.error }); return { ok: false, reason: idr.error }; }
      i.version = v; i.state = "online"; i.session = { id: `${id}/s${++seq}`, epoch: null }; i.leaseUntil = now() + leaseSeconds;
      log("connected", { instance: id, session: i.session.id });
      if (!route.serving) await promote("first_eligible");
      return { ok: true, session: i.session.id };
    },
    heartbeat(id) { const i = I.get(id); if (i.state === "online") i.leaseUntil = now() + leaseSeconds; },
    async tick(seconds) {
      chain.clock.advance(seconds);
      for (const [id, i] of I) {
        if (i.state === "online" && i.leaseUntil < now()) {
          i.state = "lost"; log("lease_expired", { instance: id, session: i.session.id });
          if (route.serving === id) await promote("lease_expired");
        }
      }
      let back = 0;
      for (const id of I.keys()) if (waiting(id) && (await comeBack(id))) back++;
      if (route.serving && waiting(route.serving)) await promote("return_refused");
      else if (back && !route.serving) await promote("returned");
    },
    async disconnect(id) {
      const i = I.get(id); if (i.state !== "online") return;
      i.state = "offline"; log("disconnected", { instance: id, session: i.session.id });
      if (route.serving === id) await promote("disconnect");
    },
    async siteLoss(site) {
      for (const n of N.values()) if (n.site === site) n.ep.disconnect();
      log("site_lost", { site });
      for (const [id, i] of I) if (i.state === "online" && siteOf(id) === site) { i.state = "offline"; log("disconnected", { instance: id, session: i.session.id }); }
      if (route.serving && I.get(route.serving).state !== "online") await promote("site_loss");
      const live = [...I.keys()].filter((id) => eligible(id, { forServing: true }));
      if (live.length <= 1) log("redundancy_exhausted", { remaining: live });
    },
    /** Whole machine lost: its node and every connector on it go at once. */
    async hostLoss(nodeId) {
      N.get(nodeId).ep.disconnect();
      log("host_lost", { node: nodeId });
      for (const [id, i] of I) if (i.state === "online" && i.node === nodeId) { i.state = "offline"; log("disconnected", { instance: id, session: i.session.id }); }
      if (route.serving && I.get(route.serving).state !== "online") await promote("host_loss");
      const live = [...I.keys()].filter((id) => eligible(id, { forServing: true }));
      if (live.length <= 1) log("redundancy_exhausted", { remaining: live });
    },
    hostRestored(nodeId) { N.get(nodeId).ep.reconnect(); log("host_restored", { node: nodeId }); },
    siteRestored(site) { for (const n of N.values()) if (n.site === site) n.ep.reconnect(); log("site_restored", { site }); },

    /** Dispatch a read of `key` (a token holder) at the current checkpoint. */
    dispatch(key) {
      const id = route.serving;
      if (!id) return { ok: false, reason: "no_eligible_instance" };
      const i = I.get(id);
      const req = { id: `r${++reqSeq}`, key, instance: id, node: i.node, session: i.session.id, epoch: i.session.epoch, checkpoint: checkpoint() };
      requests.set(req.id, req); i.inFlight.add(req.id);
      return { ok: true, ...req };
    },
    /** A reply arrives for a request. Fenced or duplicate replies are rejected. */
    async deliver(reqId) {
      const req = requests.get(reqId);
      if (!req) return { ok: false, reason: "unknown_request" };
      const i = I.get(req.instance);
      i.inFlight.delete(reqId);
      const okKey = `${req.key}@${req.checkpoint}`;
      if (req.epoch !== route.epoch && !(i.drain && i.drain.state === "draining" && i.session.id === req.session)) {
        log("reply_rejected", { request: reqId, reason: "fenced_epoch", epoch: req.epoch, current: route.epoch });
        return { ok: false, reason: "fenced_epoch" };
      }
      if (i.session.id !== req.session || i.state !== "online") { log("reply_rejected", { request: reqId, reason: "session_closed" }); return { ok: false, reason: "session_closed" }; }
      if (revoked.has(i.cred)) { log("reply_rejected", { request: reqId, reason: "credential_revoked" }); return { ok: false, reason: "credential_revoked" }; }
      if (observations.has(okKey)) { log("reply_rejected", { request: reqId, reason: "duplicate" }); return { ok: false, reason: "duplicate" }; }
      const r = await N.get(req.node).ad.stateRead({ kind: "call", to: chain.token.address, fn: "balanceOf", args: [req.key], at: { number: req.checkpoint } });
      if (!r.ok) return { ok: false, reason: r.error };
      const obs = { key: req.key, checkpoint: req.checkpoint, checkpoint_hash: r.block.hash, value: r.value, node: req.node, instance: req.instance, session: req.session, epoch: req.epoch };
      observations.set(okKey, obs); acceptCount.set(okKey, (acceptCount.get(okKey) || 0) + 1);
      return { ok: true, ...obs };
    },
    /** Read end to end; re-dispatch once if the reply is fenced. */
    async read(key) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const d = api.dispatch(key); if (!d.ok) return d;
        const r = await api.deliver(d.id);
        if (r.ok || r.reason === "duplicate") return r;
      }
      return { ok: false, reason: "exhausted" };
    },

    /** Preview and start a drain. Blocked without an independent spare unless forced. */
    async startDrain(id, { reason = "maintenance", force = false } = {}) {
      const sp = spares(id);
      const independent = sp.filter((s) => s.independent);
      const freshIndependent = [];
      for (const s of independent) if (await standbyFresh(s.id)) freshIndependent.push(s.id);
      const preview = { instance: id, requires: drainRequires, spares: sp, fresh_independent_spares: freshIndependent, coverage_loss: freshIndependent.length === 0 };
      if (preview.coverage_loss && !force) { log("drain_blocked", { instance: id, reason: "no_independent_spare" }); return { ok: false, reason: "no_independent_spare", preview }; }
      I.get(id).drain = { state: "draining", reason, requested: now(), forced: !!force };
      log("drain_started", { instance: id, reason, coverage_loss: preview.coverage_loss, forced: !!force });
      if (route.serving === id) await promote("drain", { exclude: new Set([id]) });
      return { ok: true, preview };
    },
    cancelDrain(id) {
      const i = I.get(id);
      if (!i.drain || i.drain.state !== "draining") return { ok: false, reason: "not_draining" };
      i.drain = { ...i.drain, state: "cancelled" };
      log("drain_cancelled", { instance: id });
      return { ok: true };
    },
    completeDrain(id) {
      const i = I.get(id);
      if (!i.drain || i.drain.state !== "draining") return { ok: false, reason: "not_draining" };
      if (i.inFlight.size) return { ok: false, reason: "in_flight", count: i.inFlight.size };
      i.drain = { ...i.drain, state: "complete" };
      log("drain_complete", { instance: id });
      return { ok: true };
    },
    /** Failback to `id`: needs fresh identity, catch-up and same-checkpoint parity. */
    async failback(id) {
      const i = I.get(id);
      if (!waiting(id) && !eligible(id, { forServing: true })) return { ok: false, reason: revoked.has(i.cred) ? "credential_revoked" : "not_eligible" };
      const idr = await N.get(i.node).ad.identifyNetwork();
      if (!idr.ok) return { ok: false, reason: "identity_" + idr.error };
      const cp = checkpoint();
      const h = await nodeHead(i.node);
      if (!h || !h.finalized || h.finalized.number < cp) { log("failback_refused", { instance: id, reason: "not_caught_up" }); return { ok: false, reason: "not_caught_up" }; }
      const ref = route.serving ? await hashAt(I.get(route.serving).node, cp) : chain.blockByNumber(cp).hash;
      const mine = await hashAt(i.node, cp);
      if (!mine || mine !== ref) { log("failback_refused", { instance: id, reason: "parity_mismatch" }); return { ok: false, reason: "parity_mismatch" }; }
      if (i.drain) i.drain = { ...i.drain, state: "returned", refused: null };
      const prev = route.serving; route.serving = id; route.epoch++; i.session.epoch = route.epoch;
      log("failback", { instance: id, from: prev, epoch: route.epoch, evidence: { checkpoint: cp, hash: mine } });
      return { ok: true, evidence: { checkpoint: cp, hash: mine } };
    },
    async revoke(ref) {
      revoked.add(ref); log("revoked", { ref });
      for (const [id, i] of I) if (i.cred === ref && i.state === "online") { i.state = "offline"; log("disconnected", { instance: id, reason: "credential_revoked" }); }
      if (route.serving && revoked.has(I.get(route.serving).cred)) await promote("credential_revoked");
    },
    /** Snapshot of the configuration (not the revocation ledger). */
    snapshot() { return JSON.parse(JSON.stringify({ preferred: route.preferred, instances: [...I].map(([id, i]) => ({ id, version: i.version })) })); },
    /** Restore an earlier configuration: routing starts disabled; revocations stay. */
    async restore(snap) {
      route.preferred = snap.preferred;
      for (const s of snap.instances) I.get(s.id).version = s.version;
      route.serving = null; route.epoch++;
      log("restored", { routing: "disabled", revocations_kept: [...revoked] });
    },
    async enableRouting() { return promote("restore_enabled"); },
  };
  return api;
}
