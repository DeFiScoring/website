/* DeFiScoring – durable store for the #259 HA controller (D1, migration 0083)
 *
 * The controller keeps its persisted state (route, fencing epoch, preferred
 * instance, routing state, drains, session sequence) in a small synchronous
 * key/value store (createMemoryStore in ha-controller.js). This module makes
 * that store durable without changing the controller, the way
 * checkpoint-store-d1.js does for the checkpointer:
 *
 *   const durable = createD1HaStore(env.HEALTH_DB, chainId);
 *   const store = await durable.load();               // fresh, or the last commit
 *   const co = createHaController({ ..., store });
 *   await co.startDrain("a1", { reason: "os-update" });
 *   await durable.commit(store);                      // one atomic batch per action
 *
 * Nothing in the Worker constructs this store yet. Times are unix seconds, as in
 * the controller; a `clock` given to either must use the same unit.
 *
 * Commit semantics
 *   - Only what is committed survives. A controller restarted from D1 never
 *     reuses a fencing epoch or a session id, keeps routing disabled after a
 *     restore, and keeps every drain in force (the database refuses a lower
 *     epoch or session sequence by trigger as well).
 *   - Single writer per chain, fenced: every statement in the batch is guarded
 *     on a fresh commit_id that only the winning ha_routes write sets. A second
 *     instance that loaded the same version gets `version_conflict`, writes
 *     nothing, and must reload.
 *   - Commit before acting on a change. An epoch or session id given out but
 *     not committed is lost with the process, and the next one uses it again.
 *     A writer that gets version_conflict has lost the route and must stop.
 *   - Each drain state change is also appended to ha_drain_events (requested
 *     and observed state, reason, forced flag, and the evidence or the refusal
 *     of a replica that comes back): retained maintenance history.
 *   - A key, or a field of the route or of a drain, that the tables cannot hold
 *     is refused (`unknown_key`, `unknown_field`), so nothing the controller
 *     persists is silently dropped.
 */

import { createMemoryStore } from "./ha-controller.js";

export class HaStoreError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

export const HA_STORE_KEYS = Object.freeze(["route", "drains", "session_seq"]);
const ROUTE_FIELDS = Object.freeze(["serving", "epoch", "preferred", "routing"]);
const DRAIN_FIELDS = Object.freeze(["state", "reason", "requested", "forced", "checkpoint", "hash", "refused"]);
const DRAIN_STATES = Object.freeze(["draining", "cancelled", "complete", "returned"]);

