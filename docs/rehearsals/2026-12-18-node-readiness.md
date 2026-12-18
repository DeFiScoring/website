<!-- Snapshot of `NODE_READINESS_MD=<path> node test/node-acceptance.mjs`, run on 2026-12-18 offline (DFS-20261218-S26) on branch claude/gracious-keller-nrl5nc after merging main 12e853ac, plus the S26 outcome 6 credentials change; the commit line names the merge commit. Generated output: rerun the command for the current state; this file is not updated automatically. -->

# Bring-your-own-node readiness (#215)

Commit `67ea572c2489a59ce6f1808d077ddcf478af6a05` · stage: fixture-chain (pre-M3)

**Suite: not ready.** M1 node-track gate (outcomes 1, 2, 7): **pass**. Outcomes 1, 2, 3, 4, 5, 6, 7 were decided at least partly by test doubles, so a pass there shows the contract holds on fixtures, not that production code meets it.

| # | Outcome | Result | Adapter kinds | Checks | Decided by | Not applicable yet |
|---|---|---|---|---|---|---|
| 1 | Identical features across adapters at the same finalized block | Passed | connector, fake_rpc, https_rpc, simulator, simulator_205 | 13/13 | `test/sim/replay.mjs` (test double for #208 checkpoint follower); `worker/lib/chain/interface.js` (#205); `worker/lib/chain/checkpoint.js` (#208); `worker/lib/chain/adapters/https-rpc.js` (#212); `worker/lib/chain/adapters/connector.js + connector/protocol.js` (#213) | managed-provider adapter on exported datasets; score, model version and as-of comparison |
| 2 | Wrong chain or genesis refused at verification, handshake and first use | Passed | fake_rpc, simulator | 7/7 | `worker/lib/provider-registry.js` (#204); `test/sim/replay.mjs` (test double for #208 checkpoint follower) | None |
| 3 | Source lineage preserved through a disconnect, failover and failback | Passed | fake_rpc, https_rpc, simulator, simulator_205 | 15/15 | `test/sim/replay.mjs` (test double for #208 checkpoint follower); `worker/lib/chain/checkpoint.js` (#208); `worker/lib/chain/adapters/https-rpc.js` (#212); `worker/lib/chain/health.js` (#209); `worker/lib/chain/routing-policy.js` (#258) | None |
| 4 | Users informed when stale; no value fabricated or zeroed | Not applicable yet | fake_rpc, simulator | 8/8 | `worker/lib/freshness.js` (#146); `worker/lib/chain/health.js` (#209); `test/sim/replay.mjs` (test double for #208 checkpoint follower) | stale marker in the public API response; stale marker in the rendered page at desktop width and 390px |
| 5 | Reorganization replayed exactly once; published snapshot unchanged | Passed | connector, fake_rpc, https_rpc, simulator, simulator_205 | 22/22 | `test/sim/replay.mjs` (test double for #208 checkpoint follower); `worker/lib/chain/checkpoint.js` (#208); `worker/lib/chain/adapters/https-rpc.js` (#212); `worker/lib/chain/adapters/connector.js + connector/protocol.js` (#213) | None |
| 6 | Revoking one connector credential leaves unrelated chains unaffected | Passed | simulator, simulator_205 | 14/14 | `test/sim/credentials.mjs` (test double for #210 credential store); `test/sim/replay.mjs` (test double for #208 checkpoint follower); `worker/lib/chain/routing-policy.js` (#258); `worker/lib/chain/credentials.js` (#210); `worker/lib/provider-registry.js` (#204) | None |
| 7 | No new real infrastructure: offline, simulator-backed endpoints only | Passed | fake_rpc, simulator | 3/3 | `test/node-acceptance.mjs outbound guard` (test double for CI with outbound network disabled (#81)) | None |

## Evidence provenance

Every result below comes from fixtures at commit `67ea572c2489a59ce6f1808d077ddcf478af6a05`. No live node, service or credential contributed.

| # | Evidence | Fixture scenarios | Endpoints read | Guarded by mutation |
|---|---|---|---|---|
| 1 | fixture | steady:parity | connector (connector, fixture-chain), standby (fake_rpc, fixture-chain), standby (https_rpc, fixture-chain), simulator_205 (simulator_205, fixture-chain), primary (simulator, fixture-chain) | M1 |
| 2 | fixture | steady:genesis | wrong-rpc (fake_rpc, fixture-chain), good (simulator, fixture-chain), wrong-sim (simulator, fixture-chain) | M2 |
| 3 | fixture | steady:lineage | standby (fake_rpc, fixture-chain), standby (https_rpc, fixture-chain), clean (simulator_205, fixture-chain), primary (simulator_205, fixture-chain), primary (simulator, fixture-chain) | M3 |
| 4 | fixture | globalLag:stale | s (fake_rpc, fixture-chain), p (simulator, fixture-chain) | M4 |
| 5 | fixture | reorgAboveFinalized, steady:reorg-connector, steady:reorg-fake_rpc, steady:reorg-https_rpc, steady:reorg-simulator, steady:reorg-simulator_205 | connector-pub (connector, fixture-chain), connector-src (connector, fixture-chain), fake_rpc-pub (fake_rpc, fixture-chain), fake_rpc-src (fake_rpc, fixture-chain), https_rpc-pub (https_rpc, fixture-chain), https_rpc-src (https_rpc, fixture-chain), simulator_205-pub (simulator_205, fixture-chain), simulator_205-src (simulator_205, fixture-chain), simulator-pub (simulator, fixture-chain), simulator-src (simulator, fixture-chain) | M5 |
| 6 | fixture | twoChains | x-only (simulator_205, fixture-chain), x-primary (simulator_205, fixture-chain), x-standby (simulator_205, fixture-chain), y-primary (simulator_205, fixture-chain), x-only (simulator, fixture-chain), x-primary (simulator, fixture-chain), x-standby (simulator, fixture-chain), y-primary (simulator, fixture-chain) | M6 |
| 7 | fixture | steady:offline | probe-rpc (fake_rpc, fixture-chain), probe-sim (simulator, fixture-chain) | M7 |

## Production modules on this commit that this suite does not drive yet

None.

Mutation fixtures: 7, each required to fail its own outcome only. Offline: no real node, credential or network was used.
