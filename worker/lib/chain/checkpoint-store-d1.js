/* DeFiScoring – durable checkpoint store for the #381 checkpointer (D1, migration 0039)
 *
 * The checkpointer mutates an in-memory store (createMemoryStore) inside a round.
 * This module makes that store durable without changing the checkpointer:
 *
 *   const durable = createD1CheckpointStore(env.HEALTH_DB, chainId);
 *   const store = await durable.load();                // fresh, or the last commit
 *   const cp = createCheckpointer({ chainId, ..., store });
 *   await cp.round();
 *   await durable.commit(store);                       // one atomic batch per round
 *
 * Commit semantics
 *   - Only what is committed survives. A process that dies between commits
 *     restarts from the last committed checkpoint; observations past it are
 *     re-read and, because the applied set is committed with them, never
 *     applied twice.
 *   - A commit writes the round's delta (checkpoint, blocks, observations,
 *     applied keys, orphaned rows, events) as ONE batch. Correctness relies
 *     on the batch being applied all-or-nothing; that is D1's batch contract
 *     as the owner of the deployment confirms it (not asserted here).
 *   - Single writer per chain, fenced: every statement in the batch is guarded
 *     on a fresh commit_id that only the winning checkpoint UPDATE writes. A
 *     second instance that loaded the same version gets `version_conflict`,
 *     writes nothing, and must stop (reload before doing more work).
 *   - Applied keys, orphaned rows and events are append-only (triggers).
 *
 * BigInt values in observation data round-trip exactly (tagged in JSON).
 */

import { createMemoryStore } from "./checkpoint.js";

export class CheckpointStoreError extends Error {
  constructor(code, detail) { super(code); this.code = code; this.detail = detail; }
}

const BIG = "$bigint";
const toJson = (v) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? { [BIG]: x.toString() } : x));
const fromJson = (s) => JSON.parse(s, (_k, x) => (x && typeof x === "object" && Object.keys(x).length === 1 && typeof x[BIG] === "string" ? BigInt(x[BIG]) : x));

