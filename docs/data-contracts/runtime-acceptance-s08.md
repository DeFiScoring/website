# Runtime acceptance: Session 08 queue (S08-035, 039, 040, 044, 047, 050)

Suite: `node test/runtime-acceptance-s08.mjs`. It is offline and uses only the Session 13 simulator (`test/sim`). It runs on the stack #381 (finality and checkpoints) → #384 (health) → #388 (input trace) → #446 (non-EVM readiness), plus the routing revisions and provider registry already on that stack.

These checks show what the worker libraries do against simulated sources. They do not show that a production node, provider or deployment behaves this way.

| Task | Claim | Checked by |
|---|---|---|
| S08-035 | A follower that dies mid-batch leaves no partial block. Its store survives serialize/restore, and the resumed follower ends on the same checkpoint and the same canonical rows as an uninterrupted run, applying each observation exactly once. Lineage has no gap or overlap. A torn write re-reads block N and applies nothing twice. After a reorg while the follower is down, the restarted follower rewinds, keeps the replaced rows as orphaned, and ends canonical. | Seven `S08-035` checks |
| S08-039 | Lag and reorg thresholds are per chain. The same 12-block lag is healthy under a fast chain's registry thresholds and unhealthy under a slow chain's, and each chain's finality policy carries its own reorg depth. | `S08-039` checks |
| S08-040 | With no second eligible source, the loss of provenance can be seen: comparison has no corroboration; when the only source fails, the follower halts `no_eligible_endpoint` with no failover; a finalized mismatch halts `reorg_below_final` without blaming a source. A two-source contrast attributes the mismatch and switches source. | `S08-040` checks |
| S08-044 | A wrong-genesis source stays ineligible after a local restart. A new checkpointer instance over a stored checkpoint verifies the serving source's network identity before its first read. | `S08-044` checks; #381 `finality-checkpoint` "restart: …" checks |
| S08-047 | A rollback cannot re-enable an endpoint quarantined after the rollback was approved: apply is refused `not_valid_at_apply`, the active revision is unchanged, the old revision is listed as an ineligible candidate, a new rollback proposal is refused `rollback_target_ineligible`, and the effective view excludes the quarantined endpoint. | `S08-047` checks |
| S08-050 | A deterministic incident record: the owner endpoint disconnects, the only standby is stalled behind head, finality moves past the stall, and the owner returns. The record is identical across two runs and matches the checked-in fixture. | `S08-050` checks; `test/fixtures/incidents/s08-failover-stale-standby.json` |

## Incident fixture

`test/fixtures/incidents/s08-failover-stale-standby.json` (schema `s08-incident/1`) records:

- the status, checkpoint and serving source during the outage and after recovery;
- the failover and failback events, with their reasons.

During the outage the follower serves the standby only up to the standby's stall (checkpoint 27), while finality is at 33. It does not claim finality beyond what the standby can prove. After recovery it serves the owner endpoint at 33.

To regenerate the fixture after a reviewed behaviour change, run `node test/runtime-acceptance-s08.mjs --write-fixture`. The suite fails whenever the fixture and the run disagree.

## Time to recovery and observation gap (S08-094)

These figures are measured from the fixture, in checkpointer rounds. The simulator has no round cadence, so wall-clock time depends on the deployed schedule and is not claimed here.

| Measure | Value | From the fixture |
|---|---|---|
| Detection | Same round | The owner disconnects before round 4; failover to STB happens in round 4 (`reason: unavailable`), at checkpoint 24. |
| Published progress during the outage | 24 → 27 | Serving STB, the follower publishes up to STB's stall (27) and no further. |
| Observation gap at the end of the outage | 6 finalized blocks (28–33) | Finality is at 33 while the published checkpoint is 27 (`finalized_during_outage − during.checkpoint`). Those blocks are withheld, not guessed. |
| Time to recovery after the owner returns | 3 rounds | The owner reconnects before round 7. Failback happens in round 9 (`reason: recovered`) after the configured healthy-round streak, at checkpoint 33. |
| State after recovery | Serving OWN at 33 | Lineage: 1–24 from OWN, 25–33 from STB. Once unstalled, STB closed the gap before the failback streak completed. No gaps, no overlaps, no unattributed rows (32 rows). |

The withheld blocks are recovered in full. No observation is dropped or applied twice; the same suite's S08-035 exactly-once checks show this.

## Defects this suite found

The suite found two defects in the #381 checkpointer. Both are fixed on the finality branch, and each has its own regression check in `test/finality-checkpoint.mjs`:

1. **`df9074b`:** a restarted follower used the first listed source without re-verifying it, so a wrong-genesis source listed first could serve after a restart. Restart now verifies identity before first use.
2. **`e2bbeab`:** the first fix reused the full eligibility check, which also compares the stored checkpoint hash. After a reorg while the follower was down, every honest source failed that comparison and was refused, and the follower halted. The restart check now verifies identity only, and the advance loop rewinds hash divergence as a reorg.

## Mutations run locally (not committed)

Each mutation was applied by hand, the suite run, and the mutation reverted.

| Mutation | Checks failed |
|---|---|
| One global lag constant instead of per-chain thresholds | 1 |
| Single-source mismatch blamed on the source | 1 |
| Exactly-once guard removed | 1 |
| Apply does not re-validate the revision | 2 |
| Effective view does not filter quarantined endpoints | 1 |
| Restart identity not checked (adapter that trusts its own claim) | 2 |
| Restart check refuses on checkpoint-hash mismatch | 2 |

The suite does not catch two mutations:

- **Artificial partial-apply checkpoint:** no failing check.
- **Lagging standby marked eligible:** not caught here; it is covered by `finality-checkpoint` and `endpoint-health`.

## Not covered

- Real nodes, providers and deployments.
- Durable D1 checkpoint storage. The store here is the in-memory store, serialized to JSON.
- Cloudflare runtime limits.
- Suite registration in `test/run.mjs`, which is requested on #200.
