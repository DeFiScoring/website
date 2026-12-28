# Protocol control events (`control-events/1`)

Owner: #508 (Session 06). Module: `worker/lib/control-events.js`. Test: `test/control-events.mjs` (offline, synthetic chain).

The `protocol_event` alert kind had no source: the scheduled job always built `state.protocol_events` empty. This collector reads the event logs of catalogued deployments and records each published control change as an **observed event**. Anomaly, suspected threat and confirmed incident are different classes, and this collector never produces them.

## Event families

| Family | Signatures | Provisional severity |
|---|---|---|
| `implementation_change` | `Upgraded(address)`, `BeaconUpgraded(address)`; Aave V3: `PoolUpdated`, `PoolConfiguratorUpdated`, `AddressSet`, `AddressSetAsProxy`, `ATokenUpgraded`, `VariableDebtTokenUpgraded` | high |
| `admin_change` | `AdminChanged(address,address)`; Aave V3: `ACLAdminUpdated`, `ACLManagerUpdated` | high |
| `ownership_transfer` | `OwnershipTransferred(address,address)`; Morpho: `SetOwner(address)` | high |
| `role_change` | `RoleGranted(bytes32,address,address)`, `RoleRevoked(bytes32,address,address)` | medium |
| `pause` | `Paused(address)`, `Unpaused(address)`; Aave V3: `ReservePaused(address,bool)`, one per reserve, for pause and unpause | high |
| `timelock_operation` | `CallScheduled(…)`, `CallExecuted(…)` (OpenZeppelin `TimelockController`) | medium |
| `oracle_configuration` | `AssetSourceUpdated(address,address)`, `PriceOracleUpdated(address)`; Aave V3: `PriceOracleUpdated(address,address)`, `PriceOracleSentinelUpdated`, `FallbackOracleUpdated` | high |

- **Matching.** A log matches a family when its first topic is the keccak-256 of one of the family's signatures and its address is the deployment's.
- **Only listed events are asked for.** The log request names every listed topic, so the other events of a busy contract are not sent. A source that ignores the filter is `source_unavailable`. Another log that still arrives is counted as `unclassified_logs` and not stored.
- **A contract may use names of its own.** Before a deployment is listed, compare its published events with this table. Otherwise it reads `monitored` and never reports anything.
- **Severity** only decides which armed `protocol_event` rules an event can match. The rule thresholds and refusal copy belong to #227.

## Observation

Each event is one #194 envelope:
- `evidence_type: "chain_state"`, `sub_kind: "event_log"`;
- `chain_id`, `block_number`, `block_hash` and `finality`;
- `observed_at`: the block time;
- `ingested_at`, `source_id`, `licence_id`, and a credential-free `locator`;
- `raw_ref: null` until the #196 raw store holds log bodies;
- `value`: `{ class: "observed_event", family, event, protocol, address, tx_hash, log_index, topics, data }`.

Each event's key is `chain_id:block_hash:log_index`.

| Event state | Meaning |
|---|---|
| `observed` | on the canonical chain as last read |
| `superseded_by_reorg` | its block was replaced. The event is kept with `superseded_at` and is never deleted. |

A log delivered twice, in one response or across runs, is stored once and counted in the run's `duplicates`.

A block that a reorganisation removed can return. Its event then reads `observed` again, without `superseded_at`, and is counted in the run's `restored`.

A contract is read for one catalogue entry only. A second entry with the same chain and address is `not_monitored` (`contract_listed_as:<first id>`), because its events are stored under the first.

## Checkpoint and reorganisations (#142, #197)

Each deployment has a cursor `{ block, hash, recent[] }`.

