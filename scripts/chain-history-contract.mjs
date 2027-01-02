#!/usr/bin/env node
// Writes the documents of the proposed Chain History contract (#1873) under
// docs/api/chain-history/: openapi.json, rpc-methods.json, errors.json and
// examples.json. Examples and errors are real answers of the offline fixture
// service. `--check` writes nothing and fails if a file differs.
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import * as C from "./chain-history-spec.mjs";
import { ALICE, EMPTY, TOKEN, createService } from "../test/fixtures/chain-history/service.mjs";

const DIR = new URL("../docs/api/chain-history/", import.meta.url);
const NOTICE = "PROPOSED (#1873). No service exists: no host, key, node, price or date. Every value is invented.";
const TRANSFER = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const ref = (n) => ({ $ref: "#/components/schemas/" + n });

const get = (path, rest) => ({ method: "GET", path, ...rest });
const rpc = (chain, body, rest) => ({ method: "POST", path: "/rpc/v1/" + chain, body, ...rest });
const call = (id, method, ...params) => ({ jsonrpc: "2.0", id, method, params });
const send = (s, r) => s.handle({ ...r, body: r.body === undefined ? undefined : typeof r.body === "string" ? r.body : JSON.stringify(r.body) });
const row = (s, name, schema, request) => { const { status, headers, body } = send(s, request); return { name, schema, request, response: { status, headers, body } }; };

/** Examples for every chain. `schema` names the component that the body must match. */
export function examples() {
  return Object.fromEntries(C.CHAINS.map(({ id }) => {
    const s = createService(), at = "/v1/chains/" + id, rows = [];
    const add = (...a) => { rows.push(row(s, ...a)); return rows.at(-1).response.body; };
    add("coverage", "CoverageAnswer", get(at + "/coverage"));
    add("first block", "BlockAnswer", get(at + "/blocks/0"));
    add("block at the checkpoint", "BlockAnswer", get(at + "/blocks/1000"));
    add("transaction that creates a contract", "TransactionAnswer", get(`${at}/transactions/${s.tx(id, 1000)}`));
    add("receipt with a multi-token event", "ReceiptAnswer", get(`${at}/receipts/${s.tx(id, 250)}`));
    add("logs with a topic filter", "LogsAnswer", get(`${at}/logs?from_block=600&to_block=1000&address=${TOKEN}&topic0=${TRANSFER}`));
    add("valid empty page", "TransfersAnswer", get(`${at}/addresses/${EMPTY}/transfers?kind=erc20`));
    const first = add("transfers with the largest possible amount, first page", "TransfersAnswer", get(`${at}/addresses/${ALICE}/transfers?kind=erc20&limit=2`));
    add("transfers, next page at the same checkpoint", "TransfersAnswer", get(`${at}/addresses/${ALICE}/transfers?kind=erc20&limit=2&cursor=${first.page.next_cursor}`));
    add("batch with a refused member", "RpcBatch", rpc(id, [call("chain", "eth_chainId"), call(7, "eth_getTransactionReceipt", s.tx(id, 101)), call("no", "eth_sendRawTransaction", "0x")]));
    return [id, rows];
  }));
}

