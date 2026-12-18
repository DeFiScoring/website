# X4-824: #824 rating stability and cutoff sensitivity, validation record

- Branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only.
- Command: `node test/risk-rating-stability.mjs`

## Observed
```
PASS  registry is frozen and separates hard thresholds from inferred bands
PASS  an unclassified threshold is refused
PASS  both sides and the exact point are probed (79,999 / 80,000 / 80,001)
PASS  exact 80% does not trigger; just above does
PASS  score, rank, review action and abstention changes are reported
PASS  the hard-threshold discontinuity is documented with its rationale
PASS  an unregistered inferred-band jump (10 > tolerance 1) is flagged, not accepted
PASS  repeated equivalents, reordering, relabeling and unit conversion keep the conclusion
PASS  unit conversion exactly at the boundary keeps the conclusion (no float drift)
PASS  missing material evidence always changes availability explicitly
PASS  #621 case sc.redemption.future_invisible runs individually and holds
PASS  #621 case sc.freeze.future_invisible runs individually and holds
PASS  #621 case sc.prices.redelivery runs individually and holds
PASS  #621 case sc.collateral.order runs individually and holds
PASS  #621 case rwa.evidence.order runs individually and holds
PASS  #621 case rwa.review.future_invisible runs individually and holds
PASS  #621 case rwa.evidence.redelivery runs individually and holds
PASS  #621 case cd.observation.future_invisible runs individually and holds
PASS  #621 case cd.topn.address_case runs individually and holds
PASS  all nine #621 cases are listed
PASS  held-out cases are frozen (hashed) and before/after sensitivity is compared
PASS  accept / revise / withhold is left to an independent decision

22/22 passed
```

## Blocked for owner or independent reviewer
- Accept, revise or withhold a correction: the evidence is produced (`correctionComparison`); the decision is an independent reviewer's.
- Running on the real class and wallet models with frozen point-in-time evidence needs the registered cohort (#745, #506 prerequisites still open).

## Limitations and unverified claims (2026-12-16 update)

Checked with `scripts/verification/validation-probes.mjs` (record: `docs/verification/2026-12-16-validation.md`). Everything below is fixture evidence only.

- **Since the first record.** The registration states its data cutoff and a sensitivity range `{ low, high, step }` per threshold, with a positive epsilon. Each sweep reports the cutoff and the score range across the registered range. The suite passes 24/24.
- **Limitations.**
  - The sensitivity ranges and tolerances are fixture values.
  - Hard contractual thresholds are documented discontinuities; inferred bands are not.
- **Unverified.**
  - No sweep has been run on a rated cohort.
  - Accept, revise or withhold is left to an independent decision.
