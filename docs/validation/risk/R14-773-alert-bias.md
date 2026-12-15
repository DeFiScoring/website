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