function randomId() {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return "hac_" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const drainSig = (d) => (d ? [d.state, d.reason, d.requested, d.forced ? 1 : 0, d.checkpoint ?? "", d.hash ?? "", d.refused ?? ""].join("|") : null);

export function createD1HaStore(db, chainId, { clock = () => Math.floor(Date.now() / 1000), newId = randomId } = {}) {
  if (!db || typeof db.prepare !== "function") throw new HaStoreError("db_required");
  if (typeof chainId !== "string" || !chainId) throw new HaStoreError("chain_id_required");
  let version = 0;
  let held = null;        // commit id of this store's own last commit; null until it has one
  let base = null;        // { drains: Map(id -> signature), events: n } as of the last load/commit

  // One at a time: a controller answers requests in parallel, and two saves that
  // overlap would take each other for another writer.
  let last = Promise.resolve();
  const inTurn = (fn) => { const p = last.then(fn); last = p.catch(() => {}); return p; };

  return {
    get version() { return version; },

    /** The last committed state as a memory store (an empty store if none). */
    load: () => inTurn(async () => {
      held = null;
      const row = await db.prepare("SELECT serving, epoch, preferred, routing, session_seq, version FROM ha_routes WHERE chain_id = ?").bind(chainId).first();
      if (!row) { version = 0; base = { drains: new Map(), events: 0 }; return createMemoryStore(); }
      const drains = (await db.prepare("SELECT instance_id, state, reason, requested_at, forced, checkpoint_number, checkpoint_hash, refused FROM ha_drains WHERE chain_id = ? ORDER BY instance_id").bind(chainId).all()).results || [];
      const n = await db.prepare("SELECT COUNT(*) AS n FROM ha_drain_events WHERE chain_id = ?").bind(chainId).first("n");
      const seed = {
        route: { serving: row.serving, epoch: row.epoch, preferred: row.preferred, routing: row.routing },
        drains: Object.fromEntries(drains.map((d) => [d.instance_id, { state: d.state, reason: d.reason, requested: d.requested_at, forced: d.forced === 1,
          ...(d.state === "returned" ? { checkpoint: d.checkpoint_number, hash: d.checkpoint_hash } : {}), ...(d.refused === null ? {} : { refused: d.refused }) }])),
        session_seq: row.session_seq,
      };
      version = row.version;
      base = { drains: new Map(Object.entries(seed.drains).map(([id, d]) => [id, drainSig(d)])), events: Number(n) || 0 };
      return createMemoryStore(seed);
    }),

    /** Drain history for this chain, oldest first. */
    async drainHistory() {
      const r = await db.prepare("SELECT seq, instance_id, state, reason, forced, checkpoint_number, checkpoint_hash, refused, at FROM ha_drain_events WHERE chain_id = ? ORDER BY seq").bind(chainId).all();
      return (r.results || []).map((e) => ({ ...e, forced: e.forced === 1 }));
    },

    /**
     * Write the store's state atomically. Returns { version, statements }.
     * Throws HaStoreError("version_conflict") when another writer committed
     * first; nothing is written then.
     */
    commit: (store) => inTurn(async () => {
      if (!base) throw new HaStoreError("load_first");
      const s = store.dump();
      const unknown = Object.keys(s).filter((k) => !HA_STORE_KEYS.includes(k));
      if (unknown.length) throw new HaStoreError("unknown_key", { keys: unknown });
      const route = s.route;
      if (!route) throw new HaStoreError("route_missing");
      const drains = s.drains || {};
      const extra = (o, known) => Object.keys(o || {}).filter((k) => !known.includes(k));
      const fields = [...extra(route, ROUTE_FIELDS).map((k) => "route." + k),
        ...Object.entries(drains).flatMap(([id, d]) => extra(d, DRAIN_FIELDS).map((k) => `drains.${id}.${k}`))];
      if (fields.length) throw new HaStoreError("unknown_field", { fields });
      for (const [id, d] of Object.entries(drains)) {
        if (!DRAIN_STATES.includes(d?.state)) throw new HaStoreError("invalid_drain", { instance: id, state: d?.state });
        if (typeof d.reason !== "string" || !d.reason || d.reason.includes("\0") || !Number.isSafeInteger(d.requested)) throw new HaStoreError("invalid_drain", { instance: id, fields: ["reason", "requested"] });
        // A replica that is back carries the evidence for it, and no other state does.
        const has = Number.isSafeInteger(d.checkpoint) && d.checkpoint >= 0 && typeof d.hash === "string" && !!d.hash;
        if (d.state === "returned" ? !has : d.checkpoint !== undefined || d.hash !== undefined) throw new HaStoreError("invalid_drain", { instance: id, fields: ["checkpoint", "hash"] });
        if (d.refused !== undefined && (d.state === "draining" || typeof d.refused !== "string" || !d.refused)) throw new HaStoreError("invalid_drain", { instance: id, fields: ["refused"] });
      }
      const now = clock();
      const commitId = newId();
      const next = version + 1;
      const seq = s.session_seq ?? 0;
      const guard = "EXISTS (SELECT 1 FROM ha_routes WHERE chain_id = ? AND commit_id = ?)";
      const G = [chainId, commitId];
      const stmts = [];
      stmts.push(version === 0
        ? db.prepare(`INSERT INTO ha_routes (chain_id, serving, epoch, preferred, routing, session_seq, version, commit_id, updated_at)
                      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT (chain_id) DO NOTHING`)
            .bind(chainId, route.serving ?? null, route.epoch, route.preferred ?? null, route.routing, seq, commitId, now)
        : db.prepare(`UPDATE ha_routes SET serving = ?, epoch = ?, preferred = ?, routing = ?, session_seq = ?, version = ?, commit_id = ?, updated_at = ?
                      WHERE chain_id = ? AND version = ?`)
            .bind(route.serving ?? null, route.epoch, route.preferred ?? null, route.routing, seq, next, commitId, now, chainId, version));

      let events = base.events;
      const changed = Object.entries(drains).filter(([id, d]) => base.drains.get(id) !== drainSig(d)).sort(([a], [b]) => (a < b ? -1 : 1));
      for (const [id, d] of changed) {
        const forced = d.forced ? 1 : 0, evidence = [d.checkpoint ?? null, d.hash ?? null, d.refused ?? null];
        stmts.push(db.prepare(`INSERT INTO ha_drains (chain_id, instance_id, state, reason, requested_at, forced, checkpoint_number, checkpoint_hash, refused, updated_at)
                               SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}
                               ON CONFLICT (chain_id, instance_id) DO UPDATE SET state = excluded.state, reason = excluded.reason,
                                 requested_at = excluded.requested_at, forced = excluded.forced, checkpoint_number = excluded.checkpoint_number,
                                 checkpoint_hash = excluded.checkpoint_hash, refused = excluded.refused, updated_at = excluded.updated_at`)
          .bind(chainId, id, d.state, d.reason, d.requested, forced, ...evidence, now, ...G));
        stmts.push(db.prepare(`INSERT INTO ha_drain_events (chain_id, seq, instance_id, state, reason, forced, checkpoint_number, checkpoint_hash, refused, at) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`)
          .bind(chainId, events++, id, d.state, d.reason, forced, ...evidence, now, ...G));
      }
      // The controller never deletes a drain record; a store that lost one is refused.
      const gone = [...base.drains.keys()].filter((id) => !(id in drains));
      if (gone.length) throw new HaStoreError("drain_removed", { instances: gone });

      const res = await db.batch(stmts);
      if (!(res[0]?.meta?.changes > 0)) throw new HaStoreError("version_conflict", { loaded: version });
      version = next;
      held = commitId;
      base = { drains: new Map(Object.entries(drains).map(([id, d]) => [id, drainSig(d)])), events };
      return { version, statements: stmts.length };
    }),

    /**
     * Write results that depend on holding the route. `build({ sql, binds })`
     * returns the statements; each one must carry that condition. A controller
     * that lost the chain writes nothing and gets `version_conflict`. Its own
     * memory cannot tell it that: a read changes no route, so it commits nothing.
     */
    fencedBatch: (build) => inTurn(async () => {
      if (!held) throw new HaStoreError("commit_first");
      const sql = "EXISTS (SELECT 1 FROM ha_routes WHERE chain_id = ? AND commit_id = ?)", binds = [chainId, held];
      const res = await db.batch([...build({ sql, binds }), db.prepare(`SELECT ${sql} AS held`).bind(...binds)]);
      if (res.at(-1).results[0].held !== 1) throw new HaStoreError("version_conflict", { loaded: version });
      return res.slice(0, -1);
    }),
  };
}
