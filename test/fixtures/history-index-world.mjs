// An invented chain for the Chain History index (#1880), and what really happened on it.
// The world first decides the movements and only then writes them as transactions and
// logs, so its answers come from the decision and not from decoding.
import { createHash } from "node:crypto";

export const sha = (...x) => createHash("sha256").update(x.join("|")).digest("hex");
export const hash = (...x) => "0x" + sha(...x);
export const account = (n) => "0x" + n.toString(16).padStart(2, "0").repeat(20);
export const ZERO = account(0), USERS = [1, 2, 3, 4, 5, 6].map(account), COIN = account(0xc1), COIN2 = account(0xc2), ART = account(0xd1), MULTI = account(0xe1), BUSY = account(0xf1), MADE = account(0x99);
export const MAX256 = (2n ** 256n - 1n).toString();
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", SINGLE = "0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62", BATCH = "0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb";
export const OTHER = hash("Other"), TICK = hash("Tick");
const w = (v) => BigInt(v).toString(16).padStart(64, "0"), topic = (a) => "0x" + w(a);

export const erc20 = (token, from, to, amount) => ({ address: token, topics: [TRANSFER, topic(from), topic(to)], data: "0x" + w(amount), moves: [{ kind: "erc20", from, to, token_id: null, amount }] });
export const erc721 = (token, from, to, id) => ({ address: token, topics: [TRANSFER, topic(from), topic(to), topic(id)], data: "0x", moves: [{ kind: "erc721", from, to, token_id: id, amount: "1" }] });
export const single = (from, to, id, amount) => ({ address: MULTI, topics: [SINGLE, topic(from), topic(from), topic(to)], data: "0x" + w(id) + w(amount), moves: [{ kind: "erc1155", from, to, token_id: id, amount }] });
export const batch = (from, to, pairs) => ({ address: MULTI, topics: [BATCH, topic(from), topic(from), topic(to)], data: "0x" + w(64) + w(96 + pairs.length * 32) + w(pairs.length) + pairs.map(([id]) => w(id)).join("") + w(pairs.length) + pairs.map(([, v]) => w(v)).join(""),
  moves: pairs.map(([token_id, amount]) => ({ kind: "erc1155", from, to, token_id, amount })) });
export const event = (address, topics, data = "0x") => ({ address, topics, data, moves: [] });

/**
 * plan(n) → the transactions of block n: [{ from, to, value?, input?, failed?, old?, logs? }].
 * `branch(n)` names the fork that block n belongs to.
 */
export function createWorld({ chain = "1", plan, branch = () => "main" }) {
  const bh = (n) => (n < 0 ? "0x" + "0".repeat(64) : hash(chain, branch(n), "block", n)), made = new Map();
  function at(n) {
    if (made.has(n)) return made.get(n);
    const number = String(n), block_hash = bh(n), timestamp = String(1_700_000_000 + n * 12), transactions = [], receipts = [], moves = [], logs = [];
    plan(n).forEach((t, i) => {
      const h = hash(chain, branch(n), "tx", n, i), here = { block_number: number, block_hash, transaction_hash: h, transaction_index: String(i) }, value = t.value ?? "0", own = [];
      const move = (m, log, sub) => moves.push({ block: n, tx: i, log, sub, hash: h, token: log === null ? null : logs.at(-1).address, ...m });
      if (!t.failed && !t.old && (value !== "0" || (t.to && !t.input))) move({ kind: "native", from: t.from, to: t.to ?? MADE, token_id: null, amount: value }, null, 0);
      for (const { moves: stated, ...l } of t.failed ? [] : t.logs ?? []) {
        const row = { ...here, log_index: String(logs.length), ...l };
        logs.push(row); own.push(row); stated.forEach((m, k) => move(m, logs.length - 1, k));
      }
      transactions.push({ hash: h, type: "2", block_number: number, block_hash, transaction_index: String(i), from: t.from, to: t.to, value, nonce: "0", gas_limit: "90000", gas_price: "7", input: t.input ?? "0x" });
      receipts.push({ transaction_hash: h, block_number: number, block_hash, transaction_index: String(i), type: "2", status: t.old ? null : t.failed ? "0" : "1", status_reason: t.old ? "predates_status_field" : null,
        from: t.from, to: t.to, contract_address: t.to ? null : MADE, gas_used: "21000", cumulative_gas_used: "21000", effective_gas_price: "7", logs: own, chain_fields: {} });
    });
    const block = { number, hash: block_hash, parent_hash: bh(n - 1), timestamp, producer: ZERO, gas_limit: "30000000", gas_used: transactions.length ? "21000" : "0", base_fee_per_gas: "7", transactions: transactions.map((t) => t.hash) };
    made.set(n, { block, transactions, receipts, moves, logs });
    return made.get(n);
  }
  const span = (from, to, f) => { const out = []; for (let n = from; n <= to; n++) out.push(...f(at(n))); return out; };
  return {
    chain, bh, blocks: (from, to) => span(from, to, ({ block, transactions, receipts }) => [{ block, transactions, receipts }]),
    txs: (from, to) => span(from, to, (b) => b.transactions), logs: (from, to) => span(from, to, (b) => b.logs), moves: (from, to) => span(from, to, (b) => b.moves),
  };
}

/** Small repeatable random numbers. */
export const random = (seed) => { let s = seed; return (n) => (s = (s * 48271) % 2147483647) % n; };

/** Blocks with every kind of entry the index has to tell apart. */
export function mixedPlan(seed) {
  return (n) => {
    const r = random(seed + n * 7919 + 1); for (let i = 0; i < 3; i++) r(9);
    const user = () => USERS[r(USERS.length)], coin = () => [COIN, COIN2][r(2)], amount = () => [String(r(1000)), "0", MAX256, "9007199254740993"][r(4)];
    const log = () => [() => erc20(coin(), user(), user(), amount()), () => erc20(COIN, ZERO, user(), amount()), () => erc20(COIN, user(), ZERO, amount()), () => erc721(ART, user(), user(), String(r(50))),
      () => single(user(), user(), String(r(9)), amount()), () => batch(user(), user(), Array.from({ length: r(5) }, () => [r(2) ? String(r(9)) : MAX256, amount()])), () => event(coin(), [OTHER, hash("arg", r(3))], "0x01"), () => event(BUSY, [], "0x02"), () => event(BUSY, [TICK])][r(9)]();
    return Array.from({ length: r(4) }, () => [
      () => ({ from: user(), to: user(), value: amount() }), () => ({ from: user(), to: COIN, input: "0x01", logs: Array.from({ length: 1 + r(5) }, log) }),
      () => ({ from: user(), to: COIN, value: "5", input: "0x01", logs: [log(), log()] }), () => ({ from: user(), to: user(), value: "77", failed: true }), () => ({ from: user(), to: null, value: String(r(2) * 9), input: "0x60" }),
    ][r(5)]());
  };
}

/** A store in memory that counts what is read. */
export function memoryStore() {
  const objects = new Map(), count = { puts: 0, gets: 0, bytes: 0 };
  return { objects, count, async put(k, b) { count.puts++; objects.set(k, b); }, async getRange(k, offset, length) { count.gets++; count.bytes += length; const b = objects.get(k); return b ? b.subarray(offset, offset + length) : null; } };
}
