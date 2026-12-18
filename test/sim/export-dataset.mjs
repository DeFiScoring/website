// Exported datasets from the fixture chain, and a replay adapter that serves
// them through the #205 interface (#206). Test-only.
//
// #206 asks that "a managed-provider adapter driven by datasets exported from
// the same fixture chain returns the same values". The managed-provider
// adapter belongs to S06 (#199/#205) and does not exist yet, so this module
// stops one step short of it:
//   * exportDataset(chain, { addresses }) writes the finalized part of a
//     fixture chain as plain JSON (blocks, balances, nonces, token calls, logs);
//   * createDatasetAdapter(iface, dataset) serves that JSON through the real
//     interface's defineAdapter, the way a managed provider answers from its
//     own index;
//   * parity(a, b, queries) compares two adapters on the same reads.
// When S06's managed adapter exists, driving it from a dataset and calling
// parity() against the simulator adapter is the remaining step. Nothing here
// invents that adapter or its wire format.
//
// Only finalized blocks are exported: a managed index is only trusted below
// finality, and a reorg above it would make the export disagree with the chain.
// A read the dataset cannot answer is `unavailable`, never 0, [] or null.

export const DATASET_FORMAT = "sim-chain-dataset/1";

const SELECTORS = { "0x70a08231": "balanceOf", "0x18160ddd": "totalSupply", "0x313ce567": "decimals" };
const word = (v) => "0x" + BigInt(v).toString(16).padStart(64, "0");

/**
 * The finalized range [0, chain.finalizedNumber] of a fixture chain as JSON.
 * `addresses`: the accounts whose native balance, nonce and token balance are
 * exported at every block. Deterministic: same seed and script, same bytes.
 */
export function exportDataset(chain, { addresses = [], toBlock = chain.finalizedNumber } = {}) {
  if (!(toBlock >= 0 && toBlock <= chain.finalizedNumber)) throw new Error("export_beyond_finalized");
  const contracts = !!chain.token;
  const range = Array.from({ length: toBlock + 1 }, (_, n) => n);
  const blocks = range.map((n) => {
    const b = chain.blockByNumber(n);
    return { number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp };
  });
  const accounts = {};
  for (const a of [...addresses].sort()) {
    accounts[a] = {
      balance: range.map((n) => chain.nativeBalance(a, n)),
      ...(contracts ? { nonce: range.map((n) => chain.nonce(a, n)), token_balance: range.map((n) => chain.tokenCall("balanceOf", [a], n)) } : {}),
    };
  }
  return {
    format: DATASET_FORMAT,
    network_id: chain.networkId,
    genesis_hash: chain.genesisHash,
    family: chain.family,
    finalized: { number: toBlock, hash: blocks[toBlock].hash },
    blocks,
    accounts,
    token: contracts ? {
      address: chain.token.address,
      decimals: chain.tokenCall("decimals", [], toBlock),
      total_supply: range.map((n) => chain.tokenCall("totalSupply", [], n)),
    } : null,
    logs: contracts ? (chain.logs(0, toBlock) || []).map((l) => ({
      blockNumber: l.blockNumber, blockHash: l.blockHash, logIndex: l.logIndex, address: l.address,
      event: l.event, from: l.from, to: l.to, amount: l.amount,
    })) : null,
  };
}

