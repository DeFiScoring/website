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

## Study on the models in this repository (2026-12-24)

- Command: `node scripts/validation/rating-stability-models.mjs` (`--write` updates the record).
- Record: `X4-824-real-models.json`. The suite regenerates it byte for byte.
- Models: the six asset class modules with `decide()`, the wallet score's loan and portfolio pillars, and loan health per scope.
- All inputs are synthetic. Class thresholds are fixture values, because the published ones are unset.

**What held.** Reordering, relabelling, redelivery and unit changes left every result the same. Removing any material fact made the model abstain. The 8 liquidation lines and evidence-age limits behave as documented.

**What needs a decision.** 18 cut-offs chosen by a model make the result jump on a tiny change. None is accepted here:

| Model | Cut-off | Change across it |
|---|---|---|
| Native asset | largest client share 0.66 | 39 to 70, Moderate to High |
| Native asset | top venue share 0.5 | 39 to 60, Moderate to High |
| Protocol token | timelock 86,400 seconds | 70 to 20, High to Moderate |
| Protocol token | protocol-owned liquidity 0.5 | 20 to 60, Moderate to High |
| Derivative | top operator share 0.33 | 35 to 70, Moderate to High |
| Crypto-backed stablecoin | collateral ratio 1.5 | 90 to 60, Severe to High |
| Wallet loan pillar | health factor 1.25, 1.5, 2, 3 | 10 to 25 pillar points |
| Wallet portfolio pillar | top position share 0.4, 0.6, 0.8, 0.95 | 7 to 13 pillar points |
| Wallet portfolio pillar | total value 50, 250, 1,000, 10,000 USD | 7 to 13 pillar points |

For each, an independent reviewer decides: accept it with a written reason, revise the model, or withhold it.

**Held-out cases.** 72 cases near these cut-offs were frozen by hash before any correction was proposed. `compareCorrection()` runs a proposed change on them and refuses an edited list.

**Fixed in the harness (0.2.0).** Decimal probes reached a model as fractions such as `2999/100`. A jump only at the exact point, a changed action with an equal score, and a rating that disappeared were not flagged.

**Not shown.** The study covers one cut-off or more per model, not every parameter. The RWA and NFT models were tested only at an evidence-age limit. It has not run on a real cohort.
