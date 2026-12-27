// The recovery control record (#755) as a SQLite-backed Durable Object: who may
// write evidence, under which generation, and the journal of what was written.
// It lives outside D1 so that a D1 restore cannot rewind it.
//
// Nothing binds this class. A production binding is an owner decision, and the
// record must then be created on purpose with `initialise`: an object with no
// record refuses every request, because lost authority must not read as "open".
import { controlOperations } from "../lib/recovery-fence.js";

export class RecoveryControlDO {
  constructor(ctx) {
    this.ctx = ctx;
    const sql = ctx.storage.sql;
    ctx.storage.transactionSync(() => {
      sql.exec("CREATE TABLE IF NOT EXISTS control (id INTEGER PRIMARY KEY CHECK (id = 1), record TEXT NOT NULL)");
      sql.exec("CREATE TABLE IF NOT EXISTS effects (ref TEXT, kind TEXT, generation INTEGER, effect TEXT NOT NULL, PRIMARY KEY (ref, kind, generation))");
    });
    const effects = (rows) => rows.toArray().map((r) => JSON.parse(r.effect));
    this.ops = controlOperations({
      record() { const r = sql.exec("SELECT record FROM control WHERE id = 1").toArray()[0]; return r ? JSON.parse(r.record) : null; },
      saveRecord(r) { sql.exec("INSERT INTO control VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET record = excluded.record", JSON.stringify(r)); },
      effects: (ref) => effects(sql.exec("SELECT effect FROM effects WHERE ref = ? ORDER BY generation", ref)),
      allEffects: () => effects(sql.exec("SELECT effect FROM effects ORDER BY ref, generation, kind")),
      saveEffect(e) {
        sql.exec("INSERT INTO effects VALUES (?, ?, ?, ?) ON CONFLICT(ref, kind, generation) DO UPDATE SET effect = excluded.effect", e.ref, e.kind, e.generation, JSON.stringify(e));
      },
    });
  }

  // Reached only through the binding; there is no public route.
  fetch = (request) => this.handle(request);

  async handle(request) {
    let body;
    try { body = await request.json(); } catch { body = null; }
    if (!body || !Object.hasOwn(this.ops, body.op)) return Response.json({ error: "invalid_request" }, { status: 400 });
    try {
      const value = this.ctx.storage.transactionSync(() => this.ops[body.op](...(body.args ?? [])));
      return Response.json({ value });
    } catch (e) {
      // Any failure means the authority is unknown. The detail stays in the log.
      console.error("recovery control refused", body.op, e?.message);
      return Response.json({ error: "recovery_control_unavailable" }, { status: 503 });
    }
  }
}

/** The control record behind a Durable Object stub. Any failure throws, and every fence function then refuses. */
export function durableControlRecord(stub) {
  const call = (op) => async (...args) => {
    const res = await stub.fetch("https://recovery-control.invalid/", { method: "POST", body: JSON.stringify({ op, args }) });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error);
    return body.value;
  };
  return Object.fromEntries(["initialise", "get", "cas", "quiesce", "begin", "finish", "effects"].map((op) => [op, call(op)]));
}

/** The record behind env.RECOVERY_CONTROL, or null when nothing is bound. Null refuses every publication. */
export function recoveryControlFromEnv(env) {
  const ns = env?.RECOVERY_CONTROL;
  return ns ? durableControlRecord(ns.get(ns.idFromName("recovery"))) : null;
}
