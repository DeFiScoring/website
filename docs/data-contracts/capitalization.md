# Data contract: capitalization

Status: proposed (parent #111)

This document grows as the issues in #111 land. This version covers the **arithmetic** (#163). The observation tables (#160), the source hierarchy (#161), double-count rules (#164) and rank snapshots (#165) add their own sections.

## Observations (#160)

Code: `worker/lib/observations.js`. Storage: `migrations/0027_cap_observations.sql`. Tests: `test/observations.mjs`.

### What exists today

Nothing about a price or a supply is stored today. This section is new.
- **Prices.** `worker/lib/prices.js` caches bare spot numbers in KV for 60 seconds. The cache keeps no source time and no source name, and once tiers are merged it no longer says which tier answered.
- **Provider TVL.** `worker/lib/protocols.js` fetches TVL per protocol. A missing or non-numeric upstream value is `tvlUsd: null` with `missing: ["tvl"]`, so "unknown" and "zero" stay distinct (#580). It is not stored.
- **Provider market cap.** The same provider's market cap (`llama.mcap`) is read in `worker/lib/protocol-score.js`. It is passed undated and unsourced, with no supply definition, into the protocol liveness pillar, and it is not stored. It is **not** an input to, a fallback for or a cross-check of `cap_observations`. Using it would have to go through the source hierarchy (#161).
- **D1.** D1 holds user, alert, billing and wallet-score tables. Before this migration there was no price, supply, capitalization or rank column.

### Rules

- **Append-only.** Triggers forbid `UPDATE` and `DELETE` on all six tables. A restatement is a new row whose `supersedes` names the row it replaces. The replaced row must belong to the same series, or the write is a `TypeError` and nothing is stored. A series is defined per table: subject and quote currency (price), subject and definition (supply), pair (FX), subject (TVL), and subject and measure (cap and FDV). A correction therefore keeps the prior value and source in their own row, and it cannot hide another subject's or another definition's row. (Added 2026-12-16.) `superseded` (for an observation) and `restated` (for a cap or FDV) are derived when the table is read, from that link.
- **No REAL columns.** Money and quantities are exact TEXT strings: decimals for prices, rates and values, and integer strings in base units for supply. A JavaScript number given to a helper is a `TypeError`, because numbers lose integer precision above 2^53 − 1. Whether D1 returns large INTEGER values to Worker code exactly is still to be confirmed against the Cloudflare D1 documentation. This contract does not rely on it: every exact quantity is TEXT.
- **Times.** All times are unix ms UTC. An observation time later than the ingestion time is stored as given, with `clock_skew = 1`.
- **Statuses.** Observation statuses are the #119 vocabulary as frozen by #265: `observed`, `observed_zero`, `stale`, `partial`, `unavailable`, `insufficient` and `conflicting`. `unpriced` and `demo` never describe a stored observation. The documented extensions are `superseded`, `computed`, `withheld` and `restated`.
  - `observed_zero` is an affirmative zero.
  - `unavailable` and `insufficient` carry no value and must give a reason.
  - A missing row reads as status `none`, never as zero.
- **Separate measures.** Fully diluted valuation (`fdv_observations`, from a `max` or `total` supply) and protocol TVL (`tvl_observations`) have their own tables. `cap_observations` has no column for either. A trigger refuses a cap whose supply observation is not `circulating`. The helper accepts observation IDs only, so no TVL or FDV figure can be passed in.
- **Same subject.** `computeCap` and `computeFdv` take a subject and observation IDs. The price observation and the supply observation must carry that subject's `subject_type` and `subject_id`. An equal id string under another subject type is another subject. An FX row is keyed by its currency pair, not by the subject; the arithmetic matches the pair against the price currency.
- **Inputs known when recorded.** Every input (price, supply, FX) must have `ingested_at` no later than the derived row's `recorded_at`. This is the rule the as-of readers apply (`ingested_at <= T`). The comparison is with `recorded_at`, not `effective_at`: a row recorded now for a past effective time may use an observation that arrived late, and, since `recorded_at` is the write time, a row cannot claim an earlier time to use or exclude an observation.
- **`recorded_at` is the writer's clock (#587).** The helpers store the writer's clock (`clock.now`, default `Date.now()`; injected by the job runner and by tests, never read from input data). A `recorded_at` given by the caller is only checked: more than `RECORDED_AT_SKEW_MS` (60 s) away from the clock is a `TypeError`, nothing stored. A derived row can therefore not be back-dated past a publication, and the snapshot-addressed FDV read (`recorded_at <= published_at`, `read-api-v1.md`) cannot be changed by a later write. Historical imports and licensed backfills record at the time they run, with the past date in `effective_at`: they are new knowledge, shown from the next publication on. Observation times (`observed_at`, `ingested_at`) of the inputs are not rewritten. A database trigger backing the rule for rows inserted outside the helpers is optional and needs a migration slot (#200).
- **Refusal form.** A derivation that breaks either rule throws a `TypeError` and stores nothing, as a wrong supply definition does. No `withheld` row is written: these tables are append-only, and such a row would itself tie the subject to another subject's observation, or to an input that was not yet ingested. A caller that wants a trace of refused derivations records the error itself. Migration `0042_derived_row_guards.sql` also enforces subject identity and input availability for direct D1 inserts (#588).
- **Superseded inputs: allowed by ID.** Owner decision, 15 December 2026 (#588): a derivation may explicitly cite an observation already superseded when the row is recorded. Subject identity and availability checks still apply. `latestPrice` and `latestSupply` continue selecting the restatement; `test/observations.mjs` pins both behaviors.

### Tables

#### `price_observations`

| Column | Type | Null | Meaning |
|---|---|---|---|
| `obs_id` | TEXT | no | Row id (`pob_`/`sob_`/`fob_`/`tob_` + 32 hex). |
| `subject_type` | TEXT | no | #156 subject type (`asset`, `deployment`, `protocol`; `fx_pair` for FX). |
| `subject_id` | TEXT | no | #156 subject id (`EUR/USD` for FX). |
| `observed_at` | INTEGER | no | unix ms UTC: the source's own timestamp for the value. |
| `ingested_at` | INTEGER | no | unix ms UTC: when the row was written. |
| `clock_skew` | INTEGER | no | 1 when `observed_at > ingested_at`. The times are kept as given, never swapped. |
| `source_id` | TEXT | no | Source register entry (#161, #195). |
| `evidence_locator` | TEXT | no | Where the raw evidence is (an R2 key per #114, a URL or a tx ref). |
| `evidence_hash` | TEXT | yes | SHA-256 of the raw evidence, lower-case hex. |
| `status` | TEXT | no | #119 status (cap/FDV: `computed` or `withheld`). |
| `reason` | TEXT | yes | Machine-readable reason. Required unless `observed`/`observed_zero`. |
| `supersedes` | TEXT | yes | The row this one restates. Rows are never updated. |
| `quote_currency` | TEXT | no | ISO-4217 currency of `price`. |
| `price` | TEXT | yes | Exact decimal string, per one whole token. NULL when `unavailable`/`insufficient`; `'0'` only when `observed_zero`. |
| `source_kind` | TEXT | no | `aggregator`, `venue`, `issuer_nav` or `oracle`. |
| `aggregation_method` | TEXT | yes | As stated by the source, if any. |

#### `supply_observations`

| Column | Type | Null | Meaning |
|---|---|---|---|
| `obs_id` | TEXT | no | Row id (`pob_`/`sob_`/`fob_`/`tob_` + 32 hex). |
| `subject_type` | TEXT | no | #156 subject type (`asset`, `deployment`, `protocol`; `fx_pair` for FX). |
| `subject_id` | TEXT | no | #156 subject id (`EUR/USD` for FX). |
| `observed_at` | INTEGER | no | unix ms UTC: the source's own timestamp for the value. |
| `ingested_at` | INTEGER | no | unix ms UTC: when the row was written. |
| `clock_skew` | INTEGER | no | 1 when `observed_at > ingested_at`. The times are kept as given, never swapped. |
| `source_id` | TEXT | no | Source register entry (#161, #195). |
| `evidence_locator` | TEXT | no | Where the raw evidence is (an R2 key per #114, a URL or a tx ref). |
| `evidence_hash` | TEXT | yes | SHA-256 of the raw evidence, lower-case hex. |
| `status` | TEXT | no | #119 status (cap/FDV: `computed` or `withheld`). |
| `reason` | TEXT | yes | Machine-readable reason. Required unless `observed`/`observed_zero`. |
| `supersedes` | TEXT | yes | The row this one restates. Rows are never updated. |
| `definition` | TEXT | no | Supply definition: `circulating`, `total`, `max`, `distributed`, `represented` or `nft_eligible`. |
| `amount_base` | TEXT | yes | Integer string in base units. NULL when `unavailable`/`insufficient`. |
| `decimals` | INTEGER | no | Base-unit decimals (0–36). |
| `units` | TEXT | no | `token` or `nft`. |
| `attribution` | TEXT | no | `issuer_reported`, `third_party_computed` or `chain_derived`. |
| `methodology_ref` | TEXT | no | The source's methodology for this definition. |
| `chain_ref` | TEXT | yes | CAIP-2 chain, required when chain-derived. |
| `block_ref` | TEXT | yes | Block number or hash, required when chain-derived. |

#### `fx_observations`

| Column | Type | Null | Meaning |
|---|---|---|---|
| `obs_id` | TEXT | no | Row id (`pob_`/`sob_`/`fob_`/`tob_` + 32 hex). |
| `subject_type` | TEXT | no | #156 subject type (`asset`, `deployment`, `protocol`; `fx_pair` for FX). |
| `subject_id` | TEXT | no | #156 subject id (`EUR/USD` for FX). |
| `observed_at` | INTEGER | no | unix ms UTC: the source's own timestamp for the value. |
| `ingested_at` | INTEGER | no | unix ms UTC: when the row was written. |
| `clock_skew` | INTEGER | no | 1 when `observed_at > ingested_at`. The times are kept as given, never swapped. |
| `source_id` | TEXT | no | Source register entry (#161, #195). |
| `evidence_locator` | TEXT | no | Where the raw evidence is (an R2 key per #114, a URL or a tx ref). |
| `evidence_hash` | TEXT | yes | SHA-256 of the raw evidence, lower-case hex. |
| `status` | TEXT | no | #119 status (cap/FDV: `computed` or `withheld`). |
| `reason` | TEXT | yes | Machine-readable reason. Required unless `observed`/`observed_zero`. |
| `supersedes` | TEXT | yes | The row this one restates. Rows are never updated. |
| `base` | TEXT | no | ISO-4217 base currency (1 base = `rate` quote). |
| `quote` | TEXT | no | ISO-4217 quote currency. |
| `rate` | TEXT | yes | Exact decimal string. |
| `fx_date` | TEXT | no | **FX date** (YYYY-MM-DD) the rate is for. |

#### `tvl_observations`

| Column | Type | Null | Meaning |
|---|---|---|---|
| `obs_id` | TEXT | no | Row id (`pob_`/`sob_`/`fob_`/`tob_` + 32 hex). |
| `subject_type` | TEXT | no | #156 subject type (`asset`, `deployment`, `protocol`; `fx_pair` for FX). |
| `subject_id` | TEXT | no | #156 subject id (`EUR/USD` for FX). |
| `observed_at` | INTEGER | no | unix ms UTC: the source's own timestamp for the value. |
| `ingested_at` | INTEGER | no | unix ms UTC: when the row was written. |
| `clock_skew` | INTEGER | no | 1 when `observed_at > ingested_at`. The times are kept as given, never swapped. |
| `source_id` | TEXT | no | Source register entry (#161, #195). |
| `evidence_locator` | TEXT | no | Where the raw evidence is (an R2 key per #114, a URL or a tx ref). |
| `evidence_hash` | TEXT | yes | SHA-256 of the raw evidence, lower-case hex. |
| `status` | TEXT | no | #119 status (cap/FDV: `computed` or `withheld`). |
| `reason` | TEXT | yes | Machine-readable reason. Required unless `observed`/`observed_zero`. |
| `supersedes` | TEXT | yes | The row this one restates. Rows are never updated. |
| `tvl_usd` | TEXT | yes | Protocol TVL in USD, exact decimal string. Never a market cap. |

#### `cap_observations`

| Column | Type | Null | Meaning |
|---|---|---|---|
| `cap_id` | TEXT | no | Row id (`cap_` + 32 hex). |
| `subject_type` | TEXT | no | #156 subject type (`asset`, `deployment`, `protocol`; `fx_pair` for FX). |
| `subject_id` | TEXT | no | #156 subject id (`EUR/USD` for FX). |
| `effective_at` | INTEGER | no | unix ms UTC: the **effective date** the figure describes. |
| `measure` | TEXT | no | `circulating_market_cap` (cap) or `fully_diluted_valuation` (FDV). |
| `currency` | TEXT | no | Always `USD`. |
| `value` | TEXT | yes | Published value: 6 dp, half-even (#163). |
| `exact` | TEXT | yes | The exact product. |
| `sort_key` | TEXT | yes | Order-preserving string key (#163). `ORDER BY sort_key` is numeric order. |
| `price_obs_id` | TEXT | yes | Input price observation. |
| `supply_obs_id` | TEXT | yes | Input supply observation (circulating for caps; max or total for FDV, by trigger). |
| `fx_obs_id` | TEXT | yes | Input FX observation, when the price is not in USD. |
| `fx_staleness_ms` | INTEGER | yes | **Staleness** of the FX rate at `effective_at`. |
| `price_staleness_ms` | INTEGER | yes | **Staleness** of the price at `effective_at`. |
| `supply_staleness_ms` | INTEGER | yes | **Staleness** of the supply at `effective_at`. |
| `arithmetic_version` | TEXT | no | `cap-math` version (#163). |
| `source_policy_version` | TEXT | yes | Version of the #161 source-hierarchy policy that chose the inputs. NULL only for rows written without a selector. |
| `status` | TEXT | no | #119 status (cap/FDV: `computed` or `withheld`). |
| `exclusion_reason` | TEXT | yes | **Reason for exclusion** when `withheld`: `no-price`, `no-supply`, `no-fx`, `price-unusable`, `supply-unusable`, `fx-unusable`, `stale-input`, `rejected-input`, `unit-mismatch`, `missing-fx`, `not-circulating` or `not-total-or-max`. |
| `recorded_at` | INTEGER | no | unix ms UTC: when the row was written. |
| `supersedes` | TEXT | yes | The row this one restates. Rows are never updated. |

#### `fdv_observations`

| Column | Type | Null | Meaning |
|---|---|---|---|
| `fdv_id` | TEXT | no | Row id (`fdv_` + 32 hex). |
| `subject_type` | TEXT | no | #156 subject type (`asset`, `deployment`, `protocol`; `fx_pair` for FX). |
| `subject_id` | TEXT | no | #156 subject id (`EUR/USD` for FX). |
| `effective_at` | INTEGER | no | unix ms UTC: the **effective date** the figure describes. |
| `measure` | TEXT | no | `circulating_market_cap` (cap) or `fully_diluted_valuation` (FDV). |
| `currency` | TEXT | no | Always `USD`. |
| `value` | TEXT | yes | Published value: 6 dp, half-even (#163). |
| `exact` | TEXT | yes | The exact product. |
| `sort_key` | TEXT | yes | Order-preserving string key (#163). `ORDER BY sort_key` is numeric order. |
| `price_obs_id` | TEXT | yes | Input price observation. |
| `supply_obs_id` | TEXT | yes | Input supply observation (circulating for caps; max or total for FDV, by trigger). |
| `fx_obs_id` | TEXT | yes | Input FX observation, when the price is not in USD. |
| `fx_staleness_ms` | INTEGER | yes | **Staleness** of the FX rate at `effective_at`. |
| `price_staleness_ms` | INTEGER | yes | **Staleness** of the price at `effective_at`. |
| `supply_staleness_ms` | INTEGER | yes | **Staleness** of the supply at `effective_at`. |
| `arithmetic_version` | TEXT | no | `cap-math` version (#163). |
| `source_policy_version` | TEXT | yes | Version of the #161 source-hierarchy policy that chose the inputs. NULL only for rows written without a selector. |
| `status` | TEXT | no | #119 status (cap/FDV: `computed` or `withheld`). |
| `exclusion_reason` | TEXT | yes | **Reason for exclusion** when `withheld`: `no-price`, `no-supply`, `no-fx`, `price-unusable`, `supply-unusable`, `fx-unusable`, `stale-input`, `rejected-input`, `unit-mismatch`, `missing-fx`, `not-circulating` or `not-total-or-max`. |
| `recorded_at` | INTEGER | no | unix ms UTC: when the row was written. |
| `supersedes` | TEXT | yes | The row this one restates. Rows are never updated. |

#### Indexes

| Index | Table | Columns | Serves |
|---|---|---|---|
| `idx_price_obs_latest` | `price_observations` | subject_type, subject_id, source_id, observed_at | Latest per subject/source(/definition) as of T. |
| `idx_price_obs_subject` | `price_observations` | subject_type, subject_id, observed_at | Per-subject history and as-of reads. |
| `idx_supply_obs_latest` | `supply_observations` | subject_type, subject_id, definition, source_id, observed_at | Latest per subject/source(/definition) as of T. |
| `idx_supply_obs_def` | `supply_observations` | subject_type, subject_id, definition, observed_at | Per-subject history and as-of reads. |
| `idx_fx_obs_pair` | `fx_observations` | base, quote, fx_date, observed_at | Per-subject history and as-of reads. |
| `idx_tvl_obs_subject` | `tvl_observations` | subject_type, subject_id, observed_at | Per-subject history and as-of reads. |
| `idx_cap_obs_subject` | `cap_observations` | subject_type, subject_id, effective_at | Per-subject history and as-of reads. |
| `idx_fdv_obs_subject` | `fdv_observations` | subject_type, subject_id, effective_at | Per-subject history and as-of reads. |
| `idx_price_obs_supersedes` | `price_observations` | supersedes | Is this row superseded or restated? |
| `idx_supply_obs_supersedes` | `supply_observations` | supersedes | Is this row superseded or restated? |
| `idx_escrow_obs_latest` | `escrow_observations` | bridged_deployment_id, escrow_account, observed_at | Newest balance per bridged leg and account as of T ([contract](escrow-observations.md)). |
| `idx_escrow_obs_supersedes` | `escrow_observations` | supersedes | Is this row restated? |
| `idx_fx_obs_supersedes` | `fx_observations` | supersedes | Is this row superseded or restated? |
| `idx_tvl_obs_supersedes` | `tvl_observations` | supersedes | Is this row superseded or restated? |
| `idx_cap_obs_supersedes` | `cap_observations` | supersedes | Is this row superseded or restated? |
| `idx_fdv_obs_supersedes` | `fdv_observations` | supersedes | Is this row superseded or restated? |

`EXPLAIN QUERY PLAN` assertions in `test/observations.mjs` cover the two named queries: "latest per subject/source/definition as of T" uses `idx_price_obs_latest` / `idx_supply_obs_latest`, and "all inputs of cap observation X" uses primary-key lookups only.

### Retention

The numbers are to be set after the baseline measurement (#114).

| Table | Class | Notes |
|---|---|---|
| `price_observations` | hot (D1), raw evidence in archive | The raw payload is kept immutably in object storage (#114) and referenced by `evidence_locator` / `evidence_hash`. |
| `supply_observations` | hot (D1), raw evidence in archive | Same as above. |
| `escrow_observations` | hot (D1), raw evidence in archive | Same as above. Empty. Not yet in the set that `test/archive-retention.mjs` checks. |
| `fx_observations` | hot (D1), raw evidence in archive | One row per pair and date per source. Coordinates with #73. |
| `tvl_observations` | hot (D1), raw evidence in archive | Same as above. |
| `cap_observations` | hot (D1) | Must stay as long as any published snapshot (#165) cites it. |
| `fdv_observations` | hot (D1) | Same as above. |

## Arithmetic (#163)

Library: `worker/lib/cap-math.js`
Library version: 1.0.0 (`CAP_MATH_VERSION`; every result carries it as `libVersion`, and #160 stores it on each `cap_observations` row)
Tests: `test/cap-math.mjs`

### Inputs are exact

| Input | Shape | Rules |
|---|---|---|
| Supply | `{ base, decimals }` | `base` is an integer string of base units (no sign, exponent or leading zeros). `decimals` is 0–36. |
| Price | `{ amount, currency }` | `amount` is a decimal string, positive, with at most 30 fractional digits. `currency` is ISO 4217. It must be the **observed market price**. |
| FX | `{ base, quote, rate, date, kind: 'fiat' }` | One `base` unit equals `rate` `quote` units, observed on `date`. It must be a fiat FX observation. A rate implied by a stablecoin's or any crypto asset's price is refused. |

A JavaScript `number` (or `bigint`) passed for any money or quantity is a programming error and **throws** `TypeError`. A malformed string returns `rejected-input` with a typed reason.

### Internal representation and rounding

- Values are BigInt fixed point: an integer plus a power-of-ten scale. Supply × price × FX is multiplied **exactly**. The exact product has scale ≤ 36 + 30 + 30 = 96, so nothing is lost before the final step.
- The published value is rounded **once**, at the end, using **half-even** (banker's) rounding, to **6 decimal places** (micro-USD). This is `OUTPUT_SCALE`.
- Each result also carries:
  - `exact`, the unrounded canonical decimal string;
  - `sortKey`, an order-preserving string built from the exact value: a 3-digit integer-part length, the integer digits, then the fraction padded to 96 places.

  Two caps that are equal at 6 places still order deterministically. #165 owns the tie policy. Ranking compares the published value, not `sortKey` (owner decision, 2026-12-16).
- Sums (`sumCaps`) add exact values, so they are exact and order-independent. A term that is not `computed` or `observed-zero` makes the whole sum `rejected-input`, so a total never silently drops a member. Mixed measures or currencies give `unit-mismatch`. A term without an `exact` string is `rejected-input` with reason `sum-term-not-exact`, so a published or formatted `value` never feeds back into a total. (Added 2026-12-16.)
- No floating-point operation touches money or quantity. The test scans the module for `Number(`, `parseFloat`, `parseInt` and `Math.`.

### Measures

| Measure | Function | Meaning |
|---|---|---|
| `circulating_market_cap` | `circulatingCapUsd(supply, price, fx?)` | circulating supply × observed market price (× FX) |
| `par_value` | `parValueUsd(supply, peg)` | supply × peg. A separately named figure for cohorts that need it (#171). It is never published as a market cap. |

**There is no peg assumption.** A stablecoin observed at 0.87 has a market cap of supply × 0.87.

### Result states

| Status | Meaning |
|---|---|
| `computed` | `value`, `exact`, `currency: 'USD'`, `scale`, `rounding`, `sortKey`, `measure`, `libVersion`, and `fx` when converted |
| `observed-zero` | the supply was observed to be zero. This is a real zero, not a missing value. |
| `rejected-input` | a typed `reason`, for example `price-zero`, `decimals-out-of-range`, `fx-not-fiat-observation` or `fx-date-missing` |
| `unit-mismatch` | wrong FX pair, FX given with a USD price, or mixed measures in a sum |
| `missing-fx` | a non-USD price with no FX observation. There is **no 1:1 fallback**. |

No state produces a number by default. A zero price is rejected because it is not a market observation.

### Replay

Recomputing a result from the same inputs with the same `libVersion` reproduces every string exactly. Stored `cap_observations` rows record their input observation IDs and `arithmetic_version`, so a cap can be recomputed from them (see Observations).

## Rank snapshots (#165)

Code: `worker/lib/rank-snapshot.js`; storage: `migrations/0023_rank_snapshots.sql`;
replay: `scripts/replay-rank-snapshot.mjs`; tests: `test/rank-snapshot.mjs`
(reconciliation: `test/first-cohort.mjs`).

A snapshot ranks one cohort at one declared `snapshot_at`. It has one header
and **one row per catalogued subject**, ranked or not. Subjects are #156
references (`subject_type`, `subject_id`).

### Header

These fields are required. The schema rejects a header without them.

| Field | Meaning |
|---|---|
| `snapshot_at` | The declared as-of time (ISO-8601 UTC). |
| `max_observation_age_s` | The observation-age cut-off. An input older than this, or later than `snapshot_at`, is withheld as `stale-input`. So is an input with no observation time (see Rows). |
| `tie_policy` | See below. It is stored in the header as JSON. |
| `inclusion_policy_version`, `source_policy_version`, `netting_policy_version` | Versions of the upstream decisions (#153, #161, #164). |
| `selection_version` | Version of the [selection procedure](/docs/methodology/first-cohort-selection/) that chose the members (#169, migration 0077). Optional: null means none was recorded. It is part of `content_hash` only when set, so earlier snapshots keep their hashes. A build that carries it is refused (`rejected-storage`) while the column does not exist. |
| `arithmetic_version`, `builder_version` | The `cap-math` and builder versions. |
| `n_catalogued`, `n_eligible`, `n_ranked`, `n_withheld`, `n_excluded`, `n_pending` | The universe denominator. |
| `coverage` | Null until #167. A snapshot is not public before then. |
| `content_hash` | SHA-256 of the canonical JSON of the hashed header fields and the rows. |

The schema enforces two invariants:
- `n_catalogued = n_ranked + n_withheld + n_excluded + n_pending`
- `n_eligible = n_ranked + n_withheld`

Tombstoned rows are kept in later snapshots and counted with `n_excluded`.

### Tie policy (version 1.0.0)

- **Comparison.** Caps are compared on the published value, rounded half-even to 6 decimal places. The owner confirmed this precision on 2026-12-16: two caps that differ only below the 6th place are a tie, even though their `exact` values differ. `test/cap-scenarios.mjs` uses the same rule in its reference ranking.
- **Equal values.** They get distinct ranks: the tiebreak is `subject_id` ascending, in byte order.
- **Result.** Ranks are dense, unique and form one total order. The order does not depend on member input order.

### Rows

| `row_status` | `rank` | `reason` |
|---|---|---|
| `ranked` | 1..n | null |
| `withheld` | null | One of: `stale-input`, `conflicting-sources`, `no-attributable-supply`, `unreconciled-representation`, `under-correction`, `licence-restricted`, `no-price`, `observed-zero`, `cap-not-computed`. |
| `excluded` | null | The inclusion-policy reason. |
| `tombstoned` | null | The lifecycle reason, for example `delisted`. |
| `pending` | null | Inclusion is pending. |

A rank exists only on a row whose cap status is `computed`. This is a schema CHECK. A withheld subject is never placed by estimate and never omitted.

**Undated inputs (#589).** A member ranks only when every input it is given carries an `observed_at` inside the budget: its supply, its price and, when one is given, its FX input.
- A missing or `null` `observed_at` on any one of them withholds the row as `stale-input`, whatever the other inputs say. An input with no time cannot be shown to meet the cut-off.
- An FX input's day-level `date` is not an observation time.
- The row stays in the snapshot and in `n_withheld`; the ranks of the other rows stay dense.
- An `observed_at` that is present but is not an ISO-8601 string still fails the whole build, as before.
- `builder_version` stays `1.0.0`. No snapshot was published under the earlier behaviour. An archive whose input has an undated price, supply or FX on a ranked member no longer replays to its archived hash.

### Lifecycle and freezing

Snapshots move through these states:
- `building` → `published`, `incomplete` or `failed`
- `published` → `superseded` or `restated`
- `superseded` → `restated`

Triggers enforce what can change:
- Rows can be inserted only while the header is `building`, and can never be updated or deleted.
- Headers can never be deleted.
- Once a header leaves `building`, only `status`, and `superseded_by` (which can be set once), may change.

`persistSnapshot` writes a snapshot:
- A complete crawl is published.
- An incomplete crawl is stored as `incomplete`, with its reason, and is never public.
- Rebuilding the same content is a `no-op`.
- Rebuilding different content over a frozen snapshot is `rejected-conflict`.
- A build that no longer matches its own hash is `rejected-integrity` (#589). Before any statement is built, the header and rows are checked against the invariants (`check: "invariants"`) and re-hashed (`check: "content-hash"`, with the `expected` and `actual` hashes). A changed value, rank, cited input, count or hash writes no header and no rows. The check runs first, so a changed build is refused even when the hash it carries equals a stored snapshot's.

`restateSnapshot` writes a correction as a new revision. The revision sets `supersedes` and requires a restatement note (#158). The original keeps its rows and hash and is marked `restated`. The restating build is checked the same way and refused as `rejected-integrity`; the original is then left as it was.

`currentSnapshot` returns the latest published snapshot time and its age:
- `fresh`, or `stale` when older than the caller's budget. The budget is set after the baseline measurement.
- `none-yet` when nothing has been published.

### Replay

```bash
node scripts/replay-rank-snapshot.mjs test/fixtures/rank-snapshot/archive-01.json
```

The script rebuilds the snapshot from its archived input and policy versions. It exits 0 when the hash matches. On a mismatch it prints each differing row by subject and exits 1.

`replaySnapshot` makes two comparisons (#589):
- **Rebuild** (`rebuild_match`). The snapshot rebuilt from `archive.input` has the archived `content_hash`.
- **Stored rows** (`rows_consistent`). When the archive carries `rows`, the archived header and rows must themselves hash to the archived `content_hash` (`stored_hash`). Unchanged inputs do not vouch for a changed stored row.
  - Rows may be in builder shape or as `rank_snapshot_rows` holds them, with `inputs` as JSON text. The text is parsed before hashing. Text that does not parse is a changed row.
  - A header field the archive leaves out is taken from the rebuild, so an archive whose header holds only the hash can still be checked. `header_missing` lists those fields.
  - That borrowing is sound only when the rebuild matched. When the rebuild did not match and the archived header is partial, the stored rows are not judged: `rows_consistent` and `stored_hash` are `null`, and the script says so instead of blaming the rows.

`match` is true only when the rebuild matches and the stored rows have not failed. An archive without `rows` is compared on the rebuild alone, and `rows_consistent` is `null`. When the stored rows fail, the diff names the changed row and fields, and the script prints the hash the archived rows give and exits 1.

### Reconciliation before publication (#589)

`reconcileSnapshot` in `worker/lib/cohort-selection.js` checks a built snapshot against the observation rows its ranked rows cite in `inputs`. It is the worksheet's recomputation (`buildWorksheet`) plus the same-subject rule of the Observations section. It returns `ok`, the counts, and one entry per unreconciled ranked row with the first reason that applies:

| Reason | Meaning |
|---|---|
| `observation-not-found` | The cited price or supply observation is not among the observations supplied. A ranked row that cites nothing is one of these. |
| `foreign-subject` | A cited price or supply observation belongs to another subject: another `subject_id`, or the same id under another `subject_type`. An FX row has no subject. |
| `value-mismatch` | The cap recomputed from the cited price, supply and FX observations is not the published `cap_value`. Both values are reported. |

Rules:
- **Netted rows.** The cited supply observation (`supply_obs_id`) is the gross supply.
  - **Amounted legs.** This contract follows the owner decision of 15 Dec 2026 (#164); `NETTING_CONTRACT_VERSION` is 1.0.0. An entry of `inputs.netted` that names a `supply_obs_id` is an amounted leg: `{supply_obs_id, amount_base, decimals, chain, reason, counted?}`. The cited observation is that leg's own supply, for the same subject, with `chain_ref` equal to `chain`.
  - **Counted supply** is the gross supply minus every amounted leg whose `counted` is not `true`, computed in exact integer arithmetic at the larger of the scales. The cap is recomputed from the counted supply, so the netting replays from stored rows alone. `loadCitedObservations` also loads the legs' observations. The worksheet reports `netting_applied`: the gross amount, each leg (amount, chain, source, `observed_at`) and the counted amount.
  - **Refusals.** A leg that breaks the contract makes the row unreconciled. The reason is the first of these that applies:
    - `netting-incomplete`: some uncounted entries have amounts and some do not;
    - `netting-leg-not-found`;
    - `netting-foreign-subject`;
    - `netting-amount-mismatch`: the entry's amount, decimals or chain differ from its observation;
    - `netting-leg-after-snapshot`;
    - `netting-duplicate-leg`: a leg is cited twice, or is the gross observation;
    - `netting-exceeds-supply`: counted supply is at or below zero.
  - **Entries without amounts** (no `supply_obs_id` and no `amount_base`) only inform. Such a row reconciles only when its cited supply observation already is the supply after netting; otherwise it is a `value-mismatch`.
- **Not compared.** The observation times of the cited rows are not compared with the times the member declared. The worksheet reports each cited observation's age.
- **A condition of publication (#589).** `persistSnapshot` and `restateSnapshot` load the observations that a complete build's ranked rows cite (`loadCitedObservations`, at most 90 ids per statement) and run `reconcileSnapshot` before writing. Any unreconciled row refuses the whole build as `rejected-unreconciled`, with the report's `unreconciled` entries, and writes no header and no rows. An incomplete build is never public and is not checked. A restatement that corrects a value must cite a stored restated observation. `reconcile: false` switches the check off; it exists for fixtures and archive replays built from declared inputs that were never stored, and the publishing job must not pass it.

### Not yet wired

These parts belong to other issues and are not connected yet:
- Input selection (#161), netting (#164), ingestion (#160/#162) and the inclusion evaluator (#153). The builder takes their outputs as declared member inputs.
- The scheduled job in `worker/index.js` (#109).
- The content-addressed immutable copy (#114).

## Coverage (#167)

Kernel `worker/lib/coverage.js` (rules `1.1.0`), table `coverage_metrics` (migration `0037`), route `GET /api/v1/coverage` in `worker/handlers/v1/coverage.js`. Tests: `node test/coverage.mjs`.

**Metrics.** There is one row per snapshot × chain × metric. Chain `*` is the cohort.

| Metric | Numerator ÷ denominator |
|---|---|
| `entity` | ranked ÷ eligible catalogued (`ranked + withheld + excluded:outside-cohort-size`) |
| `entity_catalogued` | ranked ÷ every catalogued subject in the snapshot |
| `cap_weighted` | sum of published caps ÷ a stated reference total |

Numerator and denominator are always stored. A ratio is exact and floored to 6 dp.

**Size cut (rules 1.1.0; owner decision on #169, 2026-12-10).** In a fixed-size cohort, a candidate that passes the inclusion policy but falls outside the size cut counts in the `entity` denominator, so the cut shows in the headline ratio (first 25 of 37 eligible, not 25 of 27). The snapshot is unchanged: such a candidate stays an `excluded` row with reason `outside-cohort-size`, `n_eligible = n_ranked + n_withheld` still holds, and the cohort-expansion withheld-rate gate does not count it. The `entity` remainder lists it as `excluded:outside-cohort-size`. Rules 1.0.0 left it out of the denominator; coverage rows record the rules version they were computed under.

**States.**
- `computed`.
- `not-available`: no reference total, or a zero one. The reason is given, and no code path defaults the ratio to 1.
- `partial-reference`: the reference covers only part of the cohort, or is smaller than the ranked sum. The ratio is kept above 1, never capped.
- `stale-reference`: the reference is older than a budget, which is set after a baseline.
- `not-applicable`: empty cohort. It is never 0% or 100%.

**Reference totals.** A reference must name `source`, `as_of` and `licence`, and the table refuses a cap-weighted ratio without them. Using a licensed reference total waits on #114 and #195. Until then cap-weighted coverage is `not-available`.

**By chain.**
- An asset's cap is split across chains in proportion to its counted native-leg supply, as netted under #164. Bridged and excluded legs carry no share.
- Shares are allocated in micro-USD by largest remainder, with ties broken by chain id. Per-chain caps therefore sum exactly to the asset's cap, and with unattributable assets listed separately they sum exactly to the cohort cap (`invariants.chain_sum_exact`).
- Entity coverage per chain counts subjects deployed on that chain. These counts do not sum across chains, because multichain subjects are counted on each chain they are on.

**Remainder.** The uncovered subjects are broken down by `row_status:reason`, using the snapshot's withheld reasons and inclusion decisions. The counts reconcile to the snapshot's `n_*` universe, and `computeCoverage` refuses rows that do not reconcile.

**Immutability.** Rows can be written only for a published snapshot, once, and can never be updated or deleted. A restatement is a new snapshot id with its own rows. `publishSnapshot` (`worker/lib/publication-gate.js`) writes them right after the snapshot, for a first publication and for a restatement, so that a snapshot-addressed ranking read (#166), which carries `coverage_metrics` in its metadata, never changes after the first fetch.

**Wording.** Coverage is "of the catalogue" or "of the stated reference". It is never "of the market" unless the reference itself is a stated market total. Each API row carries its `wording`.

**Series.**
- `GET /api/v1/coverage?cohort=&chain=&metric=&from=&to=` returns the series, oldest first. `chain` defaults to `*`.
- `?snapshot=` returns every row of one snapshot. It is stamped with the snapshot's `published_at`, so it is byte-identical on every fetch.
- A read failure gives a 503. It is never reported as zero coverage.

## History

- Observations 1.0.0: price, supply, FX, TVL, cap and FDV observation tables (#160).
- Arithmetic 1.0.0: first version (#163).
- Rank snapshots: builder 1.0.0 and tie policy 1.0.0 (#165).
