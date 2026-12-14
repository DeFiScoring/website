# Durable checkpoint store (D1, migration 0039)

`worker/lib/chain/checkpoint-store-d1.js` makes the #381 checkpointer's store durable. The checkpointer itself is unchanged: it still mutates an in-memory store inside a round. This module loads that store from D1 and commits what each round changed.

```js
const durable = createD1CheckpointStore(env.HEALTH_DB, chainId);
const store = await durable.load();          // fresh, or the last commit
const cp = createCheckpointer({ chainId, policy, sources, expected, dataset, store });
await cp.round();
await durable.commit(store);                 // one batch per round
```

## Tables (`migrations/0039_chain_checkpoints.sql`)

| Table | One row per | Notes |
|---|---|---|
| `chain_checkpoints` | chain | `number`, `hash`, `version`, `commit_id`, `apply_count`, `updated_at` |
| `chain_checkpoint_blocks` | chain × block number | Canonical blocks at or below the checkpoint. A rewind deletes the replaced ones. |
| `chain_observations` | chain × block × index | Canonical dataset rows, attributed to `endpoint_id` and `attempt_id`. `data_json` keeps BigInt values exactly. |
| `chain_observations_applied` | chain × block hash × index | The exactly-once guard across restarts. **Append-only.** |
| `chain_observations_orphaned` | chain × seq | Rows replaced by a rewind, kept for audit. **Append-only.** |
| `chain_checkpoint_events` | chain × seq | Failover, failback, reorg, source_refused, halted and other events. **Append-only.** |

`chain_id` is the checkpointer's chain id. It does not reference `chains(id)`, because simulator and fixture chains are checkpointed too.

## Rules

- **Only what is committed survives.** A follower that dies between commits restarts from the last committed checkpoint. Blocks past that point are re-read, and because the applied set was committed with them, nothing is applied twice.
- **One commit is one batch.** The batch holds the checkpoint row, the block and observation changes, new applied keys, new orphaned rows and new events. Correctness relies on the batch being applied all-or-nothing.
  - **For the deployment owner:** confirm this against Cloudflare's current D1 batch documentation. That documentation was not reachable from this session, so the property is assumed here, not asserted.
  - The test models it with a transactional wrapper.
- **One writer per chain, fenced.**
  - Each commit generates a fresh `commit_id`, written only by the checkpoint `UPDATE … WHERE version = loaded`. Every other statement in the batch is guarded on that `commit_id`.
  - A second instance that loaded the same version gets `version_conflict` and writes nothing. It must stop and reload before doing more work.
  - A version number alone would not be enough: both writers would expect version + 1, and the loser's guarded inserts would still pass.
- **A failed batch leaves the previous commit intact.** The same instance can retry the commit.
- **No limit is assumed.** Batch sizes are not tuned to any Cloudflare limit, and none is quoted here. A commit holds about one statement per changed row: with `batch: 8` blocks per round, that is a few dozen statements.

## Tests (`test/checkpoint-store-d1.mjs`, 26 checks, offline)

- **Round-trip.** A loaded store equals the committed one: checkpoint, blocks, canonical rows, applied set, apply count, orphaned rows, events, lineage and BigInt data. The run includes a reorg.
- **Killed mid-round.** The database holds nothing above the committed checkpoint. A new instance loads that checkpoint, converges on the uninterrupted run's rows, and applies each observation exactly once.
- **Reorg while down.** Restarted from the database, the follower rewinds and ends canonical with no source refused, and the orphaned rows are persisted.
- **Reorg to a shorter chain.** No block or observation above the new checkpoint stays in the database.
- **Wrong genesis after a restart from the database (S08-044).** The source is refused, and the refusal is persisted.
- **Second writer.** It gets `version_conflict` and writes nothing.
- **Failed batch.** The previous commit is intact, and a retry succeeds.
- **Append-only tables.** They refuse UPDATE and DELETE. A commit before load is refused.

Mutations, each applied by hand and reverted, all caught:

| Mutation | Checks failed |
|---|---|
| No `commit_id` fence | 1 |
| No version guard | 1 |
| Applied set not persisted | 3 |
| Removed observations kept | 2 |
| Removed blocks kept | 1 |
| BigInt written as a plain string | 1 |
| Orphaned rows not persisted | 2 |
| Conflict not detected | 1 |

## Defect found in #381

The shorter-chain case exposed a checkpointer defect, fixed on #381 at `9a8dfdf`. In interactive mode, a reorg that replaced the tip with a shorter chain was not rewound until the chain grew back past the old height, because the block at the checkpoint height no longer existed.

## Not in this PR

- Calling the store from a scheduled handler. That needs `worker/index.js` wiring through #200.
- Retention for events and orphaned rows. Both grow append-only, and a retention policy is an owner decision.
