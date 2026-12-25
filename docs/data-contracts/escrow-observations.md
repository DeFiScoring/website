# Escrow observations (proposal)

Issues: #164, #170, #115. Status: **proposed, not built.** No table, reader or collector exists yet.

## Why

The strict rule was confirmed by the owner on 2026-12-23: an asset with a bridged deployment is ranked only when the amount locked on the original chain is recorded and equals the amount minted by the bridge. `worker/lib/supply-netting.js` already applies it, and `assembleCohort` already takes `escrows`. Nothing stores them, so every bridged asset is withheld with `escrow-unobserved`.

## Table

One additive, append-only table. The slot is to be claimed on #200 before the file is written.

| Column | Rule |
|---|---|
| `obs_id` | Primary key, derived from the row's content, as in `supply_observations` |
| `bridged_deployment_id` | The minted leg (`dep_`), references `registry_deployments`. This is what netting looks up |
| `escrow_deployment_id` | The deployment whose tokens are locked. Must be the target of the open `bridged_from` edge |
| `escrow_account` | The locking contract, as a CAIP-10 account |
| `observed_at`, `ingested_at` | Unix ms. The block's own time, and when the row was written |
| `source_id`, `evidence_locator`, `evidence_hash` | As in `supply_observations` |
| `chain_ref`, `block_ref` | Required: an escrow balance is always read from a chain at a finalized block |
| `amount_base`, `decimals` | Integer string and scale; null only when `status` is `unavailable` or `insufficient` |
| `status`, `reason` | As in `supply_observations`; `observed_zero` is a value, a missing row is not |
| `supersedes` | Restatement, never an update |

Triggers refuse update, delete and `INSERT OR REPLACE` (#251).

## Reader

`readUniverse` would add one statement: the newest row per bridged deployment and escrow account with `observed_at <= at` and `ingested_at <= knownAt`, leaving out rows restated by `knownAt`.

- **Several escrow accounts for one leg** are added together. If any account's newest row is missing or unavailable, there is no total.
- **Two different amounts** for one account at the same instant give no total.
- **Age.** An escrow row falls under the same `max_observation_age_s` as the supply it is compared with.
- **Citation.** The rows used are cited in the snapshot's `inputs`, so a replay reads the same ones.

## Tests it needs

Backed exactly; short and over by one unit; one of two accounts missing; contradictory rows; a restatement seen before and after `knownAt`; a stale escrow; an account that is not the target of the edge; a replay with the same content hash.

## Still open

- **Which accounts.** Each needs a registry record with evidence. An unlisted account must not be guessed.
- **Who reads them.** Chain reads depend on #115. No provider is chosen here.
- **Tolerance.** Today it is zero. A different value is a new rules version, set from measurements.
