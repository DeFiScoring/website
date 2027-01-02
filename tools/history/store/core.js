/* Chain History store, core (#1879): the fenced lanes and the write path.
 *
 * Order of one window: journal → segment in R2 → one D1 batch (manifest,
 * pending work, read pointer of a new partition) → queue reference → mark as
 * sent. A crash between any two leaves work that `recover` finds.
 *
 * Every batch starts with one fenced UPDATE of the lane, which writes a fresh
 * commit id only when the lease is live, nobody else wrote since, and the chain
 * is not frozen. All other statements ask for that id, as in
 * worker/lib/chain/checkpoint-store-d1.js. A lost lease therefore writes nothing.
 */
import { Crash, REF_FIELDS, Refused, SETTINGS } from "../../../worker/lib/chain/ingest-outbox.js";
import { checkWindow, encodeSegment } from "./segment.js";

export { Crash, Refused };

/** Proposed limits. None comes from a measurement; the page says what each one bounds. */
export const BUDGETS = Object.freeze({
  partition_blocks: 8192,
  window_blocks: 128,
  windows_per_partition: 512,
  segment_bytes: 32 * 1024 * 1024,
  read_blocks: 1024,
  journal_entries: 64,
  shard_windows_soft: 1_800_000,
  shard_windows_hard: 2_000_000,
});
export const LANES = Object.freeze(["forward", "backfill"]);
export const STAGE = Object.freeze({ decoded: 1, reconciled: 2, finalized: 3 });
export const CRASH_AT = Object.freeze(["after_journal", "after_object_write", "before_enqueue", "before_sent_mark", "after_effect_before_ack"]);

/** The windows that the read pointer names. A window of a replaced generation is not among them. */
export const IN_VIEW = "EXISTS (SELECT 1 FROM history_view v WHERE v.chain = w.chain AND v.partition = w.partition AND v.generation = w.generation)";

