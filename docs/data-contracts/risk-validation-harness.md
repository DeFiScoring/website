# Rare-event and alert-bias validation harnesses (R13 #772, R14 #773)

## `scripts/validation/rare-event.mjs`
- `cumulativeIncidence(hazards)` computes exact competing-risk incidence. An invalid hazard throws.
- `labelObservation` labels `censored`, `immature` and `post_cutoff_revision`; none of these counts as a non-event.
- `leakageChecks` detects event groups crossing folds, post-cutoff revisions in training, disappearing assets and tuning on the holdout. Without a decision-time universe it reports `survivorship_unchecked`, and a feature whose `known_at` is after the observation's `predicted_at` is `feature_after_prediction`.
- Metrics:
  - `pairedScores` gives Brier and log scores with an event-group cluster bootstrap;
  - `calibration` gives calibration bins;
  - `budgetMetrics` gives alerts at a fixed review budget, with lead time, false alarms, misses, abstentions and coverage. The miss rate is over every event (an abstained event is a miss); the false-alarm rate is over alerts. A score made at or after its event is not a warning: it is a miss and has no lead time.
- `zeroEventStatement` gives the rule-of-three bound and never a zero-risk claim. `gate` withholds on too few independent episodes or immature labels.
- `robustRanking(a, b)` gives a robust ranking only when the order holds in every matched scenario.
- `preRegister` freezes the plan and the validation cohort (`cohort_ids` → `cohort_digest`); `decisionRecord` refuses results computed on any other cohort. `decisionRecord` records retain, reject or collect more evidence; its signature is blocked for the owner, and forward-looking language is refused. `promotionAllowed` needs calibration. The registration also freezes `calibration_rule` (`equal_width_bins`, integer `bins` from 2 to 100) in its hashed body. `registeredCalibration` calibrates only under that rule and returns its `rule_hash`. `decisionRecord` refuses results whose `calibration.rule_hash` differs (`calibration_rule_changed_after_registration`), so the rule cannot be chosen after challengers are compared.

## `scripts/validation/alert-bias.mjs`
- `researchRecord` validates allow-listed fields and refuses addresses and raw content.
- `outcomeClass` gives `prevented_unobservable`, `unobserved` or a late revision flag; none of these is a true negative.
- `independentCorroboration` treats a shared upstream source as not independent.
- `maskEvidence` applies isolated or correlated-outage masks.
- `runPolicy(cases, "withhold"|"conservative"|"second_obs")` reports false reassurance, unnecessary warnings, reversals, follow-up loss, unresolved outcomes, evidence cost and selection into easier cases, at a fixed review budget.
- `matchedCoverage` checks that policies are compared at the same coverage. `netValue` records the threshold, costs and unresolved counterfactuals, with a hash.