- **Advancing.** A run reads `[block + 1, head − confirmations]` in ranges of at most `maxRange` blocks, and at most `maxRangesPerRun` ranges. The cursor advances only past a range whose logs were all read, and only to a block whose hash was read.
- **Consistency.** A log whose block hash differs from the hash read for its number makes the whole range unusable.
- **Reorganisations.** At the start of each run, the hash at the cursor is read again.
  - If it changed, the collector walks `recent[]`, the last `reorgWindow` block hashes it saw, down to the last block that still matches. It marks every event above that block `superseded_by_reorg` and reads again from there.
  - If no kept block matches and the window has never dropped a hash, the collector rewinds to the deployment's `start_block` and reads again, which is always safe.
  - Once the window has dropped hashes (`truncated`), a reorganisation below every kept hash is reported as `source_unavailable` (`reorg_deeper_than_window`), never guessed at.

## Coverage per deployment

| State | When |
|---|---|
| `monitored` | the cursor reached `head − confirmations` |
| `lagging` | the run stopped at its range cap. `lag_blocks` says how far behind it is. |
| `not_monitored` | the deployment is catalogued with `monitored: false` and a reason, or no adapter serves its chain |
| `source_unavailable` | the head, a block or the logs could not be read. The reason is given, for example `logs:rate_limited`, or `head:threw` when the adapter threw instead of answering, and the cursor stays where it was. It is never read as "no events". |

