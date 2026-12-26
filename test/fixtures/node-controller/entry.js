// Test-only Worker for test/workerd-node-controller.mjs (#259, #214). No
// production config names this file. The controller, its Durable Object, the
// dispatch gate and the notices are the production modules; this file adds the
// table that reads are stored in, a clock that can jump, and HTTP routes:
//
//   /ha/<name>   one operation on the host called <name>. Two names for one
//                chain are two controllers that compete for its route.
//   /dispatch    dispatchNodeRead
//   /relay       one run of the operator notices
//   /observe     the manifest this Worker sees
//
// NODE_RELAY answers for the nodes and NOTICE_SENDER for the message channel;
// both are functions in the test process.
import { NodeControllerDO as Host } from "../../../worker/do/node-controller-do.js";
import { dispatchNodeRead, observeNodes, runNotices } from "../../../worker/lib/chain/node-host.js";
import { unresolvedNotices } from "../../../worker/lib/chain/endpoint-notices.js";

const CHAIN = "fixture-evm";

export class NodeControllerDO extends Host {
  skew = 0;

  hostOptions() {
    const db = this.env.HEALTH_DB;
    if (this.noStore) return {};
    return {
      clock: () => Math.floor(Date.now() / 1000) + this.skew, timeoutMs: 5000,
      persist: (r, { sql, binds }) => {
        if (this.breakStore) { this.breakStore = false; return db.prepare("INSERT INTO no_such_table VALUES (1)"); }
        return db.prepare(`INSERT INTO test_observations (key, checkpoint, value, instance, session, epoch) SELECT ?, ?, ?, ?, ?, ? WHERE ${sql} ON CONFLICT DO NOTHING`)
          .bind(r.key, r.checkpoint, r.value, r.instance, r.session, r.epoch, ...binds);
      },
    };
  }

  probeOptions() { return { clock: () => Date.now() + this.skew * 1000, timeoutMs: 2000 }; }

  // Operations a deployment does not have.
  async handle(request) {
    const o = await request.clone().json();
    if (o.op === "skew") { this.skew += o.seconds; return Response.json({ ok: true }); }
    if (o.op === "no-store") { this.noStore = true; return Response.json({ ok: true }); }
    if (o.op === "break-store") { this.breakStore = true; return Response.json({ ok: true }); }
    if (o.op === "break-commit") { const { durable: d } = await this.host, real = d.commit; d.commit = async () => { d.commit = real; throw new Error("fixture: database gone"); }; return Response.json({ ok: true }); }
    if (o.op === "alarm") { await this.alarm(); return Response.json({ ok: true, next: await this.ctx.storage.getAlarm() }); }
    if (o.op === "probe") return Response.json(await this.chainFor(o.chain).then(() => this.probe()).catch((e) => ({ ok: false, reason: e.code || e.message })));
    if (o.op === "stored") return Response.json({ keys: [...(await this.ctx.storage.list()).keys()] });
    if (o.op === "scribble") { await this.ctx.storage.put("health:" + o.id, { id: o.id, probeOk: true }); return Response.json({ ok: true }); }
    if (o.op === "sizes") { const { controller: c } = await this.host; return Response.json({ observations: c.observations.size, counts: c.acceptCount.size, events: c.events.length }); }
    try {
      if (o.op === "publish") {
        const h = await this.open(CHAIN);
        const [w] = await h.durable.fencedBatch((f) => [this.hostOptions().persist({ key: o.key, checkpoint: 5, value: "7", instance: "a1", session: "none", epoch: 0 }, f)]);
        return Response.json({ stored: w.meta.changes === 1 });
      }
      if (o.op === "commit-twice") { const h = await this.open(CHAIN); await Promise.all([h.durable.commit(h.store), h.durable.commit(h.store)]); return Response.json({ ok: true }); }
    } catch (e) { return Response.json({ ok: false, reason: String(e.code || e.message) }, { status: 500 }); }
    return super.handle(request);
  }
}

export default {
  async fetch(request, env) {
    const [, route, name] = new URL(request.url).pathname.split("/");
    const o = await request.json();
    if (route === "ha") return env.NODE_CONTROLLER.get(env.NODE_CONTROLLER.idFromName(name)).fetch("http://ha.test/", { method: "POST", body: JSON.stringify({ chain: CHAIN, ...o }) });
    if (route === "observe") return Response.json(await observeNodes(env, o.desired));
    if (route === "dispatch") {
      const afterGate = () => env.NODE_RELAY.fetch("http://node.test/", { method: "POST", body: JSON.stringify({ op: "after-gate" }) });
      const seen = { ...env, CP_DESIRED: JSON.stringify(o.desired), ...o.env };
      if (o.unbound) seen.NODE_CONTROLLER = undefined;
      return Response.json(await dispatchNodeRead(seen, { chain: CHAIN, key: o.key, holder: o.holder }, { afterGate }));
    }
    if (route === "relay") return Response.json(await runNotices(o.unbound ? { ...env, NOTICE_SENDER: undefined } : env, { clock: () => Date.now() + (o.skew || 0), send_timeout_ms: o.timeout, limit: o.limit }));
    if (route === "unresolved") return Response.json(await unresolvedNotices(env.HEALTH_DB));
    return new Response("not found", { status: 404 });
  },
};
