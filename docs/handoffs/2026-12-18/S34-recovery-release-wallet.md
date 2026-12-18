# DFS-20261218-S34: recovery, release integrity and wallet completeness

Base `main` @ `6aa93c70`. Branch `claude/brave-pascal-4hvjpg`. Claim: [#200 comment 7838537868](https://github.com/DeFiScoring/website/issues/200#issuecomment-7838537868). Synthetic fixtures only. No production database was restored. No deployment setting, binding, secret, workflow, migration slot or branch protection was changed, and no release was authorised.

## Summary

| Issue | Result | Where |
|---|---|---|
| #759 | **Gap filled:** the seeded ranking journey now runs through the real `/api/v1` router | `worker/lib/reliability/ranking-journey.js`, `test/reliability-ranking-journey.mjs` (31/31), `docs/rehearsals/2026-12-18-ranking-journey.json`, `docs/ops/semantic-release-hold.md` |
| #755 | Verify only. The gap reproduces on `main`. The fix is in draft #906 and works there. | This record |
| #760 | Verify only. The 80% rounding defect reproduces on `main`. The fix is in draft #950, under the owner's new-model-version decision. | This record |

## #759: what changed

Before this change, the #886 kernel (`release-gate.js`) was only tested on payload objects written by hand. This change reads the real handlers (`handleV1`) over the repository migrations, with the seeded world in `test/lib/v1-world.mjs`. That world has 6 candidates, a cohort size of 4, one withheld member and one published snapshot.

The journey reads 12 routes: the ranking, the snapshot list, coverage, corrections, plus capitalization detail and history for each of the 4 ranked members. Each scenario injects one fault. In every scenario except the one where a route is not read, all routes still answer 200.

| Scenario | Injection | Hold reasons |
|---|---|---|
| baseline | none | none (pass) |
| budget-plus-one-second | budget set 1 s below the fact age | `stale_fact` |
| republished-stale-fact | db: price observed 7 days ago, snapshot published 1 s ago | `stale_fact` |
| duplicate ranks | response: rank 3 served as rank 2 (page merge in transit) | `cross_route_mismatch`, `duplicate_rank` |
| reordered ranks | response: the first two ranking rows swapped in transit | `reordered_ranks` |
| missing timestamp | response: the ranking's as_of dropped | `missing_timestamp` |
| changed cohort denominator | db: the withheld member counted as ranked (n_ranked 4 → 5, n_withheld 1 → 0) | `changed_cohort_denominator` |
| unexpected policy revision | db: inclusion policy 1.0.0 → 1.1.0 on the published header | `unexpected_policy_revision` |
| mismatched snapshot hash | db: content_hash replaced on the published header | `mismatched_snapshot_hash` |
| rank-value inversion | db: ranks 1 and 2 swapped | `cohort_identity_mismatch`, `rank_value_inversion` |
| silent value corruption | db: rank 1 cap_value 10500000 → 10600000, header untouched | `value_not_reproducible` |
| stale detail cache | response: one detail value changed | `cross_route_mismatch`, `value_not_reproducible` |
| history disagrees | response: one history rank changed | `cross_route_mismatch` |
| ranking hash differs from snapshot list | response: ranking content_hash changed in transit | `mismatched_snapshot_hash` |
| evidence for another snapshot | release evidence names snapshot r2 | `cohort_identity_mismatch`, `cross_route_mismatch` |
| ranking API returns HTML | response: ranking body replaced by an HTML error page, status 200 | `missing_applicable_result` |
| missing applicable result | response: corrections route not read | `missing_applicable_result` |
| inconsistent revision identity | candidate reports another revision | `inconsistent_revision_identity` |

Mutation controls: each change below was applied to `ranking-journey.js` on its own, and the suite failed every time.
- Value recomputation removed: 1 check fails.
- Rank-value inversion removed: 1 check fails.
- Detail-versus-ranking value check removed: 1 check fails.
- Fact age taken from `published_at`: 3 checks fail.
- Ranking hash check removed: 1 check fails. This one first survived because the snapshot-list check also covers it; I added a scenario where only the ranking carries the wrong hash.
- Budget shifted off by one: 1 check fails.

Findings from the injection work:
- Storage already refuses a duplicate rank, through `UNIQUE (snapshot_id, rank)`, even with the update triggers dropped. It also refuses universe counts that do not add up. So these faults can reach a reader only on the response path (cache, proxy or page merge).
- A cap value rewritten in storage, with the header left alone, passes `inspectRanking()` and every route returns 200. Only recomputing price × supply catches it (`value_not_reproducible`).
- The journey can check the inclusive budget only at the fixture's own age (2 days 1 hour: that age passes, one second more fails). The seeded snapshot is published at T + 2 h, so the illustrative 3,600-second boundary cannot be reached through the routes. The kernel suite still covers the 3,600-second boundary.

Not done: E7/6 (rendered page frames, keyboard, reflow, recovery). A timed tabletop with people. A workerd or preview run. Wiring the verdict into `scripts/release-evidence.mjs`, which belongs to S03 and S20.

## #755: verification (no code change)

On `main`, `putObject()` returns `duplicate` when the D1 manifest row exists, without looking at R2. A restored manifest row over a deleted or altered object therefore publishes a `raw_ref` that cannot be read back.

Reproduction: fake R2 and the fake manifest; the manifest row is kept and the object is deleted or replaced.

```text
main @ 6aa93c70
intact          put=duplicate published_raw_ref=yes status=observed read_back=ok
object_deleted  put=duplicate published_raw_ref=yes status=observed read_back=missing
object_altered  put=duplicate published_raw_ref=yes status=observed read_back=tampered

draft #906 @ e7106362
intact          put=duplicate published_raw_ref=yes status=observed read_back=ok
object_deleted  put=write_failed published_raw_ref=no  status=unavailable read_back=missing
object_altered  put=write_failed published_raw_ref=no  status=unavailable read_back=tampered
```

#906 holds the fix and also passes `evidence-store` 58/58 and `recovery-fence` 54/54 on its branch. Against `main` @ `6aa93c70` its only conflict is `worker/lib/job-lag.js` (its #753 part). The #755 files (`evidence-store.js`, `recovery-fence.js`) merge cleanly. Splitting the #755 part out, or resolving `job-lag.js` with S03 (who claimed #753 today), would let it land. I did not push to #906.

Still owner-only (#906): binding the control-record Durable Object and a remote D1 Time Travel drill.

## #760: verification (no code change)

`worker/lib/score.js` (model `2026.11`) rounds the top-position share with `toFixed(3)` before the `> 0.80` penalty test. `wallet-completeness.js` `compareShare()` is exact, but the live model does not use it.

```text
model 2026.11
80.00% top-first topPositionShare=0.8 live_penalty=false exact(>80%)=not_triggered
80.00% top-last  topPositionShare=0.8 live_penalty=false exact(>80%)=not_triggered
80.04% top-first topPositionShare=0.8 live_penalty=false exact(>80%)=triggered
80.04% top-last  topPositionShare=0.8 live_penalty=false exact(>80%)=triggered
80.06% top-first topPositionShare=0.801 live_penalty=true exact(>80%)=triggered
80.06% top-last  topPositionShare=0.801 live_penalty=true exact(>80%)=triggered
```

80.04% does not trigger the live −50 penalty, in either holding order. The owner's decision of 2026-12-16 is to fix this in a new model version, and draft #950 carries that work. The other #760 criteria are covered on `main` by `risk-scan-scope` (9/9) and `risk-wallet-completeness` (17/17), from #966.

## Requests

- **S03:** one SUITES line for `test/run.mjs`, then change the `test/manifest.json` entry from `deferred` to `runner`:
  `["reliability-ranking-journey", "seeded ranking journey through the real /api/v1 router: cross-route, value-reproduction and fact-age holds while every route returns 200 (#759)"],`
- **S20 and S03:** the verdict (`evaluateJourney()`) is ready for the release report. It has `pass`, `hold_reasons`, `route_verdicts`, `identities` and `seeded_clock`, and it is always `synthetic`.
- **S15 (#898):** nothing here touches `freshness.js` or the kernel's existing hold codes.
- **S07, S19, S33:** no shared file and no migration slot is used.
