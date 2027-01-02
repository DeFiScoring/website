/* Chain History store, reads (#1879).
 *
 * Serves only windows that are final, at or below the published checkpoint,
 * and named by the read pointer. Codes are those of the contract (#1873). What
 * is not covered is refused with its gaps and never answered as empty.
 * Keys, rights, pages and prices belong to other parts.
 *
 * Each answer is decided by one statement. Two reads of a moving database could
 * call a transaction absent that was published between them.
 */
import { Refused } from "../../../worker/lib/chain/ingest-outbox.js";
import { readSegment } from "./segment.js";
import { BUDGETS, IN_VIEW } from "./core.js";

/** A window is stored only whole, so these five always have the same ranges. */
export const METHODS = Object.freeze(["headers", "bodies", "transactions", "receipts", "logs"]);
/** Methods of the contract that other parts answer (#1880). Here each is one gap. */
export const ELSEWHERE = Object.freeze(["transfers.native", "transfers.erc20", "transfers.erc721", "transfers.erc1155", "state"]);
const SERVED = `w.chain = h.chain AND w.stage = 3 AND w.to_block <= h.published_number AND ${IN_VIEW}`;

/** A stored object that is gone or damaged, in the codes of the contract. */
const PUBLIC = { segment_missing: "source_unavailable", segment_too_large: "source_unavailable", segment_damaged: "inconsistent_source" };

