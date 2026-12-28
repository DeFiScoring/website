# Finality policy and hash-anchored checkpoints (#208)

Owner: #208.

| Part | Location |
|---|---|
| Finality policy | `worker/lib/chain/finality.js` |
| Checkpoint engine | `worker/lib/chain/checkpoint.js` |
| Tests | `test/finality-checkpoint.mjs` (offline) |

The tests drive the #206 fixture chain (session 13, `test/sim/`) through the #205 interface adapter (`test/sim/adapter-205.mjs`).

## Policy (per chain)

| Field | Meaning |
|---|---|
| `method` | `finalized_tag` (the source's native finalized head; route it only to sources with `finalized_block` verified) or `confirmation_depth` (head minus `depth`) |
| `depth` | Used only with `confirmation_depth` |
| `max_reorg_depth` | The deepest rewind allowed when following `latest`. A deeper reorganization halts. |
| `rollup_notion` | Optional for rollups: `l2_finalized`, `l1_finalized` or `sequencer_soft` |
| `source_ref` | Required. A citation of the network's own documentation. No values are asserted in code; policies are data reviewed per chain. |
| `status` | `draft`, `approved` (needs `approved_by` and `approved_at`) or `suspended` |
| `version` | Positive integer, 1 by default. A changed policy is a new version. The checkpointer's `status()` reports the policy's `chain_id`, `version` and `source_ref` beside every checkpoint. |

A chain without an approved policy feeds no published chain-derived data. `coverage()` reports it as `unavailable`, and a published checkpointer halts with `policy_not_approved`.

**Read classes:**
- **`published`:** finalized blocks only.
- **`interactive`:** `latest`, labelled as not final.

## Checkpoint engine

There is one checkpointer per (chain, dataset). Its sources are #205 adapters in order of preference.

| Rule | Behaviour |
|---|---|
| Continuity | Block *n* is applied only if its `parentHash` equals the checkpoint hash. |
| Exactly once | One live row per `blockHash:index`. Replaying a range applies nothing new and never moves the checkpoint. A chain that returns to a block it had left gets that block's rows back; the applied set records what was ever applied and does not block this. |
| Reorg, interactive | Rewind to the last common ancestor. Orphaned observations are kept, not deleted. Re-apply, and record the depth. It halts with one alert when the depth exceeds `max_reorg_depth`, or when the rewind would cross the policy's finalized block. That block counts only when the follower holds it on the final branch: a final height that passes a replaced checkpoint does not make the replaced blocks final. |
| Mismatch, published | A block treated as final is never rewound. If another source agrees with the stored hash, the serving source is refused (`finalized_mismatch`) and the engine switches. Otherwise it halts with `reorg_below_final` and one alert. |
| Failover | Triggered by an error from the serving source, or an `unhealthy` signal from #209. A candidate is used only when all of these hold: its network and genesis are correct; its head is at or past the checkpoint; its block hash at the checkpoint matches. A wrong network refuses that source for good, and so does a hash mismatch for published reads. For interactive reads a mismatch refuses only a source that also disagrees at the last block known to be final. A source that agrees there has seen a reorg: it serves when no source matches the checkpoint, and the reorg rule above applies. When no source is eligible, the engine halts with `no_eligible_endpoint` and one alert, then retries each round. |
| Failback | Only to the preferred source, and only after it passes the same check for `healthyRounds` consecutive rounds. It is suppressed when the window already holds `maxSwitches - 1` switches, so a flapping source causes at most `maxSwitches` switches per window. |
| Lineage | Every block and observation records `endpoint_id` and `attempt_id`. `lineage()` returns ranges per endpoint, plus any gaps, overlaps and unattributed rows. |
| Rebuild | `rebuildFrom(store, N, make)` copies blocks below N as evidence, follows into a fresh store, and compares canonical rows (lineage excluded) byte for byte. Promote only when `equal`. |

**States:**
- `advancing`
- `waiting_for_finality`
- `rewinding`
- `rebuilding`
- `halted`, with `halt_reason`
- `failed_over`
- `failing_back`

## Not yet covered

- **D1 persistence** of policies, checkpoints, block lineage and events. This needs a migration slot (requested on #200) and coordination with #109 `job_checkpoints`. The in-memory store has a fixed shape.
- **The approval cursor on this engine.** `cron.js` keeps its own cursor in `job_checkpoints`. In mode `on` it reads up to the final block on Ethereum (#1720, [chain-reader](chain-reader.md)).
- **Router integration** (a shared-router edit, deferred until allocated), and evidence-first rebuild from the #196 store.
- **Admin read endpoint** for checkpoints, routed through #200.
