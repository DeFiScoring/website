// Stored history as one source of the gateway (#1881)
//
//   reader  blocks({ from, to, pin }), transaction(hash)          #1879
//   index   blockByHash(hash, pin) → { number } | { number: null }  #1880
//           logs({ from, to, block_hash?, addresses, topics, limit, after, pin }) → { data, next, generation }
//           transfers({ address, kinds, from, to, limit, after, pin }) → the same
//   state   read({ what, address, slot, height, pin }) → { data, generation }
//
// pin: { generation, checkpoint }. The store numbers its generations; customers
// see gen_<number>, and only this file translates. Each part answers at that checkpoint and in
// that generation, or refuses. A missing part is not switched on. It never
// turns into an empty answer.
import { refuse } from "./request.js";

const part = (p, name) => (typeof p?.[name] === "function" ? p[name].bind(p) : refuse("not_enabled"));

/** head() and coverage() of one chain from its store. */
export function storeChain({ reader }) {
  const coverage = async () => { const c = await reader.coverage(); return { ...c, generation: "gen_" + c.generation }; };
  return { coverage, head: async () => { const { generation, checkpoint } = await coverage(); return { generation, checkpoint }; } };
}
export function storeSource({ id, source, artifact = null, reader, index = null, state = null }) {
  async function block(height, op, pin) {
    const r = await part(reader, "blocks")({ from: height, to: height, pin }), u = r.data[0];
    if (!u) refuse("inconsistent_source");
    return { generation: r.generation, value: { data: { block: u.block, ...(op.full ? { transactions: u.transactions } : {}) } } };
  }
  return {
    id, source, artifact,
    async read(op, ctx) {
      const { after } = ctx, pin = { ...ctx.pin, generation: ctx.pin.generation.slice(4) }, r = await ask(op, pin, after);
      return { ...r, generation: "gen_" + r.generation };
    },
  };
  async function ask(op, pin, after) {
    switch (op.kind) {
      case "block": {
        if (op.hash === undefined) return block(op.height, op, pin);
        const r = await part(index, "blockByHash")(op.hash, pin);
        return r.number === null ? { generation: r.generation, value: { data: null } } : block(Number(r.number), op, pin);
      }
      case "transaction": case "receipt": {
        const r = await part(reader, "transaction")(op.hash);
        return { generation: r.generation, value: { data: r.data && r.data[op.kind] } };
      }
      case "logs": case "transfers": { const r = await part(index, op.kind)({ ...op, after, pin }); return { generation: r.generation, value: { data: r.data, next: r.next } }; }
      default: { const r = await part(state, "read")({ what: op.what, address: op.address, slot: op.slot, height: op.height, pin }); return { generation: r.generation, value: { data: r.data } }; }
    }
  }
}