export function createReader({ chain, db, r2, budgets = BUDGETS }) {
  const all = (sql, ...b) => db.prepare(sql).bind(...b).all().then((r) => r.results ?? []);
  const viewOf = (h) => ({
    generation: `gen_${h.served_generation}`,
    checkpoint: h.published_number == null ? null : { number: String(h.published_number), hash: h.published_hash },
  });
  async function open(digest) {
    try { return await readSegment({ r2, chain, digest, maxBytes: budgets.segment_bytes }); } catch (e) {
      if (e instanceof Refused && PUBLIC[e.code]) throw new Refused(PUBLIC[e.code], { cause: e.code, digest });
      throw e;
    }
  }

  /** Head and windows in one statement, so that a switch cannot fall between them. */
  async function served(from, to) {
    const rows = await all(
      `SELECT h.served_generation, h.published_number, h.published_hash, w.from_block, w.to_block, w.digest
       FROM history_heads h LEFT JOIN history_windows w ON ${SERVED} AND w.from_block <= ? AND w.to_block >= ?
       WHERE h.chain = ? ORDER BY w.from_block`, to, from, chain);
    if (!rows.length) throw new Refused("chain_not_supported", { chain });
    return { ...viewOf(rows[0]), windows: rows.filter((r) => r.digest) };
  }
  /** What lies between ordered ranges `[from, to]` within `from..to`. */
  function gaps(ranges, from, to) {
    const out = [];
    let next = from;
    for (const [a, b] of ranges) {
      if (a > next) out.push([next, a - 1]);
      next = Math.max(next, b + 1);
    }
    if (next <= to) out.push([next, to]);
    return out.map(([a, b]) => ({ from: String(a), to: String(b), reason: "not_ingested" }));
  }
  const spans = (windows) => windows.map((w) => [w.from_block, w.to_block]);
  /** A later page is read at the checkpoint and generation of the first one, or not at all. */
  function pinned(view, pin) {
    if (!view.checkpoint) throw new Refused("history_unavailable", { missing: [] });
    if (pin && (pin.generation !== view.generation || BigInt(pin.checkpoint.number) > BigInt(view.checkpoint.number))) throw new Refused("generation_replaced", { generation: view.generation });
  }
  /** A freeze or a switch while a segment was read makes the answer old. */
  const still = async (view, n) => pinned(await served(n, n), { generation: view.generation, checkpoint: { number: String(n) } });

  /** The blocks of a range, with bodies and receipts. */
  async function blocks({ from, to, pin = null }) {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) throw new Refused("invalid_params", { from, to });
    if (to - from + 1 > budgets.read_blocks) throw new Refused("range_too_large", { max: budgets.read_blocks });
    const view = await served(from, to);
    pinned(view, pin);
    if (BigInt(to) > BigInt(pin?.checkpoint.number ?? view.checkpoint.number)) throw new Refused("height_not_final", { checkpoint: pin?.checkpoint ?? view.checkpoint });
    const missing = gaps(spans(view.windows), from, to);
    if (missing.length) throw new Refused("history_unavailable", { missing });
    const data = [];
    for (const w of view.windows) for (const u of await open(w.digest)) {
      const n = Number(u.block.number);
      if (n >= from && n <= to) data.push(u);
    }
    await still(view, to);
    return { data, checkpoint: pin?.checkpoint ?? view.checkpoint, generation: view.generation };
  }

  /**
   * One transaction with its receipt. `null` only when the whole history up to
   * the checkpoint was searched. Whether it is whole follows from the
   * generations: forward history is published without a gap, and a backfill is
   * attached only when it is whole. So an unknown hash does not read a window.
   */
  async function transaction(hash) {
    const rows = await all(
      `SELECT h.served_generation, h.published_number, h.published_hash, h.start_block, w.digest, i.block_number, i.position,
              (SELECT json_group_array(json_array(g.from_block, g.through_block)) FROM history_generations g WHERE g.chain = h.chain AND g.state = 'attached') AS filled
       FROM history_heads h
       LEFT JOIN history_index i ON i.chain = h.chain AND i.tx_hash = ?
       LEFT JOIN history_windows w ON ${SERVED} AND w.generation = i.generation
         AND w.from_block = (SELECT MAX(x.from_block) FROM history_windows x WHERE x.chain = i.chain AND x.generation = i.generation AND x.from_block <= i.block_number)
       WHERE h.chain = ?`, hash, chain);
    if (!rows.length) throw new Refused("chain_not_supported", { chain });
    const view = viewOf(rows[0]), r = rows.find((x) => x.digest);
    if (r) {
      const u = (await open(r.digest)).find((x) => Number(x.block.number) === r.block_number);
      await still(view, r.block_number);
      return { data: { transaction: u.transactions[r.position], receipt: u.receipts[r.position] }, absence: null, ...view };
    }
    pinned(view);
    const missing = gaps(JSON.parse(rows[0].filled).sort((a, b) => a[0] - b[0]), 0, rows[0].start_block - 1);
    if (missing.length) throw new Refused("history_unavailable", { missing });
    return { data: null, absence: { proven: true, searched: { from: "0", to: view.checkpoint.number } }, ...view };
  }

  /** Checkpoint and generation only, from one row. Ask before serving from a cache or an index: a freeze lowers the checkpoint at once. */
  async function head() {
    const [h] = await all("SELECT served_generation, published_number, published_hash FROM history_heads WHERE chain = ?", chain);
    if (!h) throw new Refused("chain_not_supported", { chain });
    return viewOf(h);
  }

  /**
   * Per method the ranges that are served and the gaps. Together they fill 0 to the checkpoint. `measured` is null:
   * it is the proof that a second source checked every block (#1874), and the store has none.
   */
  async function coverage() {
    const { checkpoint, generation, windows } = await served(0, Number.MAX_SAFE_INTEGER);
    const ranges = [];
    for (const [a, b] of spans(windows)) {
      const last = ranges.at(-1);
      if (last && last[1] + 1 === a) last[1] = b; else ranges.push([a, b]);
    }
    const row = (held) => ({ ranges: held.map(([a, b]) => ({ from: String(a), to: String(b) })), gaps: checkpoint ? gaps(held, 0, Number(checkpoint.number)) : [], measured: null });
    return { checkpoint, generation, methods: Object.fromEntries([...METHODS.map((m) => [m, row(ranges)]), ...ELSEWHERE.map((m) => [m, row([])])]) };
  }

  return { head, blocks, transaction, coverage };
}
