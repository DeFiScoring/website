# Data contract: asset registry schema

Version: 1.0.0
Status: proposed (issue #150, parent #110)
Migration: `migrations/0018_registry.sql` (slot requested in #200; renumbered before merge if the index reallocates it)
Library: `worker/lib/registry.js` (`REGISTRY_CONTRACT_VERSION`)
Identifiers: [`identifiers.md`](identifiers.md) (#149)
Tests: `test/registry.mjs`

## What existed before

Before this migration the single D1 database (`HEALTH_DB`) had no registry tables. What touched identity:

- **Three tables:**
  - `watchlists(wallet, item, kind, …)` in `migrations/0002_watchlists.sql`. `item` is free text: a DeFiLlama slug or a chain-prefixed contract.
  - `health_scores` in `migrations/0001_init.sql`, keyed by `wallet` only.
  - `alert_rules` in `migrations/0007_alerts.sql`. A `price` rule keeps its token inside `params_json`.
- **Four in-code lists:**
  - `PROTOCOLS` in `worker/lib/protocols-data.js`;
  - `CHAINS` in `worker/lib/chains.js`;
  - `YIELD_TOKENS` in `worker/lib/defi-protocols.js`, where `underlying` is a ticker string;
  - `RWA_TOKENS` in the browser (`assets/js/rwa-asset-score.js`).
- Issuer, underlying, wrapper and bridge relationships were not modelled anywhere as data.

None of these is altered here. #159 maps them onto registry IDs.

**What is new:** the nine `registry_*` tables below, their indexes, and guard triggers.

## Conventions

| Rule | How it is enforced |
|---|---|
| Times are unix milliseconds UTC (`INTEGER`), the same as the existing tables | column types; the library checks they are safe integers |
| Canonical IDs come from `worker/lib/ids.js` | `CHECK` on the prefix and length; the library validates them fully |
| Addresses are stored normalized | they are only stored inside the natural key, and the library always builds that with `normalizeDeployment()` |
| Ratios and base-unit quantities are `TEXT` exact decimal strings, never `REAL` | a `CHECK` on every ratio column; `isDecimalString()`; the test fails on any `REAL` column |
| Rows are closed, never deleted | a `BEFORE DELETE` trigger on every table |
| A closed row is frozen | a `BEFORE UPDATE` trigger raises if the row is already closed, or if an identity or provenance column changes |
| `registry_events` is append-only | triggers reject every `UPDATE` and `DELETE` |
| Every write has provenance, a reason and an event | `validateProvenance()`; each write is a batch of the row plus its event |
| Foreign keys reference canonical IDs | `REFERENCES` where the target table is fixed; a prefix `CHECK` where an edge can point at any kind |

**Retention:** every registry row is kept indefinitely. Corrections close a row and add a new one, so history is never rewritten.

### Provenance columns (on every table)

| Column | Type | Null | Meaning |
|---|---|---|---|
| `source_ref` | TEXT | no | the source-register entry (#161/#195), or `steward` |
| `observed_at` | INTEGER ms | no | when the source says the fact was true (source time) |
| `recorded_at` | INTEGER ms | no | when the registry wrote the row (ingestion time) |
| `recorded_by` | TEXT | no | job run id (#109) or `steward:<id>` |
| `evidence_locator` | TEXT | no | where the evidence is: URL, R2 key or transaction reference |
| `evidence_hash` | TEXT | yes | SHA-256 of the evidence, 64 lower-case hex characters |

`test/registry.mjs` fails if any `registry_*` table lacks one of these columns, including any table added later.

### Validity and bitemporality (on every table except `registry_events`)

| Column | Type | Null | Meaning |
|---|---|---|---|
| `valid_from` | INTEGER ms | no | valid time, inclusive |
| `valid_to` | INTEGER ms | yes | valid time, exclusive. `NULL` means open. Set once. |
| `closed_at` | INTEGER ms | yes | recorded time at which `valid_to` was set. It is `NULL` exactly when `valid_to` is `NULL`. |

An as-of read takes a **valid time** `asOf` (was it true then?) and, optionally, a **recorded time** `knownAt` (what had the registry recorded by then?). A row matches when `valid_from <= asOf`, `recorded_at <= knownAt`, and either `valid_to` is `NULL`, or `valid_to > asOf`, or `closed_at > knownAt`. The last case means the closure had not yet been recorded at `knownAt`. This is what lets #152 answer "what did we publish on date D".

## Tables

### `registry_entities`
Issuers, custodians, bridge operators, marketplaces and other parties. Display and legal names are kept in `registry_names`, with history.

| Column | Type | Null | Notes |
|---|---|---|---|
| `id` | TEXT PK | no | `ent_…` |
| `kind` | TEXT | no | `issuer`, `custodian`, `bridge_operator`, `marketplace`, `protocol_operator` or `other` |
| `status` | TEXT | no | `active`, `merged` or `retired`. Can change; each change is logged in `registry_events`. |
| `successor_id` | TEXT FK → `registry_entities` | yes | set on merge |

### `registry_assets`
The economic asset (`ast_…`, `asset_kind = 'fungible'`) or NFT collection (`col_…`, `asset_kind = 'nft_collection'`). A `CHECK` keeps the prefix and the kind consistent. Class labels are kept in `registry_labels` (#151).

| Column | Type | Null | Notes |
|---|---|---|---|
| `id` | TEXT PK | no | `ast_…` or `col_…` |
| `asset_kind` | TEXT | no | `fungible` or `nft_collection` |
| `status` | TEXT | no | lifecycle: `candidate`, `active`, `delisted`, `migrated`, `redenominated`, `merged` or `retired` |
| `successor_id` | TEXT FK → `registry_assets` | yes | the successor link (#152) |

### `registry_deployments`
One asset on one chain at one address. Its `natural_key` is unique forever: a migration creates a new deployment and never moves a key.

| Column | Type | Null | Notes |
|---|---|---|---|
| `id` | TEXT PK | no | `dep_…` |
| `asset_id` | TEXT FK → `registry_assets` | no | |
| `natural_key` | TEXT UNIQUE | no | the output of `normalizeDeployment()`; a `CHECK` requires it to equal the four parts below joined |
| `chain_namespace` | TEXT | no | CAIP-2 namespace: `eip155`, `bip122` or `solana` |
| `chain_reference` | TEXT | no | CAIP-2 reference. The `chains` table from #204 is mapped by #159; there is no second chain table. |
| `asset_namespace` | TEXT | no | `erc20`, `erc721`, `erc1155`, `token` or `slip44` (native) |
| `asset_reference` | TEXT | no | **native identifier** (SLIP-44 coin type), **token contract**, SPL mint or **NFT collection** contract, normalized |
| `token_standard` | TEXT | no | `native`, `erc20`, `erc721`, `erc1155` or `spl`. It is `native` exactly when `asset_namespace = 'slip44'`. |
| `decimals` | INTEGER | yes | 0–255. `NULL` means unknown or not applicable. |
| `first_seen_ref` | TEXT | yes | finalized block or slot reference at the source |
| `provisional` | INTEGER 0/1 | no | 1 means not yet final at the source; the status is then `provisional` or `withdrawn` |
| `status` | TEXT | no | `provisional`, `active`, `deprecated` or `withdrawn` (removed by a reorganization) |

Indexes: `idx_registry_deployments_chain_ref` on (`chain_namespace`, `chain_reference`, `asset_reference`) resolves chain + contract. `idx_registry_deployments_asset` on (`asset_id`, `valid_from`) lists an asset's deployments. The `natural_key` unique index serves exact-key lookups. The test asserts all three with `EXPLAIN QUERY PLAN`.

### `registry_relationships`
Typed, directed edges between canonical IDs of any kind.

| Column | Type | Null | Notes |
|---|---|---|---|
| `id` | INTEGER PK | no | |
| `kind` | TEXT | no | `issued_by`, `underlying_of`, `wraps`, `bridged_from`, `receipt_of`, `migrated_to`, `redenominated_to`, `merged_into`, `split_into` or `custodied_by` |
| `from_id` | TEXT | no | canonical ID |
| `to_id` | TEXT | no | canonical ID, different from `from_id` |
| `ratio` | TEXT decimal | yes | exact: units of `to` per unit of `from` (a wrapper's backing, a redenomination factor) |
| `state` | TEXT | no | `current`, `closed` or `disputed`. It is `closed` exactly when `valid_to` is set. |

Direction: `from` *wraps* / *is bridged from* / *is a receipt of* / *is issued by* `to`.
- **Underlying:** `underlying_of`.
- **Wrapper:** `wraps`.
- **Bridge:** `bridged_from`, plus `custodied_by` for the bridge operator.
- **Issuer:** `issued_by`.

Indexes: `uq_registry_relationships_current` (one current edge per kind and pair), `idx_registry_relationships_from` and `idx_registry_relationships_to`.

### `registry_names`
Ticker, display name and legal name, with history. **Tickers are attributes, never keys**, so `value` has no uniqueness constraint. Looking a ticker up returns every candidate, and #152 reports that as `ambiguous`.

| Column | Type | Null | Notes |
|---|---|---|---|
| `id` | INTEGER PK | no | |
| `subject_id` | TEXT | no | canonical ID |
| `name_kind` | TEXT | no | `ticker`, `display_name` or `legal_name` |
| `value` | TEXT | no | 1–200 characters |
| `state` | TEXT | no | `current`, `closed` or `disputed` |

Indexes: `idx_registry_names_subject` and `idx_registry_names_value` (case-insensitive).

### `registry_labels` (vocabulary in #151)

| Column | Type | Null | Notes |
|---|---|---|---|
| `id` | INTEGER PK | no | |
| `subject_id` | TEXT | no | canonical ID |
| `label` | TEXT | no | class from the #151 vocabulary (lower snake case; not hard-coded in SQL, so classes can be added) |
| `sub_label` | TEXT | yes | for example the backing type or receipt kind |
| `is_primary` | INTEGER 0/1 | no | at most one open primary per subject (`uq_registry_labels_primary`) |
| `state` | TEXT | no | `asserted`, `corroborated`, `disputed` or `expired`. It is `expired` exactly when `valid_to` is set. |
| `confidence` | TEXT | no | `high`, `medium` or `low` |

Index: `idx_registry_labels_label`.

### `registry_control_facets` (#151)

| Column | Type | Null | Notes |
|---|---|---|---|
| `id` | INTEGER PK | no | |
| `subject_id` | TEXT | no | canonical ID |
| `facet` | TEXT | no | `issuer_control`, `freeze`, `upgrade` or `custody` |
| `value_state` | TEXT | no | `value`, `none` (verified absent) or `unknown` (not assessed). `none` and `unknown` are never merged. |
| `value` | TEXT | yes | present exactly when `value_state = 'value'` |

Index: `uq_registry_control_facets_open` (one open fact per subject and facet).

### `registry_identifier_mappings` (crosswalk in #154)

| Column | Type | Null | Notes |
|---|---|---|---|
| `id` | INTEGER PK | no | |
| `provider` | TEXT | no | provider slug |
| `provider_id_kind` | TEXT | no | `asset`, `chain`, `protocol`, `collection` or `deployment` |
| `provider_id` | TEXT | no | the provider's identifier |
| `subject_id` | TEXT | no | canonical ID |
| `method` | TEXT | no | `contract-exact`, `steward` or `provider-declared` only. Never a ticker or name match (#154, #155). |
| `confidence` | TEXT | no | `high`, `medium` or `low` |
| `state` | TEXT | no | `current`, `closed` or `disputed` |

Indexes: `uq_registry_identifier_mappings_current` (one current mapping per provider, id kind and id; a second one is rejected) and `idx_registry_identifier_mappings_subject`.

### `registry_events`
The append-only change log. One row per applied write, written in the same batch.

| Column | Type | Null | Notes |
|---|---|---|---|
| `id` | INTEGER PK | no | |
| `event_key` | TEXT UNIQUE | no | idempotency key: replaying an event is a no-op |
| `op` | TEXT | no | `create-asset`, `add-deployment`, `add-relationship`, `close`, … (#152 adds the lifecycle operations) |
| `subject_id` | TEXT | no | canonical ID the change is about |
| `table_name` | TEXT | no | the `registry_*` table written |
| `row_ref` | TEXT | no | primary key of the row written or closed |
| `reason` | TEXT | no | must not be empty |
| `before_json` | TEXT | yes | the state before the change |
| `after_json` | TEXT | yes | the state after the change |

Index: `idx_registry_events_subject`.

## States

| Object | States |
|---|---|
| Asset lifecycle | `candidate`, `active`, `delisted`, `migrated`, `redenominated`, `merged`, `retired` |
| Deployment | `provisional`, `active`, `deprecated`, `withdrawn` |
| Relationship, name, mapping | `current`, `closed`, `disputed` |
| Write result | `applied`, `rejected-conflict` (a constraint or trigger refused it), `no-op` (the event key was already applied). A missing reason or provenance throws before SQL runs. |
| Read result | `ok` / `resolved`, `not-found`, `unavailable` (the tables are absent), plus the #149 parse statuses for malformed input |

An empty registry (fresh database) is a valid state: reads return `ok` with empty lists.

## Lifecycle operations (#152)

`worker/lib/registry-lifecycle.js` builds on these tables. Every operation:

- needs a reason, an evidence locator and an `eventKey`;
- writes all of its row changes and their events in one batch, which is one D1 transaction;
- checks in that same batch that the rows it decided from are still as it read them. When two changes overlap, the later one is a `rejected-conflict` and stores nothing; read again and retry with the same `eventKey` (needs `batch_guards`, migration 0035);
- turns a replayed `eventKey` into a `no-op`;
- never deletes a row or edits an identity column.

| Operation | Effect |
|---|---|
| `rename` | closes the open `registry_names` row of that kind and opens a new one. IDs are unchanged. |
| `correct` | closes the wrong name row with a zero-length interval and inserts the corrected value over the same valid time. Reads with `knownAt` before the correction still return the old value. |
| `add-deployment` | multichain issuance. A deployment is `provisional` unless its source reference is finalized. |
| `migrate-contract` | adds a new deployment, deprecates and ends the old one, and adds a `migrated_to` edge |
| `redenominate` | adds a successor asset, closes the old one as `redenominated`, and adds a `redenominated_to` edge with an exact ratio. Observations are never rescaled in place. |
| `delist` | sets the status to `delisted` (the asset stays open and resolvable) and closes its current provider mappings |
| `merge` / `split` | closes the old asset with `successor_id` and `merged_into` / `split_into` edges |
| `relist` | undoes a delisting from `effectiveAt` on. The mappings the delisting closed stay closed; they return when a steward accepts them from a newer listing. |
| `finalize-deployment` | a `provisional` deployment becomes `active` and may be published. Needs `finalizedRef`, the final block or slot; it is kept in the event because the row's own reference cannot change. A read as known before it still finds a provisional one. |
| `withdraw-deployment` | for a reorganization: the deployment is `withdrawn` and ended |
| `correct-mapping` | closes the open mapping of a provider id and, with `subjectId`, opens one to the right subject. Its event leaves out the provider's id. |
| `correct-class` | closes every open label `from` and asserts `to`. Refused when another label would still decide the class. `to: null` only removes. |
| `correct-supply` | appends a supply observation that `supersedes` the wrong one, for the same subject and definition. The event names the two observations and no amount: a figure is read where its licence is checked. |
| `correct-relationship` | closes a wrong edge and, with `newToId`, opens the right one. Not for lineage edges (`merged_into`, `migrated_to`, `redenominated_to`, `split_into`). |
| `repoint-relationship` | `issued_by` / `custodied_by` only. It closes the current edge to `oldToId` at `effectiveAt` and opens one to `newToId`, as one event whose before/after are the old and new targets. That event is what a #158 issuer correction applies. It is refused unless the old edge is current and the new entity is registered. |

`correct-mapping`, `correct-class` and `correct-relationship` take an optional `effectiveAt`. Without it the row was wrong from the start: it gets a zero-length interval and its replacement covers the same time. With it, the row held until then.

**What cannot be undone.** A merge, split, redenomination or withdrawal ends a row, and the schema never reopens an ended row or reuses an id. Undoing one means registering a new asset or deployment, and the natural key of a contract can be registered only once. Changing that needs a migration.

Resolution results:

- `resolved`, or `resolved-historical` when the subject was valid at `asOf` but is not now;
- `tombstoned`, with a body giving the reason, `effective_at`, successor(s) and evidence. A tombstoned ID never answers 404 and is never reused (`mintRegistryId`);
- `ambiguous`, for a ticker held by several subjects: every candidate is listed and none is chosen;
- `provisional`, `not-found` or `unavailable`.

Asset status at a time is rebuilt from the `effective_at` of its events. The replayable fixtures are in `test/fixtures/registry-lifecycle/`.

## Crosswalk write side and attribution (#154 → #161)

`worker/lib/reconcile.js` proposes contract-exact mappings and never writes anything. `worker/lib/crosswalk-apply.js` is the write side. Tests: `node test/crosswalk-apply.mjs`.

**Acceptance.**
- `applyAcceptedProposals(db, result, listings, { accepted, steward, recordedAt, sourceRefFor })` writes a mapping only for a proposal key a steward accepted. The actor must be `steward:<id>`; a job cannot accept.
- The row keeps the listing's provenance:
  - `source_ref`: the provider's source-register id;
  - `observed_at` and `valid_from`: when the provider listed it;
  - `recorded_by`: the steward;
  - `evidence_locator`: `provider-listing:<provider>@<iso>#<provider_id>`;
  - `evidence_hash`: sha256 of the canonical listing as received.
- The event key is `xw:<provider>|<kind>|<id>-><subject>@<observed_at>`, so a replay writes nothing.
- After a steward closed the mapping, only a listing newer than the closing can open it again. An older one is `rejected-stale`.
- A proposal is refused (`rejected-blocked`) when its subject is blocked by a conflict.
- A proposal is refused (`rejected-stale`) when another current mapping now holds the provider id.

**Attribution.**
- `attributeObservation(db, obs)` attributes a provider observation to a subject only through a mapping that is non-disputed and valid at the observation's `observed_at`, as the registry knew it at the observation's `ingested_at`.
- A later re-mapping or dispute therefore never re-attributes history.
- The verdict is `attributed`, `unmapped`, `disputed`, `mismatch` or `ambiguous`. Only `attributed` is usable as a cap input under the #161 source policy, and the mapping's provenance comes back with the verdict.

## Crosswalk findings, run ledger and coverage (#154)

Migration `migrations/0058_crosswalk_findings.sql` (slot requested on #200; renamed if session 03 allocates another). Library `worker/lib/crosswalk-store.js` (`CROSSWALK_STORE_VERSION` 1.0.0). Tests: `node test/crosswalk-store.mjs`.

Neither table is a `registry_*` table. The store writes no registry table, and the test captures every statement it sends to prove it. A finding is a report: a mapping changes only through `crosswalk-apply.js` or a steward `closeRow`.

### `crosswalk_runs`

One row per provider per job run. Append-only (update and delete raise).

| Column | Type | Null | Meaning |
|---|---|---|---|
| `run_id`, `provider` | TEXT | no | Primary key. `run_id` is the job run id (#109). |
| `status` | TEXT | no | `complete`, `partial`, `unavailable` or `provider-silent` (`runStatus()` in `reconcile.js`). |
| `reconcile_version` | TEXT | no | `RECONCILE_VERSION` of the diff that produced the row. |
| `items_listed` | INTEGER | no | Items in the listing as received. |
| `findings_opened`, `_reobserved`, `_suppressed`, `_cleared` | INTEGER | no | What this run did to findings that name this provider. |
| `missing_json` | TEXT (JSON object) | no | This provider's delisting counters after the run. A non-complete run carries them unchanged. |
| `coverage_json` | TEXT (JSON object) | no | The provider-side coverage `reconcile()` reported for this listing. |
| `observed_at` | INTEGER ms | no | The listing's observation time. |
| `recorded_at`, `recorded_by` | INTEGER ms, TEXT | no | When and by whom the row was written. |
| `evidence_locator`, `evidence_hash` | TEXT | no, yes | `listingEvidence()`: `provider-listing:<provider>@<iso>` and the sha256 of the canonical listing. |

`CHECK (status = 'complete' OR findings_cleared = 0)`: a run that is not complete can clear nothing, even if the library were wrong. Index: `(provider, recorded_at)`.

### `crosswalk_findings`

One row per occurrence of a finding. The unique partial index `uq_crosswalk_findings_open` allows at most one open row per `dedupe_key`. Rows are never deleted. Identity columns never change, and a closed row is frozen (trigger).

| Column | Type | Null | Meaning |
|---|---|---|---|
| `id` | INTEGER | no | Occurrence id. |
| `dedupe_key` | TEXT (64 hex) | no | `reconcile()`'s stable key: type, provider, subject key and both sides. |
| `finding_type` | TEXT | no | One of `FINDING_TYPES`. |
| `provider` | TEXT | no | One provider, or `a+b` for a cross-provider finding. |
| `subject_key` | TEXT | no | Natural key, or `<provider>\|<kind>\|<id>`. Never a ticker or a name. |
| `sides_json` | TEXT (JSON array, ≥ 1) | no | Each side's `source` and `value`, plus `provider_id` and `attribute` when present. A ticker or name is carried for the steward, never compared. |
| `subjects_json` | TEXT (JSON array) | no | Registry ids named on any side; what an open conflict blocks. |
| `detail_json` | TEXT (JSON object) | no | `reason`, `action`, `complete_runs_missing`. |
| `observed_at` | INTEGER ms | no | The listing's observation time. For a cross-provider finding, the latest of its providers' listings. |
| `first_run_id`, `recorded_at`, `recorded_by` | | no | The run that opened this occurrence. |
| `last_run_id`, `last_observed_at` | | no | The latest run that reported it again. `last_observed_at` never moves back. |
| `state` | TEXT | no | `open`, `cleared` (by a complete run), `accepted` or `dismissed` (by a steward). |
| `closed_at`, `closed_by`, `close_reason`, `closed_run_id` | | yes | Set together on close. `closed_run_id` is set only for `cleared`. `accepted`/`dismissed` need `closed_by` = `steward:<id>`. |

Indexes: `(dedupe_key, id)` for lookups and `(state, provider)` for the open queue. Both are asserted with `EXPLAIN QUERY PLAN`.

### Rules

- **Recording a run.** `recordRun(db, { runId, result, listings, recordedAt, recordedBy })` writes the ledger rows and every finding change in one batch.
  - Replaying a `run_id` with the same providers is a no-op. With other providers it is `rejected-conflict`.
- **Re-observation.** A finding whose key is already open is re-observed: only `last_run_id` and `last_observed_at` move.
- **Clearing.** An open finding is cleared when it was not reported this time, and every provider it names ran `complete` in this batch.
  - A cross-provider finding stays open while one of its providers is partial or missing.
  - A partial, unavailable or silent run clears nothing, and the CHECK above enforces it.
- **After a steward closes a key.** Once a steward has accepted or dismissed a key, later runs count it as `suppressed` and do not reopen it.
- **Recurrence.** A cleared finding that recurs opens a new occurrence, and the old row stays as history.
- **Calling `reconcile()`.** It must be called with `priorFor(db, providers)`, which restores the delisting counters from the ledger and passes no open keys. A result computed against earlier open keys is refused (`PRIOR_DEDUPE`), because the store would read every skipped finding as resolved.
- **Closing by a steward.** `closeFinding(db, { id, state, steward, reason, at })` accepts or dismisses one open finding. It changes no mapping.

### Coverage summary

Served by `GET /api/v1/coverage?scope=crosswalk` (`as_of`, `known_at`): counts per provider and chain, the last run's status and times, and open findings by type. It gives no provider value, provider id or run id. `last_complete` is the newest listing that was compared, with its age against the `provider_listing` budget (`fresh`, `stale` or `expired`, [freshness.md](freshness.md)); it is `null` when none was. A provider with no run has `last_run: null` with a reason. An unreadable registry, or counts that do not reconcile, is a 503.

`coverageSummary(db, { asOf, knownAt })` uses the bitemporal as-of rule of `registry.js`. For each provider that has a ledger row or a mapping by then, it counts every registry deployment valid at `asOf`:
- **mapped:** a non-disputed mapping to the deployment or to its asset;
- **disputed:** only disputed mappings;
- **unmapped:** neither.

Each deployment is counted exactly once per provider, in total and per CAIP-2 chain. So `mapped + disputed + unmapped` equals the registry's own deployment count for that chain, and the summary reports `reconciles: true` only when that holds everywhere.

The summary also gives each provider's latest run as of then, and its open findings by type as known then. Without migration 0058 it still answers from the registry, with `store: 'unavailable'`.

### The reconciliation job

`runRegistryReconciliation(env, { run, sources })` (`worker/handlers/reconcile-registry.js`) runs one comparison: it asks each source for its listing, compares the listings with the registry, and calls `recordRun()`.

- **Off by default.** It runs only with `RECONCILE_ENABLED=1`. A live source also needs a recorded licence and redistribution class, by the same gate as market ingestion (#162).
- **Failures.** A source that throws, times out or sends an item the job cannot read is recorded `unavailable`. A listing with missing pages is `partial`. Neither closes anything or counts toward a delisting, and the other sources still count.
- **Old answers.** A complete listing that is past the `provider_listing` budget, dated ahead, or no newer than the last one compared is not compared. It is stored as `unavailable`, and the run names it as `stale` or `repeated` (`error_class` `stale_listing`). Otherwise one cached answer served twice would count as the two complete listings a delisting needs.
- **No mapping changes.** Proposed mappings and delistings wait for a steward. The run's `job_runs.detail` says how many wait.
- **Blocking.** `blockedSubjects(db)` lists the assets an open mapping conflict names. They may not be ranked until it closes. Accepting a conflict says it is real, so it keeps blocking until a mapping, a deployment, a merge or a split of one of those assets is recorded. Dismissing it says there was none.
- **Further contracts of a known asset.** They are a `new-candidate` finding that also names the asset. Nothing is added to it.
- **A retired contract that is still listed.** It is an `attribute-divergence` on `status`, not a new candidate.

### Limitations

- The summary counts registry deployments. It does not count provider items that have no registry deployment; those are `new-candidate` findings.
- `reconcile()`'s own per-listing coverage assigns a multichain item to its first listed chain. That view is kept in `coverage_json` as reported, and is not used for the registry-reconciled summary.
- The job is called daily, is switched off, and has no source yet (see below).

## Compatibility and rollback

- **Old Worker, new schema:** nothing reads these tables, and the existing suites run with the migration applied.
- **New Worker, old schema:** every read checks `registryAvailable()` and answers `{ status: 'unavailable' }`. The test runs this against a database built only from the migrations before `0018`.
- **0058 (#154):** the old Worker never reads `crosswalk_*`. In the new library, `storeAvailable()` gates every store read, and on a database without 0058 `recordRun()` answers `{ status: 'unavailable' }` (`test/crosswalk-store.mjs` builds one from the migrations before `0058`).
- **Rollback:** deploy the previous Worker and leave the tables in place. The migration is forward-only and idempotent (`IF NOT EXISTS`).

## History

- 1.0.0: first version (#150).
