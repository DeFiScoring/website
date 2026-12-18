# Market-data verification — session 03, 2026-12-16

This handoff covers 50 residual checks across #153–#172 and #512. Every check
runs on deterministic fixtures: synthetic ids and amounts, fixed clocks, the
real migrations on the node:sqlite D1 shim, and the net guard in `enforce`
mode. No live feed was read, and no production system was touched. Nothing
here is a production rehearsal.

Most checks were already pinned by suites on main; for those, this document
names the suite and the check. Seven checks had no test of their own. They
got one, and three of them needed a small code addition:

- `worker/lib/rank-snapshot.js` gains `explainRankChanges(a, b)` (check 31).
- `worker/lib/backfill.js` gains `backfillFindings(env, id)` (check 40).
- `test/fixtures/cap/universe.mjs` gains scenario `9-duplicate-ticker-stale-floor` (check 47).

New suite: `test/market-data-verification.mjs` (37 checks, runner lane).
Extended suites:

- `test/backfill.mjs`: 2 checks added, 50 in total.
- `test/cap-scenarios.mjs`: scenario 9, plus mutants that name every scenario
  they must fail, 72 checks in total.

Status key: **pinned** means an existing check on main covers it.
**new** means a check added in this session. **blocked** means the behaviour
is tested, but publication waits on a decision (see check 50).

## Results, check by check

