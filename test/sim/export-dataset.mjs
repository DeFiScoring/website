// Exported datasets from the fixture chain, and a replay adapter that serves
// them through the #205 interface (#206). Test-only.
//
// #206 asks that "a managed-provider adapter driven by datasets exported from
// the same fixture chain returns the same values". Under the Cloudflare-only
// policy the managed provider is the Ethereum gateway: the strict reader (#787)
// over the HTTPS RPC adapter (#212). Both are production code; only the wire is
// replaced here:
//   * exportDataset(chain, { addresses }) writes the finalized part of a
//     fixture chain as plain JSON (blocks, balances, nonces, token calls, logs);
//   * createDatasetAdapter(iface, dataset) serves that JSON through the real
//     interface's defineAdapter, the way a managed provider answers from its
//     own index;
//   * datasetTransport(dataset) answers standard JSON-RPC from that JSON, so the
//     production adapter does its own encoding, identity check and pinning;
//   * parity(a, b, queries) compares two adapters on the same reads.
// This shows that the adapter reads correctly. It says nothing about how a real
// gateway behaves; that needs the live qualification run (#787).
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

const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/**
 * A JSON-RPC transport for createHttpsRpcAdapter that answers from a dataset.
 * It never opens a socket. Anything the dataset lacks is a JSON-RPC error, or
 * a null block, never a zero. `seen` lists the methods that were called.
 */
export function datasetTransport(dataset) {
  if (!dataset || dataset.format !== DATASET_FORMAT) throw new Error("unknown_dataset_format");
  if (dataset.family !== "evm") throw new Error("json_rpc_needs_an_evm_dataset");
  const hex = (n) => "0x" + BigInt(n).toString(16);
  const topic = (a) => "0x" + a.slice(2).toLowerCase().padStart(64, "0");
  const last = dataset.finalized.number;
  const fail = (code, message) => { throw Object.assign(new Error(message), { rpc: code }); };
  const at = (tag) => {
    if (tag === "latest" || tag === "finalized") return last;
    if (typeof tag !== "string" || !/^0x[0-9a-f]+$/.test(tag)) return fail(-32602, "invalid block tag");
    return Number(BigInt(tag));
  };
  const known = (n) => (n <= last ? n : fail(-32000, "header not found"));
  const account = (a) => dataset.accounts[String(a).toLowerCase()] ?? fail(-32000, "account not in dataset");
  const block = (b) => (b ? { number: hex(b.number), hash: b.hash, parentHash: b.parentHash, timestamp: hex(b.timestamp) } : null);
  const seen = [];
  const methods = {
    eth_chainId: () => hex(dataset.network_id.replace("eip155:", "")),
    eth_blockNumber: () => hex(last),
    eth_getBlockByNumber: ([tag]) => block(dataset.blocks[at(tag)]),
    eth_getBlockByHash: ([hash]) => block(dataset.blocks.find((b) => b.hash === hash)),
    eth_getBalance: ([a, tag]) => hex(account(a).balance[known(at(tag))]),
    eth_getTransactionCount: ([a, tag]) => hex(account(a).nonce[known(at(tag))]),
    eth_call: ([{ to, data }, tag]) => {
      const n = known(at(tag));
      if (String(to).toLowerCase() !== dataset.token.address.toLowerCase()) fail(-32000, "contract not in dataset");
      const fn = SELECTORS[data.slice(0, 10)];
      if (fn === "balanceOf") return word(account("0x" + data.slice(-40)).token_balance[n]);
      if (fn === "totalSupply") return word(dataset.token.total_supply[n]);
      if (fn === "decimals") return word(dataset.token.decimals);
      return fail(3, "execution reverted");
    },
    eth_getLogs: ([{ fromBlock, toBlock, address }]) => {
      const from = at(fromBlock), to = known(at(toBlock));
      return dataset.logs.filter((l) => l.blockNumber >= from && l.blockNumber <= to && (!address || l.address.toLowerCase() === address.toLowerCase()))
        .map((l) => ({ address: l.address, blockNumber: hex(l.blockNumber), blockHash: l.blockHash, logIndex: hex(l.logIndex),
          topics: [TRANSFER_TOPIC, topic(l.from), topic(l.to)], data: word(l.amount), removed: false }));
    },
  };
  const one = ({ id, method, params }) => {
    seen.push(method);
    try { return { jsonrpc: "2.0", id, result: (methods[method] ?? (() => fail(-32601, "method not found")))(params) }; }
    catch (e) { if (!e.rpc) throw e; return { jsonrpc: "2.0", id, error: { code: e.rpc, message: e.message } }; }
  };
  return { seen, async send(body) { return Array.isArray(body) ? body.map(one) : one(body); } };
}

/**
 * Run the same reads on two adapters and compare what a consumer relies on:
 * ok, value, block identity and error code. Envelope fields that name the
 * source (endpointId, attemptId, observedAt) are expected to differ.
 * → { equal, compared, answered, diffs: [{ op, req, a, b }] }, where
 *   `answered` counts reads both adapters answered with a value.
 */
export async function parity(a, b, queries) {
  const common = (v) => { if (!v || typeof v !== "object" || !("raw" in v)) return v; const { raw, ...rest } = v; return rest; };   // `raw` is each source's own record
  const view = (r) => (r.ok ? { ok: true, value: common(r.value), block: r.block } : { ok: false, code: r.error.code });
  const diffs = [];
  let answered = 0;
  for (const [op, req] of queries) {
    const ra = view(await a[op](req)), rb = view(await b[op](req));
    if (ra.ok && rb.ok) answered++;
    if (JSON.stringify(ra) !== JSON.stringify(rb)) diffs.push({ op, req, a: ra, b: rb });
  }
  return { equal: diffs.length === 0, compared: queries.length, answered, diffs };
}
