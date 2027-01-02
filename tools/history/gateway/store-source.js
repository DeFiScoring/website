// Stored history as one source of the gateway (#1881)
//
//   reader  head(), coverage(), blocks({ from, to, pin }), transaction(hash)   #1879
//   index   blockByHash(hash, pin) → { number } | { number: null, absence }    #1880
//           logs({ from, to, block_hash?, addresses, topics, limit, after, pin }) → { data, next }
//           transfers({ address, kinds, from, to, limit, after, pin }) → the same
//   state   read({ what, address, slot, height, pin }) → { data }
//
// pin: { generation, checkpoint }. Each answer also has the `generation` and the
// `checkpoint` that it was given under, and an absence says how far it searched
// (`absence.searched`). The gateway compares them with the pin: a store that
// froze meanwhile cannot vouch for what lies above. A missing part is not
// switched on. It never turns into an empty answer.
//
// live: true, or artifact: (op) → what the stored thing says about itself, with
// its parts. A source that says neither is refused by the rights gate.
import { refuse } from "./request.js";

const under = (r) => ({ generation: r.generation, checkpoint: r.checkpoint, searched: r.absence?.searched });
const part = (p, name) => (typeof p?.[name] === "function" ? p[name].bind(p) : refuse("not_enabled"));

/** head() and coverage() of one chain from its store. */
export function storeChain({ reader }) {
  return { coverage: () => reader.coverage(), head: () => reader.head() };
}
export function storeSource({ id, source, live, artifact = null, reader, index = null, state = null }) {
  async function block(height, op, pin) {
    const r = await part(reader, "blocks")({ from: height, to: height, pin }), u = r.data[0];
    if (!u) refuse("inconsistent_source");
    return { ...under(r), value: { data: { block: u.block, ...(op.full ? { transactions: u.transactions } : {}) } } };
  }
  return {
    id, source, live, artifact,
    read: (op, { pin, after }) => ask(op, pin, after),
  };
  async function ask(op, pin, after) {
    switch (op.kind) {
      case "block": {
        if (op.hash === undefined) return block(op.height, op, pin);
        const r = await part(index, "blockByHash")(op.hash, pin);
        return r.number === null ? { ...under(r), value: { data: null } } : block(Number(r.number), op, pin);
      }
      case "transaction": case "receipt": {
        const r = await part(reader, "transaction")(op.hash);
        const found = r.data && r.data[op.kind];
        // It became final after the checkpoint was read. The next request sees it.
        if (found && BigInt(found.block_number) > BigInt(pin.checkpoint.number)) refuse("source_unavailable");
        return { ...under(r), value: { data: found } };
      }
      case "logs": case "transfers": {
        // The height of a block asked for by its hash: without it nobody can tell whether that block was checked.
        if (op.block_hash) {
          const b = await part(index, "blockByHash")(op.block_hash, pin);
          if (b.number === null) refuse("history_unavailable");
          const r = await part(index, "logs")({ ...op, after, pin });
          return { ...under(r), value: { data: r.data, next: r.next, height: String(b.number) } };
        }
        const r = await part(index, op.kind)({ ...op, after, pin }); return { ...under(r), value: { data: r.data, next: r.next } }; }
      default: { const r = await part(state, "read")({ what: op.what, address: op.address, slot: op.slot, height: op.height, pin }); return { ...under(r), value: { data: r.data } }; }
    }
  }
}
