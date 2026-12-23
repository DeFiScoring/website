// INT-040 probe: a value aged exactly stale_after is fresh (owner decision on #759).
export default async function probe({ load, input }) {
  const { freshness, budgetFor } = await load("worker/lib/freshness.js");
  const b = budgetFor(input.dataset);
  const now = Date.parse(input.now);
  return input.offsets_ms.map((off) => {
    const r = freshness(input.dataset, new Date(now - b.stale_after_ms - off).toISOString(), now);
    return { offset_ms: off, freshness: r.freshness };
  });
}