function randomId() {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b);
  return "cmt_" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function createD1CheckpointStore(db, chainId, { clock = () => Date.now(), newId = randomId } = {}) {
  if (!db || typeof db.prepare !== "function") throw new CheckpointStoreError("db_required");
  if (typeof chainId !== "string" || !chainId) throw new CheckpointStoreError("chain_id_required");
  let version = 0;
  let base = null;   // what the database holds, as of the last load/commit

  function remember(store) {
    base = {
      blocks: new Map([...store.blocks].map(([n, b]) => [n, b.hash])),
      observations: new Map([...store.observations].map(([k, o]) => [k, o.blockHash])),
      applied: new Set(store.applied),
      orphaned: store.orphaned.length,
      events: store.events.length,
    };
  }

  return {
    get version() { return version; },

    /** The last committed state as a memory store (a fresh store if none). */
    async load() {
      const store = createMemoryStore();
      const cp = await db.prepare("SELECT number, hash, version, apply_count FROM chain_checkpoints WHERE chain_id = ?").bind(chainId).first();
      if (!cp) { version = 0; remember(store); return store; }
      const q = (sql) => db.prepare(sql).bind(chainId).all().then((r) => r.results || []);
      const [blocks, obs, applied, orphaned, events] = await Promise.all([
        q("SELECT number, hash, parent_hash, endpoint_id, attempt_id FROM chain_checkpoint_blocks WHERE chain_id = ? ORDER BY number"),
        q("SELECT number, idx, block_hash, data_json, endpoint_id, attempt_id FROM chain_observations WHERE chain_id = ? ORDER BY number, idx"),
        q("SELECT block_hash, idx FROM chain_observations_applied WHERE chain_id = ?"),
        q("SELECT number, idx, block_hash, data_json, endpoint_id, attempt_id FROM chain_observations_orphaned WHERE chain_id = ? ORDER BY seq"),
        q("SELECT event_json FROM chain_checkpoint_events WHERE chain_id = ? ORDER BY seq"),
      ]);
      store.checkpoint = { number: cp.number, hash: cp.hash };
      for (const b of blocks) store.blocks.set(b.number, { number: b.number, hash: b.hash, parentHash: b.parent_hash, endpoint_id: b.endpoint_id, attempt_id: b.attempt_id });
      for (const o of obs) store.observations.set(o.number + ":" + o.idx, { number: o.number, index: o.idx, blockHash: o.block_hash, data: fromJson(o.data_json), endpoint_id: o.endpoint_id, attempt_id: o.attempt_id });
      for (const a of applied) store.applied.add(a.block_hash + ":" + a.idx);
      for (const o of orphaned) store.orphaned.push({ number: o.number, index: o.idx, blockHash: o.block_hash, data: fromJson(o.data_json), endpoint_id: o.endpoint_id, attempt_id: o.attempt_id, status: "orphaned" });
      for (const e of events) store.events.push(fromJson(e.event_json));
      store.applyCount = cp.apply_count;
      version = cp.version;
      remember(store);
      return store;
    },

    /**
     * Write everything that changed since the last load/commit, atomically.
     * Returns { version, statements } or { version, statements: 0 } when
     * there is nothing to write. Throws CheckpointStoreError("version_conflict")
     * when another writer committed first; nothing is written then.
     */
    async commit(store) {
      if (!base) throw new CheckpointStoreError("load_first");
      if (!store.checkpoint) return { version, statements: 0 };
      const now = clock();
      const commitId = newId();
      const next = version + 1;
      const guard = "EXISTS (SELECT 1 FROM chain_checkpoints WHERE chain_id = ? AND commit_id = ?)";
      const G = [chainId, commitId];
      const stmts = [];
      stmts.push(version === 0
        ? db.prepare(`INSERT INTO chain_checkpoints (chain_id, number, hash, version, commit_id, apply_count, updated_at)
                      VALUES (?, ?, ?, 1, ?, ?, ?) ON CONFLICT (chain_id) DO NOTHING`)
            .bind(chainId, store.checkpoint.number, store.checkpoint.hash, commitId, store.applyCount, now)
        : db.prepare(`UPDATE chain_checkpoints SET number = ?, hash = ?, version = ?, commit_id = ?, apply_count = ?, updated_at = ?
                      WHERE chain_id = ? AND version = ?`)
            .bind(store.checkpoint.number, store.checkpoint.hash, next, commitId, store.applyCount, now, chainId, version));

      // Blocks: delete removed, upsert new or changed.
      for (const n of base.blocks.keys()) if (!store.blocks.has(n)) {
        stmts.push(db.prepare(`DELETE FROM chain_checkpoint_blocks WHERE chain_id = ? AND number = ? AND ${guard}`).bind(chainId, n, ...G));
      }
      for (const [n, b] of store.blocks) if (base.blocks.get(n) !== b.hash) {
        stmts.push(db.prepare(`INSERT INTO chain_checkpoint_blocks (chain_id, number, hash, parent_hash, endpoint_id, attempt_id)
                               SELECT ?, ?, ?, ?, ?, ? WHERE ${guard}
                               ON CONFLICT (chain_id, number) DO UPDATE SET hash = excluded.hash, parent_hash = excluded.parent_hash,
                                 endpoint_id = excluded.endpoint_id, attempt_id = excluded.attempt_id`)
          .bind(chainId, n, b.hash, b.parentHash ?? null, b.endpoint_id ?? null, b.attempt_id ?? null, ...G));
      }
      // Observations: delete removed (a rewind moved them to orphaned), upsert new.
      for (const k of base.observations.keys()) if (!store.observations.has(k)) {
        const [num, idx] = k.split(":").map(Number);
        stmts.push(db.prepare(`DELETE FROM chain_observations WHERE chain_id = ? AND number = ? AND idx = ? AND ${guard}`).bind(chainId, num, idx, ...G));
      }
      for (const [k, o] of store.observations) if (base.observations.get(k) !== o.blockHash) {
        stmts.push(db.prepare(`INSERT INTO chain_observations (chain_id, number, idx, block_hash, data_json, endpoint_id, attempt_id)
                               SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${guard}
                               ON CONFLICT (chain_id, number, idx) DO UPDATE SET block_hash = excluded.block_hash, data_json = excluded.data_json,
                                 endpoint_id = excluded.endpoint_id, attempt_id = excluded.attempt_id`)
          .bind(chainId, o.number, o.index, o.blockHash, toJson(o.data), o.endpoint_id ?? null, o.attempt_id ?? null, ...G));
      }
      // Append-only sets.
      for (const key of store.applied) if (!base.applied.has(key)) {
        const at = key.lastIndexOf(":");
        stmts.push(db.prepare(`INSERT INTO chain_observations_applied (chain_id, block_hash, idx) SELECT ?, ?, ? WHERE ${guard}`)
          .bind(chainId, key.slice(0, at), Number(key.slice(at + 1)), ...G));
      }
      for (let i = base.orphaned; i < store.orphaned.length; i++) {
        const o = store.orphaned[i];
        stmts.push(db.prepare(`INSERT INTO chain_observations_orphaned (chain_id, seq, number, idx, block_hash, data_json, endpoint_id, attempt_id)
                               SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`)
          .bind(chainId, i, o.number, o.index, o.blockHash, toJson(o.data), o.endpoint_id ?? null, o.attempt_id ?? null, ...G));
      }
      for (let i = base.events; i < store.events.length; i++) {
        stmts.push(db.prepare(`INSERT INTO chain_checkpoint_events (chain_id, seq, event_json) SELECT ?, ?, ? WHERE ${guard}`)
          .bind(chainId, i, toJson(store.events[i]), ...G));
      }

      const res = await db.batch(stmts);
      if (!(res[0]?.meta?.changes > 0)) throw new CheckpointStoreError("version_conflict", { loaded: version });
      version = next;
      remember(store);
      return { version, statements: stmts.length };
    },
  };
}
