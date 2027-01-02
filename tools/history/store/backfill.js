/* Chain History store, the backfill runner (#1879).
 *
 * Each window goes through fork-recovery's `runRange`, which halves a range
 * that is too large, stops at a gap, and steps aside when forward ingestion
 * falls behind. The place to go on from is the last committed window, so an
 * interrupted run needs no checkpoint of its own and cannot disagree with one.
 */
import { Refused } from "../../../worker/lib/chain/ingest-outbox.js";
import { runRange } from "../../../worker/lib/chain/fork-recovery.js";

/**
 * `fetchRange(from, to)` resolves to `{ ok: true, units }` or `{ ok: false, error }`.
 * `headLag()` is how many blocks forward ingestion is behind. It asks before
 * every read; an unknown lag suspends the run.
 */
export async function runBackfill({ store, lease, generation, fetchRange, headLag, maxWindows = Infinity, maxCalls = 10_000 }) {
  const { core } = store;
  const g = await core.generationRow(generation);
  if (!g || g.kind !== "backfill" || g.state !== "building") throw new Refused("stale_generation", { generation });
  let calls = 0, windows = 0;
  for (;;) {
    const tip = await core.tipOf(generation);
    const from = tip ? tip.to_block + 1 : g.from_block;
    if (from > g.through_block) return { status: "complete", windows, calls };
    if (windows >= maxWindows) return { status: "suspended", reason: "window_budget", next: from, windows, calls };
    await core.renew(lease);
    const to = Math.min(g.through_block, from + core.budgets.window_blocks - 1, (core.partitionOf(from) + 1) * core.budgets.partition_blocks - 1);
    const units = [];
    const r = await runRange({
      from, to, headLag, maxCalls: maxCalls - calls, checkpoint: { next: from, hash: tip ? tip.last_hash : g.anchor_hash },
      fetchRange: async (a, b) => {
        const got = await fetchRange(a, b);
        return got.ok ? { ok: true, blocks: got.units.map((u) => ({ number: Number(u.block.number), hash: u.block.hash, parentHash: u.block.parent_hash, unit: u })) } : got;
      },
      sink: (blocks) => units.push(...blocks.map((b) => b.unit)),
    });
    calls += r.calls;
    if (r.status !== "complete") return { status: r.status, reason: r.reason, next: from, at: r.at ?? null, windows, calls };
    try {
      await core.ingest(lease, { generation, from, to, units });
    } catch (e) {
      if (!(e instanceof Refused) || ["expired_writer", "write_conflict"].includes(e.code)) throw e;
      return { status: "stopped", reason: e.code, next: from, at: e.detail?.at ?? null, windows, calls };
    }
    windows += 1;
  }
}
