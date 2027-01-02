// Separate capacity on one node (#1875). Each pool has its own slots and none
// borrows from another, so backfill and customers can never take a slot that
// scoring needs. An idle slot is the price of that.
export function createPools(sizes, sessionLimit) {
  const names = Object.keys(sizes);
  const total = names.reduce((n, k) => n + sizes[k], 0);
  if (!names.length || !names.every((k) => Number.isSafeInteger(sizes[k]) && sizes[k] > 0)) throw new TypeError("every pool needs a whole number of slots above 0");
  if (!(total <= sessionLimit)) throw new RangeError(`the pools need ${total} slots and a session has ${sessionLimit}`);
  const used = new Map(names.map((k) => [k, 0]));
  return {
    /** A function that gives the slot back, or null when this pool is full or unknown. */
    take(pool) {
      if (!used.has(pool) || used.get(pool) >= sizes[pool]) return null;
      used.set(pool, used.get(pool) + 1);
      let held = true;
      return () => { if (held) { held = false; used.set(pool, used.get(pool) - 1); } };
    },
    inUse: () => Object.fromEntries(used),
  };
}
