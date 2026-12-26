# Cohort assembly and the publication gate

Issues: #165, #169, #170 (and the inputs of #153, #161, #164, #167). Code: `worker/lib/cohort-assembly.js` (`COHORT_ASSEMBLY_VERSION` 1.1.0) and `worker/lib/publication-gate.js` (`PUBLICATION_GATE_VERSION` 1.2.0). Test: `node test/cohort-reconstruction.mjs`, on a synthetic catalogue.

The scheduled job that calls them is `worker/handlers/build-snapshot.js`: see [snapshot-builder.md](snapshot-builder.md). It is off by default and has no cron entry yet. There is no route and no migration.

## Path from stored rows to a public rank

1. `readUniverse(db, { at, knownAt })` reads the registry, inclusion decisions, observations and open disputes. It decides nothing and runs a fixed number of statements.
2. `assembleCohort(universe, options)` is pure. It applies the source policy, the netting rules and the selection, and returns the declared input of `buildSnapshot`.
3. `buildSnapshot` ranks and hashes.
4. `publishSnapshot(db, built, records, { now, control })` evaluates the gate and writes only if it allows. `control` is the recovery record ([recovery-fence.md](recovery-fence.md)); without one that is open, it refuses. To correct a published snapshot, pass `restates` and `note`. Pass `archive` to write the immutable copy first; without an `ok` answer nothing is published. The job always passes it, and a restatement must too. It then stores the snapshot's coverage rows (#167). `records.coverage.references` holds the reference totals; without one, the capitalization share stays `not-available`. If the coverage write fails, the call throws. Run the same publication again: the snapshot is a no-op and only the missing rows are written.

No other Worker module may import `persistSnapshot` or `restateSnapshot`. The test enforces this.

## Two times

| Time | Meaning |
|---|---|
| `at` | What the figures describe: valid time in the registry, observed time for observations. |
| `knownAt` | What had been recorded by then: `recorded_at`, `closed_at`, `ingested_at`. |

- With `knownAt` set to the publication time, the same tables rebuild the snapshot as published, with the same content hash, whatever was corrected since.
- With a later `knownAt`, they give the corrected view of the same `at`. That is the input of a restatement.
- **Limit.** An inclusion decision has one time, `decided_at`. A decision made after `at` never applies to `at`, in either view.

The publication time must be kept as `published_at` of the snapshot; it is the `knownAt` to replay with.

## What each asset becomes

| Stored state at `at`, as known | Row |
|---|---|
| Delisted, merged, redenominated or split | `tombstoned`, with the lifecycle reason |
| No inclusion decision | `pending` |
| Excluded or unranked by policy | `excluded`, with the policy's reason |
| Included, and a wrapper, receipt or bridged copy of another asset with evidence | `excluded`, `duplicate-representation`; `inputs.represents` names the other asset |
| Included, with primary class `rwa` | `excluded`, `separate-rwa-cohort`, with or without usable inputs. It is ranked only in the RWA cohorts (#171); owner decision, 2026-12-23. A stablecoin that also carries the `rwa` label is ranked here, once |
| A correction request that a steward marked `disputed` is open | `withheld`, `under-correction` |
| A chosen source without a publishable licence class | `withheld`, `licence-restricted` |
| Sources disagree beyond tolerance, or one contradicts itself | `withheld`, `conflicting-sources` |
| Backing, escrow or legs do not reconcile | `withheld`, `unreconciled-representation`; `inputs.netting_reason` says which. `inputs.netted` still lists the excluded legs, without amounts, because nothing was subtracted |
| An input is older than its freshness budget or `max_observation_age_s` | `withheld`, `stale-input` |
| No price, or no attributable circulating supply | `withheld`, `no-price` or `no-attributable-supply` |

Aged inputs are removed before selection, so an asset with an old price cannot take a place in the cohort.

An open correction request that no steward has marked disputed does not withhold a row. Anyone can file one, and filing must not remove a rank.

## Supply across chains

- **One deployment.** A figure that names no chain, or that deployment's chain, is the asset's supply.
- **Several deployments.** A figure that names a chain is one leg and never stands for the whole. The whole-asset figure must agree exactly with the legs. It may be the net figure (equal to the native legs) or the gross one (the bridged legs are then subtracted as amounted entries under the #164 contract).
- A missing leg, two deployments on one chain, a mismatch or a missing escrow figure withholds the row.

**The rule stays strict** (owner decision, 2026-12-23): a source's whole-asset figure never replaces a missing leg or escrow balance.

**Escrow balances** are read from `escrow_observations` ([contract](escrow-observations.md)). The table is empty: no account is approved and no collector exists. Until both change, every asset with a bridged deployment is withheld.

## The gate

`evaluatePublication` refuses unless every condition holds. It returns all refusals together.

| Gate | Needs |
|---|---|
| `integrity`, `completeness` | Rows and header match the content hash; the crawl is complete; at least one ranked row. |
| `reconciliation` | Every ranked row recomputes from the stored rows it cites, and every bridged leg equals the escrow rows it cites. |
| `source-rights` | Each cited source is cleared by the licence register for both `page` and `api` at the time of publication. |
| `coverage` | Every ranked cap is attributed to a chain and the chains add up to the cohort. |
| `numeric` | A recorded threshold with a `decision_ref` for `entity_coverage` (min), `withheld_rate` (max) and `unexplained_rank_changes` (max), and a measured value that meets it. **All three are unset.** |
| `reconstruction` | A person outside the build reached the same ranks and caps: `reviewer_kind: 'human'`, `independent: true`, the same `content_hash` and `rank_digest`, and an evidence reference. A model's review does not count. |
| `owner-approval` | `decision: 'go'` by the `designated_owner` for this `content_hash`, dated after the reconstruction, with a `decision_ref`. |

A restatement needs its own reconstruction and approval, because its content hash is new.

**Rank digest.** SHA-256 over one line per ranked row, in rank order: `rank`, `subject_type`, `subject_id` and `cap_value`, separated by tabs, each line ended by a newline. A reviewer can compute it with any tool.

The gate checks the shape of the records. It cannot tell whether a person really did the review; that rests on who may write the records, which is decided in #117.

Step size (25 → 50 → 100) has its own gates in `worker/lib/cohort-expansion.js`. The decisions that remain are in the [decision packet](../validation/cohort-publication-decision-packet.md).
