// Copyable client for the proposed Chain History contract (#1873). No service
// exists yet: run it against a fixture through `fetchImpl`.
// Keep the key in your own secret store, never in code, a URL or a chat.
//
//   const c = historyClient({ base: "https://history.invalid", key, chain: "1", fetchImpl });
//   const r = await c.receipt(hash);            // { kind: "value" | "absent" | "unknown", … }
//   for await (const t of c.transfers(address)) …

export class HistoryError extends Error {
  constructor(error) { super(error?.code || "error"); Object.assign(this, { code: error?.code, retryable: !!error?.retryable, missing: error?.missing || [] }); }
}

export function historyClient({ base, key, chain, fetchImpl = fetch }) {
  async function get(path) {
    const res = await fetchImpl(`${base}/v1/chains/${chain}${path}`, { headers: { authorization: `Bearer ${key}` } });
    const body = await res.json();
    if (res.status !== 200) throw new HistoryError(body.error);
    return body;
  }
  return {
    coverage: () => get("/coverage"),
    /** "absent" means it does not exist up to the checkpoint. "unknown" means nobody can say, and is never shown as absent. */
    async receipt(hash) {
      try {
        const b = await get(`/receipts/${hash}`);
        return b.data ? { kind: "value", value: b.data, checkpoint: b.meta.checkpoint } : { kind: "absent", checkpoint: b.meta.checkpoint };
      } catch (e) {
        if (e.code === "history_unavailable") return { kind: "unknown", missing: e.missing };
        throw e;
      }
    },
    /** Every transfer once, all read at one checkpoint. Throws rather than mix two checkpoints or two generations. */
    async *transfers(address, { kind, limit } = {}) {
      let cursor = null, first = null;
      do {
        const q = new URLSearchParams({ ...(kind ? { kind } : {}), ...(limit ? { limit: String(limit) } : {}), ...(cursor ? { cursor } : {}) });
        const b = await get(`/addresses/${address}/transfers${q.size ? "?" + q : ""}`), at = `${b.meta.generation}:${b.meta.checkpoint.hash}`;
        if (first !== null && at !== first) throw new HistoryError({ code: "checkpoint_moved" });
        first = at;
        yield* b.data;
        cursor = b.page.next_cursor;
      } while (cursor);
    },
  };
}
