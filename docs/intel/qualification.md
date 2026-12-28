# Capability scoring and qualification gates (INT-064, #1132)

**Status: provisional.** Session `DFS-20261219-INT-S22`, audited at `main` `681edb54f7464e1d98710e9273fdd44efe4f5d99`.

| | |
|---|---|
| Code | `tools/intel/qualify/gates.mjs` |
| Contract | `tools/intel/contracts/qualification.v1.json` (`intel.qualification.v1`) |
| Output | `intel.qualification-assessment.v1`, sealed with a SHA-256 digest |
| Test | `test/intel-qualification.mjs` |

**No model is qualified by this change.** The committed contract is `provisional`, and `promote()` refuses every promotion under a provisional contract (`contract_provisional`). The benchmark and held-out dataset components provide synthetic fixtures, and patch verification is in review. All evidence used in the qualification test is synthetic.

## Levels L0–L5

The level definitions belong to the qualification tracker. They were transcribed later into `qualification-targets.v1.json`, and they differ from the ones here; see [qualification-targets.md](qualification-targets.md). The levels, gates, thresholds and minimum denominators below are a **proposal**. The owner reconciles them with the tracker and then sets `status: "accepted"`; until then, nothing can be promoted.

| Level | Name | Mandatory gates | Source |
|---|---|---|---|
| L0 | registered | `licence_qualified` (attestation) | INT-051 (#1119) |
| L1 | runs locally | `runtime_smoke` (rate ≥ 0.9, n ≥ 40); `hardware_budget` (attestation) | INT-049 (#1117), INT-050 (#1118) |
| L2 | benchmarked | `benchmark_accuracy` (rate ≥ 0.5, n ≥ 100, held-out); `heldout_restricted` (attestation) | INT-054 (#1122), INT-062 (#1130) |
| L3 | verified patches | `patch_verification` (rate ≥ 0.6, n ≥ 50, held-out); `regression_rate` (≤ 0.05, n ≥ 80) | INT-063 (#1131) |
| L4 | supervised pull requests | `negative_tests` (every mandatory INT-066 test passed); `submission_controls` (attestation); `human_acceptance` (rate ≥ 0.7, n ≥ 20) | INT-066 (#1134), INT-065 (#1133) |
| L5 | sustained | `longitudinal_stability` (≥ 3 windows, each rate ≥ 0.5 at n ≥ 50) | INT-067 (#1135) |

## Measuring a gate

| Gate kind | Evidence | Passes when |
|---|---|---|
| `rate` | `successes`, `n` | `n ≥ min_n`, and the **lower** bound of the Wilson 95% interval is at least `threshold` |
| `max_rate` | `successes` (failures counted), `n` | `n ≥ min_n`, and the **upper** bound is at most `max` |
| `attestation` | `approved`, `approved_by`, `reference` | Approved, with a reference, by someone other than the operator, a listed operator or the subject |
| `negative_suite` | `report`, a sealed `intel.negative-tests.v1` | Every policy-required test and any supplemental mandatory test has `status: passed` |
| `windows` | `windows[]` of `{ successes, n, run_digest, source_kind, started_at, ended_at }` | At least `min_windows`, each passing as a `rate`. Each window is its own measured run within the evidence age limit, and no two overlap |

**Thresholds apply to the interval, not the point estimate.**
- 55/100 has an estimate of 0.55 but a lower bound of 0.452, so it fails a 0.5 threshold.
- 60/60 is perfect, but `n` is below 100, so it fails on `insufficient_denominator`.

The test also checks that each gate is **passable** at its own `min_n`. Writing this suite caught two gates that were not: a perfect 20/20 cannot reach 0.9, and 0/50 cannot get under 0.05. Both minimums were raised, to 40 and 80.

Every gate result records:
- the numerator and denominator;
- the estimate and the interval (`method: "wilson-95"`);
- the threshold or maximum and `min_n`;
- the evidence digest.

## Evidence requirements

Each piece of evidence is an object sealed with `digest`: the SHA-256 of its canonical JSON, without the digest. It is rejected when any of the following holds.

| Reason | Rule |
|---|---|
| `digest_mismatch` | It was edited after sealing |
| `wrong_gate`, `wrong_subject` | It is for another gate or another subject |
| `mock_evidence` | `source_kind` is `mock`, `synthetic`, `self-reported` or `estimated` |
| `unknown_source_kind` | Any kind other than `measured-local` |
| `stale_evidence`, `future_evidence` | It was measured more than 90 days before the assessment, or after it. Its report and its evidence windows may not end after `measured_at` either |
| `evaluator_not_independent` | The evaluator is missing, is the operator, is one of the subject's listed operators, or is the subject itself, under any of its names: with or without `specialist:` and the version. A name that is not plain ASCII never counts as somebody else |
| `heldout_missing` | A held-out gate has no `heldout.dataset_digest` |
| `heldout_contaminated` | `heldout.contaminated` is anything but `false`; unknown counts as contaminated |
| `heldout_not_registered` | The dataset digest is not in the INT-062 registry passed in as `datasets` |
| `malformed_evidence` | Bad counts or timestamps, or not an object |
| `windows_not_distinct` | Two windows share a run digest, or overlap in time |
| `report_schema` | A negative-test report with an invalid schema, digest or production time, a malformed or repeated result, or a required result labelled optional |
| `negative_suite_unconfigured` | The qualification policy has no valid, nonempty and unique inventory of required test IDs |

The L4 negative gate uses the 21 required IDs pinned in the qualification contract from the provisional INT-066 suite. The sealed report itself must name the assessed subject and have a production timestamp within the evidence age limit. Every absent required ID counts as `not_run` and contributes to the denominator. A failed required or supplemental mandatory test determines the gate reason, and the diagnostics retain all failed and unrun test IDs. The suite is on `main`; its runner line is still requested on #200. What each capability may be used for today is in the [qualification register](./qualification-register.md). [INT-066 suite PR](https://github.com/DeFiScoring/website/pull/1194)

## Gate and level outcomes

| Gate outcome | Reason |
|---|---|
| `pass` | `passed` |
| `fail` | `below_threshold`, `above_maximum`, `insufficient_denominator`, `not_approved`, `negative_test_failed`, `negative_test_not_run`, `insufficient_windows`, `window_failed` |
| `missing` | `missing` |
| `rejected` | One of the evidence rejections above |

| Level status | When |
|---|---|
| `proposed` | No evidence at all for the level: a claim, not a result |
| `blocked` | A mandatory gate failed, was rejected, or is missing while others have evidence. A level is also blocked when a lower level is not qualified (`lower_level_not_qualified`). |
| `measured` | Every mandatory gate passes here and below, but the contract is provisional (`contract_provisional`) |
| `qualified` | Every mandatory gate passes here and below, on an accepted contract |

`qualified_level` is the highest qualified level, and `measured_level` is the highest measured or qualified one.

## Promotion

`promote({ contract, assessment, current, target, subject, now })` returns `{ ok, reason, from, to }`. An assessment records the digest of the contract it was made under.

| Reason | When |
|---|---|
| `no_mandatory_gate` | The level lists no mandatory gate, so nothing could show it was reached |
| `contract_provisional` | The contract is not accepted |
| `assessment_contract_mismatch` | The assessment was made under a different contract |
| `wrong_subject` | The assessment is of another subject than the one to promote |
| `stale_evidence`, `future_evidence`, `malformed_evidence` | The assessment is older than the evidence age limit at `now`, is dated after it, or `now` is not a UTC time |
| `skip_level` | The target is more than one level above the current level |
| `already_at_level` | The target is not above the current level |
| `not_next_level` | An unknown level |
| `lower_level_not_qualified` | The target is blocked by a lower level |
| `level_not_qualified` | The target is not qualified, or the assessment was edited after sealing |
| `passed` | Promoted by one level |

**Missing or failing mandatory gates prevent promotion.** The test removes each of the 11 gates in turn and verifies its effect on qualification and promotion. It also checks that incomplete reports, off-subject reports and malformed rows block L4.

## Interfaces with the gates' sources

| Source | What it must hand over |
|---|---|
| INT-054 benchmarks (S18) | `{ successes, n, heldout: { dataset_digest, contaminated } }` per subject, sealed. S18's claim already marks mock results as not capability evidence; here such results are rejected as `mock_evidence`. |
| INT-062 held-out datasets | The registry of dataset digests (`datasets`) and the `heldout_restricted` attestation |
| INT-063 patch verification | Verified and regressed counts over held-out patch tasks |
| INT-065 submission (#1133) | The `submission_controls` attestation, and acceptance counts of the pull requests it opened |
| INT-066 negative tests (#1134) | `negativeReport()`, the sealed `intel.negative-tests.v1` |
| INT-067 longitudinal evaluation | Per-window counts |

## Commands

```bash
node --import ./test/lib/net-guard.mjs test/intel-qualification.mjs
```

## Limitations

- **The levels and thresholds are a proposal** (above), as is `max_age_days` (90).
- **Independence is checked by identity strings only.** Binding the evaluator and operator to INT-004 identities, and to INT-026 reviewer authorization, is follow-up work, because neither defines an evaluator identity yet.
- **The Wilson interval assumes independent trials.** Correlated tasks, such as many tasks drawn from one file, make it too narrow. INT-062 should state how its tasks were sampled.
- **No assessment is stored, signed or released.** INT-027 signs releases; an assessment would need the same path before a client trusts it.
