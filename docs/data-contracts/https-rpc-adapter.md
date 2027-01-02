# Scoped HTTPS RPC adapter (#212)

`worker/lib/chain/adapters/https-rpc.js` is the adapter of kind `https_rpc`
over the typed read-only interface (#205, `worker/lib/chain/interface.js`).
There is one instance per registry endpoint (#204).

The module holds the adapter, its offline tests and the `ETH_RPC_URL`
compatibility profile (below). The registry seed for that profile is proposed
SQL awaiting a migration slot from session 03. The [chain reader](chain-reader.md)
builds these adapters for `GET /api/defi` when it is switched on; it is off by
default. Moving the other callers of `lib/providers.js`, and the
`SECRETS.md`/`DEPLOYMENT.md` notes, come later (#200).

## Construction

```js
const { adapter, control } = createHttpsRpcAdapter({
  endpointId,                       // registry endpoint id; also the adapter id
  expected: { networkId: "eip155:<n>", genesisHash },   // from the registry chain row
  transport,                        // { send(body) → JSON-RPC response body, batch? }
  readClass: "published",           // or "interactive" (#208)
  budget: { dailyCeiling, batchMax },   // for this adapter object only; the reader's limits are in request-limits.js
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
| Method allowlist | `READ_METHODS`: `eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber`, `eth_getBlockByHash`, `eth_getBalance`, `eth_getTransactionCount`, `eth_call`, `eth_getLogs`, `eth_getCode`, `eth_getStorageAt`, `eth_getTransactionReceipt` (owner decision D08; no typed operation sends it yet), and `eth_gasPrice` and `eth_maxPriorityFeePerGas` for `getFeeData` (#1722; refused in read class `published`, because no final block holds a fee). `eth_getProof` stays refused. Typed operations map only to these, and any other method is refused before sending (defence in depth). Index operations are not offered over plain RPC, so they return `unsupported`. |
| Identity | Checks `eth_chainId` and the hash of block 0 against the registry on first use, every `reverifyMs`, and after any transport failure, always before the data read. On a mismatch the endpoint becomes `wrong-network` (`wrong_network_id` / `wrong_genesis`), and every later read is refused without a request until the endpoint is rebuilt. |
| Capabilities | `probeCapabilities` observes the finalized tag, state at the head, archival state at an old block, the widest accepted log span (a ladder, recorded as "verified up to") and batch. `capabilityRows()` returns #204 rows: `verified`, `not_offered` or `declared`. A `required` capability that is missing gives the state `capability-missing`. |
| Archive | A non-archival endpoint refuses state reads more than `recentWindow` blocks below the head (`no_archive`) without sending. |
| Log range | A query wider than the verified `max_log_range` is refused (`range_too_large`) without sending. The node's own range error maps to the same code: `-32005` to `eth_getLogs`. To any other method `-32005` is a request limit (`rate_limited`), so the router asks the next node. |
| Budget | `dailyCeiling` counts JSON-RPC calls per UTC day, with a batch counting each element. When exhausted, the read returns `rate_limited` with detail `daily_ceiling` and nothing is sent. `rate_limited` is retryable, so the router (#205) falls back. `usage` records counts per method and refused requests for #118. `batchMax` caps batch size. |
| Limits at run time | In the chain reader the registry row's limits apply to every request (`worker/lib/chain/request-limits.js`): rate and concurrency per Worker instance, and a daily ceiling once the registry has the field and a shared counter exists ([proposal](../decisions/endpoint-request-ceiling.md)). A spent limit is `rate_limited`, so the router asks the next source. A ceiling whose counter does not answer counts as spent. A limit nobody set is not enforced, and the endpoint's status names it in `limits.unset`. A concurrency slot is held until the whole answer was read, ends with the time limit of the request, and ends by itself after 30 seconds: when a Worker request ends early, its clean-up code never runs. |
| Read class (#208) | `published`: reads above the endpoint's finalized block are refused (`beyond_finalized`), and an endpoint without a finalized tag cannot serve published reads. `interactive`: any block up to the head. State reads always name a block number or hash and return that block's identity. |
| Block identity | State is read by number, so the adapter confirms that the block at that number is the one the answer names: a replaced block's hash is `not_canonical`, a block replaced during an interactive read is `reorged_during_read`. This costs one more call per interactive state read. A log outside the asked range or address is `malformed`. |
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
- a leak scan of every envelope for the runtime-built fake credential and the
  shim URLs.

- the `ETH_RPC_URL` compatibility profile (below).

Parity with the managed gateway reader, on data exported from the same fixture
chain, is in `test/sim-chain.mjs`.

## `ETH_RPC_URL` compatibility profile (#212, scope item 7)

The environment overrides become registry endpoints that name their binding,
so a legacy read can go through the registry row, egress (#210) and this
adapter. The overrides are mapped, not removed.

| Binding | Provider | Endpoint id | Priority |
|---|---|---|---|
| `RPC_URL_<chainId>` (every EVM chain) | `env-rpc` | `env-rpc:<chain>` | 40 |
| `ETH_RPC_URL` (ethereum), `ARB_RPC_URL` (arbitrum), `POLY_RPC_URL` (polygon) | `env-rpc-legacy` | `env-rpc-legacy:<chain>` | 41 |

- **Order.** Priorities follow `lib/providers.js`: managed providers 10/20/30,
  then the per-chain override, then the legacy one. `compatSignInBinding(env,
  chain)` names the binding the sign-in fallback (`publicRpcFor`) would call:
  `RPC_URL_<id>` first, then `ETH_RPC_URL` on chain 1. `ARB_RPC_URL` and
  `POLY_RPC_URL` are used only by the gas reader.
- **Names only.** `compatProfile(env, chains)` lists the overrides that are
  set, as descriptors with `locator_ref: "bind:<NAME>"`. No value is read or
  returned.
- **Path.** `createCompatAdapter(env, descriptor, { rpcCall, expected })`
  builds an `interactive` adapter over `egressTransport(rpcCall, …)`.
  `compatEthCall(adapter)(to, data)` is the legacy `eth_call` at `latest`: it
  reads the head, then runs `callAt` at that block. It answers `{ ok, value,
  block }` or `{ ok: false, error }`.
- **Rollback.** On `!ok` a caller keeps its existing fallback. Rows start
  `registered` at 0 bps, and egress refuses them until enrollment (#214) moves
  them on. Configuration alone never earns traffic.
- **What the profile adds.** The legacy path accepted any answer from the URL.
  The profile checks the chain id and genesis hash first, so an override that
  points at another network is refused with `wrong_network`. The chain row
  therefore needs `expected_genesis_hash` recorded (an operator step) before a
  profile endpoint can answer.

The seed is `test/fixtures/https-rpc/proposed-compat-profile.sql` and is not a
migration yet. The test applies it on top of the real migrations and runs the
`test/flow2.mjs` EIP-1271 fixture calls through registry row, egress and
adapter:

- the Safe gets the ERC-1271 magic value, identical to the legacy path;
- a rejecting contract is refused, where the legacy path returns `null`;
- identity is checked before the call;
- an override on the wrong genesis is refused;
- an unset binding and a merely `registered` row fail closed.

It also checks that the binding choice agrees with the legacy fallback, observed
by which host it called, across five environment combinations. `test/flow2.mjs`
itself passes unchanged (22/22). Moving `lib/auth.js` onto the profile is shared
worker code and comes later. `ethCall` in `lib/providers.js` can use such an
endpoint through the chain reader.

### Moving from a setting to an enrolled endpoint

The settings `RPC_URL_<chainId>`, `ETH_RPC_URL`, `ARB_RPC_URL` and `POLY_RPC_URL`
**are still needed today, and will be replaced**. The live site knows its own nodes
only through them ([SECRETS.md](../../SECRETS.md#what-a-complete-wallet-scan-needs)),
so set them. The chain reader replaces them for ratings once an endpoint is
enrolled. No code stops reading them, and there is no removal date. New code should
not read them; it should use the reader.

| | A setting | An enrolled endpoint |
|---|---|---|
| Network checked before an answer counts | no | chain id and genesis hash |
| Named in the answer | `legacy_public`, marked `unverified_source` | its endpoint id |
| A second node when it fails | no | the standby of the routing revision |
| Taken out of use | a new deployment | a change of its registry row |

To move one, an operator:

1. keeps the setting. The registry row refers to it by name (`bind:RPC_URL_10`),
   so the address is not copied and no secret moves;
2. records the genesis hash of the chain, then adds the provider and endpoint
   rows of the profile above, with `hosting` when the node is our own;
3. enrolls and verifies the endpoint ([enrollment](../ops/enrollment-rehearsal.md));
4. publishes a routing revision that names it, and compares it in `shadow` mode
   of the [chain reader](chain-reader.md) before `on`.

To go back, switch the reader off: the setting answers again at once.

A setting can be removed only when nothing reads it by name. Today `lib/providers.js`
reads `RPC_URL_<chainId>` and `ETH_RPC_URL`, sign-in uses the same two, and the
gas reader uses the three named ones. Steps 2 to 4 have not been done for any chain.

## History

- 2026-12-15 (S09): `ETH_RPC_URL` compatibility profile (`compatProfile`,
  `compatSignInBinding`, `createCompatAdapter`, `compatEthCall`) and the
  proposed registry seed.
