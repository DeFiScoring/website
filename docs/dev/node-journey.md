# Bring-your-own-node journey (#215, stage 2)

`node test/node-journey.mjs` runs one continuous journey through the **actual** chain modules:

- `worker/lib/provider-registry.js` (#204)
- `worker/lib/chain/interface.js` (#205)
- `finality.js` and `checkpoint.js` (#208)
- `health.js` (#209)
- `routing-policy.js` (#258)
- `input-trace.js` (#388)

The chain and nodes are session 13's simulator (#206). The fixture is `test/sim/scenarios/node-journey.mjs`. Everything runs offline: no network (fetch is refused), no real node, credential or locator, and no wall clock in the fixture.

| Step | What runs (real code) | What is asserted |
|---|---|---|
| 1 wrong genesis | `probeEndpoint`, `routability`, the checkpointer's anchor, and #359 `probe` when present | Same network id, different genesis. W is rejected by each gate **even behind an adapter that trusts the node's own identity**. The checkpointer halts with nothing stored. |
| 2 verify | `probeEndpoint`, `updateEndpoint`, `routability` | Identity and both heads are read. A verified endpoint in `shadow` is still not routable. |
| 3 same checkpoint | `createCheckpointer.round`, `targetPointer` | The candidate and the incumbent reach the same finalized number and hash, with byte-identical canonical rows. EVM uses `finalized_tag` and UTXO uses `confirmation_depth`. A tag policy on a source with no tag fails closed. |
| 4 canary | `propose` → `approve` → `apply`, `createPolicyRouter` | The proposer cannot approve their own canary. OWN serves a small share. Every answer equals the chain's value at the checkpoint. |
| 5 disconnect/fallback | Checkpointer failover, the router, `instrument`, `evaluate`, `fromCheckpoint`, `freshness` | The checkpointer switches to INC, then advances. A key routed to OWN falls back with `unavailable`. Health shows OWN unhealthy and `failed_over_from`. The envelope carries the backup note. |
| 6 failback | The checkpointer's healthy-round gate and `eligible` | Failback happens only after 3 eligible rounds, at a matching hash. A candidate that returns on a divergent history is refused (`checkpoint_hash_mismatch`). |
| 7 trace | `sourceTrace`, `traceInput`, `reconstruct` | Lineage per block (OWN before the outage, INC during it). The input is traced to the revision, content hash, endpoint version, block and checkpoint, and reconstructed from the endpoint that actually served it. |
| S synthetic | `publishable`, `routability`/`resolveEffective` (production profile), `traceInput`, `freshness` | A draft policy publishes nothing and contacts no source. A simulator-kind endpoint is excluded in production. A read above the checkpoint is refused. No freshness budget gives `unavailable`. |

## Gate ledger

Every decision is recorded with the module and function that made it. Adapter spies record which endpoints each step contacted. A gate whose module is missing on the base is listed `not_run` with the reason; it is never counted as passed. `NODE_JOURNEY_OUT=<file>` writes the ledger, a sha256 prefix of each module file, and per-step contact counts.

## Observation (recorded, not asserted)

The journey records one known gap, in step `O-observation`. With a registry row that wrongly records the chain's genesis and an adapter that trusts the node's own identity, the router serves a non-canonical block. `traceInput` then accepts it, because it compares the block *number* with the checkpoint but not the block *hash* with the verified canonical block. This is reported to the module owner on #258/#388 and is not asserted here.

## Status words

- **fixture-only:** the simulator's own identity check (step 1d).
- **integrated:** every other gate, run against the real modules.
- **merged:** the modules this journey imports (`provider-registry`,
  `chain/interface`, `finality`, `checkpoint`, `health`, `routing-policy`,
  `input-trace`) are on `main`. Nothing here deploys, and no real node is
  enrolled. The rehearsal write-up is `docs/ops/enrollment-rehearsal.md`.

Pinned candidate heads:

| Base | Commit(s) | Result |
|---|---|---|
| `claude/festive-shannon-bntnaa-input-trace` (#388) | `a458767` | 37/37; 25 gates run, 1 not run (#359 absent), 1 observation |
| The same, with #359 (`claude/festive-shannon-bntnaa-enrollment`) merged locally | `c5bd82e` | 39/39; all 27 gates run |

A deliberate break in each of these real-module rules made its assertion fail:

- the genesis check in `probeEndpoint`;
- the genesis check in the anchor;
- the healthy-round count;
- the hash check in `eligible`;
- `simulator_in_production`;
- `beyond_verified_checkpoint`;
- `publishable`;
- the confirmation depth;
- `self_approval`.

The breaks were applied locally and reverted; none is committed.
