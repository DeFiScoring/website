# Evidence-bearing held-out evaluation rehearsal

The registration and independent fixture oracle were committed in `0cce7b44` before scoring. The suite verifies the evidence, incident split, answer-key commitment and blinded review packet before creating the [redacted fixture report](heldout-evaluation-fixture-report.json). The original numeric harness and the twelve PG-A01–PG-A12 cases remain regressions. The new suite runs under the repository network guard. [Pre-registration](heldout-eval-preregistration.md)

## Redacted inputs and observed checks

| Synthetic input | Expected and observed decision |
| --- | --- |
| An exposure entry repeated as a vault receipt, a separate stablecoin lot and an explicit liability | The template counts the underlying entry once and deducts the liability. A variant with a missing valuation abstains from a total. |
| A sale, cost basis, fee and internal transfer | Realized P&L subtracts the cost and fee without counting the internal transfer. Negative P&L stays negative. |
| Isolated loan A with USD 954 collateral at an 80% threshold and USD 800 debt, plus a separate healthy loan B | Loan A has a health factor of `0.954` and a breach. Loan B does not offset it. USD 135 cash covers the USD 125 due next day, so the liquidity shortfall is zero. |
| An original price, a correction and a price first observed after the cutoff | The template uses the latest eligible revision known at the cutoff. A later or withdrawn observation cannot replace it. |
| A copied oracle report and an independently observed venue price | The copy contributes one existing origin. The differing independent observations remain separate. |
| A stale or unconsented quote, with a duplicate observation of one captured receipt | The template abstains from giving an allowed maximum. One repeated receipt observation is one capture. Two distinct captures stop the comparison. |

## Offline results

| Rehearsal arm | Correct / 120 | Critical financial errors | Missed breaches | Disagreements detected | p50 / p95 elapsed | Synthetic cost per accepted review |
| --- | --- | --- | --- | --- | --- | --- |
| Offline template | 120 | 0 | 0 | 10 / 10 | 5 / 8 ms | $0.406483333 |
| Smaller-model stub | 106 | 2 | 2 | 10 / 10 | 292 / 404 ms | $0.464806179 |
| Larger-model stub | 112 | 0 | 0 | 8 / 10 | 292 / 404 ms | $0.436796484 |
| Panel stub | 116 | 0 | 0 | 10 / 10 | 832 / 944 ms | $0.420172241 |

The blinded packet contained 480 decisions. The simulated raters disagreed on 26, and a separate simulated adjudicator resolved all 26. The cost numerator includes provider-style token counts at fixture list prices and simulated reviewer time, including work rejected from the denominator. The report records unsupported claims, abstentions, per-arm tokens and review effort. No provider or reviewer expense was incurred.

The larger-model stub was the stronger single comparator. On the 60 decomposable tasks, the panel stub gained 6.67 percentage points, with a paired incident-cluster 95% interval of −3.33 to +16.67. The interval crossed zero, so the fixture rule retained the template. The rehearsal uses scripted scores, timings and costs to exercise the evaluator.

```sh
DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs test/heldout-evidence-eval.mjs
```

All three live model arms, human adjudication, live token accounting and the private incident split remain unrun. The public synthetic fixtures cannot serve as a concealed live holdout.
