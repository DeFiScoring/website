/* Chain History store, generations (#1879): watermarks, finality, rewinds,
 * backfills, and the moves of the read pointer.
 *
 * A fork above the final height is repaired in a generation of its own: the
 * partition that holds the fork is copied up to the common ancestor, indexed
 * again, compared with an independent rebuild, and only then named by the read
 * pointer, in one batch. The replaced generation is kept and marked stale.
 * A disagreement about a final block stops every writer of the chain and takes
 * back what was served above the last height both sides agree on.
 */
import { Refused } from "../../../worker/lib/chain/ingest-outbox.js";
import { classifyFork, releaseReview } from "../../../worker/lib/chain/fork-recovery.js";
import { historyDigest, readSegment } from "./segment.js";
import { IN_VIEW, STAGE } from "./core.js";

const WALK = 64;

export function createGenerations(core) {
  const { chain, db, r2, one, all, clock, budgets, head, generationRow, plan, commit, tipOf, partitionOf } = core;
  const P = budgets.partition_blocks;

  /** The windows of one generation, or (null) the forward history that the read pointer names. */
  async function scope(generation) {
    if (generation == null) {
      const h = await head();
      return { sql: `w.chain = ? AND w.from_block >= ? AND ${IN_VIEW}`, binds: [chain, h.start_block], start: h.start_block };
    }
    const g = await generationRow(generation);
    if (!g) throw new Refused("unknown_generation", { generation });
    return { sql: "w.chain = ? AND w.generation = ?", binds: [chain, generation], start: g.from_block };
  }

  /** Contiguous height per stage. `start - 1` means none. */
  async function watermarks(generation = null) {
    const s = await scope(generation);
    const tip = (await one(`SELECT MAX(w.to_block) AS n FROM history_windows w WHERE ${s.sql}`, ...s.binds)).n ?? s.start - 1;
    const through = async (stage) => {
      const gap = (await one(`SELECT MIN(w.from_block) AS n FROM history_windows w WHERE ${s.sql} AND w.stage < ?`, ...s.binds, stage)).n;
      return gap == null ? tip : gap - 1;
    };
    const h = await head();
    const own = generation ?? h.current_generation;
    let received = tip;
    for (const [, e] of (await core.journal.list()).sort(([, a], [, b]) => a.from - b.from)) if (e.generation === own && e.from === received + 1) received = e.to;
    return {
      received, decoded: tip, reconciled: await through(STAGE.reconciled), finalized: await through(STAGE.finalized),
      published: generation == null ? h.published_number ?? s.start - 1 : null,
    };
  }

  /** The end of the last window in the read pointer that lies at or below `height`. */
  const boundary = (height) => one(`SELECT w.to_block, w.last_hash FROM history_windows w WHERE w.chain = ? AND w.to_block <= ? AND ${IN_VIEW} ORDER BY w.to_block DESC LIMIT 1`, chain, height);

  /**
   * Stop the chain. It needs no lease, because stopping must always be
   * possible. `ancestor` is the last height both sides agree on; without one,
   * nothing stays served.
   */
  async function freeze({ kind = "finalized_conflict", raised_by, ancestor = null, detail = {} }) {
    if (!raised_by) throw new Refused("raiser_required");
    const b = ancestor == null ? null : await boundary(ancestor);
    const body = { kind, raised_by, ancestor: b?.to_block ?? null, detail, at: clock(), rewind_allowed: false };
    const r = await db.prepare(
      `UPDATE history_heads SET frozen_json = ?,
         published_hash = CASE WHEN published_number <= ? THEN published_hash ELSE ? END,
         published_number = CASE WHEN published_number <= ? THEN published_number ELSE ? END
       WHERE chain = ? AND frozen_json IS NULL`)
      .bind(JSON.stringify(body), b?.to_block ?? -1, b?.last_hash ?? null, b?.to_block ?? -1, b?.to_block ?? null, chain).run();
    return { frozen: r.meta.changes > 0, ...body };
  }

  /**
   * Lift a freeze after a review by somebody else than who raised it.
   * `outcome` is `held_stands` (the source was wrong; go on) or `source_stands`
   * (the held branch is orphaned; only a rewind may write until it is switched).
   */
  async function releaseFreeze({ reviewer, decision, outcome, reason }) {
    const { frozen, frozen_json } = await head();
    if (!frozen) throw new Refused("not_frozen");
    if (!["held_stands", "source_stands"].includes(outcome) || !reason) throw new Refused("receipt_incomplete");
    const r = releaseReview(frozen, { reviewer, decision });
    if (!r.released) throw new Refused(r.reason);
    const next = outcome === "held_stands" ? null : JSON.stringify({ ...frozen, rewind_allowed: true });
    const res = await db.batch([
      db.prepare("UPDATE history_heads SET frozen_json = ? WHERE chain = ? AND frozen_json = ?").bind(next, chain, frozen_json),
      db.prepare("INSERT INTO history_receipts (chain, subject, actor, reason, outcome, at) VALUES (?, 'freeze', ?, ?, ?, ?)").bind(chain, reviewer, reason, outcome, clock()),
    ]);
    if (!res[0].meta.changes) throw new Refused("write_conflict");
    return { outcome };
  }

  /**
   * Mark reconciled windows as final, in order, as far as `height` and as long
   * as the source's final hash equals the held one. `hashAt(n)` resolves to
   * that hash or null. First the last final window is asked again.
   */
  async function finalize(lease, { generation = null, height, hashAt, limit = 500 }) {
    const version = await plan(lease);
    const s = await scope(generation);
    const gen = generation == null ? null : await generationRow(generation);
    if ((gen?.lane ?? "forward") !== lease.lane || (gen && gen.state !== "building")) throw new Refused("stale_generation", { generation });
    const finals = await all(`SELECT w.to_block, w.last_hash FROM history_windows w WHERE ${s.sql} AND w.stage = 3 AND w.to_block <= ? ORDER BY w.to_block DESC LIMIT ?`, ...s.binds, height, WALK);
    for (const [i, f] of finals.entries()) {
      const hash = await hashAt(f.to_block) ?? null;
      if (hash === f.last_hash) {
        if (i === 0) break;
        const detail = { range: [f.to_block + 1, finals[0].to_block] };
        const fz = await freeze({ raised_by: lease.holder, ancestor: gen ? gen.from_block - 1 : f.to_block, detail });
        throw new Refused("finalized_conflict", fz);
      }
      if (hash === null && i === 0) return { finalized: 0, reason: "final_hash_unknown", at: f.to_block };
      if (i === finals.length - 1) throw new Refused("finalized_conflict", await freeze({ raised_by: lease.holder, ancestor: gen ? gen.from_block - 1 : null, detail: { range: [null, finals[0].to_block] } }));
    }
    const ops = [];
    let reason = null, at = null;
    for (const w of await all(`SELECT w.op_id, w.to_block, w.last_hash, w.stage FROM history_windows w WHERE ${s.sql} AND w.stage < 3 ORDER BY w.from_block LIMIT ?`, ...s.binds, limit)) {
      if (w.to_block > height) break;
      if (w.stage !== STAGE.reconciled) { reason = "not_reconciled"; at = w.to_block; break; }
      const hash = await hashAt(w.to_block) ?? null;
      if (hash !== w.last_hash) { reason = hash ? "fork_detected" : "final_hash_unknown"; at = w.to_block; break; }
      ops.push(w.op_id);
    }
    if (reason === "fork_detected") await core.signal("fork_detected", { generation, at });
    if (ops.length) {
      await commit(lease, version, (guard, G) => [
        db.prepare(`UPDATE history_windows SET stage = 3 WHERE stage = 2 AND op_id IN (SELECT value FROM json_each(?)) AND ${guard}`).bind(JSON.stringify(ops), ...G),
      ], { repair: gen?.kind === "rewind" });
    }
    return { finalized: ops.length, reason, at };
  }

  /** Serve the history as far as it is final without a gap. */
  async function publish(lease) {
    if (lease.lane !== "forward") throw new Refused("wrong_lane");
    const version = await plan(lease);
    const h = await head();
    const wm = await watermarks();
    if (wm.finalized <= (h.published_number ?? h.start_block - 1)) return { published: h.published_number, moved: false };
    const b = await boundary(wm.finalized);
    await commit(lease, version, (guard, G) => [
      db.prepare(`UPDATE history_heads SET published_number = ?, published_hash = ? WHERE chain = ? AND ${guard}`).bind(b.to_block, b.last_hash, chain, ...G),
    ]);
    return { published: b.to_block, moved: true };
  }

  /** Name the fork that a new header shows, with fork-recovery's rules, and freeze if it reaches a final block. */
  async function classify({ incoming, source, raised_by, windows = 8 }) {
    const s = await scope(null);
    const held = (await all(`SELECT w.digest FROM history_windows w WHERE ${s.sql} ORDER BY w.from_block DESC LIMIT ?`, ...s.binds, windows)).reverse();
    if (!held.length) throw new Refused("nothing_held");
    const stored = [];
    for (const w of held) for (const u of await readSegment({ r2, chain, digest: w.digest, maxBytes: budgets.segment_bytes })) stored.push({ number: Number(u.block.number), hash: u.block.hash, parentHash: u.block.parent_hash });
    const seen = new Map();
    if (incoming) for (let n = stored[0].number; n < incoming.number; n++) seen.set(n, await source.header(n));
    const fork = classifyFork({ stored, incoming, source: { header: (n) => seen.get(n) ?? null }, finalized: (await watermarks()).finalized });
    if (fork.kind === "finalized_conflict") await freeze({ raised_by, ancestor: fork.ancestor, detail: { range: [fork.replaced[0].number, fork.replaced.at(-1).number] } });
    return fork;
  }

  const addGeneration = (guard, G, g) => [
    db.prepare(`INSERT INTO history_generations (chain, generation, lane, kind, base_generation, state, from_block, through_block, anchor_hash) SELECT ?, ?, ?, ?, ?, 'building', ?, ?, ? WHERE ${guard}`)
      .bind(chain, g.generation, g.lane, g.kind, g.base ?? null, g.from, g.through ?? null, g.anchor, ...G),
    db.prepare(`UPDATE history_heads SET next_generation = next_generation + 1 WHERE chain = ? AND ${guard}`).bind(chain, ...G),
  ];
  const numbered = (h) => ({ sql: "EXISTS (SELECT 1 FROM history_heads WHERE chain = ? AND next_generation = ? AND current_generation = ?)", binds: [chain, h.next_generation, h.current_generation] });
  const noOther = (kind) => ({ sql: "NOT EXISTS (SELECT 1 FROM history_generations WHERE chain = ? AND kind = ? AND state = 'building')", binds: [chain, kind], code: `${kind}_open` });

  /** Open the generation that replaces everything above `ancestor`. Nothing a reader sees changes. */
  async function openRewind(lease, { ancestor }) {
    if (lease.lane !== "forward") throw new Refused("wrong_lane");
    const version = await plan(lease);
    const h = await head();
    if (!Number.isSafeInteger(ancestor) || ancestor < h.start_block - 1) throw new Refused("invalid_ancestor", { ancestor: ancestor ?? null });
    if (h.frozen && !h.frozen.rewind_allowed) throw new Refused("frozen", h.frozen);
    if (h.frozen && h.frozen.ancestor != null && ancestor > h.frozen.ancestor) throw new Refused("invalid_ancestor", { ancestor, agreed: h.frozen.ancestor });
    const s = await scope(null);
    const final = await one(`SELECT w.from_block, w.to_block FROM history_windows w WHERE ${s.sql} AND w.to_block > ? AND w.stage = 3 ORDER BY w.from_block LIMIT 1`, ...s.binds, ancestor);
    if (final && !h.frozen) {
      const fz = await freeze({ raised_by: lease.holder, ancestor, detail: { range: [final.from_block, final.to_block] } });
      throw new Refused("finalized_conflict", fz);
    }
    const keptEnd = (await one(`SELECT MAX(w.to_block) AS n FROM history_windows w WHERE ${s.sql} AND w.to_block <= ?`, ...s.binds, ancestor)).n ?? h.start_block - 1;
    if (!(await one(`SELECT 1 AS x FROM history_windows w WHERE ${s.sql} AND w.to_block > ?`, ...s.binds, keptEnd))) throw new Refused("nothing_to_replace", { ancestor });
    const partition = partitionOf(keptEnd + 1), from = partition * P;
    const below = from > h.start_block ? await boundary(from - 1) : null;
    const anchor = below ? below.last_hash : (await one("SELECT anchor_hash FROM history_generations WHERE chain = ? AND generation = 1", chain)).anchor_hash;
    const generation = h.next_generation;
    const kept = (await all(`SELECT w.* FROM history_windows w WHERE ${s.sql} AND w.from_block >= ? AND w.to_block <= ? ORDER BY w.from_block`, ...s.binds, from, keptEnd)).map((w) => {
      const op_id = `${chain}:g${generation}:${w.from_block}-${w.to_block}:${w.digest}:${w.filter_version}`;
      return { ...w, op_id, ref: JSON.stringify({ chain, generation, block_hash: w.last_hash, range: [w.from_block, w.to_block], filter_version: w.filter_version, op_id, schema: "chain-history-segment/1" }) };
    });
    await commit(lease, version, (guard, G) => [
      ...addGeneration(guard, G, { generation, lane: "forward", kind: "rewind", base: h.current_generation, from, anchor }),
      db.prepare(`UPDATE history_generations SET revision = ? WHERE chain = ? AND generation = ? AND ${guard}`).bind(kept.length, chain, generation, ...G),
      db.prepare(`INSERT INTO history_windows (chain, generation, from_block, to_block, partition, parent_hash, last_hash, digest, tx_count, receipt_count, log_count, filter_version, op_id)
                  SELECT w.chain, ?, w.from_block, w.to_block, w.partition, w.parent_hash, w.last_hash, w.digest, w.tx_count, w.receipt_count, w.log_count, w.filter_version,
                         w.chain || ':g' || ? || ':' || w.from_block || '-' || w.to_block || ':' || w.digest || ':' || w.filter_version
                  FROM history_windows w WHERE ${s.sql} AND w.from_block >= ? AND w.to_block <= ? AND ${guard}`).bind(generation, String(generation), ...s.binds, from, keptEnd, ...G),
      db.prepare(`INSERT INTO history_outbox (op_id, chain, lane, ref_json, state) SELECT json_extract(value, '$[0]'), ?, 'forward', json_extract(value, '$[1]'), 'pending' FROM json_each(?) WHERE ${guard}`)
        .bind(chain, JSON.stringify(kept.map((w) => [w.op_id, w.ref])), ...G),
    ], { repair: true, when: [numbered(h), noOther("rewind")] });
    for (const w of kept) await core.send(w.op_id);
    return { generation, from, resume_from: keptEnd + 1, kept: kept.length };
  }

  /** Open a backfill of whole partitions that nothing serves yet, in a generation and a lane of its own. */
  async function openBackfill(lease, { from, to, anchor_hash }) {
    if (lease.lane !== "backfill") throw new Refused("wrong_lane");
    const version = await plan(lease);
    const h = await head();
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from || from % P || (to + 1) % P) throw new Refused("not_a_partition_boundary", { from, to });
    if (to >= h.start_block) throw new Refused("overlaps_forward", { to, start: h.start_block });
    if (!/^0x[0-9a-f]{64}$/.test(anchor_hash ?? "")) throw new Refused("anchor_required");
    const generation = h.next_generation;
    await commit(lease, version, (guard, G) => addGeneration(guard, G, { generation, lane: "backfill", kind: "backfill", from, through: to, anchor: anchor_hash }),
      { when: [{ sql: "EXISTS (SELECT 1 FROM history_heads WHERE chain = ? AND next_generation = ?)", binds: [chain, generation] }, noOther("backfill"), free(from, to)] });
    return { generation, from, to };
  }
  const free = (from, to) => ({ sql: "NOT EXISTS (SELECT 1 FROM history_view WHERE chain = ? AND partition BETWEEN ? AND ?)", binds: [chain, partitionOf(from), partitionOf(to)], code: "already_served" });

  /** The digest of what is stored: the segments as read back, with the index rows as they are in the database. */
  async function digestOfGeneration(generation) {
    const d = historyDigest();
    for (const w of await all("SELECT from_block, to_block, digest, stage FROM history_windows WHERE chain = ? AND generation = ? ORDER BY from_block", chain, generation)) {
      if (w.stage < STAGE.reconciled) throw new Refused("not_reconciled", { at: w.from_block });
      const rows = await all("SELECT tx_hash, block_number, position FROM history_index WHERE chain = ? AND generation = ? AND block_number BETWEEN ? AND ?", chain, generation, w.from_block, w.to_block);
      await d.add(await readSegment({ r2, chain, digest: w.digest, maxBytes: budgets.segment_bytes }), rows.map((r) => [r.tx_hash, r.block_number, r.position]));
    }
    return d.result();
  }

  const stillAt = (g) => ({ sql: "EXISTS (SELECT 1 FROM history_generations WHERE chain = ? AND generation = ? AND state = 'building' AND revision = ?)", binds: [chain, g.generation, g.revision] });
  async function candidate(generation, kind, independentDigest) {
    const g = await generationRow(generation);
    if (!g || g.kind !== kind || g.state !== "building") throw new Refused("stale_generation", { generation, state: g?.state ?? null });
    const digest = await digestOfGeneration(generation);
    if (digest !== independentDigest) throw new Refused("digest_mismatch", { generation });
    return { ...g, digest, tip: await tipOf(generation) };
  }

  /** Let the read pointer name the rewound generation: one batch for every partition it touches. */
  async function switchTo(lease, { generation, independentDigest }) {
    const version = await plan(lease);
    const h = await head();
    const g = await candidate(generation, "rewind", independentDigest);
    if (g.base_generation !== h.current_generation) throw new Refused("stale_candidate", { base: g.base_generation, current: h.current_generation });
    const wm = await watermarks(generation);
    if (h.published_number != null && wm.finalized < h.published_number && h.published_number >= g.from_block) throw new Refused("behind_published", { finalized: wm.finalized, published: h.published_number });
    if (!g.tip) throw new Refused("nothing_to_switch", { generation });
    // The checkpoint has to be a block of the new branch, at the end of one of its windows.
    const reaches = h.published_number != null && h.published_number >= g.from_block;
    const point = reaches ? await one("SELECT to_block, last_hash FROM history_windows WHERE chain = ? AND generation = ? AND to_block = ?", chain, generation, wm.finalized) : null;
    // Readers keep their pages unless a block they could have read was replaced. After a freeze that is assumed:
    // what was served above the agreed height is no longer on record as served.
    const replaced = !!h.frozen || (reaches && !!(await one(
      `SELECT 1 AS x FROM history_windows w WHERE w.chain = ? AND w.from_block >= ? AND w.to_block <= ? AND ${IN_VIEW}
         AND NOT EXISTS (SELECT 1 FROM history_windows n WHERE n.chain = w.chain AND n.generation = ? AND n.from_block = w.from_block AND n.digest = w.digest) LIMIT 1`,
      chain, g.from_block, h.published_number, generation)));
    await commit(lease, version, (guard, G) => [
      db.prepare(`DELETE FROM history_view WHERE chain = ? AND partition >= ? AND ${guard}`).bind(chain, partitionOf(g.from_block), ...G),
      db.prepare(`INSERT INTO history_view (chain, partition, generation) SELECT DISTINCT chain, partition, generation FROM history_windows WHERE chain = ? AND generation = ? AND ${guard}`).bind(chain, generation, ...G),
      db.prepare(`UPDATE history_generations SET state = 'stale' WHERE chain = ? AND generation = ? AND ${guard}`).bind(chain, g.base_generation, ...G),
      db.prepare(`UPDATE history_generations SET state = 'current', digest = ? WHERE chain = ? AND generation = ? AND ${guard}`).bind(g.digest, chain, generation, ...G),
      db.prepare(`UPDATE history_heads SET current_generation = ?, served_generation = ?, published_number = ?, published_hash = ?, frozen_json = NULL WHERE chain = ? AND ${guard}`)
        .bind(generation, replaced ? generation : h.served_generation, point?.to_block ?? h.published_number, point?.last_hash ?? h.published_hash, chain, ...G),
    ], { repair: true, when: [stillAt(g), { sql: "EXISTS (SELECT 1 FROM history_heads WHERE chain = ? AND current_generation = ? AND published_number IS ?)", binds: [chain, g.base_generation, h.published_number] }] });
    return { generation, replaced: g.base_generation, through: g.tip.to_block, served_changed: replaced };
  }

  /** Serve a finished backfill. It has to be whole, final, equal to an independent rebuild, and linked to its neighbours. */
  async function attach(lease, { generation, independentDigest }) {
    const version = await plan(lease);
    const g = await candidate(generation, "backfill", independentDigest);
    if (g.tip?.to_block !== g.through_block) throw new Refused("backfill_incomplete", { through: g.through_block, got: g.tip?.to_block ?? null });
    if ((await watermarks(generation)).finalized !== g.through_block) throw new Refused("not_finalized", { generation });
    const at = (sql, n) => one(`SELECT w.parent_hash, w.last_hash FROM history_windows w WHERE w.chain = ? AND ${sql} = ? AND ${IN_VIEW}`, chain, n);
    const above = await at("w.from_block", g.through_block + 1), below = await at("w.to_block", g.from_block - 1);
    const h = await head();
    const anchor = g.through_block + 1 === h.start_block ? (await generationRow(1)).anchor_hash : above?.parent_hash;
    if ((anchor && anchor !== g.tip.last_hash) || (below && below.last_hash !== g.anchor_hash)) throw new Refused("unlinked_branch", { generation });
    await commit(lease, version, (guard, G) => [
      db.prepare(`INSERT INTO history_view (chain, partition, generation) SELECT DISTINCT chain, partition, generation FROM history_windows WHERE chain = ? AND generation = ? AND ${guard}`).bind(chain, generation, ...G),
      db.prepare(`UPDATE history_generations SET state = 'attached', digest = ? WHERE chain = ? AND generation = ? AND ${guard}`).bind(g.digest, chain, generation, ...G),
    ], { when: [stillAt(g), free(g.from_block, g.through_block)] });
    return { generation, from: g.from_block, through: g.through_block };
  }

  /** Give up a generation that is being built. Its rows stay; its late messages do nothing. */
  async function abandon(lease, { generation }) {
    const version = await plan(lease);
    const g = await generationRow(generation);
    if (!g || g.state !== "building" || g.lane !== lease.lane) throw new Refused("stale_generation", { generation });
    await commit(lease, version, (guard, G) => [
      db.prepare(`UPDATE history_generations SET state = 'abandoned' WHERE chain = ? AND generation = ? AND ${guard}`).bind(chain, generation, ...G),
    ], { repair: true, when: [stillAt(g)] });
  }

  /**
   * Close this database for the chain, at a partition boundary that is final
   * and served, so that no later reorganization can cross into the next one.
   * Returns what the next database has to be started with.
   */
  async function seal(lease) {
    if (lease.lane !== "forward") throw new Refused("wrong_lane");
    const version = await plan(lease);
    const h = await head(), wm = await watermarks();
    if ((wm.decoded + 1) % P || wm.received !== wm.decoded || wm.decoded < h.start_block || h.published_number !== wm.decoded) throw new Refused("not_sealable", { ...wm, boundary: (wm.decoded + 1) % P === 0 });
    await commit(lease, version, (guard, G) => [db.prepare(`UPDATE history_heads SET sealed = 1 WHERE chain = ? AND ${guard}`).bind(chain, ...G)],
      { when: [{ sql: "NOT EXISTS (SELECT 1 FROM history_generations WHERE chain = ? AND state = 'building')", binds: [chain], code: "generation_open" }] });
    return { start_block: h.published_number + 1, anchor_hash: h.published_hash };
  }

  return { watermarks, freeze, releaseFreeze, finalize, publish, classify, openRewind, openBackfill, digestOfGeneration, switchTo, attach, abandon, seal };
}