/** One real failure per code and transport. A code with `null` cannot happen on that transport. */
export function errorFixtures() {
  const one = "/v1/chains/1", logs = (q) => get(`${one}/logs?${q}`), filter = (o) => rpc("1", call(1, "eth_getLogs", o)), head = call(1, "eth_getBlockByNumber", "0x1", false);
  const transfers = `${one}/addresses/${ALICE}/transfers`;
  const second = (s, extra = "") => get(`${transfers}?kind=erc20&limit=2${extra}&cursor=${send(s, get(`${transfers}?kind=erc20&limit=2`)).body.page.next_cursor}`);
  const made = (code) => ({ rest: [get(one + "/blocks/1"), { fault: () => code }], rpc: [rpc("1", head), { fault: () => code }] });
  const orphan = createService().world.get("1").orphan, big = "x".repeat(C.LIMITS.body_bytes + 1);
  const cases = {
    invalid_request: { rest: [get(one + "/blocks/1?as_of=2")], rpc: [rpc("1", { id: 1, method: "eth_chainId" })] },
    parse_error: { rest: null, rpc: [rpc("1", "{")] },
    unauthenticated: { rest: [get(one + "/blocks/1", { key: null })], rpc: [rpc("1", head, { key: null })] },
    spend_limit_reached: made("spend_limit_reached"), access_denied: made("access_denied"), rights_denied: made("rights_denied"),
    chain_not_supported: { rest: [get("/v1/chains/56/coverage")], rpc: [rpc("56", head)] },
    method_not_supported: { rest: [get(one + "/traces")], rpc: [rpc("1", call(1, "debug_traceTransaction", "0x"))] },
    height_not_final: { rest: [get(one + "/blocks/1001")], rpc: [rpc("1", call(1, "eth_getBlockByNumber", "0x3e9", false))] },
    generation_replaced: { rest: [(s) => { const r = second(s); s.replace("1"); return r; }], rpc: null },
    not_canonical: { rest: null, rpc: [rpc("1", call(1, "eth_getBlockByHash", orphan, false))] },
    cursor_expired: { rest: [(s) => { const r = second(s); s.wait(C.LIMITS.cursor_ttl_s * 1000); return r; }], rpc: null },
    request_too_large: { rest: null, rpc: [rpc("1", big)] },
    batch_too_large: { rest: null, rpc: [rpc("1", Array.from({ length: C.LIMITS.batch_members + 1 }, (_, i) => call(i, "eth_chainId")))] },
    invalid_params: { rest: [get(one + "/blocks/0x1")], rpc: [rpc("1", call(1, "eth_getBlockByNumber", "0x01", false))] },
    unsupported_block_tag: { rest: null, rpc: [rpc("1", call(1, "eth_getBlockByNumber", "latest", false))] },
    cursor_invalid: { rest: [(s) => second(s, "&from_block=1")], rpc: null },
    range_too_large: { rest: [logs(`from_block=0&to_block=${C.LIMITS.log_range_blocks}&address=${TOKEN}`)], rpc: [filter({ fromBlock: "earliest", toBlock: "finalized", address: TOKEN }), { head: C.LIMITS.log_range_blocks }] },
    result_too_large: { rest: null, rpc: made("result_too_large").rpc },
    history_unavailable: { rest: [logs(`from_block=400&to_block=700&address=${TOKEN}`)], rpc: [filter({ fromBlock: "0x190", toBlock: "0x2bc", address: TOKEN })] },
    rate_limited: made("rate_limited"), 
    ...Object.fromEntries(["inconsistent_source", "source_unavailable", "timeout", "price_changed", "idempotency_conflict", "request_in_progress", "repeat_ended", "answer_changed",
      "not_enabled", "authority_unavailable", "at_capacity", "billing_unavailable", "charge_unconfirmed"].map((c) => [c, made(c)])),
  };
  const run = (c) => {
    if (!c) return null;
    const s = createService({ fault: c[1]?.fault }); for (let n = s.head(); n < (c[1]?.head ?? 0); n++) s.advance();
    const request = typeof c[0] === "function" ? c[0](s) : c[0], { status, headers, body } = send(s, request);
    return { request: request.body === big ? { ...request, body: `(${big.length} bytes)` } : request, response: { status, headers, body } };
  };
  return Object.keys(C.ERRORS).map((code) => ({ code, ...C.ERRORS[code], rest_example: run(cases[code].rest), rpc_example: run(cases[code].rpc) }));
}

const param = (name, where, schema, description) => ({ name, in: where, required: where === "path", schema, ...(description ? { description } : {}) });
const chain = param("id", "path", ref("ChainId")), limit = param("limit", "query", ref("Integer"), `1 to ${C.LIMITS.page_max}, ${C.LIMITS.page_default} by default.`);
const once = param(C.IDEMPOTENCY.header, "header", { type: "string", pattern: C.IDEMPOTENCY.pattern }, "Your own name for this request. The same request under the same name is charged once, also when its answer was lost.");
const cursor = param("cursor", "query", { type: "string" }, `From next_cursor. Repeat the other parameters unchanged. Lives ${C.LIMITS.cursor_ttl_s} seconds from the first page.`);

