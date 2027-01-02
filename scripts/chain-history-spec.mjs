// The proposed Chain History contract (#1873): schemas, errors, methods and
// limits. No service exists. scripts/chain-history-contract.mjs writes the
// documents from this file; the fixture service and the test read it too.
export const API_VERSION = "chain-history/1-proposed";
export const LIMITS = Object.freeze({
  log_range_blocks: 2000, log_results: 1000, log_addresses: 10, topic_alternatives: 10,
  page_default: 50, page_max: 200, cursor_ttl_s: 900, batch_members: 20, body_bytes: 65536,
});

// CAIP-2 names the chain; the plain EIP-155 number is the path segment.
export const CHAINS = Object.freeze([
  ["1", "Ethereum", "ETH", null], ["10", "OP Mainnet", "ETH", "l1_finalized"], ["8453", "Base", "ETH", "l1_finalized"],
  ["42161", "Arbitrum One", "ETH", "l1_finalized"], ["137", "Polygon PoS", "POL", null],
].map(([id, name, symbol, rollup]) => Object.freeze({ id, name, symbol, rollup })));

// code: [HTTP status, JSON-RPC code, may the same request work later, meaning]
const E = {
  invalid_request: [400, -32600, false, "Not a valid request object, or an unknown or repeated query parameter."],
  parse_error: [400, -32700, false, "The body is not JSON."],
  unauthenticated: [401, -32010, false, "No valid key."],
  spend_limit_reached: [402, -32013, false, "The spending ceiling of the account or project is reached."],
  access_denied: [403, -32011, false, "The key does not cover this chain, method or environment."],
  rights_denied: [403, -32012, false, "No current right to supply this data for this use."],
  chain_not_supported: [404, -32001, false, "The chain is not in this contract."],
  method_not_supported: [404, -32601, false, "The path or the JSON-RPC method is not in this contract."],
  height_not_final: [409, -32020, true, "The height is above the checkpoint. It is not final yet, so it is not an absence."],
  generation_replaced: [409, -32021, false, "The stored history was replaced. Start again without a cursor: the same request with this cursor never works again."],
  not_canonical: [409, -32023, false, "The hash was seen and a reorganization replaced it."],
  cursor_expired: [410, null, false, "The cursor is past its lifetime. Start again without a cursor."],
  request_too_large: [413, -32600, false, "The body is over the limit."],
  batch_too_large: [413, -32600, false, "The batch has more members than the limit."],
  price_changed: [409, -32024, false, "The price changed since it was agreed. Nothing was read."],
  idempotency_conflict: [409, -32025, false, "This Idempotency-Key was used for another request."],
  request_in_progress: [409, -32026, true, "A request with this Idempotency-Key is still running. Wait for retry_after_s."],
  repeat_ended: [409, -32027, false, "This Idempotency-Key was paid and its free repeats are over. A new key is a new charge."],
  answer_changed: [409, -32028, false, "The answer paid for under this Idempotency-Key is not the same any more. Nothing is sent, and a person decides about the charge."],
  invalid_params: [422, -32602, false, "A parameter has the wrong form."],
  unsupported_block_tag: [422, -32602, false, "latest, safe and pending are not final. Use finalized, earliest or a height."],
  cursor_invalid: [422, null, false, "The cursor is malformed, or belongs to another query, chain or project."],
  range_too_large: [422, -32005, false, "The block range is over the limit."],
  result_too_large: [422, -32005, false, "More results than one answer may hold. Use a smaller range, or the paged REST route."],
  history_unavailable: [422, -32002, false, "Part of what was asked is outside the measured ranges. The answer is unknown, not empty."],
  rate_limited: [429, -32005, true, "Too many requests. Wait for retry_after_s."],
  inconsistent_source: [502, -32022, true, "Two sources disagreed, or an answer failed its check. Nothing is returned."],
  source_unavailable: [503, -32003, true, "The source did not answer."],
  not_enabled: [503, -32014, false, "This chain, method or kind of access is not switched on."],
  authority_unavailable: [503, -32015, true, "The key could not be checked, and nothing is served without that check."],
  at_capacity: [503, -32016, true, "The service is full. Wait for retry_after_s."],
  billing_unavailable: [503, -32017, true, "The charge cannot be booked now, so nothing is served."],
  charge_unconfirmed: [503, -32029, true, "Nobody confirmed whether the charge was booked, and nothing was sent. Repeat with the same Idempotency-Key: it is not charged twice."],
  timeout: [504, -32004, true, "The read took too long."],
};
export const ERRORS = Object.freeze(Object.fromEntries(Object.entries(E).map(([code, [http, rpc, retryable, meaning]]) =>
  // charged null: not settled yet. Every other refusal is free.
  [code, Object.freeze({ http, rpc, retryable, charged: code === "charge_unconfirmed" ? null : false, meaning })])));
