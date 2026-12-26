// Test-only Worker for test/workerd-node-controller.mjs (#259, #214). No
// production config names this file or this class. It shows how a Worker would
// use the replica controller, the dispatch gate and the operator notices:
//
//   HaHolderDO   one controller per object, over the D1 store. Two objects for
//                one chain are two controllers that compete for its route.
//   /dispatch    gate first, then a read through the holder.
//   /relay       one run of the operator notices.
//
// NODE_RELAY answers for the nodes and NOTICE_SENDER for the message channel;
// both are functions in the test process.
import { createHaController } from "../../../worker/lib/chain/ha-controller.js";
import { createD1HaStore } from "../../../worker/lib/chain/ha-store-d1.js";
import { withCredential } from "../../../worker/lib/chain/credentials.js";
import { observeEffective, dispatchGate } from "../../../worker/lib/chain/control-plane.js";
import { relayEndpointNotices, unresolvedNotices, OutcomeUnknown } from "../../../worker/lib/chain/endpoint-notices.js";

const CHAIN = "fixture-evm";
const NODES = [{ id: "node-a", site: "site-1" }, { id: "node-b", site: "site-2" }];
const INSTANCES = [{ id: "a1", node: "node-a" }, { id: "a2", node: "node-a" }, { id: "b1", node: "node-b" }];
const TARGETS = [{ endpoint: "ep:staging/node-a", via: "connector" }, { endpoint: "ep:staging/node-b", via: "connector" }];

async function askNode(env, body, credential) {
  const r = await env.NODE_RELAY.fetch("http://node.test/", { method: "POST", headers: credential ? { authorization: credential } : {}, body: JSON.stringify(body) });
  return r.json();
}
const adapterFor = (env, node) => ({
  id: node,
  identifyNetwork: () => askNode(env, { node, op: "identify" }),
  getHead: ({ tag }) => askNode(env, { node, op: "head", tag }),
  getBlock: ({ block }) => askNode(env, { node, op: "block", block }),
});
const credentialRows = async (env) => (await env.HEALTH_DB.prepare("SELECT ref, endpoint_id, state FROM chain_credentials").all()).results;

export class HaHolderDO {
  constructor(_state, env) { this.env = env; this.skew = 0; this.holder = null; }

  async open() {
    const { env } = this, states = new Map();
    const durable = createD1HaStore(env.HEALTH_DB, CHAIN), store = await durable.load();
    const refresh = async () => { for (const c of await credentialRows(env)) states.set(c.ref, c); };
    await refresh();
    const refOf = (id) => [...states.values()].find((c) => c.endpoint_id === id && c.state === "active")?.ref ?? "cred:none";
    const co = createHaController({
      nodes: NODES.map((n) => ({ ...n, adapter: adapterFor(env, n.id) })),
      instances: INSTANCES.map((i) => ({ ...i, cred: refOf(i.id), version: 2 })),
      expected: { networkId: "fx", genesisHash: "a0" }, checkpoint: () => ({ number: 5, hash: "a5" }),
      credentialState: (ref) => (["active", "retiring"].includes(states.get(ref)?.state) ? "active" : "revoked"),
      readValue: async (adapter, key, block, { instance }) => {
        try { return await withCredential(env, instance, (value) => askNode(env, { node: adapter.id, op: "call", key, block, instance }, value)); }
        catch (e) { return { ok: false, error: { code: e.detail?.reason || e.code || "unavailable" } }; }
        finally { await refresh(); }
      },
      clock: () => Math.floor(Date.now() / 1000) + this.skew, leaseSeconds: 600, store,
    });
    return { co, durable, store, refresh };
  }

  async publish(h, o) {
    // The stored row is what counts, so the fence is checked in the same write.
    const [w] = await h.durable.fencedBatch(({ sql, binds }) => [this.env.HEALTH_DB.prepare(
      `INSERT INTO test_observations (key, checkpoint, value, instance, session, epoch) SELECT ?, ?, ?, ?, ?, ? WHERE ${sql} ON CONFLICT DO NOTHING`)
      .bind(o.key, o.checkpoint, o.value, o.instance, o.session, o.epoch, ...binds)]);
    return w.meta.changes === 1;
  }

  async fetch(request) {
    const { op, id, key, seconds, ...o } = await request.json();
    if (op === "skew") { this.skew += seconds; return Response.json({ ok: true }); }
    const h = await (this.holder ??= this.open()), { co } = h;
    try {
      await h.refresh();
      if (op === "read") {
        const r = await co.read(key);
        return Response.json(r.ok ? { ...r, stored: await this.publish(h, r) } : r);
      }
      if (op === "publish") return Response.json({ stored: await this.publish(h, { key, checkpoint: 5, value: "7", instance: "a1", session: "none", epoch: 0 }) });
      if (op === "commit-twice") { await Promise.all([h.durable.commit(h.store), h.durable.commit(h.store)]); return Response.json({ ok: true }); }
      const actions = {
        connect: () => co.connect(id), disconnect: () => co.disconnect(id), tick: () => co.tick(),
        drain: () => co.startDrain(id, o), cancel: () => co.cancelDrain(id), complete: () => co.completeDrain(id),
        failback: () => co.failback(id), state: () => null,
      };
      const r = (await actions[op]()) ?? { ok: true };
      if (op !== "state") await h.durable.commit(h.store);
      return Response.json({ ...r, route: { ...co.route }, version: h.durable.version, events: co.events.map((e) => e.type) });
    } catch (e) {
      if (e.code !== "version_conflict") return Response.json({ ok: false, reason: String(e.code || e.message) }, { status: 500 });
      this.holder = null; // the route is lost: start again from the database
      return Response.json({ ok: false, reason: "version_conflict" }, { status: 409 });
    }
  }
}

async function observe(env, desired) {
  const credentialStates = Object.fromEntries((await credentialRows(env)).map((c) => [c.ref, c.state]));
  return observeEffective(env, { desired, credentialStates, targets: TARGETS, migrationsBinding: "HEALTH_DB" });
}

export default {
  async fetch(request, env) {
    const [, route, name] = new URL(request.url).pathname.split("/");
    const holder = (n) => env.HA_HOLDER.get(env.HA_HOLDER.idFromName(n));
    if (route === "ha") return holder(name).fetch(request);
    const o = await request.json();
    if (route === "observe") return Response.json(await observe(env, o.desired));
    if (route === "dispatch") {
      const gate = dispatchGate(await observe(env, o.desired), o.desired);
      if (!gate.allowed) return Response.json({ ok: false, reason: "gate_closed", gate });
      await askNode(env, { op: "after-gate" });
      return holder(o.holder).fetch("http://ha.test/", { method: "POST", body: JSON.stringify({ op: "read", key: o.key }) });
    }
    if (route === "relay") {
      const sender = {
        async send(m) {
          // 2xx took it and 4xx refused it. Anything else may have taken it: nobody knows.
          let r;
          try { r = await env.NOTICE_SENDER.fetch("http://notice.test/", { method: "POST", body: JSON.stringify(m) }); }
          catch { throw new OutcomeUnknown(); }
          if (r.status >= 500) throw new OutcomeUnknown();
          if (!r.ok) throw new Error("refused " + r.status);
        },
      };
      return Response.json(await relayEndpointNotices(env.HEALTH_DB, { sender, clock: () => Date.now() + (o.skew || 0), send_timeout_ms: o.timeout, limit: o.limit }));
    }
    if (route === "unresolved") return Response.json(await unresolvedNotices(env.HEALTH_DB));
    return new Response("not found", { status: 404 });
  },
};
