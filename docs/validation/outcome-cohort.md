# Outcome cohort: adjudicated, missing, closed and censored episodes (#748)

Status: **synthetic fixture only, contract `outcome-cohort/0.2.0`**. This run validates mechanics only. It does not complete the empirical benchmark.

Code: `scripts/validation/outcome-cohort.mjs`, offline tooling. It builds on the #249 definitions in `scripts/validation/outcomes.mjs` (`labellerAgreement` and `calibrationCell`). Test: `test/outcome-cohort.mjs`. Fixture: `validation/fixtures/outcome-cohort/cases.json`.

The #249 warning metrics need a defined population. Evaluating only surviving or scored positions would hide outages, closures and late warnings. This cohort keeps every episode, and it says why any episode is left out.

## Pre-registration

`preregister(plan, { predictions_first_seen_at })` seals the plan. Its plan hash changes with any field. The plan must name all of the following:

- study id
- one deployment and model version
- one **lending** outcome (`bad_debt` or `liquidation_shortfall`)
- eligibility, cutoff and horizon
- stress period and quiet controls
- the independent-event unit
- the sampling plan (size and seed)
- the minimum support rule (`min_precision.min_independent_events`)
- data end and registration time

A plan registered at or after the time predictions were first seen is refused. A redemption outcome is refused here too: a redemption study needs its own population and its own contract.

## Label dictionary

| Label | Meaning |
|---|---|
| `event` | An adjudicated lending outcome (the registered outcome) with block, receipt or state evidence inside the horizon |
| `non_event` | Repaid or closed, with evidence, and the horizon ended inside the data range with no outcome adjudicated. This is the only source of confirmed non-events. |
| `unknown` | Unresolved, censored (the horizon runs past the data range), delisted without adjudication, or adjudication pending. Never counted as a non-event. |
| `unscored` | Eligible, but the model gave no prediction. Kept in the population: a missing score is not an exclusion. |
| `excluded` | Outside the registered eligibility, or a duplicate receipt of an episode already in the ledger. The reason is recorded. |

## Ledger

`buildLedger(plan, episodes)` lists every input episode exactly once. Each row is either excluded with a reason, or eligible with an outcome class. Eligible rows also keep:

- status and evidence;
- event time and first-known time;
- horizon end and adjudication time;
- shock id and evidence class.

The balance must hold exactly:

    input = excluded + eligible
    eligible = event + non_event + unknown

Events are counted in independent units. All events that share a `shock_id` count as one unit, so one common shock across many positions cannot inflate the sample. A receipt that was already ingested is excluded as `duplicate_receipt`, under any id.

## Blind dual review

1. `freezeSample` draws a deterministic sample from the plan's seed.
2. `blindPacket` gives each reviewer only the id, the times, the horizon end and the evidence. It never includes a prediction, score, outcome, status or the other reviewer's decisions.
3. `adjudicate(sample, a, b, resolutions)` keeps each reviewer's initial labels and references, the disagreements, and the adjudicator's resolutions, separately.

Adjudication is **pending** until two qualified, different reviewers have labelled. No qualified reviewers are available for this issue, so any non-fixture study is recorded as adjudication pending.

## Revisions and vintages

- `reviseLabel` records a new adjudication and keeps the prior record in `revisions`.
- `adjudicationVintage` changes with every revision.
- `predictorManifest` hashes only the inputs known at the cutoff. It excludes labels, adjudications and any feature first known after the cutoff. So a label revised after the horizon leaves the manifest hash unchanged.

## Report and support rule

`cohortReport` publishes:

- the label dictionary;
- the attrition table (by reason, by status, unscored);
- the cohort digest;
- outcome counts, including independent events;
- counts by evidence class (`synthetic`, `observed`, `unresolved`, kept separate);
- adjudication status and the support decision.

Below the registered support rule, or while disagreements are open, the report gives **descriptive bounds** and `calibration.decision: "blocked"`. The low bound treats every unknown as a non-event; the high bound treats every unknown as an event. Meeting the rule only makes the cell `eligible_for_review`. It does not publish a rate.

The calibration stays blocked in these cases too:

- **Unreconciled adjudication** (`adjudication_not_reconciled`). A reviewer's final label differs from the ledger outcome for that row, or names a row that is not eligible. `adjudication.unreconciled` lists each one with the row id, the final label and the ledger outcome. The counts come from the ledger, so they cannot be used until the two agree.
- **Withheld probability.** Even when the cell is `eligible_for_review`, it carries the counts but `probability: null` and `probability_withheld: "pending_calibration_review"`. A rate appears only after the review approves it, and that approval is not part of this module.
- **Empirical label.** `empirical_benchmark` is `observed_evidence_only` only when no eligible row is synthetic **or unresolved**. Observed plus unresolved evidence is mixed evidence.

The cohort-rule and missing-status checks from the residual patch (`docs/validation/residual/patches/899-outcome-cohort.patch`) are applied. The plan must match the sealed registration, nothing may be adjudicated before registration, and a missing status stays eligible with an `unknown` outcome.

## Synthetic fixture result

Hand count, also recorded in the fixture's `$comment`:

| | Count |
|---|---|
| Input | 18 |
| Excluded | 5: duplicate receipt, other deployment, opened after cutoff, redemption study, below minimum debt |
| Eligible | 13 |
| Event | 4 (2 independent: `shock_a` ×3, `shock_b`) |
| Non-event | 4, of which 1 is unscored |
| Unknown | 5: unresolved, censored, delisted, candidate, repaid without evidence |
| Reviewer disagreements | 2 (`ep_11`, `ep_16`), resolved by the adjudicator to `unknown` |
| Support rule | 2 < 5 independent events, so calibration is **blocked**; bounds [4/13, 9/13] |
| Evidence classes | synthetic 12 · unresolved 1 · observed 0 |
| Empirical benchmark | not complete |

Replay digest for the cohort (`cohort_digest`): `sha256:17396969aecc486ffaa007930045b983f43ddb4c47c6755cb7f29b1a5bf77aa9`

Revision check: the post-horizon confirmation of `ep_11` gives 5 events and 3 independent units. The adjudication vintage changes, and the predictor manifest hash does not.

## Exclusions and open items

- **No empirical sample is used.** None is permitted under the Cloudflare-only policy without the #746 and #747 gates. Record blocked access or insufficient coverage as a research outcome when a study is attempted.
- **Fixture values are not proposals.** The support rule of 5, the 30-day horizon and the 1000 USD minimum debt are all fixture values.
- **Owner decision (2026-12-16): no default support rule.** Each study must pre-register its own `min_precision.min_independent_events`; `preregister` refuses a plan without it. A default waits for real baselines.
- **Qualified reviewers are an owner item.** Until two are named, adjudication stays pending.
- **Redemption studies** need a separate population and contract.
