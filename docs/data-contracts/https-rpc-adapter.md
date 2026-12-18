# Scoped HTTPS RPC adapter (#212)

`worker/lib/chain/adapters/https-rpc.js` is the adapter of kind `https_rpc`
over the typed read-only interface (#205, `worker/lib/chain/interface.js`).
There is one instance per registry endpoint (#204).

This slice covers the adapter module, the environment compatibility profile
(below) and their offline tests. Route wiring and the `SECRETS.md`/`DEPLOYMENT.md`
notes depend on a #200 slot and on #210 (egress, in PR #359); they come later.

## Environment compatibility profile

`worker/lib/chain/compat-profile.js` describes the existing environment RPC
overrides as registry rows. It writes nothing and changes no caller. The sign-in
EIP-1271 check, the gas ticker and `publicRpcFor` still read the variables
directly: they are mapped here, not removed.

| Variable | Chain | Precedence |
|---|---|---|
| `RPC_URL_<chainId>` (any chain in `chains.js`) | that chain | 1 |
| `ETH_RPC_URL` | `ethereum` | 2 (after `RPC_URL_1`, as in `publicRpcFor`) |
| `ARB_RPC_URL`, `POLY_RPC_URL` (gas ticker) | `arbitrum`, `polygon` | 2 |

- `compatProfile(env, { now })` returns `{ providers, endpoints, capabilities,
  mapping }`. Each configured variable gets its own provider row
  (`prov_env_<name>`, kind `https_rpc`, `third_party`). The registry allows one
  endpoint per provider and chain, and `RPC_URL_1` and `ETH_RPC_URL` can both
  name chain 1.
- The endpoint id is `compat_<name>` and `locator_ref` is `bind:<NAME>`. A row
  never holds the URL. Rows start `registered`, with `traffic_bps` 0, no
  verification and declared (not verified) capabilities, so `routability()`
  refuses them until the #212 probes and the #214 workflow admit them. Every
  mapping is marked `deprecated`.
- `envTransport(env, NAME, { fetchImpl })` is a transport for
  `createHttpsRpcAdapter`. The caller must pass `fetchImpl` (the egress-governed
  fetch, #210), so the module makes no network call of its own. It reads the
  variable at send time and sends with `redirect: "manual"`. A redirect, an
  unreachable host or an unset variable gives `unavailable`, and HTTP 429 gives
  `rate_limited`. Errors carry a code only, never the URL.

## Construction

```js
const { adapter, control } = createHttpsRpcAdapter({
  endpointId,                       // registry endpoint id; also the adapter id
  expected: { networkId: "eip155:<n>", genesisHash },   // from the registry chain row
  transport,                        // { send(body) → JSON-RPC response body, batch? }
  readClass: "published",           // or "interactive" (#208)
  budget: { dailyCeiling, batchMax },   // from the registry row; null = not enforced here
  recentWindow: 128, reverifyMs: 600_000, timeoutMs: 10_000, clock, onRequest,
});
```

- `adapter` is the frozen #205 adapter: the typed operations only, with no raw
  `call` or `send`.
- `control` holds `verify()`, `probeCapabilities({ required })`,
  `capabilityRows()`, `revoke()`, `state`, `capabilities` and `usage`.

### Transport

The adapter never holds a URL or a credential.

- **In the Worker,** `egressTransport(rpcCall, env, endpointId)` wraps #210's
  `egress.rpcCall`, which provides:
  - a registry-fixed host on the allowlist;
  - the credential by reference, sent in a header;
  - redirect refusal;
  - the per-isolate rate and concurrency budget.

  Egress error codes become JSON-RPC error bodies or `TransportError`s, carrying
  no message text. Egress has no batch call, so batch is never verified through
  it.
- **In tests,** a loopback transport points at the fixture-chain shim
  (`test/sim/rpc-shim.mjs`, #206) on 127.0.0.1.

## Behaviour

| Concern | Rule |
|---|---|
| Method allowlist | `READ_METHODS`: `eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber`, `eth_getBlockByHash`, `eth_getBalance`, `eth_getTransactionCount`, `eth_call`, `eth_getLogs`. Typed operations map only to these, and any other method is refused before sending (defence in depth). Index operations are not offered over plain RPC, so they return `unsupported`. |
| Identity | Checks `eth_chainId` and the hash of block 0 against the registry on first use, every `reverifyMs`, and after any transport failure, always before the data read. On a mismatch the endpoint becomes `wrong-network` (`wrong_network_id` / `wrong_genesis`), and every later read is refused without a request until the endpoint is rebuilt. |
| Capabilities | `probeCapabilities` observes the finalized tag, state at the head, archival state at an old block, the widest accepted log span (a ladder, recorded as "verified up to") and batch. `capabilityRows()` returns #204 rows: `verified`, `not_offered` or `declared`. A `required` capability that is missing gives the state `capability-missing`. |
| Archive | A non-archival endpoint refuses state reads more than `recentWindow` blocks below the head (`no_archive`) without sending. |
| Log range | A query wider than the verified `max_log_range` is refused (`range_too_large`) without sending. The node's own range error maps to the same code. |
| Budget | `dailyCeiling` counts JSON-RPC calls per UTC day, with a batch counting each element. When exhausted, the read returns `rate_limited` with detail `daily_ceiling` and nothing is sent. `rate_limited` is retryable, so the router (#205) falls back. `usage` records counts per method and refused requests for #118. `batchMax` caps batch size. |
| Read class (#208) | `published`: reads above the endpoint's finalized block are refused (`beyond_finalized`), and an endpoint without a finalized tag cannot serve published reads. `interactive`: any block up to the head. State reads always name a block number or hash and return that block's identity. |
| Response integrity | Responses are matched by JSON-RPC id. A missing or different id is `malformed` (`response_id_mismatch`). Malformed quantities, hashes or shapes are `malformed`, never a value. |
| Timeout | `timeoutMs` per call gives `timeout`, which is retryable. |
| Revocation | `control.revoke()` refuses every later read and re-verification (`revoked`) without sending. |
| Errors | Only the closed #205 codes, with code-only detail (for example `rpc_-32000` or `daily_ceiling`). Upstream messages, URLs and credentials never reach an envelope. |

Endpoint states are `unverified`, `verified`, `wrong-network`,
`capability-missing`, `rate-limited`, `unavailable` and `revoked`.

## Tests

`node test/https-rpc-adapter.mjs` runs fully offline: any fetch that leaves
127.0.0.1 is refused and asserted. It covers:

- the #205 conformance kit, unchanged;
- the allowlist, at runtime and by static scan;
- the fixture endpoints:
  - correct network;
  - different genesis and different chain id;
  - pruned;
  - no finalized tag;
  - small log range;
  - rate-limit responses;
  - slow responses;
  - a different response id;
  - garbled results;
  - an error message carrying a URL and key;
  - the egress redirect and unreachable codes;
- the daily ceiling (adapter count and node count) and router fallback;
- read-class pinning;
- revocation;
- #215 parity with the simulator adapter at the same finalized block: head,
  block, native balances, nonce, token `balanceOf`/`totalSupply` and transfer
  logs;
- the compatibility profile:
  - mapping and precedence;
  - no URL or key in the rows;
  - rows not routable;
  - rows accepted by the 0017 schema in D1;
- EIP-1271 parity: the legacy `ETH_RPC_URL` sign-in check and the adapter over
  `bind:ETH_RPC_URL` agree for an accepting and a rejecting contract;
- `envTransport` errors and redirect refusal;
- a leak scan of every envelope for the runtime-built fake credential and the
  shim URLs.

Not covered here:

- Parity with the managed-provider adapter on #199 replay data (S06).
- Switching the sign-in path to the adapter. `test/flow2.mjs` still checks
  the legacy path unchanged. The switch needs the egress fetch (#210) and an
  owner decision.
