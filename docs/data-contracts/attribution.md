# Attribution and concentration contract

Status: proposed (issue #513, parent #110). Code: `worker/lib/concentration.js` and, for storage, `worker/lib/attributions-d1.js`. Tests: `test/attribution.mjs` (storage), section 8 of `test/common-dimensions.mjs` (fixtures in `test/fixtures/concentration/`), and the `#513` section of `test/lookthrough.mjs`.

An attribution links a participant on a network (validator key, pool tag, sequencer or operator address) to a registry entity. A concentration measurement computes shares over weighted holdings at a stated **level**, and reports the weight it could not attribute as its own bucket.

## Attribution record

| Field | Type | Rule |
|---|---|---|
| `attribution_id` | text | Unique. |
| `participant` | text | Identifier on the network. Keyed with `holderKey` (`worker/lib/common-dimensions.js`, `docs/data-contracts/identifiers.md`): `eip155` lower-cased, with mixed case only as a valid EIP-55 checksum; `bip122` hex lower-cased; `solana` and an unstated chain compared exactly. |
| `network` | text | Network id (#204). A measurement for one network reads only that network's records. |
| `entity_id` | text | Registry entity (`ent_…`). |
| `level` | `operator` \| `entity` | The grouping this record creates. A measurement at one level reads only records of that level. Composing operator → entity is out of scope here. |
| `method` | enum | `self_declared`, `source_declared`, `steward_reviewed` or `inferred`. |
| `confidence` | enum | `low` < `medium` < `high`. |
| `source` | text | Source id (provider registry, #114) or steward review reference. |
| `valid_from` | ISO-8601 time | Inclusive. |
| `valid_to` | ISO-8601 time or null | Exclusive; null is open. Must be after `valid_from`. |
| `status` | enum | `current`, `superseded`, `disputed` or `withdrawn`. |
| `superseded_by` | `attribution_id` or null | Required exactly when `status` is `superseded`. |

`attributionProblems(record)` returns the violations. A measurement given any invalid record is `insufficient` (`attribution_invalid`): an invalid record is never applied or skipped silently.

### When a record applies
At `as_of`, a record applies to a participant only if all of these hold:
1. Its level and network match the measurement.
2. `valid_from <= as_of < valid_to`. A record not valid at `as_of`, expired or not yet started, does not apply.
3. Its `status` is `current`.
4. Its method is in the consumer's `allowed_methods`. A consumer may exclude `inferred`.
5. Its confidence is at or above the consumer's `min_confidence`. There is no default floor: above address level, a missing floor makes the measurement `insufficient`.

If the applying records name one entity, the participant joins it exactly once: agreeing sources and repeated evidence do not create additional weight or members. Applied evidence references are retained separately from the once-counted holding. If they name two or more, the participant is unattributed with `conflicting_attribution`, its candidate entities are listed, and the measurement state is `conflicting`.

## Unattributed weight

A holding with a missing, negative or non-numeric weight makes the measurement `insufficient` (`weight_unreadable`): the participant may be the largest one, so it is never skipped. A weight of zero holds nothing and is skipped.

Weight from a participant whose attribution is missing, not valid at `as_of`, not `current`, of an excluded method, below the confidence floor or conflicting is **unattributed**. Each such participant is listed with its weight and one reason: `no_attribution`, `not_valid_at_as_of`, `status_not_current`, `method_excluded`, `below_confidence_floor` or `conflicting_attribution`. If several filters apply, the reason is the last filter that removed the final candidate, taken in that order.

Unattributed weight stays in the denominator. It is never merged into the largest holder and never dropped. Every metric is reported under two scenarios, the bounds of #513:
- `unattributed_independent`: each unattributed participant is its own unit;
- `unattributed_one_entity`: all unattributed weight is one unit.

`unattributed_share` is reported on every measured output. At level `address` it is 0.

## Measurement output
`measureConcentration(holdings, params)` returns:
- `state`: `assessed`, `partial` (unattributed share above a stated `max_unattributed_share`; with no limit stated the state is never `partial`), `conflicting` or `insufficient` (with `reason`). `stale` is assigned by the caller under the freshness contract when the holdings snapshot is older than its limit.
- `level` and `unattributed_share`.
- `denominator`: total weight and participant counts.
- `groups`: units with weight, share and members. Each applied attribution is listed with its method, confidence, source, validity and a display `label`, such as `inferred (medium confidence)`. No attribution is shown without its label and method.
- `unattributed`.
- `metrics` under both scenarios.
- `formulas` and `parameters`.

`concentrationOutputProblems(output)` rejects a measured output without a level, without an unattributed share, without both bounds, or with an attribution that has no label.

Metrics, each rounded to 12 places:
- `top_n_share`;
- `hhi`;
- `effective_number` (1/HHI);
- `threshold_count`: the smallest number of largest units whose combined share strictly exceeds q;
- `gini`;
- `normalized_entropy`: null for one unit.

`n`, `q`, the confidence floor and the unattributed limit are model parameters. The library sets none of them.

Determinism: participants, groups and sums are taken in sorted order, so permuting holdings or attributions changes no byte of the output.

## Existing helpers

| Helper | Relation to the library |
|---|---|
| `class-native.topShare` | Delegates to `topNSum`, the same filter, sort and sum. Its tests are unchanged. |
| `class-nft.holderConcentration` | `top_share` delegates to `largestShare`. Counts are positive integers, so the sum is exact in any order. Its tests are unchanged. |
| `common-dimensions.topNShare` | Not delegated: it carries exclusions with reasons and address validation, and the library imports `holderKey` from that module. The library reproduces its shares on its fixtures (equivalence checks). |
| `class-derivative.operatorConcentration` | Not delegated: it sums float stakes in input order, and the library sums in sorted order, so identity is not provable for every input. The library reproduces it on its fixtures. |
| `lookthrough.concentration` (HHI) | Not delegated: it uses exact decimal strings (`worker/lib/decimal.js`) and the library uses floats. The library's HHI over the same identified shares, rounded to 12 places, equals it on the #230 fixtures. |

No existing expected value or published severity changes.

## Storage

Migration `0068_registry_attributions.sql`, store `worker/lib/attributions-d1.js` (`d1AttributionStore`). Every table carries the registry provenance columns (`source_ref`, `observed_at`, `recorded_at`, `recorded_by`, `evidence_locator`, `evidence_hash`). Stored times are unix ms UTC. Nothing is edited, deleted or replaced.

**`registry_attributions`**: one row per attribution, as its source stated it. It never changes.

| Column | Rule |
|---|---|
| `attribution_id` | `atr_` and the SHA-256 of the row's content, so a source read twice gives one row |
| `network_id` | CAIP-2 id, as `chains.expected_network_id` (`eip155:1`) |
| `participant_kind` | `validator_key`, `pool_tag`, `operator_address` or `sequencer_address`. There is no kind for a customer wallet |
| `participant` | Normalized. An address follows `holderKey` for its chain, a hex validator key is lower-cased, and any other key or tag is compared exactly |
| `entity_id` | An existing `registry_entities` row |
| `level`, `method`, `confidence` | As in the record above |
| `source_id` | The record's `source`. `source_ref` is the document or review |
| `reviewed_by` | Required when `method` is `steward_reviewed` |
| `valid_from`, `valid_to` | As first stated |

**`registry_attribution_events`**: what happened to an attribution afterwards. Each row states the whole new state.

| Column | Rule |
|---|---|
| `attribution_id` | The attribution |
| `status`, `superseded_by`, `valid_to` | As in the record above. The replacement must be a live record of the same participant and level |
| `reason` | Required |

- An attribution that stopped being true gets a `valid_to` and stays `current`, so earlier dates still read it. `superseded` means the record itself was replaced: it applies at no date.
- `disputed` can return to `current`. `superseded` and `withdrawn` are final.
- Events are recorded in time order.

**`registry_entity_roles`**: the network roles of an entity (`entity_id`, `role`, `valid_from`, `valid_to`, `closed_at`). `role` is `staking_operator`, `mining_pool` or `sequencer_operator`. The proposal was to add these to `registry_entities.kind`, but SQLite cannot extend that check without rebuilding a table others refer to. A separate table also lets one entity hold several roles, such as a custodian that runs validators. Evidence from before a role ended never opens it again (`role_ended_after_this_date`); the role can start again from its end date.

Indexes: `idx_registry_attributions_participant`, `idx_registry_attributions_entity`, `idx_registry_attribution_events`, `uq_registry_entity_roles_open`.

**Reading.** `attributions({ network, level, known_at })` returns contract records as recorded by `known_at`. `measureConcentration` then applies `as_of`, the status, the method and the confidence floor. A read never drops a disputed, withdrawn or inferred record: the measurement does, and states the reason.

**Limits.** No attribution source is approved, so the tables start empty and nothing calls the store. The registry has no entity merge, so two entity ids for one party count as two.

`registryAvailable()` does not require these tables. A database without 0068 keeps its registry.

## Out of scope
- Wallet clustering, or any attribution of customer wallets.
- Choosing or paying for an attribution dataset: an owner decision, and a row for #202.
- Collectors for validator sets (#182, #211).
- Portfolio concentration views (#230).
- Holder exclusions (#177).
- Any severity change (#185).

## Change history
- 0.1.0 (2026-12-15): first version (#513).
- 0.1.1 (2026-12-21): correct corroborated-attribution weight conservation (synthetic regression; no admission or severity change).
- 0.2.0 (2026-12-23): storage (migration 0068), participant kinds, entity roles. The record and the measurement are unchanged.