/** These say when to come back, in Retry-After and retry_after_s. */
export const RETRY_AFTER = Object.freeze(["rate_limited", "at_capacity", "request_in_progress"]);
/** Header that lets a customer repeat a paid request without a second charge. `#` is kept for batch members. */
export const IDEMPOTENCY = Object.freeze({ header: "Idempotency-Key", pattern: "^[A-Za-z0-9_.:-]{1,64}$" });

export const TRANSFER_KINDS = Object.freeze(["native", "erc20", "erc721", "erc1155"]);
// What has its own measured ranges. One range never vouches for another.
export const COVERAGE_METHODS = Object.freeze(["headers", "bodies", "transactions", "receipts", "logs", ...TRANSFER_KINDS.map((k) => "transfers." + k), "state"]);

const S = (pattern, description) => ({ type: "string", pattern, ...(description ? { description } : {}) });
const ref = (name) => ({ $ref: "#/components/schemas/" + name });
const nullable = (name) => ({ oneOf: [ref(name), { type: "null" }] });
const obj = (properties, { optional = [], open = false, ...rest } = {}) =>
  ({ type: "object", ...(open ? {} : { additionalProperties: false }), required: Object.keys(properties).filter((k) => !optional.includes(k)), properties, ...rest });
const list = (items) => ({ type: "array", items });
const int = ref("Integer"), qty = ref("Quantity"), h32 = ref("Hash"), addr = ref("Address"), data = ref("Data");

