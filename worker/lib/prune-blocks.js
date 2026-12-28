// Deletes in blocks, shared by the retention job and the stores that expire their own rows.

/** Rows one statement deletes, and the most one run deletes per table (#1732). */
export const PRUNE_BLOCK = 5000, PRUNE_CAP = 100000;

/**
 * Run one "DELETE … LIMIT ?" in blocks, so that no statement deletes without a bound.
 * The statements are written out in full: test/query-plans.mjs reads them.
 * { deleted, more, error? }: `more` when the cap stopped the run, so that rows may
 * be left for the next one. A failed block keeps the count of those before it.
 */
export async function pruneInBlocks(db, sql, binds, { block = PRUNE_BLOCK, cap = PRUNE_CAP } = {}) {
  let deleted = 0;
  try {
    while (deleted < cap) {
      const size = Math.min(block, cap - deleted);
      const r = await db.prepare(sql).bind(...binds, size).run();
      const n = r?.meta?.changes || 0;
      deleted += n;
      if (n < size) return { deleted, more: false };
    }
    return { deleted, more: true };
  } catch (error) { return { deleted, more: true, error }; }
}
