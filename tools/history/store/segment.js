/* Segments of the Chain History store (#1879).
 *
 * A segment holds the blocks of one window in the shapes of the contract
 * (#1873): `{ block: Block, transactions: Transaction[], receipts: Receipt[] }`.
 * It is checked before a byte is stored, written once as gzip, and named by the
 * SHA-256 of its canonical text. The digest is taken before compression,
 * because two gzip versions may pack the same text differently.
 */
import { Refused, digestOf } from "../../../worker/lib/chain/ingest-outbox.js";

const DECIMAL = /^(0|[1-9][0-9]*)$/;
const HASH = /^0x[0-9a-f]{64}$/;

/** JSON with sorted keys. A JavaScript number is refused: it may already have lost digits. */
export function canonical(v) {
  if (v === null || typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  throw new Refused("value_not_exact", { type: typeof v });
}

function height(s) {
  const n = typeof s === "string" && DECIMAL.test(s) ? Number(s) : NaN;
  if (!Number.isSafeInteger(n)) throw new Refused("invalid_height", { value: s ?? null });
  return n;
}

/**
 * Check one window: every height once and in order, each block linked to the
 * one before, and for each block as many bodies and receipts as its header
 * names, in place. The gas and the log numbers catch a list that was cut short
 * together with its count. Cutting the last logs of a block is only caught by
 * the receipts root, which the source check of #1874 covers.
 */
export function checkWindow({ from, to, units }) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) throw new Refused("invalid_window", { from, to });
  if (!Array.isArray(units)) throw new Refused("invalid_window", { from, to });
  let prev = null, txs = 0, logs = 0;
  for (let i = 0; i <= to - from; i++) {
    const u = units[i], at = from + i;
    if (!u || height(u.block?.number) !== at) throw new Refused("block_missing", { at });
    const b = u.block;
    if (!HASH.test(b.hash) || !HASH.test(b.parent_hash)) throw new Refused("invalid_hash", { at });
    if (prev && b.parent_hash !== prev) throw new Refused("unlinked_branch", { at });
    prev = b.hash;
    logs += checkBlock(u, at);
    txs += b.transactions.length;
  }
  if (units.length !== to - from + 1) throw new Refused("block_outside_window", { expected: to - from + 1, got: units.length });
  return { parent_hash: units[0].block.parent_hash, last_hash: prev, tx_count: txs, receipt_count: txs, log_count: logs };
}

function checkBlock({ block, transactions, receipts }, at) {
  const want = block.transactions;
  if (!Array.isArray(want)) throw new Refused("transactions_not_listed", { at });
  if (!Array.isArray(transactions) || transactions.length !== want.length) throw new Refused("transaction_count_mismatch", { at, expected: want.length, got: transactions?.length ?? null });
  if (!Array.isArray(receipts) || receipts.length !== want.length) throw new Refused("receipt_count_mismatch", { at, expected: want.length, got: receipts?.length ?? null });
  let log = 0, gas = 0n;
  want.forEach((hash, i) => {
    const t = transactions[i], r = receipts[i];
    const placed = (x, h) => h === hash && x.block_hash === block.hash && x.block_number === block.number && x.transaction_index === String(i);
    if (!placed(t, t.hash)) throw new Refused("transaction_mismatch", { at, index: i });
    if (!placed(r, r.transaction_hash)) throw new Refused("receipt_mismatch", { at, index: i });
    if (!Array.isArray(r.logs)) throw new Refused("logs_missing", { at, index: i });
    for (const l of r.logs) {
      if (l.block_hash !== block.hash || l.transaction_hash !== hash || l.log_index !== String(log)) throw new Refused("log_mismatch", { at, index: i, log });
      log += 1;
    }
    // The greatest, not the last: on Polygon the state-sync receipt counts none.
    const g = DECIMAL.test(r.cumulative_gas_used) ? BigInt(r.cumulative_gas_used) : null;
    if (g === null) throw new Refused("receipt_mismatch", { at, index: i });
    if (g > gas) gas = g;
  });
  if (String(gas) !== block.gas_used) throw new Refused("gas_mismatch", { at, expected: block.gas_used ?? null, got: String(gas) });
  return log;
}

async function pipe(bytes, stream, max = Infinity) {
  const reader = new Blob([bytes]).stream().pipeThrough(stream).getReader();
  const parts = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) { await reader.cancel(); throw new Refused("segment_too_large", { max }); }
    parts.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

export const segmentKey = (chain, digest) => `segments/${chain}/${digest}.json.gz`;

/** The bytes and the name of one window. */
export async function encodeSegment({ chain, units, maxBytes }) {
  const text = canonical({ schema: "chain-history-segment/1", chain, units });
  const plain = new TextEncoder().encode(text);
  if (plain.length > maxBytes) throw new Refused("segment_too_large", { bytes: plain.length, max: maxBytes });
  const digest = await digestOf(text);
  return { digest, key: segmentKey(chain, digest), bytes: await pipe(plain, new CompressionStream("gzip")) };
}

/** The blocks under `digest`. An object that holds anything else is refused. */
export async function readSegment({ r2, chain, digest, maxBytes }) {
  const obj = await r2.get(segmentKey(chain, digest));
  if (!obj) throw new Refused("segment_missing", { digest });
  let text;
  try {
    text = new TextDecoder().decode(await pipe(await obj.arrayBuffer(), new DecompressionStream("gzip"), maxBytes));
  } catch (e) {
    throw e instanceof Refused ? e : new Refused("segment_damaged", { digest });
  }
  if (await digestOf(text) !== digest) throw new Refused("segment_damaged", { digest });
  return JSON.parse(text).units;
}

/** What the transaction index holds for one block. */
export const indexRows = (units) => units.flatMap((u) => u.block.transactions.map((h, i) => [h, Number(u.block.number), i]));

/**
 * One digest for a run of blocks and its index, whatever the window sizes.
 * `add` takes the blocks in order with the index rows that belong to them.
 */
export function historyDigest() {
  const lines = [];
  return {
    async add(units, rows) {
      const byBlock = new Map(units.map((u) => [Number(u.block.number), []]));
      for (const r of rows) {
        if (!byBlock.has(r[1])) throw new Refused("index_outside_range", { block: r[1] });
        byBlock.get(r[1]).push(r);
      }
      for (const u of units) {
        const own = byBlock.get(Number(u.block.number)).sort((a, b) => a[2] - b[2]);
        lines.push(await digestOf(`${canonical(u)}|${JSON.stringify(own)}`));
      }
    },
    result: () => digestOf(lines.join("\n")),
  };
}

/** The digest an independent rebuild has to reach, from its own copy of the blocks. */
export async function independentDigest(units) {
  const d = historyDigest();
  await d.add(units, indexRows(units));
  return d.result();
}