| # | Check | Status | Evidence (suite: check) |
|---|---|---|---|
| 1 | Every market observation names its provider | pinned + new | ingest-market: "every row has observation time, ingestion time, source, unit and evidence hash"; market-data-verification: "1: every market observation table requires a provider" |
| 2 | Fetch time and observation time stored separately | pinned + new | ingest-market: "a price without a source time is stored at its receipt time, flagged"; observations: "observation later than ingestion: stored as given and flagged, not swapped"; market-data-verification "2: …two required columns" |
| 3 | Conflicting provider observations stay attributable | pinned | ingest-market "exactly one row per subject and source (25 × 2)"; source-policy "outside tolerance → conflicting … the disagreeing source is rejected with its deviation"; rank-snapshot "conflicting sources → withheld" |
| 4 | Precedence only where the hierarchy allows | pinned | source-policy: tier checks, "two sources in one independence group are one source", "top tier stale, second tier fresh → second tier chosen", "supply attribution order: issuer-reported beats third-party computed" |
| 5 | Source changes recorded with effective dates | pinned | source-policy "sourcePolicyAt picks the version in force", "an observation after the effective time is rejected"; crosswalk-apply "S04-019: the mapping is corrected by closing the old row and adding a steward row" (valid_from / valid_to); inclusion "policyAt: v2 from its effective date" |
| 6 | Unsupported redistribution blocks publication | pinned, blocked | source-policy "licence-restricted source → computed internally, not published", "a source with no recorded licence class is never published"; rank-snapshot "licence-restricted → withheld"; ingest-market licence/redistribution-class refusals. Licence classes themselves: check 50 |
| 7 | Stale repeats distinguishable from true unchanged prices | pinned, blocked | return-series "stale: a value repeated beyond the rule (2 repeats allowed) excludes the 4th and 5th identical prints" (repeats within the rule stay used). The shipped limit is null (check 50) |
| 8 | Thin prints get the defined flag | pinned, blocked | return-series "thin liquidity: a print with volume under the rule is excluded"; "no volume: … not_evaluated, never passed" |
| 9 | Outage gaps not filled with synthetic prices | pinned | return-series "outage: three missing intervals are one gap run … value null", "no return bridges the gap", "drawdown uses observed prices only (no carried value)" |
| 10 | Inflated volume flagged separately from price validity | pinned, blocked | return-series "inflated volume: flagged on the volume, the price stays used" |
| 11 | Redenomination breaks are not returns | pinned | return-series "redenomination: no artificial return at T", "stored rows are unchanged" |
| 12 | Migrations keep old and new identifiers | pinned | return-series "migration: each interval priced by its owner only (old before T, new from T)"; registry-lifecycle 03 tombstone names its successor, old id still resolves |
| 13 | A late observation does not replace a newer one | pinned | ingest-market "an older observation arriving later is stored too / latest as of now is still the newer observation"; observation-store-d1 "[late] … stored and flagged late" |
| 14 | A restatement names what it supersedes | pinned | ingest-market "a restated value is a new row naming the one it supersedes"; observation-store-d1 "[restatement] revision 1 is superseded and kept; revision 2 names it" |
| 15 | FX keeps base and quote | pinned + new | observations / cap-math "FX for the wrong pair → unit-mismatch"; market-data-verification "15: …base and quote currencies, both required", "…base = quote, is refused", "…reads back with its base and quote" |
| 16 | Missing FX never becomes 1:1 | pinned | observations, cap-math, rank-snapshot, cohort-transforms, cap-scenarios-api: "no 1:1 fallback" checks; cap-math `missing-fx` status |
| 17 | USD cap uses unrounded quantities | new | market-data-verification "17: the exact product uses every one of the 18 quantity decimals", "…rounds that exact product once", "a quantity rounded first would publish a different value", "…last base unit at 36 decimals survives" |
| 18 | Conversion precision and display rounding tested apart | new | market-data-verification "18: conversion is exact …", "display rounding happens once, at the end", "rounding the converted price before multiplying would publish another value", "the display step alone decides ties (half-even)" |
| 19 | Circulating, total and FDV distinguished | pinned | observations: cap from total supply is a TypeError, FDV in its own table, trigger rejects non-circulating cap inputs |
| 20 | Supply definitions not combined without a rule | pinned | source-policy "only total supply → no-attributable-supply; total never substituted", "divergent-definitions" |
| 21 | Wrapped supply not added | pinned | supply-netting wrapped-leg checks |
| 22 | Bridged duplicates not added | pinned | supply-netting; cap-scenarios "7-cross-chain-stablecoin: bridged leg not double counted" |
| 23 | Reserve-backed receipts do not duplicate the reserve | pinned | supply-netting-overlap RCPT reserve-backed receipt checks |
| 24 | Price and supply meet the same cutoff | pinned | rank-snapshot "observation after snapshot time → withheld" (each input is checked against one snapshot time and age) |
| 25 | Cap withheld when an input lacks observation time | pinned | rank-snapshot undated-input checks (#589): one undated input withholds the row |
| 26 | Missing supply is not zero supply | pinned | rank-snapshot "missing supply → withheld"; cap-scenarios "3-missing-supply: … never a zero cap"; observations reader "no rows → status 'none', never zero" |
| 27 | Zero supply distinguishable from unavailable | pinned | cap-math "zero supply → observed-zero (not missing)"; rank-snapshot "observed zero supply → withheld observed-zero"; migration 0027 CHECKs on `observed_zero` |
| 28 | Zero price rejected per policy | pinned | cap-math "zero price → rejected-input"; ingest-market "a zero price is malformed, never stored"; observations "a zero price without observed_zero is refused" |
| 29 | Duplicate symbols resolve by canonical identity | pinned | ids "ticker, name and provider id are never keys"; reconcile "zero ticker-based mappings"; cap-scenarios "2-duplicate-ticker" |
| 30 | Delisted assets stay in historical snapshots | pinned | rank-snapshot delisting checks; cap-scenarios "6-delisting: past snapshot unchanged … same content hash" |
| 31 | Rank changes trace to price, supply or eligibility | **new (gap fixed)** | `explainRankChanges`; market-data-verification "31: a price change is attributed to price", "a supply change … to supply", "leaving the ranking … to eligibility", "'displaced', naming who crossed it", "a cap change with no changed input is reported unattributed", "a policy version change is named" |
| 32 | Denominator excludes only documented cases | pinned | rank-snapshot denominator invariant (catalogued = ranked + withheld + excluded + pending); coverage "remainder by reason code sums to 5"; inclusion "policy page: documents every reason code" |
| 33 | Ties deterministic, exact and near-equal | pinned + new | rank-snapshot "tie: equal at 6 dp → subject_id ascending"; cap-math "equal at the published precision … sort keys differ"; property test over 60 universes; market-data-verification "31: an exact tie it lands on … is ordered by subject id" |
| 34 | Intended precision before ties | pinned | cap-math sort key built from the exact value; rank-snapshot tie policy on the 6 dp value |
| 35 | Failed crawl keeps the last complete cohort | pinned | ingest-market "last complete observation set stays readable after a failed run"; rank-snapshot "current pointer keeps the last complete" |
| 36 | Partial crawl cannot publish as complete | pinned | rank-snapshot guard: incomplete stored as `incomplete`, never published |
| 37 | Checkpoint resume omits no boundary observation | pinned | ingest-market "after resuming: every subject exactly once"; backfill "rows equal a clean run"; checkpoint-store-d1 "every observation was applied exactly once across the kill" |
| 38 | Reorg replay removes invalid provisional rows | pinned | finality-checkpoint "reorg: the replaced block's observations are orphaned, not deleted"; observation-store-d1 "[reorg] latest comes from the canonical hash"; registry-lifecycle 06 provisional |
| 39 | Finalized rows survive an unrelated backfill | new | market-data-verification "39: finalized block observations are byte-identical after the backfill", "a reconciliation on another chain orphans nothing here", "all three finalized observations are still current"; finality-checkpoint "reorganization above the finalized pointer leaves published rows untouched" |
| 40 | Backfill findings tell missing from restated | **new (gap fixed)** | `backfillFindings`; backfill "4: findings list the gap as kind missing, and nothing as restated", "5: findings list the restated value as kind restated, with both revisions …" |
| 41 | #153 counts catalogued independently of buckets | pinned | inclusion "counts: catalogued equals an independent distinct count of registry assets ∪ decided subjects", "counts: a catalogued asset with no decision row is pending" |
| 42 | Every excluded asset has a stable reason code | pinned | inclusion "excluded reasons come from the exclusion family only", "schema: excluded without a reason code is rejected", "reason vocabularies are disjoint" |
| 43 | Crosswalk ambiguity routed for reconciliation | pinned | reconcile "two providers attach one contract to different assets → exactly one mapping-conflict … marked blocked from ranking"; crosswalk-apply "a remapping conflict proposes nothing and blocks both subjects" |
| 44 | Crosswalk resolution valid as of the date | pinned | crosswalk-apply "observation before the provider listed the id is unmapped", "an observation ingested before the dispute keeps its attribution (bitemporal)", "S04-019: an observation from before the correction stays attributed to C" |
| 45 | #167 denominators match the published universe | pinned | coverage "counts reconcile to the snapshot universe", "size cut: … n_eligible still reconciles"; cohort-replay-oracle coverage at 25 and 100 |
| 46 | Cap-weighted coverage uses the ranks' snapshot | pinned | coverage "coverage stored for the published snapshot", "coverage for an unpublished snapshot is refused", "#166 ranking metadata carries the snapshot's coverage" |
| 47 | #168 fixtures combine duplicate symbols and stale floors | **new (gap fixed)** | cap-scenarios scenario `9-duplicate-ticker-stale-floor` (5 assertions, shuffled and replayed-twice); mutants `tickerKeying` and `ignoreStale` each fail exactly their own scenario and scenario 9 |
| 48 | Rank replay reproduces the historical order | pinned | rank-snapshot "replay: archived snapshot reproduces its content hash", replay script MATCH; cohort-replay-oracle "replay from the archived inputs reproduces the frozen hash"; cap-scenarios "8-rank-replay" |
| 49 | #828 membership and ranks comparable across supply revisions | **new** | market-data-verification "49: membership of the top 3 is comparable across the revision", "the revised subject's move is attributed to supply", "every other subject keeps its rank and cap", "a revision that crosses no neighbour changes the cap only" (both revisions stored through `restateSnapshot`) |
| 50 | Blocking data-source and redistribution decisions | documented | see below |

## 50. Decisions still blocking publication

None of these is decided in code. The code refuses to publish, or reports
`not_evaluated` or `unavailable`, until each decision is recorded.

1. **Licence and redistribution classes (#195, deferred).** A source with no
   recorded licence class is never published. No source has an approved class
   yet, so no third-party market figure can be published.
2. **FX ingestion and retention (#114).** FX is checked at the arithmetic and
   schema level. No FX source is ingested, so every non-USD price is withheld
   with `missing-fx`.
3. **Tolerances, freshness budgets and gate values (#146, #161, #168, #172).**
   These are to be set after baseline measurement. `UNSET_GATES` and the
   return-series limits all ship as null. Until they are set:
   - the stale, thin and inflated-volume flags are `not_evaluated`
     (`limit_unset`);
   - series are `insufficient`;
   - cohort steps are refused.
4. **Finality policies (#208).** The seeded registry has no approved finality
   policy. Every chain's coverage reads `unavailable` / `no_policy`, and the
   gate feeds nothing. Approving a policy is an owner action.
5. **Steward route for corrections (#158 → #117)**, plus the #154 ingestion job
   and the #167 publish caller (session 03 follow-up). The library paths are
   tested, but no scheduled caller publishes snapshots or coverage yet.
6. **API stage of the #168 scenarios (#157, #166).** The /api/v1 assertions are
   listed as skipped with their blockers, and are never counted as passes.
7. **Owner approvals.** These need an owner:
   - the inclusion policy page (#153);
   - the source-hierarchy page (#161);
   - the class vocabulary (#151);
   - the boundary pages from session 10 (PR #928, open).

The S10 ledger comment on #200 (issuecomment-7755344426) lists the same
blockers. This handoff confirms that each one is still open as of
2026-12-16.

## How to re-run

Each suite runs on its own under the net guard:

```bash
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/market-data-verification.mjs
```

```bash
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/backfill.mjs
```

```bash
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/cap-scenarios.mjs
```

`npm test` runs them all, together with every suite cited in the table.
