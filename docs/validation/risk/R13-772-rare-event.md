# R13 (#772): rare-event and wallet-challenger validation, record

- Harness: `scripts/validation/rare-event.mjs`, extending `walk-forward.mjs` (#248) with its sha256 and report lint. Test: `node test/risk-rare-event.mjs`.
- Pre-registered endpoint (synthetic): `liquidation_within_30d`; baseline `health_factor_rule`; challenger `survival_cox_test`; eligibility `elig_test_1`.

## Observed
```
PASS  hazards 10%/20% then 5%/5% → 13.5% loss, 23.5% exit, 63% survival (exact)
PASS  independent float replay agrees
PASS  invalid hazards fail (sum > 1, negative, > 1)
PASS  a censored observation is never a clean non-event
PASS  an immature non-event is not counted
PASS  a mature non-event counts
PASS  a post-cutoff revision is flagged
PASS  detects an event group overlapping folds
PASS  detects a post-cutoff revision in training
PASS  detects a disappearing asset
PASS  detects tuning on the holdout
PASS  a clean split passes
PASS  paired Brier and log scores reported for model and baseline
PASS  uncertainty is by independent event group (30), not by row (90)
PASS  paired scores are reproducible with the same seed
PASS  calibration bins report n, mean p and observed rate
PASS  fixed review budget: lead time, false alarms, misses, abstention and coverage
PASS  zero events never entails a zero-risk claim (upper bound 3/n)
PASS  too few independent episodes withholds
PASS  immature labels withhold
PASS  A=[10,20], B=[15,25]: order preserved despite overlapping ranges
PASS  A=[10,30], B=[15,20]: order flips, no robust ranking
PASS  pre-registration is frozen and hashed
PASS  decision record: collect more evidence, signature blocked for the owner
PASS  forward-looking rationale language is refused
PASS  an uncalibrated wallet probability is never promoted

26/26 passed
```

## Decision
- On fixtures the decision is **collect more evidence**. The signature is `blocked_for_owner`.
- No challenger is compared on real data until the cohort review (#745/#506 prerequisites) is done. No uncalibrated wallet probability is promoted.
- The tail-dependence challenger for paired market stress is registered but not fitted: it is blocked on the frozen cohort.

## Limitations and unverified claims (2026-12-16 update)

Checked with `scripts/verification/validation-probes.mjs` (record: `docs/verification/2026-12-16-validation.md`). Everything below is fixture evidence only.

- **Since the first record.** The registration now freezes the cohort digest and the calibration rule (equal-width bins). Results from a trimmed cohort, or calibrated under another rule, are refused. Survivorship without a decision-time universe is reported as unchecked, a feature known after prediction time is flagged, rates use fixed denominators, and a post-event score is a miss with no lead time. The suite passes 38/38.
- **Limitations.**
  - The fixture has 2 independent events against a support rule of at least 5.
  - No calibration, lead-time or false-alarm figure here describes a real population.
  - Survivorship is checked only when the caller supplies the decision-time universe.
- **Unverified.**
  - No challenger has been fitted or compared on observed episodes.
  - The tail-dependence challenger is registered but not fitted.
  - The decision signature is `blocked_for_owner`.
- **DFS-20261218-S02 (2026-12-17).** `robustRanking` no longer treats a missing or non-numeric scenario value as 0. Before, `[null, null]` against `[15, 25]` returned a robust ranking. It now returns `scenario_value_missing`, `tied_in_every_scenario` or `no_scenarios`. The residual probe T6 was stale: it predates the required `calibration_rule`, so three of its checks failed on main and its first passed for the wrong reason. It is corrected. Independent oracle: `test/evidence-oracles.mjs`.
- **DFS-20261224-S05 (2026-12-24, harness 0.2.0).** Probes found inputs that passed when they should not have:
  - An observation with no `observed_until`, `predicted_at` or horizon counted as a clean non-event. It is now `undated`. An outcome outside the list is `unknown_outcome`.
  - One event group in both train and test of the same fold passed the overlap check. It is now `event_group_across_split`, and a row with no group is `event_group_unknown`.
  - A test label revised after the labels were frozen was missed. Test rows are now checked against `label_cutoff`; without one the revision is reported as unchecked.
  - `gate()` stayed reportable with revised, undated or unknown labels. Any of them now withholds.
- **Assembled report.** `validationReport()` applies the gate and the leakage checks first. If either fails, `scores`, `calibration` and `at_budget` are null with the reasons. `R13-772-synthetic-report.json` archives one supported and one withheld report on 48 invented rows, with an unsigned `collect_more_evidence` decision that names the replayed report. Refresh it with `node scripts/validation/rare-event-replay.mjs --write`. `test/risk-rare-event.mjs` recomputes its scores and budget figures from the archived rows with separate arithmetic.
- **Still open for #772.** The signature is the owner's. The rows are synthetic, so nothing here compares a challenger.
