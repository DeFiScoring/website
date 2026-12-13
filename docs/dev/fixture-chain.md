# Fixture chain and simulated endpoints (#206)

The fixture chain is a test-only chain under `test/sim/` that the tests control
completely. It is seeded, deterministic and offline, and it never reads the
wall clock. Use it to exercise finality, reorganizations, lag, a wrong network,
disconnects and checkpoint replay without a real node. Nothing in `worker/`
imports it; `test/sim-chain.mjs` fails if anything does.

| Module | What it gives you |
|---|---|
| `test/sim/chain.mjs` | `createChain({ profile: "evm" \| "utxo", seed })`: blocks, a finalized pointer, a token (EVM) or UTXOs (non-EVM), and the scenario script |
| `test/sim/endpoints.mjs` | `createEndpoint(chain, opts)`: one view of the chain with its own behaviour |
| `test/sim/adapter.mjs` | `createSimulatorAdapter(endpoint, { expected })`: the typed read-only operations, the closed error set and the result envelope from #205 (provisional until #205 lands) |
| `test/sim/adapter-205.mjs` | `createSimulator205Adapter(iface, endpoint, { expected })`: the same endpoint behind the real #205 interface (`worker/lib/chain/interface.js`, PR #307), built with its `defineAdapter`. The #205 conformance kit runs on it unchanged |
| `test/sim/replay.mjs` | `createFollower({ sources })`: a reference hash-anchored checkpoint follower for exact-once replay, failover and lineage assertions |
| `test/sim/registry-profile.mjs` | `simulatorRegistry({ chain, endpoints })`: registry rows in the #204 shape, with `kind: simulator` |
| `test/sim/rpc-shim.mjs` | `handleRpc(endpoint, req)` and `serve(endpoint)`: a read-only JSON-RPC shim on 127.0.0.1 for the #212/#213 adapters |

## Writing a scenario

```js
import { createChain } from "./sim/chain.mjs";
import { createEndpoint } from "./sim/endpoints.mjs";
import { createSimulatorAdapter } from "./sim/adapter.mjs";

const chain = createChain({ profile: "evm", seed: "my-scenario" });
chain.fund(A, 1000n).mint(A, 500n).advance(1);  // queued events go into the next block
chain.transfer(A, B, 120n).advance(5);          // 5 blocks; the transfer is in the first
chain.finalize(4);                              // finalized pointer (EVM profile)

const primary = createEndpoint(chain, { id: "primary" });
const standby = createEndpoint(chain, { id: "standby", lag: 2 });
const expected = { networkId: chain.networkId, genesisHash: chain.genesisHash };
const p = createSimulatorAdapter(primary, { expected });

const r = await p.stateRead({ kind: "call", to: chain.token.address, fn: "balanceOf", args: [B], at: { tag: "finalized" } });
// r = { ok: true, value: "120", block: { number: 4, hash }, finality: "finalized", endpoint_id: "primary", attempt_id: "primary#1", observed_at }

chain.reorg(2, [[{ type: "transfer", from: B, to: A, amount: 7n }]]); // replaces blocks 5..6
primary.disconnect();   // later reads: { ok: false, error: "unavailable", detail: { reason: "disconnected" } }
primary.reconnect();
```

**Script:** `fund`, `pay` (native), `mint`, `burn`, `transfer` (token, EVM only), `advance(n)`, `finalize(n)` (EVM), `reorg(k, replacements)`, `stall(on)`, `prune(n)`, plus `chain.clock.advance(seconds)`. On the `utxo` profile, finality is `head − confirmations`, and contracts, nonces and logs are `unsupported`.

**Endpoint options:** `lag`, `stalledAt`, `connected`, `wrongNetwork` (`true` or `{ networkId, genesisHash }`), `divergeFrom` (hashes and values differ from that block onward), `errorRate` + `errorKind` (`server_error`, `rate_limited`, `malformed`; draws are seeded by the endpoint id), `latencyMs` (virtual time; above the adapter's `timeoutMs` it is a `timeout`), `earliestBlock` (pruned) and `capabilities` (`archive`, `logs`, `finalized_block`, `max_log_range`, …). `endpoint.state()` names the behaviour in the #206 vocabulary.

**Rules the model enforces:** a reorganization that touches a finalized block throws `SimRefused("reorg_below_finalized")`, and the finalized pointer never moves backwards. The same seed and script always give the same hashes. A failure is never a value: the adapter returns `{ ok: false, error }` with one of `unsupported`, `unavailable`, `rate_limited`, `wrong_network`, `range_too_large`, `timeout` or `malformed`. An empty log list is returned only as a successful answer that carries its block identity.

## Limits

- This is a behavioural model, not consensus or EVM execution: there is no gas, signing, mempool or performance simulation (#203).
- `adapter.mjs` uses the operation names from the #205 issue text, and the reference follower drives it. `adapter-205.mjs` is the same simulator behind #205's real interface. Once #205 merges, the follower moves to `adapter-205.mjs` and `adapter.mjs` is removed. Until then, `test/sim-chain.mjs` runs #205's kit whenever the interface is present and reports it as *not applicable yet* otherwise.
- The follower in `replay.mjs` is a reference for assertions. The real checkpointing is #208's.
- Replay-dataset export in the #199 format is not built yet; it waits for the #199 format.