/** Operations for interface.defineAdapter, answering from a dataset only. */
export function datasetOperations(dataset, { ChainError }) {
  if (!dataset || dataset.format !== DATASET_FORMAT) throw new Error("unknown_dataset_format");
  if (typeof ChainError !== "function") throw new Error("ChainError (from worker/lib/chain/interface.js) required");
  const byHash = new Map(dataset.blocks.map((b) => [b.hash, b]));
  const pin = (b) => ({ number: b.number, hash: b.hash });
  const blockOf = (req) => {
    const b = req.blockHash ? byHash.get(req.blockHash) : dataset.blocks[req.block];
    if (!b) throw new ChainError("unavailable", "not_in_dataset");
    return b;
  };
  const series = (arr, n) => {
    const v = arr ? arr[n] : undefined;
    if (v == null) throw new ChainError("unavailable", "not_in_dataset");
    return v;
  };
  const account = (a) => {
    const acc = dataset.accounts[a];
    if (!acc) throw new ChainError("unavailable", "account_not_in_dataset");
    return acc;
  };
  const fin = dataset.blocks[dataset.finalized.number];

  const ops = {
    async identifyNetwork() { return { value: { networkId: dataset.network_id, genesisHash: dataset.genesis_hash } }; },
    // The dataset's newest block is its finalized block; it has no "latest" beyond it.
    async getHead({ tag }) { return { value: pin(fin), block: pin(fin), finality: tag }; },
    async getBlock(req) {
      const b = blockOf(req);
      return { value: { number: b.number, hash: b.hash, parentHash: b.parentHash, timestamp: b.timestamp }, block: pin(b), finality: "at_block" };
    },
    async getBalanceAt(req) {
      const b = blockOf(req);
      return { value: series(account(req.address).balance, b.number), block: pin(b), finality: "at_block" };
    },
  };
  if (dataset.token) {
    ops.getNonceAt = async (req) => {
      const b = blockOf(req);
      return { value: Number(series(account(req.address).nonce, b.number)), block: pin(b), finality: "at_block" };
    };
    ops.callAt = async (req) => {
      const b = blockOf(req);
      if (String(req.to).toLowerCase() !== dataset.token.address.toLowerCase()) throw new ChainError("unavailable", "contract_not_in_dataset");
      const fn = SELECTORS[String(req.data).slice(0, 10)];
      if (!fn) throw new ChainError("unsupported", "unknown_selector");
      if (fn === "decimals") return { value: word(dataset.token.decimals), block: pin(b), finality: "at_block" };
      if (fn === "totalSupply") return { value: word(series(dataset.token.total_supply, b.number)), block: pin(b), finality: "at_block" };
      const who = "0x" + String(req.data).slice(-40).toLowerCase();
      return { value: word(series(account(who).token_balance, b.number)), block: pin(b), finality: "at_block" };
    };
    ops.getLogs = async (req) => {
      const to = blockOf({ block: req.toBlock });
      let out = dataset.logs.filter((l) => l.blockNumber >= req.fromBlock && l.blockNumber <= req.toBlock);
      if (req.address) out = out.filter((l) => l.address.toLowerCase() === String(req.address).toLowerCase());
      return { value: out.map((l) => ({ ...l })), block: pin(to), finality: "at_block" };
    };
  }
  return ops;
}

/** The replay adapter, built with the interface's own defineAdapter. */
export function createDatasetAdapter(iface, dataset, { endpointId = "dataset:" + dataset.network_id, clock = () => 0, attemptId } = {}) {
  return iface.defineAdapter({
    id: endpointId,
    operations: datasetOperations(dataset, { ChainError: iface.ChainError }),
    clock,
    ...(attemptId ? { attemptId } : {}),
  });
}

/**
 * Run the same reads on two adapters and compare what a consumer relies on:
 * ok, value, block identity and error code. Envelope fields that name the
 * source (endpointId, attemptId, observedAt) are expected to differ.
 * → { equal, compared, answered, diffs: [{ op, req, a, b }] }, where
 *   `answered` counts reads both adapters answered with a value.
 */
export async function parity(a, b, queries) {
  const view = (r) => (r.ok ? { ok: true, value: r.value, block: r.block } : { ok: false, code: r.error.code });
  const diffs = [];
  let answered = 0;
  for (const [op, req] of queries) {
    const ra = view(await a[op](req)), rb = view(await b[op](req));
    if (ra.ok && rb.ok) answered++;
    if (JSON.stringify(ra) !== JSON.stringify(rb)) diffs.push({ op, req, a: ra, b: rb });
  }
  return { equal: diffs.length === 0, compared: queries.length, answered, diffs };
}
