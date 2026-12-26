# Escrow observations

Issues: #164, #170, #115. Migration `0074_escrow_observations.sql`; writer `appendEscrow` in `worker/lib/observations.js`; reader and publication check in `worker/lib/escrow.js`; tests `test/escrow-observations.mjs`.

Status: **built and empty.** No collector writes to the table, no bridge account is approved, and nothing is published from it. Applying the migration in production is an owner step.

## Why

An asset with a bridged deployment is ranked only when the amount locked on the original chain is recorded and equals the amount minted by the bridge (owner decision, 2026-12-23). This table stores the locked amounts.

## Table

One append-only table. Triggers refuse update, delete and `INSERT OR REPLACE` (#251).

| Column | Rule |
|---|---|
| `obs_id` | Primary key, `eob_` and random digits |
| `bridged_deployment_id` | The minted leg (`dep_`) |
| `escrow_deployment_id` | The deployment whose tokens are locked. Must belong to the same asset |
| `escrow_account` | The locking contract, as a CAIP-10 account on `chain_ref`. EVM addresses are lower case, so that one account has one spelling |
| `observed_at`, `ingested_at`, `clock_skew` | Unix ms. The block's own time, when the row was written, and a flag when the first is later |
| `source_id`, `evidence_locator`, `evidence_hash` | As in `supply_observations` |
| `chain_ref`, `block_ref` | Required. The escrow deployment's chain, and the finalized block |
| `amount_base`, `decimals` | Integer string and scale. The amount is null only when `status` is `unavailable` or `insufficient` |
| `status`, `reason` | As in `supply_observations`. A recorded zero is `observed_zero`; a missing row is not zero |
| `supersedes` | A restatement: a new row for the same leg and account |

## Reader

`readEscrows` takes, for each leg and account, the newest rows with `observed_at <= at` and `ingested_at <= knownAt`, leaving out rows restated by `knownAt`. `escrowTotals` adds the accounts of a leg together. A leg gets no total, and its asset is withheld, in these cases:

| Problem in the evidence | When | Row reason |
|---|---|---|
| `escrow-not-recorded` | No row for the leg | `unreconciled-representation` |
| `escrow-of-another-deployment` | The balance is on a deployment that the open `bridged_from` edge does not name | `unreconciled-representation` |
| `escrow-unusable` | An account's newest row is not `observed` or `observed_zero` | `unreconciled-representation` |
| `escrow-account-shared-between-legs` | One account holds the balance recorded for two legs. How it divides is not recorded, so neither leg uses it | `unreconciled-representation` |
| `escrow-contradicts-itself` | Two different amounts for one account at the same instant | `conflicting-sources` |
| `escrow-stale` | A row is older than `max_observation_age_s` | `stale-input` |

When an edge names the asset and not a deployment, any other deployment of that asset is accepted.

An account that nobody recorded cannot be detected as missing. It shows as a total below the minted amount, which also withholds the asset.

An account stays part of its leg once it has a row. One that a bridge has stopped using still needs a current `observed_zero` reading, or the leg goes stale.

A database without migration 0074 has no recorded escrow, so assembly withholds. Any other read error is thrown.

## Citation and publication

Each bridged leg in a row's `inputs.netted` carries `minted_obs_id` and `escrow_obs_ids`. Before publication the gate loads those rows and refuses with `bridged-supply-not-backed` unless they belong to that leg, are usable, name each account once and add up to the minted amount exactly. The sources of these rows need publication rights like any other cited source.

## Still open

- **Which accounts.** Each needs evidence and approval. Nothing guesses one.
- **Who reads them.** Chain reads depend on #115. No provider is chosen here.
- **Tolerance.** It is zero. A different value is a new rules version, set from measurements.
- **Shared accounts.** Many bridges lock tokens for several chains in one contract. Such assets stay withheld until there is an approved rule for them.
- **Retention.** The class is recorded in [capitalization.md](capitalization.md). The archive check does not cover this table yet.