/** Shapes of both transports. REST uses whole numbers as decimal strings; JSON-RPC uses canonical hex. */
export const SCHEMAS = {
  Integer: S("^(0|[1-9][0-9]*)$", "A whole number as a decimal string, exact at any size."),
  Quantity: S("^0x(0|[1-9a-f][0-9a-f]*)$", "A whole number in canonical hex: lower case, no leading zero, zero is 0x0."),
  Data: S("^0x([0-9a-f]{2})*$", "Bytes in hex. 0x is valid and means no bytes."),
  Hash: S("^0x[0-9a-f]{64}$"),
  Address: S("^0x[0-9a-f]{40}$", "Lower case in every answer."),
  HashInput: S("^0x[0-9a-fA-F]{64}$", "Any letter case in a request."),
  AddressInput: S("^0x[0-9a-fA-F]{40}$", "Any letter case in a request. The case is not checked as a checksum."),
  Time: S("^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$", "UTC."),
  ChainId: { type: "string", enum: CHAINS.map((c) => c.id), description: "EIP-155 chain number." },
  Range: obj({ from: int, to: int }, { description: "Both ends are included." }),
  Gap: obj({ from: int, to: int, reason: { type: "string", enum: ["not_ingested", "source_pruned", "sources_disagree", "no_right", "expired", "not_checked"] } },
    { description: "not_checked: stored, but no second source has checked every block of it. It is not served, and it is never called absent. This is the default until the owner decides otherwise." }),
  Checkpoint: obj({ number: int, hash: h32 }, { description: "The final block that bounds every answer." }),
  Finality: obj({ method: { type: "string", enum: ["finalized_tag", "confirmation_depth"] }, rollup_notion: { type: ["string", "null"], enum: ["l2_finalized", "l1_finalized", null] }, policy_version: int },
    { description: "Terms of docs/data-contracts/finality-and-checkpoints.md. sequencer_soft is never served." }),
  Usage: obj({ charged: { type: "boolean" }, units: int }, { description: "What this request costs, or has cost before under the same Idempotency-Key." }),
  Meta: obj({ chain_id: ref("ChainId"), caip2: S("^eip155:[1-9][0-9]*$"), generation: S("^gen_[a-z0-9]+$", "Changes when stored history is replaced."), checkpoint: ref("Checkpoint"),
    finality: ref("Finality"), observed_at: ref("Time"), request_id: S("^req_[a-z0-9]+$"), usage: ref("Usage") }),
  Quote: obj({ units_per_call: int, counted_per: { type: "string", enum: ["call", "page", "batch_member"] }, price: { type: "null" }, price_reason: { type: "string", enum: ["no_tariff_approved"] } },
    { description: "Units are known before a call. No price exists." }),
  Measured: obj({ basis: { type: "string", enum: ["every_block_checked"] }, independent_source: { type: "boolean", enum: [true] }, evidence_id: S("^ev_[a-z0-9]+$"), observed_at: ref("Time") },
    { description: "A single probe or a sample never makes a range." }),
  MethodCoverage: obj({ method: { type: "string", enum: [...COVERAGE_METHODS] }, status: { type: "string", enum: ["complete", "partial", "none"] }, ranges: list(ref("Range")), gaps: list(ref("Gap")), measured: nullable("Measured") },
    { description: "Ranges and gaps together are exactly 0 to the checkpoint." }),
  Chain: obj({ chain_id: ref("ChainId"), caip2: S("^eip155:[1-9][0-9]*$"), name: { type: "string" }, native: obj({ symbol: { type: "string" }, decimals: int }), status: { type: "string", enum: ["sample_data"] } }),
  ChainsAnswer: obj({ api_version: { type: "string" }, data: list(ref("Chain")), request_id: S("^req_[a-z0-9]+$"), usage: ref("Usage") }),
  CoverageAnswer: obj({ api_version: { type: "string" }, data: obj({ methods: list(ref("MethodCoverage")), quote: ref("Quote"), cursor_ttl_s: int, not_included: list({ type: "string" }) }), meta: ref("Meta") }),
  Block: obj({ number: int, hash: h32, parent_hash: h32, timestamp: int, producer: addr, gas_limit: int, gas_used: int, base_fee_per_gas: nullable("Integer"), transactions: list(h32) }),
  Transaction: obj({ hash: h32, type: int, block_number: int, block_hash: h32, transaction_index: int, from: addr, to: nullable("Address"), value: int, nonce: int, gas_limit: int, gas_price: int, input: data }),
  Log: obj({ block_number: int, block_hash: h32, transaction_hash: h32, transaction_index: int, log_index: int, address: addr, topics: list(h32), data }),
  Receipt: obj({ transaction_hash: h32, block_number: int, block_hash: h32, transaction_index: int, type: { ...ref("Integer"), description: "0 is a legacy transaction, also when the node leaves the field out." }, status: { type: ["string", "null"], enum: ["1", "0", null] }, status_reason: { type: ["string", "null"], enum: ["predates_status_field", null] },
    from: addr, to: nullable("Address"), contract_address: nullable("Address"), gas_used: int, cumulative_gas_used: int, effective_gas_price: { oneOf: [ref("Integer"), { type: "null" }], description: "null has one meaning: the node did not report it. Some leave it out for old blocks." }, logs: list(ref("Log")), chain_fields: { type: "object", additionalProperties: ref("Integer"), description: "Fee fields that only this chain has." } }),
  Transfer: obj({ id: { type: "string", description: "Stable across pages and generations of the same block." }, kind: { type: "string", enum: [...TRANSFER_KINDS] }, direction: { type: "string", enum: ["in", "out", "self"] }, block_number: int, block_hash: h32, timestamp: int,
    transaction_hash: h32, transaction_index: int, log_index: nullable("Integer"), sub_index: int, token: nullable("Address"), token_id: nullable("Integer"), from: addr, to: addr, amount: int }),
  Page: obj({ limit: int, searched: nullable("Range"), next_cursor: { type: ["string", "null"] }, cursor_expires_at: nullable("Time") }, { description: "While next_cursor is set, more follows and searched is null, also on a short or empty page. The last page names the range that all pages together have searched." }),
  Absence: obj({ proven: { type: "boolean", enum: [true] }, searched: ref("Range") }, { description: "data null is given only when the whole history to the checkpoint is measured for this method." }),
};
const one = (name) => obj({ api_version: { type: "string" }, data: nullable(name), absence: nullable("Absence"), meta: ref("Meta") });
const many = (name) => obj({ api_version: { type: "string" }, data: list(ref(name)), page: ref("Page"), meta: ref("Meta") });
Object.assign(SCHEMAS, {
  BlockAnswer: one("Block"), TransactionAnswer: one("Transaction"), ReceiptAnswer: one("Receipt"), LogsAnswer: many("Log"), TransfersAnswer: many("Transfer"),
  ErrorDetail: obj({ code: { type: "string", enum: Object.keys(ERRORS) }, message: { type: "string" }, retryable: { type: "boolean" }, retry_after_s: nullable("Integer"), missing: list(ref("Gap")), checkpoint: nullable("Checkpoint") }),
  ErrorAnswer: obj({ api_version: { type: "string" }, error: ref("ErrorDetail"), request_id: S("^req_[a-z0-9]+$"), usage: nullable("Usage") }, { description: "A refusal costs nothing. charged is true only when the same Idempotency-Key was charged before. null: nobody could confirm whether it was." }),
  RpcBlock: obj({ number: qty, hash: h32, parentHash: h32, timestamp: qty, miner: addr, gasLimit: qty, gasUsed: qty, baseFeePerGas: qty, transactions: { type: "array", items: { oneOf: [ref("Hash"), ref("RpcTransaction")] } } }, { optional: ["baseFeePerGas"], open: true }),
  RpcTransaction: obj({ hash: h32, type: qty, blockNumber: qty, blockHash: h32, transactionIndex: qty, from: addr, to: nullable("Address"), value: qty, nonce: qty, gas: qty, gasPrice: qty, input: data }, { open: true }),
  RpcLog: obj({ blockNumber: qty, blockHash: h32, transactionHash: h32, transactionIndex: qty, logIndex: qty, address: addr, topics: list(h32), data, removed: { type: "boolean", enum: [false] } }, { open: true }),
  RpcReceipt: obj({ transactionHash: h32, blockNumber: qty, blockHash: h32, transactionIndex: qty, type: qty, status: { type: "string", enum: ["0x0", "0x1"] }, root: h32, from: addr, to: nullable("Address"), contractAddress: nullable("Address"), gasUsed: qty, cumulativeGasUsed: qty, effectiveGasPrice: qty, logs: list(ref("RpcLog")) }, { optional: ["status", "root", "effectiveGasPrice"], open: true }),
  RpcBlockParam: { type: "string", pattern: "^(finalized|earliest|0x(0|[1-9a-f][0-9a-f]*))$" },
  RpcTopics: { type: "array", minItems: 1, maxItems: 4, description: `1 to 4 positions. null leaves a position open; a list of 1 to ${LIMITS.topic_alternatives} accepts any of its values. An empty list is refused, not read as "any".`,
    items: { oneOf: [ref("HashInput"), { type: "null" }, list(ref("HashInput"))] } },
  RpcLogFilter: obj({ fromBlock: ref("RpcBlockParam"), toBlock: ref("RpcBlockParam"), blockHash: ref("HashInput"), address: { oneOf: [ref("AddressInput"), list(ref("AddressInput"))] }, topics: ref("RpcTopics") },
    { optional: ["fromBlock", "toBlock", "blockHash", "address", "topics"], description: `Either blockHash, or both fromBlock and toBlock with at most ${LIMITS.log_range_blocks} blocks. An address or a first topic is required. Any other key is refused.` }),
  RpcId: { type: ["string", "integer", "null"], description: "Returned as it was sent. A number must be a whole number below 2^53; use text for a longer id." },
  RpcRequest: obj({ jsonrpc: { type: "string", enum: ["2.0"] }, id: ref("RpcId"), method: { type: "string" }, params: { type: "array" } }, { optional: ["id", "params"] }),
  RpcSuccess: obj({ jsonrpc: { type: "string", enum: ["2.0"] }, id: ref("RpcId"), result: {} }),
  RpcBatch: list({ oneOf: [ref("RpcSuccess"), ref("RpcFailure")] }),
  RpcFailure: obj({ jsonrpc: { type: "string", enum: ["2.0"] }, id: ref("RpcId"), error: obj({ code: { type: "integer" }, message: { type: "string" }, data: ref("ErrorDetail") }) }),
});

