// One chain's replica controller (#259) as a Durable Object: requests for a
// chain meet in one place, and an alarm probes the nodes and keeps leases,
// revocations and operator notices moving. The route itself lives in D1 (migration 0083), so a new
// object continues where the old one stopped.
//
// Nothing binds this class. Binding it, and sending `start`, are owner
// decisions. Reached only through the binding; there is no public route.
import { openNodeHost, runNotices, NodeHostError } from "../lib/chain/node-host.js";
import { probeNodes, routingHealth } from "../lib/chain/node-probe.js";

export const TICK_MS = 60_000;
const REFUSED = new Set(["unknown_operation", "chain_required", "wrong_chain"]);

export class NodeControllerDO {
  constructor(ctx, env) { this.ctx = ctx; this.env = env; this.host = null; this.health = null; }

  /** What a deployment supplies: `persist` for accepted reads. See openNodeHost. */
  hostOptions() { return {}; }

  open(chain) {
    if (!this.host) {
      const opening = (async () => openNodeHost(this.env, chain, { isHealthy: routingHealth(this.env, () => this.health, this.probeOptions()), ...this.hostOptions() }))();
      this.host = opening;
      // A failed start is not kept, or the object would refuse until it is evicted.
      opening.catch(() => { if (this.host === opening) this.host = null; });
    }
    return this.host;
  }

  /** One object serves one chain, the first it was asked for. */
  async chainFor(asked) {
    const mine = await this.ctx.storage.get("chain");
    if (mine === undefined) {
      if (typeof asked !== "string" || !asked) throw new NodeHostError("chain_required");
      await this.ctx.storage.put("chain", asked);
      return asked;
    }
    if (asked !== undefined && asked !== mine) throw new NodeHostError("wrong_chain");
    return mine;
  }

  async run(op, chain, args) {
    const opening = this.open(await this.chainFor(chain));
    try { return await (await opening).run(op, args); }
    catch (e) {
      // Another host has the chain, or its network changed: start again from D1.
      if (["version_conflict", "network_changed"].includes(e?.code) && this.host === opening) this.host = null;
      throw e;
    }
  }

  // Reached only through the binding.
  fetch = (request) => this.handle(request);

  async handle(request) {
    let body;
    try { body = await request.json(); } catch { body = null; }
    if (!body || typeof body !== "object") return Response.json({ ok: false, reason: "invalid_request" }, { status: 400 });
    const { op, chain, ...args } = body;
    try {
      if (op === "start") { await this.chainFor(chain); await this.ctx.storage.delete("stopped"); await this.ctx.storage.setAlarm(Date.now()); return Response.json({ ok: true }); }
      if (op === "stop") { await this.ctx.storage.deleteAlarm(); await this.ctx.storage.put("stopped", true); return Response.json({ ok: true }); }
      return Response.json(await this.run(op, chain, args));
    } catch (e) {
      const reason = typeof e?.code === "string" ? e.code : "host_failed";
      if (reason === "host_failed") console.error("node controller failed", op, e?.message);
      return Response.json({ ok: false, reason }, { status: reason === "version_conflict" ? 409 : REFUSED.has(reason) ? 400 : 503 });
    }
  }

  /**
   * One round of the probe. Its window is kept here, one entry per endpoint,
   * because this object may be evicted between two rounds.
   */
  async probe() {
    const chain = await this.chainFor(), { storage } = this.ctx, prefix = "health:";
    const entries = await storage.list({ prefix });
    const saved = { endpoints: Object.fromEntries([...entries].map(([k, v]) => [k.slice(prefix.length), v])), incidents: await storage.get("health-incidents") };
    const round = await probeNodes(this.env, chain, { saved, ...this.probeOptions() });
    this.health = { rows: round.rows, at: round.at };
    const now = new Map(Object.entries(round.saved.endpoints).map(([id, v]) => [prefix + id, v]));
    for (const [k, v] of now) await storage.put(k, v);
    const gone = [...entries.keys()].filter((k) => !now.has(k));
    if (gone.length) await storage.delete(gone);
    await storage.put("health-incidents", round.saved.incidents);
    if (!round.stored.ok) console.error("node health not stored", round.stored.error ?? "row_refused");
    if (round.checkpoint_unconfirmed) console.error("no node has the finalized checkpoint's block", chain);
    return round;
  }
  probeOptions() { return {}; }

  /** Each part runs whatever the other does; a failure is logged and tried again at the next alarm. */
  async alarm() {
    const part = async (name, fn) => { try { await fn(); } catch (e) { console.error("node controller alarm", name, e?.code ?? e?.message); } };
    await part("probe", () => this.probe());   // first, so that the tick knows the current health
    await part("tick", () => this.run("tick"));
    await part("notices", () => runNotices(this.env));
    if (!(await this.ctx.storage.get("stopped"))) await this.ctx.storage.setAlarm(Date.now() + TICK_MS);
  }
}
