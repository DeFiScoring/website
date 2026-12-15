# Protocol control events (`control-events/1`)

Owner: #508 (Session 06). Module: `worker/lib/control-events.js`. Test: `test/control-events.mjs` (offline, synthetic chain).

The `protocol_event` alert kind had no source: the scheduled job always built `state.protocol_events` empty. This collector reads the event logs of catalogued deployments and records each published control change as an **observed event**. Anomaly, suspected threat and confirmed incident are different classes, and this collector never produces them.

## Event families

| Family | Signatures | Provisional severity |
|---|---|---|
| `implementation_change` | `Upgraded(address)`, `BeaconUpgraded(address)` | high |
| `admin_change` | `AdminChanged(address,address)` | high |
| `ownership_transfer` | `OwnershipTransferred(address,address)` | high |
| `role_change` | `RoleGranted(bytes32,address,address)`, `RoleRevoked(bytes32,address,address)` | medium |
| `pause` | `Paused(address)`, `Unpaused(address)` | high |
| `timelock_operation` | `CallScheduled(…)`, `CallExecuted(…)` (OpenZeppelin `TimelockController`) | medium |
| `oracle_configuration` | `AssetSourceUpdated(address,address)`, `PriceOracleUpdated(address)` | high |

- **Matching.** A log matches a family when its first topic is the keccak-256 of one of the family's signatures and its address is the deployment's.
- **Other logs** are counted as `unclassified_logs` and not stored.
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
| `source_unavailable` | the head, a block or the logs could not be read. The reason is given, for example `logs:rate_limited`, and the cursor stays where it was. It is never read as "no events". |

`protocolCoverage(store, protocol, deployments)` answers for rule creation (#227):
- `monitored` or `lagging` if at least one deployment is;
- otherwise `source_unavailable` or `not_monitored`, with a reason. A protocol with no catalogued deployment is `not_monitored` (`no_deployment_in_catalog`).

## Run record

Every run stores:
- `deployments`, `new_events`, `duplicates`, `superseded` and `unclassified_logs`;
- coverage per deployment;
- `delay_ms { count, median, max }`: the source-to-observation delay, block time to ingestion.

Alert-latency and precision targets are **to be set after baseline measurement** (#203, #254). This feed must not be described as real-time in any interface or copy until a measured delay and its coverage are published. `test/control-events.mjs` fails on such wording in this contract and the module. `test/claims.mjs` already covers the alert surfaces.

## Store interface

`getCursor`, `setCursor`, `hasEvent`, `putEvent`, `supersedeAbove`, `putCoverage`, `getCoverage`, `putRun`, `listEvents`, `listRuns` and `takeNew`. There are two implementations: `createMemoryControlEventStore` (tests) and `d1ControlEventStore` (D1). `test/control-events-d1.mjs` runs one scenario against both, covering collect, replay, reorg, fault and two consumers, and requires identical results.

- **Events are create-only.** `putEvent` is `INSERT OR IGNORE` on the event key, so a second write with that key returns `false` and changes nothing. A reorg sets `superseded_by_reorg`; no row is deleted.
- **Hand-off is claimed by compare-and-set.** `takeNew(consumer)` moves the consumer's high-water mark on the insertion sequence before it reads. Two runs racing for one consumer deliver each event once in total.
- **Cursor and coverage.** Each is one row per deployment, replaced whole.

## Alert integration (#227, #228, S14)

`protocolEventsForAlerts(store, consumer)` returns new observed events in the shape `evalProtocolEvent` in `worker/lib/alerts.js` reads: `{ protocol, kind, class, severity, evidence_ref, chain_id, block_number, tx_hash, observed_at }`.

- Each consumer receives an event once, so a pass with nothing new hands over nothing and an armed rule does not fire twice on one event.
- A superseded event is never handed over.
- Wiring this into the alert-scan state in `worker/handlers/cron.js` replaces `protocol_events: []` there. That is a one-line integration owned by the alert pipeline (S14). It is requested on #200 and not made in this change.

## Not in this version

- **Migration.** `worker/lib/control-events-d1.js` (`d1ControlEventStore`) implements the same store on D1. Its tables are in `CONTROL_EVENTS_SCHEMA`: `control_event_cursors`, `control_events`, `control_event_coverage`, `control_event_runs` and `control_event_consumers`. No migration file carries them yet; session 03 allocates the slot through #200, and the schema becomes that migration unchanged. Until then nothing in the worker constructs the D1 store.
- **Scheduling.** A cron line, or a share of an existing tick, is a `worker/index.js` and `wrangler.jsonc` change for S03.
- **Catalogue.** The list of deployments to watch, and which chains have a registered log source, still need to be chosen. The primary-source evidence on #508 found no single source for every catalogued protocol.
- **Control facts.** Closing and reopening the matching control fact in the deployment-evidence contract is left to that contract's owner. The event's `evidence_ref` is the input it needs.

## Rollback

Disable the collector. Coverage then reads `not_monitored`, and `protocol_events` stays empty as it was before.