export function documents() {
  const ex = examples(), errors = errorFixtures(), sample = (name) => ex["1"].find((r) => r.name === name).response.body;
  const failures = (transport) => {
    const by = {};
    for (const e of errors) if (e[transport + "_example"] && e[transport + "_example"].response.status !== 200) (by[e.http] ??= []).push(e);
    return Object.fromEntries(Object.entries(by).map(([http, list]) => [http, { description: list.map((e) => e.code).join(" | "), ...(list.some((e) => C.RETRY_AFTER.includes(e.code)) ? { headers: { "Retry-After": { schema: { type: "integer" } } } } : {}),
      content: { "application/json": { schema: ref(transport === "rest" ? "ErrorAnswer" : "RpcFailure"), example: list[0][transport + "_example"].response.body } } }]));
  };
  const op = (operationId, summary, parameters, schema, example) => ({ get: { operationId, summary, parameters, responses: { 200: { description: "Answer", content: { "application/json": { schema: ref(schema), example } } }, ...failures("rest") } } });
  const hash = param("hash", "path", ref("HashInput")), topic = (i) => param("topic" + i, "query", { type: "string" }, `One hash, or up to ${C.LIMITS.topic_alternatives} separated by commas: any of them. Left out: any value.`);
  const openapi = {
    openapi: "3.1.0",
    info: { title: "DeFi Scoring chain history (proposed)", version: C.API_VERSION, description: NOTICE + " Separate from /api/*, /api/v1 and /v2, which do not change." },
    servers: [{ url: "https://history.invalid", description: "Placeholder. No server is published." }],
    security: [{ bearer: [] }], "x-limits": C.LIMITS,
    paths: {
      "/v1/chains": op("listChains", "Chains of this contract", [], "ChainsAnswer", send(createService(), get("/v1/chains")).body),
      "/v1/chains/{id}/coverage": op("getCoverage", "What has been measured, per method", [chain], "CoverageAnswer", sample("coverage")),
      "/v1/chains/{id}/blocks/{height}": op("getBlock", "Block at a height", [once, chain, param("height", "path", ref("Integer"))], "BlockAnswer", sample("first block")),
      "/v1/chains/{id}/transactions/{hash}": op("getTransaction", "Transaction with a hash", [once, chain, hash], "TransactionAnswer", sample("transaction that creates a contract")),
      "/v1/chains/{id}/receipts/{hash}": op("getReceipt", "Receipt of a transaction", [once, chain, hash], "ReceiptAnswer", sample("receipt with a multi-token event")),
      "/v1/chains/{id}/logs": op("listLogs", "Events in a bounded range. An address or topic0 is required.", [once, chain, { ...param("from_block", "query", ref("Integer")), required: true }, { ...param("to_block", "query", ref("Integer"), `Included. At most ${C.LIMITS.log_range_blocks} blocks.`), required: true },
        param("address", "query", ref("AddressInput")), ...[0, 1, 2, 3].map(topic), limit, cursor], "LogsAnswer", sample("logs with a topic filter")),
      "/v1/chains/{id}/addresses/{address}/transfers": op("listTransfers", "Transfers in and out of an address", [once, chain, param("address", "path", ref("AddressInput")), param("kind", "query", { type: "string" }, `One or more of ${C.TRANSFER_KINDS.join(", ")}, separated by commas. Left out: all of them, and then all of them must be covered.`),
        param("from_block", "query", ref("Integer")), param("to_block", "query", ref("Integer")), limit, cursor], "TransfersAnswer", sample("transfers with the largest possible amount, first page")),
      "/rpc/v1/{id}": { post: { operationId: "callRpc", summary: "Read-only JSON-RPC subset. Methods are in rpc-methods.json.", parameters: [once, chain],
        requestBody: { required: true, content: { "application/json": { schema: { oneOf: [ref("RpcRequest"), { type: "array", minItems: 1, maxItems: C.LIMITS.batch_members, items: ref("RpcRequest") }] }, example: ex["1"].at(-1).request.body } } },
        responses: { 200: { description: "One answer per member, in the order of the request. A refused member is an error inside the 200.", headers: {
          "X-History-Generation": { schema: { type: "string" } }, "X-History-Checkpoint": { schema: { type: "string" }, description: "height:hash" }, "X-History-Units": { schema: { type: "string" }, description: "Units per member, separated by commas. unknown: the charge is not settled yet." } },
        content: { "application/json": { schema: { oneOf: [ref("RpcSuccess"), ref("RpcFailure"), ref("RpcBatch")] }, example: ex["1"].at(-1).response.body } } }, 204: { description: "Only notifications were sent. They are not run." }, ...failures("rpc") } } },
    },
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "Key of one project. None can be issued today. Never in a URL." } }, schemas: C.SCHEMAS },
  };
  const methods = { notice: NOTICE, api_version: C.API_VERSION, schemas: "openapi.json", limits: C.LIMITS,
    methods: Object.entries(C.RPC_METHODS).map(([name, m]) => ({ name, ...m })), excluded: C.EXCLUDED };
  const text = (o) => JSON.stringify(o, null, 1) + "\n";
  return { "openapi.json": text(openapi), "rpc-methods.json": text(methods), "errors.json": text({ notice: NOTICE, api_version: C.API_VERSION, errors }), "examples.json": text({ notice: NOTICE, api_version: C.API_VERSION, chains: ex }) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stale = [];
  for (const [name, text] of Object.entries(documents())) {
    const file = new URL(name, DIR); let have = null;
    try { have = readFileSync(file, "utf8"); } catch { /* not written yet */ }
    if (have === text) continue;
    stale.push(name);
    if (!process.argv.includes("--check")) writeFileSync(file, text);
  }
  const check = process.argv.includes("--check");
  console.log(stale.length ? `${check ? "stale" : "wrote"}: ${stale.join(", ")}` : "up to date");
  if (check && stale.length) process.exit(1);
}
