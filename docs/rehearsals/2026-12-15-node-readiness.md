<!-- Snapshot of `NODE_READINESS_MD=<path> node test/node-acceptance.mjs`, run on 2026-12-15 offline at the commit named below (S09 group G branch, stacked on #688). Generated output: rerun the command for the current state; this file is not updated automatically. Supersedes 2026-12-14-node-readiness.md, whose 'decided by' column came from a hand-written table. -->

# Bring-your-own-node readiness (#215)

Commit `c211a4974b2e61a5d006344044fa80acfb8474ec` · stage: fixture-chain (pre-M3)

**Suite: not ready.** M1 node-track gate (outcomes 1, 2, 7): **pass**. Outcomes 1, 2, 3, 4, 5, 6, 7 were decided at least partly by test doubles, so a pass there shows the contract holds on fixtures, not that production code meets it.

| # | Outcome | Result | Adapter kinds | Checks | Production / reference checks | Decided by | Not applicable yet |
|---|---|---|---|---|---|---|---|
| 1 | Identical features across adapters at the same finalized block | Passed | fake_rpc, https_rpc_212, simulator, simulator_205 | 10/10 | 2 / 8 (production: passed) | `test/sim/replay.mjs` (test double for #208 checkpoint follower); `test/sim/adapter.mjs` (test double for #205 adapter (provisional simulator adapter)); `test/sim/rpc-adapter.mjs` (test double for #212 HTTPS RPC adapter); `worker/lib/chain/interface.js` (#205); `worker/lib/chain/checkpoint.js` (#208); `worker/lib/chain/finality.js` (#208); `worker/lib/chain/adapters/https-rpc.js` (#212) | managed-provider adapter on exported datasets; score, model version and as-of comparison |
| 2 | Wrong chain or genesis refused at verification, handshake and first use | Passed | fake_rpc, https_rpc_212, simulator, simulator_205 | 11/11 | 5 / 6 (production: passed) | `worker/lib/provider-registry.js` (#204); `test/sim/replay.mjs` (test double for #208 checkpoint follower); `test/sim/adapter.mjs` (test double for #205 adapter (provisional simulator adapter)); `test/sim/rpc-adapter.mjs` (test double for #212 HTTPS RPC adapter); `worker/lib/chain/interface.js` (#205); `worker/lib/chain/checkpoint.js` (#208); `worker/lib/chain/finality.js` (#208); `worker/lib/chain/adapters/https-rpc.js` (#212) | None |
| 3 | Source lineage preserved through a disconnect, failover and failback | Passed | fake_rpc, https_rpc_212, simulator, simulator_205 | 10/10 | 5 / 5 (production: passed) | `test/sim/replay.mjs` (test double for #208 checkpoint follower); `test/sim/adapter.mjs` (test double for #205 adapter (provisional simulator adapter)); `test/sim/rpc-adapter.mjs` (test double for #212 HTTPS RPC adapter); `worker/lib/chain/checkpoint.js` (#208); `worker/lib/chain/finality.js` (#208); `worker/lib/chain/interface.js` (#205); `worker/lib/chain/adapters/https-rpc.js` (#212); `worker/lib/chain/health.js` (#209) | None |
| 4 | Users informed when stale; no value fabricated or zeroed | Not applicable yet | fake_rpc, https_rpc_212, simulator, simulator_205 | 9/9 | 4 / 5 (production: passed) | `test/sim/replay.mjs` (test double for #208 checkpoint follower); `test/sim/adapter.mjs` (test double for #205 adapter (provisional simulator adapter)); `test/sim/rpc-adapter.mjs` (test double for #212 HTTPS RPC adapter); `worker/lib/freshness.js` (#146); `worker/lib/chain/checkpoint.js` (#208); `worker/lib/chain/finality.js` (#208); `worker/lib/chain/interface.js` (#205); `worker/lib/chain/adapters/https-rpc.js` (#212); `worker/lib/chain/health.js` (#209) | stale marker in the public API response; stale marker in the rendered page at desktop width and 390px |
| 5 | Reorganization replayed exactly once; published snapshot unchanged | Passed | fake_rpc, https_rpc_212, simulator, simulator_205 | 18/18 | 8 / 10 (production: passed) | `test/sim/replay.mjs` (test double for #208 checkpoint follower); `test/sim/adapter.mjs` (test double for #205 adapter (provisional simulator adapter)); `test/sim/rpc-adapter.mjs` (test double for #212 HTTPS RPC adapter); `worker/lib/chain/checkpoint.js` (#208); `worker/lib/chain/finality.js` (#208); `worker/lib/chain/interface.js` (#205); `worker/lib/chain/adapters/https-rpc.js` (#212) | None |
| 6 | Revoking one connector credential leaves unrelated chains unaffected | Passed | simulator | 5/5 | 0 / 5 (production: none) | `test/sim/credentials.mjs` (test double for #210 credential store); `test/sim/replay.mjs` (test double for #208 checkpoint follower); `test/sim/adapter.mjs` (test double for #205 adapter (provisional simulator adapter)) | None |
| 7 | No new real infrastructure: offline, simulator-backed endpoints only | Passed | fake_rpc, simulator | 3/3 | 0 / 3 (production: none) | `test/node-acceptance.mjs outbound guard` (test double for CI with outbound network disabled (#81)); `test/sim/adapter.mjs` (test double for #205 adapter (provisional simulator adapter)); `test/sim/rpc-adapter.mjs` (test double for #212 HTTPS RPC adapter) | None |

Outcomes whose production checks all pass (the result column still governs): 1, 2, 3, 4, 5. Outcomes with no production check yet: 6, 7.

## Remaining reference doubles

- `test/sim/replay.mjs` stands for #208 checkpoint follower: decides 38 check(s) in outcomes 1, 2, 3, 4, 5, 6.
- `test/sim/adapter.mjs` stands for #205 adapter (provisional simulator adapter): decides 40 check(s) in outcomes 1, 2, 3, 4, 5, 6, 7.
- `test/sim/rpc-adapter.mjs` stands for #212 HTTPS RPC adapter: decides 34 check(s) in outcomes 1, 2, 3, 4, 5, 7.
- `test/sim/credentials.mjs` stands for #210 credential store: decides 5 check(s) in outcomes 6.
- `test/node-acceptance.mjs outbound guard` stands for CI with outbound network disabled (#81): decides 3 check(s) in outcomes 7.

## Production modules on this commit that this suite does not drive yet

- `worker/lib/chain/routing-policy.js` (#258): would decide outcomes 3, 6. Exercised today by test/node-journey.mjs steps 4, 5, 7.

Not on this commit yet: `worker/lib/chain/credentials.js` (#210).

Mutation fixtures: 7, each required to fail its own outcome only. Offline: no real node, credential or network was used.
