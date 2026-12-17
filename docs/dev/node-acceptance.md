# Bring-your-own-node acceptance (#215): fixture-chain stage

`node test/node-acceptance.mjs` answers one question offline: do the node-track
parts compose into the outcomes #215 requires? It uses the fixture chain
(`docs/dev/fixture-chain.md`), two adapter kinds over the same chain, and no
real node, credential or network.

| Kind | What it is | Transport |
|---|---|---|
| `simulator` | `test/sim/adapter.mjs`, which reads the fixture chain in-process | none |
| `fake_rpc` | `test/sim/rpc-adapter.mjs`, which speaks JSON-RPC to `test/sim/rpc-shim.mjs` | HTTP to 127.0.0.1 only |
| `simulator_205` | `test/sim/adapter-205.mjs` on the real #205 interface | none; used only when PR #307 is present |

`fake_rpc` is a test double that stands in for a second source kind (#212/#213). It is not either of them.

## Outcomes and what is executed today

| # | Outcome | Executed now | Not applicable yet |
|---|---|---|---|
| 1 | Same features across adapters | Follower features compared byte for byte at finalized block 8, with the first differing field printed. Balance, supply, native and nonce reads agree on value, block hash and finality. | Managed adapter on #199 datasets; score/model version (#112) |
| 2 | Wrong network refused | Verification (#204 `routability()` when present), handshake and first use on both kinds; zero observations stored | None, once #270 is present |
| 3 | Lineage through disconnect | Primary (simulator) disconnected at block 6, standby (fake_rpc) serves 6–11, failback at 12. Ranges have no gap or overlap; observations name endpoint and transport session; features match an uninterrupted run. | Real #208 checkpointing |
| 4 | Users informed when stale | All sources lag by 3 days of block time. The follower holds the last verified block and keeps the value. The #146 `freshness()` evaluator (PR #283) returns `stale` with the block time, then clears. | Public API field and rendered page at desktop width and 390px (#209, #110/#111) |
| 5 | Reorg replayed once | 3-block reorg above finalized on both kinds: replaced observations are orphaned, the apply counter is 1 per key, a second replay is a no-op, and the published snapshot hash is unchanged | Real #208 checkpointing |
| 6 | Revoke one credential | Chain X falls back to its standby or becomes unavailable, depending on configuration. The revoked endpoint is never contacted again. Chain Y's answer is byte-identical. | #210 credential store |
| 7 | No real infrastructure | Non-loopback `fetch` is refused and recorded; every endpoint contacted is backed by the fixture chain | — |

Integrations are used when they are on the base. The report lists which ones were present.

## Mutation fixtures

`M1`–`M7` each break one property. The fixtures are: a divergent standby, skipped identity checks, a mislabelled source, staleness measured from observation time, replay without the exactly-once key, revocation not scoped to one credential, and a non-simulator endpoint. Each must fail its own outcome and leave the others as they were. A mutation whose outcome cannot be evaluated on this base, such as `M4` without #146, is reported as not applicable yet.

## Readiness report

Set `NODE_READINESS_OUT=path.json` for the JSON report and `NODE_READINESS_MD=path.md` for the same facts in plain words, written for the designated owner. Each report gives:
- each outcome's status, the adapter kinds covered, and the counts of executed and failed checks;
- the not-applicable-yet items and the commit;
- **what decided each outcome** (`decided_by`): each deciding module is marked `production` (Worker code) or `reference_double` (test code standing in for a production module);
- `decided_by_production`: `all`, or `partial` while any outcome is decided by a double, with the list of those outcomes;
- **where each outcome's evidence came from** (`evidence`): `kind` (`fixture`), `live_infrastructure` (`false`), the commit, the fixture scenarios and seeds it ran on, the endpoints it read (id, adapter kind, backing), and the mutation fixture that must make it fail;
- **production modules on the commit that the suite does not drive yet**, with the outcomes they would decide and the suites that exercise them today.

Tests assert that neither report holds a hostname, URL, port or credential reference, that `decided_by_production` matches the per-outcome entries, and that every outcome's provenance is fixture-only, names at least one scenario and one fixture-chain endpoint, and lists only endpoints the outcome read.

The suite exits non-zero if any outcome fails, any mutation goes uncaught, or outcomes 1, 2 and 7 (the M1 node-track gate) are not `passed`. `ready` stays `not ready` while any outcome is not applicable yet, which is expected before M3.

Publishing the report as a CI artifact is a workflow change. It is requested on #200 (S03, with S04 for release workflows) rather than made here. Dated snapshots are kept under `docs/rehearsals/`.

## Limits

The ingestion under test is the reference follower in `test/sim/replay.mjs`, not production code. #208 (`checkpoint.js`), #209 (`health.js`) and #258 (`routing-policy.js`) are now on main but not yet driven here, and the readiness report lists them. #210 (`credentials.js`) is in #359. Switching each outcome to its production module, with the same assertions, is the remaining M3 work. Nothing here shows readiness for a real node. It shows that the contract holds on synthetic fixtures.
