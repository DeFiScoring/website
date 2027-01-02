/* Chain History store, reads (#1879).
 *
 * Serves only windows that are final, at or below the published checkpoint,
 * and named by the read pointer. Codes are those of the contract (#1873). What
 * is not covered is refused with its gaps and never answered as empty.
 * Keys, rights, pages and prices belong to other parts.
 */
import { Refused } from "../../../worker/lib/chain/ingest-outbox.js";
import { readSegment } from "./segment.js";
import { BUDGETS, IN_VIEW } from "./core.js";

/** A window is stored only whole, so these five always have the same ranges. State and transfers have none here. */
export const METHODS = Object.freeze(["headers", "bodies", "transactions", "receipts", "logs"]);
const SERVED = `w.chain = h.chain AND w.stage = 3 AND w.to_block <= h.published_number AND ${IN_VIEW}`;

export function createReader({ chain, db, r2, budgets = BUDGETS }) {
  const all = (sql, ...b) => db.prepare(sql).bind(...b).all().then((r) => r.results ?? []);

  /** Head and windows in one statement, so that a switch cannot fall between them. */
  async function served(from, to) {
    const rows = await all(
      `SELECT h.current_generation, h.published_number, h.published_hash, w.from_block, w.to_block, w.digest
       FROM history_heads h LEFT JOIN history_windows w ON ${SERVED} AND w.from_block <= ? AND w.to_block >= ?
       WHERE h.chain = ? ORDER BY w.from_block`, to, from, chain);
    if (!rows.length) throw new Refused("chain_not_supported", { chain });
    const h = rows[0];
    return {
      generation: String(h.current_generation),
      checkpoint: h.published_number == null ? null : { number: String(h.published_number), hash: h.published_hash },
      windows: rows.filter((r) => r.digest),
    };
  }
  function gaps(windows, from, to) {
    const out = [];
    let next = from;
    for (const w of windows) {
      if (w.from_block > next) out.push([next, w.from_block - 1]);
      next = Math.max(next, w.to_block + 1);
    }
    if (next <= to) out.push([next, to]);
    return out.map(([a, b]) => ({ from: String(a), to: String(b) }));
  }
  /** A later page is read at the checkpoint and generation of the first one, or not at all. */
  function pinned(view, pin) {
    if (!view.checkpoint) throw new Refused("history_unavailable", { missing: [] });
    if (pin && (pin.generation !== view.generation || BigInt(pin.checkpoint.number) > BigInt(view.checkpoint.number))) throw new Refused("generation_replaced", { generation: view.generation });
  }

  /** The blocks of a range, with bodies and receipts. */
  async function blocks({ from, to, pin = null }) {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) throw new Refused("invalid_params", { from, to });
    const view = await served(from, to);
    pinned(view, pin);
    if (BigInt(to) > BigInt(pin?.checkpoint.number ?? view.checkpoint.number)) throw new Refused("height_not_final", { checkpoint: view.checkpoint });
    const missing = gaps(view.windows, from, to);
    if (missing.length) throw new Refused("history_unavailable", { missing });
    const data = [];
    for (const w of view.windows) for (const u of await readSegment({ r2, chain, digest: w.digest, maxBytes: budgets.segment_bytes })) {
      const n = Number(u.block.number);
      if (n >= from && n <= to) data.push(u);
    }
    // A freeze or a switch while the segments were read makes the answer old.
    pinned(await served(to, to), { generation: view.generation, checkpoint: { number: String(to) } });
    return { data, checkpoint: pin?.checkpoint ?? view.checkpoint, generation: view.generation };
  }

  /** One transaction with its receipt. `null` only when the whole history up to the checkpoint was searched. */
  async function transaction(hash) {
    const rows = await all(
      `SELECT w.digest, i.block_number, i.position, h.current_generation, h.published_number, h.published_hash FROM history_index i
       JOIN history_heads h ON h.chain = i.chain
       JOIN history_windows w ON ${SERVED} AND w.generation = i.generation AND i.block_number BETWEEN w.from_block AND w.to_block
       WHERE i.chain = ? AND i.tx_hash = ?`, chain, hash);
    if (!rows.length) {
      const c = await coverage();
      if (!c.checkpoint || c.methods.transactions.gaps.length) throw new Refused("history_unavailable", { missing: c.methods.transactions.gaps });
      return { data: null, absence: { searched: { from: "0", to: c.checkpoint.number } }, checkpoint: c.checkpoint, generation: c.generation };
    }
    const [r] = rows, view = { generation: String(r.current_generation), checkpoint: { number: String(r.published_number), hash: r.published_hash } };
    const u = (await readSegment({ r2, chain, digest: r.digest, maxBytes: budgets.segment_bytes })).find((x) => Number(x.block.number) === r.block_number);
    pinned(await served(r.block_number, r.block_number), { generation: view.generation, checkpoint: { number: String(r.block_number) } });
    return { data: { transaction: u.transactions[r.position], receipt: u.receipts[r.position] }, ...view };
  }

  /** Per method the ranges that are served and the gaps. Together they fill 0 to the checkpoint. */
  async function coverage() {
    const { checkpoint, generation } = await served(-1, -1);
    if (!checkpoint) return { checkpoint, generation, methods: Object.fromEntries(METHODS.map((m) => [m, { ranges: [], gaps: [] }])) };
    const view = await served(0, Number(checkpoint.number));
    if (!view.checkpoint) return coverage();
    const end = Number(view.checkpoint.number), ranges = [];
    for (const w of view.windows) {
      const last = ranges.at(-1);
      if (last && last[1] + 1 === w.from_block) last[1] = w.to_block; else ranges.push([w.from_block, w.to_block]);
    }
    const one = () => ({ ranges: ranges.map(([a, b]) => ({ from: String(a), to: String(b) })), gaps: gaps(view.windows, 0, end) });
    return { checkpoint: view.checkpoint, generation: view.generation, methods: Object.fromEntries(METHODS.map((m) => [m, one()])) };
  }

  return { blocks, transaction, coverage };
}
