# Capitalization: counting each economic asset once

Rules version: 1.1.0
Status: proposed (issue #164, parent #111)
Kernel: `worker/lib/supply-netting.js` (`NETTING_RULES_VERSION`)
Tests: `test/supply-netting.mjs`, universe and oracle in `test/fixtures/cap/netting-universe.mjs`
Arithmetic: `worker/lib/cap-math.js` (#163). Every quantity is an exact base-unit integer string, and caps are computed only there.
Identifiers and edges: #149 (`docs/data-contracts/identifiers.md`) and #150 (`docs/data-contracts/registry.md`, `registry_relationships`)

Snapshot metadata (#165) records the rules version, so a snapshot built under an earlier version stays valid and keeps that version's label.

## Why

The same economic value can show up as several rows:
- a canonical token and its wrapper;
- a reserve and a receipt that claims it;
- an escrowed balance on one chain and the token minted against it on another.

Summing those rows counts the value more than once. That inflates cohort totals, distorts ranks and cap-weighted coverage, and hides the fact that the rows fail together.

## Representation taxonomy

These rules read the #150 edge kinds. Direction: `from` *wraps* / *is bridged from* / *is a receipt of* `to`.

| Representation | Registry shape | Counted? |
|---|---|---|
| canonical (native issuance) | a deployment of the asset with no `bridged_from` edge | yes, every native leg |
| native multichain issuance | several native deployments of one asset | yes. The legs are **additive, not duplicates**. |
| bridged | `bridged_from` from a deployment to another deployment of the same asset (lock-and-mint or burn-and-mint against escrow) | no. It is backed by escrowed canonical supply, which is already counted. |
| wrapped | `wraps` from asset to asset (1:1 or rate-bearing; `ratio` holds the rate) | not in universe or cohort totals. The underlying is counted once. |
| reserve-backed receipt | `receipt_of` from asset to asset | not in totals. The reserve asset is counted. |
| separately registered bridged asset | `bridged_from` from asset to asset | not in totals |

`underlying_of` is read in reverse (as `wraps`) for cycle detection. `issued_by` and the other edge kinds do not affect counting.

## Counting rules

1. An asset's **counted supply** is the exact sum of the circulating supply of its native deployments. Legs at different decimals are aligned exactly (`counted.decimals` is the largest leg's).
2. A **bridged leg** is listed with reason `bridged-representation-of-escrowed-supply`, the deployment it is backed by, and the edge's evidence locator. It is never added. The leg appears both in `legs` and in `excluded`, where the backing deployment is `backed_by` and the locator is `evidence`.
3. A bridged leg is **reconciled** against its escrow observation: `residual = minted − escrow`.
   - If |residual| is above the tolerance, the status is `unreconciled` and the reason is `escrow-and-minted-do-not-reconcile`. The residual is shown, signed.
   - A missing escrow observation gives `unreconciled` with reason `escrow-unobserved` and residual `null`, never `0`.
   - The tolerance is 0 in v1. A non-zero value will be set after baseline measurement.
4. **Policy for `unreconciled`: withhold** (from 1.1.0). An escrow that does not match the minted bridged supply means the asset's supply is not established, so the row publishes no counted supply and no cap and is left out of totals; the signed residual (or `null` when the escrow is unobserved) stays visible. This matches #165, where an `unreconciled` flag withholds the row as `unreconciled-representation`. In 1.0.0 the row was flagged and kept its cap.
5. A **wrapped**, **receipt** or **separately registered bridged** asset keeps its own counted supply and cap for display, with a `representation` object (`kind`, `of`, `ratio`, `evidence`). It is left out of universe and cohort totals with reason `counted-once-via-underlying`.
6. **No netting without evidence.** Netting never happens on assumption. The row is `backing-unknown`, its counted supply is withheld, and it is unranked with the issue's wording "duplicate representation unresolved" in any of these cases:
   - `relationship-without-evidence`: the edge's `evidence_locator` is empty;
   - `relationship-disputed`: the edge is `disputed`;
   - `duplicate representation unresolved`: there is more than one representation edge for one leg or asset;
   - `bridge-target-not-a-leg-of-this-asset`: a bridged leg points at another asset's deployment;
   - `canonical-not-in-universe`: the edge points at an asset outside the universe being netted;
   - `representation-unmapped`: an untyped hint (such as an `underlying` ticker string) has no typed edge. This is how unmapped in-repo hints from #159 surface.
7. **Partial is withheld.** If any native leg's supply is unavailable (`leg-supply-unavailable`) or two different values were observed at the same instant (`conflicting-supply-observations`), the status is `partial` and no counted supply or cap is published. A missing leg is never treated as zero, so the total is not understated.
8. **Cycles are withheld.** A loop in the representation graph (for example a wrapper of a wrapper of itself) marks every asset on it `cycle-detected` with reason `relationship-cycle`. Deployments are lifted to their assets first. A deployment bridged from another deployment of the same asset is a bridge, not a loop.
9. **Withdrawn deployments** (#150 status `withdrawn`, for example after a reorganization) are listed with reason `deployment-withdrawn` and never counted.
10. **Inclusion-policy exclusions** (#153) are listed with reason `excluded-by-inclusion-policy`. They are left out of the total and of the naive comparison.
11. **As of.** Only edges valid at `asOf` count: `valid_from <= asOf` and (`valid_to` is null or `valid_to > asOf`). An edge closed later still applies to an earlier `asOf`. With no `asOf`, `closed` edges are ignored. For each (subject, measure), the latest observation at or before `asOf` is used. A replay at an earlier `asOf` therefore applies the edges that were in force then.

## Universe total

`nettedUniverse()` sums with `sumCaps` (exact and order-independent). A row enters the total only if all of these hold:
- it is not withheld;
- it is not excluded by policy;
- it is not a representation;
- it has a computed (or observed-zero) cap.

Every other row is listed in `notInTotal` with its reason (the status, `counted-once-via-underlying`, `excluded-by-inclusion-policy`, `no-price-observation`, or the cap-math status). Nothing is dropped silently. A `counted-once-via-underlying` row also names the canonical asset in `counted_via`. If that canonical asset is itself out of the total (withheld, excluded, or without a price), the representation was not counted anywhere: its reason is `underlying-not-counted` and the asset is named in `underlying`. It stays out of the total either way, so no total changes.

`naiveTotal` adds every observed, non-withdrawn leg of every priced, policy-included row with no netting. It is published only to tests. Its job is to show that the oracle's planted duplicate amount is exactly the difference.

## States

| Status | Meaning | Counted supply |
|---|---|---|
| `no-representations` | native legs only, nothing excluded | published |
| `netted` | a leg was excluded, or the asset is itself a representation; the legs and reasons are listed | published |
| `unreconciled` | an escrow residual is beyond tolerance, or the escrow is unobserved | withheld (from 1.1.0; flagged in 1.0.0) |
| `backing-unknown` | a duplicate exists but cannot be resolved from evidence | withheld (unranked) |
| `cycle-detected` | the asset is on a representation loop | withheld |
| `partial` | a native leg's supply is unavailable or conflicting | withheld |

## Where the rest is

- **Stored rows:** `worker/lib/cohort-assembly.js` reads the registry relationships and the observations and calls this kernel.
- **In the API:** `/api/v1/assets/{id}/capitalization` lists every excluded leg with its reason (`representations_netted`) and names the asset a wrapper or receipt is counted through (`represents`). Snapshot metadata links these rules.
- **In-repo hints:** each `underlying` ticker in `worker/lib/defi-protocols.js` is listed as unmapped in the [seed report](../data-contracts/registry-seed-report.md) (`underlying-named-by-ticker`). A ticker is never turned into a relationship.

## Not in this version

- Verifying escrow balances on owner nodes (#115). The bridges' risk treatment.
- Partial reserves: a receipt whose reserve is only partly another ranked asset. It is netted in full in v1 and needs a rule before it is ranked.

## History

- 1.0.0: first version (#164).
- 1.1.0: `unreconciled` is withheld instead of flagged (rule 4), to match #165. Decided by the project owner.
