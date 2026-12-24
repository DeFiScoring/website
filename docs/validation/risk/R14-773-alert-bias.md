# R14 (#773): alert follow-up bias and value of evidence, record

- Harness: `scripts/validation/alert-bias.mjs`. Test: `node test/risk-alert-bias.mjs`. Synthetic cases only; any real study needs separate approval (owner).
- Privacy: research records allow only the fields in `RECORD_FIELDS`. Address-shaped values and raw content are refused, so nothing of the kind enters training or public artifacts.

## Observed
```
PASS  reviewed intervention → prevented_unobservable, not a true negative
PASS  unacted warning keeps its observed outcome
PASS  unobserved outcome is never a true negative
PASS  late revision is flagged and the cutoff label used
PASS  a clear decision with an observed non-event is a true negative
PASS  records outside the allow-list are refused
PASS  an address-shaped value is refused
PASS  a minimal synthetic record passes and is frozen
PASS  an extra observation sharing an upstream source is not independent
PASS  a disjoint upstream is independent
PASS  each policy reports every metric
PASS  withholding selects into easier cases and is flagged
PASS  conservative bounds: no false reassurance but more unnecessary warnings
PASS  second observation costs evidence and causes reversals
PASS  a fixed review budget causes measurable follow-up loss
PASS  unknown outcomes stay unresolved rather than counted
PASS  coverage is matched (or flagged) before comparing
PASS  isolated and correlated-outage masks both apply
PASS  a correlated outage lowers withholding coverage
PASS  net value records the threshold, the counterfactuals and a reproducible hash
PASS  …and is deterministic

21/21 passed
```

## Unresolved counterfactuals
- Events prevented by intervention are unobservable. Unobserved outcomes stay unresolved. Both are listed in every net-value conclusion.

## Limitations and unverified claims (2026-12-16 update)

Checked with `scripts/verification/validation-probes.mjs` (record: `docs/verification/2026-12-16-validation.md`). Everything below is fixture evidence only.

- **Limitations.**
  - Follow-up bias, the value of a second observation and the masks are measured on synthetic records only.
  - A prevented event is `prevented_unobservable`. It is never a true negative, so the net value carries unresolved counterfactuals by construction.
- **Unverified.**
  - No real alert history has been studied; that study needs separate approval.
  - The decision threshold is reproducible (hashed), but it is not calibrated to observed costs.
- **DFS-20261218-S02 (2026-12-17).** `independentCorroboration` used to count an observation with an empty or missing upstream list as independent, and it treated `Indexer_1` and ` indexer_1 ` as different sources. Unknown provenance is now `independent: false, reason: upstream_unknown`, and source names are compared after trimming and lower-casing. Independent oracle: `test/evidence-oracles.mjs`.
- **DFS-20261224-S05 (2026-12-24, harness 0.2.0).** Probes found cases that became true negatives or records that should have been refused:
  - Only the literal action `intervened` was treated as an intervention, so a reduced position with no event counted as a true negative. Any action now gives `prevented_unobservable`, and an unrecorded one gives `action_unknown`.
  - A non-event needs its whole horizon observed before the cutoff. Otherwise it is `immature` or `unobserved`.
  - Every field, nested evidence included, now has a closed format. An address in any shape, a name service entry, an email or free text is refused, and the refusal names the field and not the value. `runPolicy` applies the same rules to its cases.
  - `outcome_at_cutoff` can be stored, so a late revision keeps the label it had at the cutoff.
- **Matched coverage.** `compareAtMatchedCoverage()` keeps the cases every policy decided, applies the review budget again to those, and gives each rate an interval from resampled cases. It flags when the dropped cases were the harder ones. `matchedCoverage()` only says whether whole-cohort coverages are equal.
- The owner decided on 2026-12-23 that real alert history will not be studied, so this stays a test of the method.
