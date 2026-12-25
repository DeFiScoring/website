# #511, #520 and #512: research calculations checked separately (S07)

Artificial inputs only, on `main` at `bb2d4cc4`. No market data, no replay, no approval. No model is activated.

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/validation-tail-risk.mjs
```

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/stress-propagation.mjs
```

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/return-series.mjs
```

```bash
python3 -I scripts/oracle/tail_risk_oracle.py --check
```

```bash
python3 -I scripts/oracle/propagation_oracle.py --check
```

## How it was checked

- **Tail risk:** exact fractions for VaR and Expected Shortfall. Numerical integration for the Student t and Pareto tails, where the module uses formulas.
- **Propagation:** a list of every path from the shocked node, where the module keeps a queue.

- **A third implementation:** `tools/intel/finance` had listed the Expected Shortfall and rank differences as documented divergences. `test/intel-finmath.mjs` now requires equality: 1,200 VaR cases and 960 Expected Shortfall cases.

## The code on `main` against the references

| Calculation | Cases | Result before | Now |
| --- | --- | --- | --- |
| VaR | 60 samples | all agree | all agree |
| Expected Shortfall | 60 samples | 43 too low, 16 of them by more than 10%, none too high | all agree |
| Stress level and subjects reached | 80 graphs | all agree | all agree |
| First step reached | 80 graphs | 13 graphs late | all agree |
| Forced exit | 80 graphs | 34 graphs too high | all agree |

## Reproduced on `main`

| Input | Before | Now |
| --- | --- | --- |
| 20 losses of 10% in 1,000 days, level 97.5% | Expected Shortfall 0.2% | 8% |
| Hourly prices | Read as daily returns, 1-day figures given | `series_not_daily` |
| Decisions a week apart | A week's loss scored against a 1-day figure: 56 exceedances where 3.4 are expected | Not scored |
| Three exceedances in the Expected Shortfall test | p = 0.0000001 (normal) | p = 0.018 (t, 2 degrees of freedom) |
| A level below the fitted tail threshold | A figure from outside the fit | No figure, with the reason |
| A threshold that could not be fitted | Counted as stable | Stability unknown |
| A price that never moved | Loss of 0 | `price_never_changed` |
| A stronger shock arriving at step 9, a weaker one at step 2 | Reached at step 9 | Reached at step 2 |
| Links of 10 at stress 0.9 and 1,000 at stress 0.5 | Forced exit 900 | 500 |
| Two prices with one time | The one listed last is used | The point is excluded |
| Two redenomination records that disagree | The first one is applied | The earlier points are excluded |

## Still open

- #511: a comparison on recorded prices (#245, #248, #249), and the production horizons and minimum counts (#176).
- #520: replay on recorded events (#245, #507), and review by a risk researcher and an engineer.
- #512: the limit values, which the owner left unset until a baseline measurement.
