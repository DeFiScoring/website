// Chain History index, connection to stored history (#1880 on #1879). Design: docs/architecture/history-index.md.
//
// The index never decides what is final, which branch is right or what is missing. It follows the
// reader of tools/history/store: its checkpoint, its generation and its gaps.

import { appendBlocks, emptyManifest, fillGap, INDEX_SCHEMA, skipTo } from "./index-build.mjs";

// What a read behind a pin is refused with when the history changed: replaced or taken back, or nothing served any more.
const MOVED = new Set(["generation_replaced", "history_unavailable"]);

/** Index objects in an R2 bucket. An object is named by its content, so one that is there is only written again when it is damaged. */
export function bucketStore(r2) {
  return {
    async put(key, bytes) {
      if (await r2.put(key, bytes, { onlyIf: { etagDoesNotMatch: "*" } })) return;
      const there = await r2.get(key);
      if (!there || !Buffer.from(await there.arrayBuffer()).equals(bytes)) await r2.put(key, bytes);
    },
    async getRange(key, offset, length) { const o = await r2.get(key, { range: { offset, length } }); return o ? Buffer.from(await o.arrayBuffer()) : null; },
  };
}

/** The parts of `ranges` that no run covers, the newest first. */
function unindexed(runs, ranges) {
  const out = [];
  for (const r of ranges) {
    let at = Number(r.from); const to = Number(r.to);
    for (const run of runs) { if (run.to < at || run.from > to) continue; if (run.from > at) out.push([at, run.from - 1]); at = run.to + 1; }
    if (at <= to) out.push([at, to]);
  }
  return out.reverse();
}

/**
 * Brings the index as far as the stored history goes, and returns { manifest, state, blocks }.
 *
 * - `current`: nothing is left to index. `behind`: `max_blocks` were read; call again with this manifest.
 * - `moved`: the history was replaced or taken back during the run. The manifest is the one given; call again.
 * - `unavailable`: the history serves nothing now.
 *
 * One manifest has one writer. Saving it is the caller's, and only a saved manifest is served.
 *
 * @param history  (chain) → its reader of the store: head(), coverage(), blocks({ from, to, pin }). Every chain begins with
 *                 gen_1, so a generation does not say which chain it belongs to
 * @param manifest the saved one of this chain, or null. One of another generation or form is not continued
 */
export async function syncIndex({ chain, history, store, manifest = null, options = {}, batch = 256, max_blocks = Infinity }) {
  const source = history(chain);
  if (!source) throw new Error(`history-index: no history for chain ${chain}`);
  if (manifest && manifest.chain !== chain) throw new Error("history-index: this manifest belongs to another chain");
  const view = await source.coverage(), { checkpoint, generation } = view;
  if (!checkpoint) return { manifest, state: "unavailable", blocks: 0 };
  // Blocks come with their transactions and receipts, so one method speaks for all.
  const ranges = view.methods.receipts.ranges, pin = { generation, checkpoint }, newest = Number(ranges.at(-1).from);
  let m = manifest?.generation === generation && manifest.schema === INDEX_SCHEMA ? manifest : emptyManifest({ chain, generation, start: newest, ...options }), blocks = 0;
  const read = async (from, to) => { const { data } = await source.blocks({ from, to, pin }); blocks += data.length; return data; };
  const room = (from, to) => Math.min(to, from + batch - 1, from + max_blocks - blocks - 1);
  try {
    // New blocks first: they are what most callers ask for.
    while (m.next <= Number(checkpoint.number)) {
      if (blocks >= max_blocks) return { manifest: m, state: "behind", blocks };
      // A freeze can have held the checkpoint below a gap when this index began. What lies between comes with the older ranges.
      if (m.next < newest) m = skipTo(m, newest);
      m = await appendBlocks({ store, manifest: m, blocks: await read(m.next, room(m.next, Number(checkpoint.number))) });
    }
    for (const [from, to] of unindexed(m.runs, ranges)) for (let at = from; at <= to;) {
      if (blocks >= max_blocks) return { manifest: m, state: "behind", blocks };
      const end = room(at, to);
      m = await fillGap({ store, manifest: m, blocks: await read(at, end) });
      at = end + 1;
    }
  } catch (e) {
    if (MOVED.has(e.code)) return { manifest, state: "moved", blocks };
    throw e;
  }
  return { manifest: m, state: "current", blocks };
}

/**
 * `current` for the index reader. A manifest is served only while the history serves the same
 * generation, and never above the history's checkpoint. Otherwise the answer is `source_unavailable`.
 * `history` is (chain) → its reader, as in syncIndex.
 */
export function followHistory({ history, load }) {
  return async (chain) => {
    const m = await load(chain);
    if (!m?.checkpoint) return m;
    const source = history(chain);
    if (!source) return { ...m, checkpoint: null };
    const { generation, checkpoint } = await source.head();
    if (!checkpoint || generation !== m.generation) return { ...m, checkpoint: null };
    return Number(checkpoint.number) < Number(m.checkpoint.number) ? { ...m, checkpoint } : m;
  };
}