`protocolCoverage(store, protocol, deployments)` answers for rule creation (#227):
- `monitored` or `lagging` if at least one deployment is;
- with `checked_at`, the oldest check among those deployments. A stored state is only what the last run saw, so a stopped collector still reads `monitored`. A caller that passes `max_age_ms` gets `source_unavailable` (`coverage_stale`) past that age. The limit is **to be set after baseline measurement**; without one, show `checked_at`;
- otherwise `source_unavailable` or `not_monitored`, with a reason. A protocol with no catalogued deployment is `not_monitored` (`no_deployment_in_catalog`).

## Run record

Every run stores:
- `deployments`, `new_events`, `duplicates`, `superseded`, `restored` and `unclassified_logs`;
- coverage per deployment;
- `delay_ms { count, median, max }`: the source-to-observation delay, block time to ingestion.

Alert-latency and precision targets are **to be set after baseline measurement** (#203, #254). This feed must not be described as real-time in any interface or copy until a measured delay and its coverage are published. `test/control-events.mjs` fails on such wording in this contract and the module. `test/claims.mjs` already covers the alert surfaces.

## Store interface

`getCursor`, `setCursor`, `hasEvent`, `putEvent`, `restoreEvent`, `supersedeAbove`, `putCoverage`, `getCoverage`, `putRun`, `listEvents`, `listRuns` and `takeNew`. There are two implementations: `createMemoryControlEventStore` (tests) and `d1ControlEventStore` (D1). `test/control-events-d1.mjs` runs one scenario against both, covering collect, replay, reorg, a returning block, fault and two consumers, and requires identical results.

- **Events are create-only.** `putEvent` is `INSERT OR IGNORE` on the event key, so a second write with that key returns `false` and changes nothing. A reorg sets `superseded_by_reorg`; no row is deleted.
- **Hand-off is claimed by compare-and-set.** `takeNew(consumer)` moves the consumer's high-water mark on the insertion sequence before it reads. Two runs racing for one consumer deliver each event once in total.
- **Cursor and coverage.** Each is one row per deployment, replaced whole.

## Alert integration (#227, #228, S14)

`protocolEventsForAlerts(store, consumer)` returns new observed events in the shape `evalProtocolEvent` in `worker/lib/alerts.js` reads: `{ protocol, kind, class, severity, evidence_ref, chain_id, block_number, tx_hash, observed_at }`.

- A restored event is handed over again, with the same `evidence_ref`. A consumer may have missed it while it was superseded, and a repeat can be recognised where a missed pause cannot.
- Otherwise each consumer receives an event once, so a pass with nothing new hands over nothing and an armed rule does not fire twice on one event.
- A superseded event is never handed over.
- Wiring this into the alert-scan state in `worker/handlers/cron.js` replaces `protocol_events: []` there. That is a one-line integration owned by the alert pipeline (S14). It is requested on #200 and not made in this change.

## Storage and scheduling (#508)

- **Migration.** `migrations/0043_control_events.sql` creates the tables of `CONTROL_EVENTS_SCHEMA` unchanged: `control_event_cursors`, `control_events`, `control_event_coverage`, `control_event_runs` and `control_event_consumers`. Slot 0043 was reserved for this store on #200. The migration is additive. `test/control-events-d1.mjs` checks that the file and the constant create the same objects.
- **Job.** `worker/lib/control-events-job.js` (`runControlEventCollection`) is the scheduled entry point. It skips, and touches no table, unless every precondition holds, in this order:

  | Skip reason | Condition |
  |---|---|
  | `disabled` | `CONTROL_EVENTS_ENABLED` is not exactly `"1"` |
  | `no_catalogue` | no deployment list was supplied (`CONTROL_EVENTS_CATALOGUE` unset or blank) |
  | `invalid_catalogue` | the list does not parse, or an entry lacks a unique `id`, a `protocol`, a positive integer `chain_id`, a 40-hex `address` or a `start_block` of 0 or more |
  | `no_binding` | no D1 binding |
  | `migration_not_applied` | one of the five tables is missing; the skip names them |
  | `reader_off` | the chain reader does not serve family `control_events`; `reader` gives its reason |

  When it runs, it groups deployments by chain. A chain with no log-source adapter is recorded `not_monitored` with reason `no_log_source`, and the other chains are collected. The outcome is `ok` only when every deployment with a log source was read. It is `partial` when some were `source_unavailable` or a chain failed, and `failed` when nothing on any chain could be read. The job never throws.
- **Log source.** `runScheduledControlEvents` opens the chain reader (`worker/lib/chain/reader.js`, family `control_events`) after the five checks above, and reads through `adapterFor(chain, "logs")`. A chain has a log source only when the source-mode record approves one for publication, the chain is listed and a routing revision for `logs` is active. A source in shadow is not asked: its deployments read `not_monitored` (`no_log_source`). Every read of a chain in one run goes to one endpoint, and `source_id` is that endpoint's id. A source that refuses a block range as too large is asked for half of it, for the rest of the run.
- **Scheduling.** The `*/30` tick in `worker/index.js` runs the job as `control-events`, after ingestion and the snapshot builder. `JOB_CATALOG` (`worker/lib/job-lag.js`) watches it, and `worker/lib/health-baseline.js` reads its switch, so a collector that is off does not count as a gap. With `CONTROL_EVENTS_ENABLED` unset every tick records one `skipped` run, reads no table and sends no request. `test/control-events-schedule.mjs` runs the job through the reader on simulated chains.

## Deployments

On 28 December 2026 the owner chose Aave V3 and Morpho on Ethereum. `docs/decisions/control-event-deployments.json` lists the six contracts, the source of each address, the events each publishes, and what is not covered. Nothing reads that file in production.

On the same day the owner approved the source: **the owner's own Ethereum nodes only**. A managed provider may be compared, never collected from, so when no own node answers the deployments read `source_unavailable` or `not_monitored`. A routing revision needs two endpoints, so two own nodes are needed, each verified for `latest_block` and `logs`.

To switch on, after the migrations and a check against the real nodes:

1. `node scripts/control-event-catalogue.mjs --start-block <newest final block>` prints the list. The job reads at most 10,000 blocks per contract and tick, and events before the first block are not collected.
2. The owner sets it as `CONTROL_EVENTS_CATALOGUE`, then `CONTROL_EVENTS_ENABLED` to `1`.

## Not in this version

- **Other chains.** They have no approved log source.
- **Control facts.** Closing and reopening the matching control fact in the deployment-evidence contract is left to that contract's owner. The event's `evidence_ref` is the input it needs.

## Rollback

Unset `CONTROL_EVENTS_ENABLED`. The tables stay and keep their rows; nothing reads them for scoring. Coverage then reads `not_monitored`, and `protocol_events` stays empty as it was before.
