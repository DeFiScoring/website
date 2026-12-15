<!-- Snapshot of `NODE_READINESS_MD=<path> node test/node-acceptance.mjs`, run on 2026-12-14 11:27 UTC offline at the commit named below (main 0d62fc2 plus the readiness-report change). Generated output: rerun the command for the current state; this file is not updated automatically. -->

# Bring-your-own-node readiness (#215)

Commit `05b9a0ecf84a5e3490182ba8e184ef62443a4c7d` · stage: fixture-chain (pre-M3)

**Suite: not ready.** M1 node-track gate (outcomes 1, 2, 7): **pass**. Outcomes 1, 2, 3, 4, 5, 6, 7 were decided at least partly by test doubles, so a pass there shows the contract holds on fixtures, not that production code meets it.

| # | Outcome | Result | Adapter kinds | Checks | Decided by | Not applicable yet |
|---|---|---|---|---|---|---|
| 1 | Identical features across adapters at the same finalized block | Passed | fake_rpc, simulator, simulator_205 | 8/8 | `test/sim/replay.mjs` (test double for #208 checkpoint follower); `worker/lib/chain/interface.js` (#205) | managed-provider adapter on exported datasets; score, model version and as-of comparison |
| 2 | Wrong chain or genesis refused at verification, handshake and first use | Passed | fake_rpc, simulator | 7/7 | `worker/lib/provider-registry.js` (#204); `test/sim/replay.mjs` (test double for #208 checkpoint follower) | None |
| 3 | Source lineage preserved through a disconnect, failover and failback | Passed | fake_rpc, simulator | 5/5 | `test/sim/replay.mjs` (test double for #208 checkpoint follower) | None |
| 4 | Users informed when stale; no value fabricated or zeroed | Not applicable yet | fake_rpc, simulator | 5/5 | `worker/lib/freshness.js` (#146); `test/sim/replay.mjs` (test double for #208 checkpoint follower) | stale marker in the public API response; stale marker in the rendered page at desktop width and 390px |
| 5 | Reorganization replayed exactly once; published snapshot unchanged | Passed | fake_rpc, simulator | 10/10 | `test/sim/replay.mjs` (test double for #208 checkpoint follower) | None |
| 6 | Revoking one connector credential leaves unrelated chains unaffected | Passed | simulator | 5/5 | `test/sim/credentials.mjs` (test double for #210 credential store); `test/sim/replay.mjs` (test double for #208 checkpoint follower) | None |
| 7 | No new real infrastructure: offline, simulator-backed endpoints only | Passed | fake_rpc, simulator | 3/3 | `test/node-acceptance.mjs outbound guard` (test double for CI with outbound network disabled (#81)) | None |

## Production modules on this commit that this suite does not drive yet

- `worker/lib/chain/checkpoint.js` (#208): would decide outcomes 1, 3, 5. Exercised today by test/node-journey.mjs steps 3, 5, 6.
- `worker/lib/chain/health.js` (#209): would decide outcomes 3, 4. Exercised today by test/node-journey.mjs step 5, test/endpoint-health.mjs.
- `worker/lib/chain/routing-policy.js` (#258): would decide outcomes 3, 6. Exercised today by test/node-journey.mjs steps 4, 5, 7.

Not on this commit yet: `worker/lib/chain/credentials.js` (#210).

Mutation fixtures: 7, each required to fail its own outcome only. Offline: no real node, credential or network was used.