export function createCore({ chain, db, r2, queues, journal, clock, budgets = BUDGETS, settings = SETTINGS, names = {}, production = [], crash = () => {}, newId = () => crypto.randomUUID() }) {
  for (const [role, name] of Object.entries(names)) if (production.includes(name)) throw new Refused("production_binding", { role, name });
  if (typeof chain !== "string" || !chain) throw new Refused("chain_required");
  for (const lane of LANES) if (!queues?.[lane]) throw new Refused("queue_required", { lane });
  if (queues.forward === queues.backfill) throw new Refused("backfill_shares_queue");

  const one = (sql, ...b) => db.prepare(sql).bind(...b).first();
  const all = (sql, ...b) => db.prepare(sql).bind(...b).all().then((r) => r.results ?? []);
  const partitionOf = (n) => Math.floor(n / budgets.partition_blocks);
  const head = async () => {
    const h = await one("SELECT * FROM history_heads WHERE chain = ?", chain);
    if (!h) throw new Refused("chain_not_started", { chain });
    return { ...h, frozen: h.frozen_json ? JSON.parse(h.frozen_json) : null };
  };
  const generationRow = (g) => one("SELECT * FROM history_generations WHERE chain = ? AND generation = ?", chain, g);
  const signal = (kind, detail) => db.prepare("INSERT INTO history_signals (chain, kind, detail_json, at) VALUES (?, ?, ?, ?)").bind(chain, kind, JSON.stringify(detail), clock()).run();

  /** Start a chain at a partition boundary. `anchor` is the hash of the block before it. */
  async function start({ start_block, anchor_hash }) {
    if (!Number.isSafeInteger(start_block) || start_block < 0 || start_block % budgets.partition_blocks) throw new Refused("not_a_partition_boundary", { start_block });
    if (!/^0x[0-9a-f]{64}$/.test(anchor_hash ?? "")) throw new Refused("anchor_required");
    const res = await db.batch([
      db.prepare("INSERT INTO history_heads (chain, start_block, current_generation, next_generation) VALUES (?, ?, 1, 2) ON CONFLICT DO NOTHING").bind(chain, start_block),
      db.prepare("INSERT INTO history_generations (chain, generation, lane, kind, state, from_block, anchor_hash) VALUES (?, 1, 'forward', 'forward', 'current', ?, ?) ON CONFLICT DO NOTHING").bind(chain, start_block, anchor_hash),
    ]);
    if (!res[0].meta.changes) throw new Refused("chain_already_started", { chain });
  }

  // ---- lanes ----
  async function acquire(lane, holder) {
    if (!LANES.includes(lane)) throw new Refused("invalid_lane", { lane });
    const now = clock(), until = now + settings.lease_ms;
    const row = await one(
      `INSERT INTO history_lanes (chain, lane, holder, fence, expires_at) VALUES (?, ?, ?, 1, ?)
       ON CONFLICT (chain, lane) DO UPDATE SET holder = excluded.holder, fence = fence + 1, expires_at = excluded.expires_at, version = version + 1
       WHERE expires_at <= ? OR holder = excluded.holder
       RETURNING fence`, chain, lane, holder, until, now);
    if (!row) throw new Refused("lease_held", { lane });
    return { lane, holder, fence: row.fence };
  }
  async function renew(lease) {
    const now = clock();
    const r = await db.prepare("UPDATE history_lanes SET expires_at = ? WHERE chain = ? AND lane = ? AND holder = ? AND fence = ? AND expires_at > ?")
      .bind(now + settings.lease_ms, chain, lease.lane, lease.holder, lease.fence, now).run();
    if (!r.meta.changes) throw new Refused("expired_writer", { lane: lease.lane, fence: lease.fence });
  }
  /** The version this operation was planned on. Any other write before its commit makes it fail. */
  async function plan(lease) {
    const r = await one("SELECT version FROM history_lanes WHERE chain = ? AND lane = ? AND holder = ? AND fence = ? AND expires_at > ?", chain, lease.lane, lease.holder, lease.fence, clock());
    if (!r) throw new Refused("expired_writer", { lane: lease.lane, fence: lease.fence });
    return r.version;
  }
  /**
   * One atomic batch. `build(guard, binds)` returns the statements; each must
   * carry the guard. `when` adds conditions to the fenced UPDATE. `repair` lets
   * the repair of a released freeze through.
   */
  async function commit(lease, version, build, { repair = false, when = [] } = {}) {
    const id = newId();
    const extra = when.map((w) => ` AND ${w.sql}`).join("");
    const first = db.prepare(
      `UPDATE history_lanes SET commit_id = ?, version = version + 1
       WHERE chain = ? AND lane = ? AND holder = ? AND fence = ? AND expires_at > ? AND version = ?
         AND EXISTS (SELECT 1 FROM history_heads h WHERE h.chain = ? AND h.sealed = 0
                     AND (h.frozen_json IS NULL OR (? = 1 AND json_extract(h.frozen_json, '$.rewind_allowed') = 1)))${extra}`)
      .bind(id, chain, lease.lane, lease.holder, lease.fence, clock(), version, chain, repair ? 1 : 0, ...when.flatMap((w) => w.binds));
    const guard = "EXISTS (SELECT 1 FROM history_lanes WHERE chain = ? AND lane = ? AND commit_id = ?)";
    const res = await db.batch([first, ...build(guard, [chain, lease.lane, id])]);
    if (res[0].meta.changes) return res;
    const h = await head();
    if (h.frozen && !(repair && h.frozen.rewind_allowed)) throw new Refused("frozen", h.frozen);
    if (h.sealed) throw new Refused("sealed", { chain });
    await plan(lease);
    for (const w of when) if (!(await one(`SELECT 1 AS x WHERE ${w.sql}`, ...w.binds))) throw new Refused(w.code ?? "write_conflict", { lane: lease.lane });
    throw new Refused("write_conflict", { lane: lease.lane });
  }

  const tipOf = (g) => one("SELECT from_block, to_block, last_hash FROM history_windows WHERE chain = ? AND generation = ? ORDER BY from_block DESC LIMIT 1", chain, g);

  // ---- write path ----
  /** Persist one window of `generation`. Repeating a call after a crash is safe. */
  async function ingest(lease, { generation, from, to, units, filterVersion = "f1" }) {
    const version = await plan(lease);
    const h = await head();
    const gen = await generationRow(generation ?? h.current_generation);
    if (!gen || gen.lane !== lease.lane || !["building", "current"].includes(gen.state)) throw new Refused("stale_generation", { generation: generation ?? null, current: h.current_generation, state: gen?.state ?? null });
    const repair = gen.kind === "rewind" && gen.state === "building";
    if (h.frozen && !(repair && h.frozen.rewind_allowed)) throw new Refused("frozen", h.frozen);

    const facts = checkWindow({ from, to, units });
    const P = budgets.partition_blocks, size = to - from + 1, partition = partitionOf(from);
    if (size > budgets.window_blocks) throw new Refused("window_too_large", { size, max: budgets.window_blocks });
    if (partitionOf(to) !== partition) throw new Refused("crosses_partition", { from, to, boundary: (partition + 1) * P });
    if (gen.through_block != null && to > gen.through_block) throw new Refused("beyond_backfill", { to, through: gen.through_block });
    const seg = await encodeSegment({ chain, units, maxBytes: budgets.segment_bytes });

    const held = await one("SELECT * FROM history_windows WHERE chain = ? AND generation = ? AND from_block <= ? AND to_block >= ? ORDER BY from_block LIMIT 1", chain, gen.generation, to, from);
    if (held) {
      const same = held.from_block === from && held.to_block === to;
      if (same && held.digest === seg.digest && held.filter_version === filterVersion) {
        await send(held.op_id);
        await journal.delete(`${gen.generation}:${from}`);
        return { op_id: held.op_id, digest: held.digest, duplicate: true };
      }
      // Two answers for the same heights. Nothing here can tell which is right.
      const kind = !same ? "overlapping_window" : held.last_hash !== facts.last_hash || held.parent_hash !== facts.parent_hash ? "conflicting_duplicate"
        : held.filter_version !== filterVersion ? "filter_version_changed" : "conflicting_payload";
      const detail = { generation: gen.generation, range: [from, to], held_range: [held.from_block, held.to_block], held_hash: held.last_hash, incoming_hash: facts.last_hash, held_digest: held.digest, incoming_digest: seg.digest };
      await signal(kind, detail);
      throw new Refused(kind, detail);
    }
    const tip = await tipOf(gen.generation);
    const next = tip ? tip.to_block + 1 : gen.from_block;
    if (from !== next) throw new Refused("gap", { expected: next, got: from });
    const parent = tip ? tip.last_hash : gen.anchor_hash;
    if (facts.parent_hash !== parent) {
      const detail = { generation: gen.generation, at: from, held_hash: parent, incoming_parent: facts.parent_hash };
      await signal("fork_detected", detail);
      throw new Refused("fork_detected", detail);
    }
    // The rest of the partition has to fit in the windows that are left.
    const used = (await one("SELECT COUNT(*) AS n FROM history_windows WHERE chain = ? AND generation = ? AND partition = ?", chain, gen.generation, partition)).n;
    const rest = (partition + 1) * P - 1 - to;
    if (used + 1 + Math.ceil(rest / budgets.window_blocks) > budgets.windows_per_partition) throw new Refused("window_too_small", { used, rest, max: budgets.windows_per_partition });
    let rollover_due = false;
    if (from % P === 0) {
      const n = (await one("SELECT COUNT(*) AS n FROM history_windows")).n;
      if (n + budgets.windows_per_partition > budgets.shard_windows_hard) throw new Refused("rollover_required", { windows: n, max: budgets.shard_windows_hard });
      rollover_due = n + budgets.windows_per_partition > budgets.shard_windows_soft;
    }

    await journal.put(`${gen.generation}:${from}`, { generation: gen.generation, from, to, digest: seg.digest, at: clock() }, budgets.journal_entries);
    crash("after_journal");
    await r2.put(seg.key, seg.bytes, { onlyIf: { etagDoesNotMatch: "*" } });
    crash("after_object_write");

    const op_id = `${chain}:g${gen.generation}:${from}-${to}:${seg.digest}:${filterVersion}`;
    const ref = { chain, generation: gen.generation, block_hash: facts.last_hash, range: [from, to], filter_version: filterVersion, op_id, schema: "chain-history-segment/1" };
    await commit(lease, version, (guard, G) => [
      db.prepare(`INSERT INTO history_windows (chain, generation, from_block, to_block, partition, parent_hash, last_hash, digest, tx_count, receipt_count, log_count, filter_version, op_id)
                  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`)
        .bind(chain, gen.generation, from, to, partition, facts.parent_hash, facts.last_hash, seg.digest, facts.tx_count, facts.receipt_count, facts.log_count, filterVersion, op_id, ...G),
      db.prepare(`INSERT INTO history_outbox (op_id, chain, lane, ref_json, state) SELECT ?, ?, ?, ?, 'pending' WHERE ${guard}`).bind(op_id, chain, gen.lane, JSON.stringify(ref), ...G),
      db.prepare(`UPDATE history_generations SET revision = revision + 1 WHERE chain = ? AND generation = ? AND ${guard}`).bind(chain, gen.generation, ...G),
      ...(gen.state === "current" ? [db.prepare(`INSERT INTO history_view (chain, partition, generation) SELECT ?, ?, ? WHERE ${guard} ON CONFLICT (chain, partition) DO NOTHING`).bind(chain, partition, gen.generation, ...G)] : []),
    ], { repair, when: [{ sql: "EXISTS (SELECT 1 FROM history_generations WHERE chain = ? AND generation = ? AND state = ?)", binds: [chain, gen.generation, gen.state] }] });
    crash("before_enqueue");
    await send(op_id);
    await journal.delete(`${gen.generation}:${from}`);
    return { op_id, digest: seg.digest, duplicate: false, rollover_due };
  }

  /** Send one pending reference. A crash before the mark sends it twice, which the consumer absorbs. */
  async function send(op_id) {
    const p = await one("SELECT ref_json, lane FROM history_outbox WHERE op_id = ? AND state = 'pending'", op_id);
    if (!p) return false;
    const ref = JSON.parse(p.ref_json);
    for (const f of REF_FIELDS) if (!(f in ref)) throw new Refused("reference_incomplete", f);
    await queues[p.lane].send(ref);
    crash("before_sent_mark");
    await db.prepare("UPDATE history_outbox SET state = 'sent', sent_at = ? WHERE op_id = ? AND state = 'pending'").bind(clock(), op_id).run();
    return true;
  }

  /**
   * Repair after a crash, for one lane. Sends what was committed and never
   * sent, sends again what was sent long ago and never applied, clears journal
   * entries whose window is committed, and names the generations that are being
   * built, with the height each goes on from. Segments that no manifest names
   * are reported and kept.
   */
  async function recover(lease, { stuckMs = 3_600_000, limit = 500 } = {}) {
    await plan(lease);
    await db.prepare("UPDATE history_outbox SET state = 'pending' WHERE chain = ? AND lane = ? AND state = 'sent' AND sent_at <= ?").bind(chain, lease.lane, clock() - stuckMs).run();
    let sent = 0;
    for (const p of await all("SELECT op_id FROM history_outbox WHERE chain = ? AND lane = ? AND state = 'pending' ORDER BY rowid LIMIT ?", chain, lease.lane, limit)) if (await send(p.op_id)) sent += 1;
    const unfinished = [];
    for (const [key, e] of await journal.list()) {
      const g = await generationRow(e.generation);
      if (g && g.lane !== lease.lane) continue;
      const done = !g || !["building", "current"].includes(g.state) || await one("SELECT 1 AS x FROM history_windows WHERE chain = ? AND generation = ? AND from_block = ?", chain, e.generation, e.from);
      if (done) await journal.delete(key); else unfinished.push(e);
    }
    const orphans = [];
    let cursor;
    do {
      const page = await r2.list({ prefix: `segments/${chain}/`, cursor });
      const keys = page.objects.map((o) => o.key);
      const digests = keys.map((k) => k.slice(k.lastIndexOf("/") + 1, -".json.gz".length));
      const known = new Set((await all("SELECT DISTINCT digest FROM history_windows WHERE digest IN (SELECT value FROM json_each(?))", JSON.stringify(digests))).map((r) => r.digest));
      orphans.push(...keys.filter((_, i) => !known.has(digests[i])));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    const building = await all(`SELECT g.generation, g.kind, COALESCE((SELECT MAX(w.to_block) + 1 FROM history_windows w WHERE w.chain = g.chain AND w.generation = g.generation), g.from_block) AS next
                               FROM history_generations g WHERE g.chain = ? AND g.lane = ? AND g.state = 'building'`, chain, lease.lane);
    return { sent, unfinished, orphans, building };
  }

  return { chain, db, r2, queues, journal, clock, budgets, settings, crash, newId, one, all, head, generationRow, signal, partitionOf, start, acquire, renew, plan, commit, tipOf, ingest, send, recover };
}