const p = (name, schema, description, required = true) => ({ name, required, schema, ...(description ? { description } : {}) });
const at = p("block", ref("RpcBlockParam")), who = p("address", ref("AddressInput"));
const M = (coverage, summary, params, result) => Object.freeze({ coverage, summary, params, result });
/** The JSON-RPC subset. `coverage` is the measured range that must hold before an answer. */
export const RPC_METHODS = Object.freeze({
  eth_chainId: M(null, "Chain number. Asks no source and is free.", [], qty),
  eth_getBlockByNumber: M("bodies", "Block at a height.", [at, p("full", { type: "boolean" }, "true gives transaction objects.")], nullable("RpcBlock")),
  eth_getBlockByHash: M("bodies", "Block with a hash.", [p("hash", ref("HashInput")), p("full", { type: "boolean" })], nullable("RpcBlock")),
  eth_getTransactionByHash: M("transactions", "Transaction with a hash.", [p("hash", ref("HashInput"))], nullable("RpcTransaction")),
  eth_getTransactionReceipt: M("receipts", "Receipt of a transaction.", [p("hash", ref("HashInput"))], nullable("RpcReceipt")),
  eth_getLogs: M("logs", "Events in a bounded range or one block.", [p("filter", ref("RpcLogFilter"))], list(ref("RpcLog"))),
  eth_getBalance: M("state", "Balance at a height, in the smallest unit.", [who, at], qty),
  eth_getTransactionCount: M("state", "Nonce at a height.", [who, at], qty),
  eth_getCode: M("state", "Contract code at a height. 0x means no code.", [who, at], data),
  eth_getStorageAt: M("state", "One storage word at a height.", [who, p("slot", qty), at], h32),
});
export const EXCLUDED = Object.freeze([
  { methods: ["eth_sendRawTransaction", "eth_sendTransaction"], reason: "Sends a transaction. This service only reads." },
  { methods: ["eth_sign", "eth_signTransaction", "eth_signTypedData_v4", "personal_sign", "eth_accounts"], reason: "Needs a key. This service holds none." },
  { methods: ["debug_traceTransaction", "trace_block", "trace_transaction", "trace_filter"], reason: "Traces need their own coverage and cost study." },
  { methods: ["eth_blockNumber", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_feeHistory", "eth_estimateGas"], reason: "About the newest block, which is not final. Read finalized instead." },
  { methods: ["eth_newFilter", "eth_newPendingTransactionFilter", "eth_subscribe", "txpool_content"], reason: "Pending state, or a filter without an end." },
  { methods: ["eth_call"], reason: "Runs code of the caller's choice, so its cost has no bound yet. Left for a later version." },
  { methods: ["eth_getProof"], reason: "Left out by an earlier decision (#787, D08)." },
]);
export const NOT_INCLUDED = Object.freeze(["internal calls", "movements that only a trace shows", "bridge matching", "prices in another currency"]);
