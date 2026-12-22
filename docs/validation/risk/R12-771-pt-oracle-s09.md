# R12 #771 — independent PT-path and balance-boundary evidence (S09)

Base: `main` at `dc7257293ea9cd570835c2ac6ff70656f5da62e8`. Research-only, synthetic inputs. No live venue, on-chain request, trade, forecast, release or model admission.

## Reproduction

From the repository root with dependencies installed:

```sh
python3 scripts/oracle/pt_loop_oracle.py
node test/risk-synthetic-leverage.mjs
```

The Python implementation uses standard-library Fraction and independently accounts for the traversed prefix after finding the path. The committed fixture deliberately freezes assumptions and outputs; the Node suite requires no Python. Seed 20261221, 27 cases: terminal, cycle and branching graphs; no maturity conversion evidence vs redeemed at face; discount 0, 0.05 and 1. All amounts are synthetic rational numbers. The separate seeded JS test uses integer units (no production rational helpers) for 256 balance sets, with 1,024 valid and 768 conflicting-balance evaluations under duplicate insertion and permutation.

## Expected versus observed

| Evidence | Expected | Observed |
|---|---|---|
| Existing R12 acceptance fixtures | Exact ceiling 2,000; bill short 1,000; retention buffer +200 / −100; 100 funding cost; 170 PT face, 161.5 before maturity, net 100 after conversion evidence | 29/29 on pinned main |
| Independent oracle matrix | All fields equal the frozen Fraction output | 27/27 reproduced |
| 999 and 1,000 terminal edges | Complete and no unresolved frontier | Pass on both base and fix |
| 1,001 buy edges | At 1,000 edges, incomplete; frontier n1000; remaining amount unknown, not zero; traced net at 5% discount = 950 | Base: incorrectly complete with null unresolved; fix: incomplete, reason step_limit, amount null |
| Permutation and duplicate evidence | Same economic ceiling for valid duplicate balances; refused for conflicting amount | All 1,792 evaluations agree |
| Expanded existing suite | All checks pass; cap regression catches old implementation | Base with new tests 59/60; fixed 60/60 |

Executed with Node v24.24.0, Python 3.12.16 and @noble/hashes 2.5.0. Only relevant files and dependency were retrieved into a local partial checkout; full npm test and other suites were **not run**. The expanded test remains in the existing runner lane.

## Assumptions and limitations

PT amounts and debt are expressed in specified common accounting units for these fixtures; maturity value equals face only with conversion evidence. No branching graph is traversed past its unresolved branch, and a repeated edge is not accounted twice. Branch sums are meaningful only for compatible units. The bound is a work limit, not an economic cutoff: the unresolved suffix is not quantified, and reported net is for the traced prefix only. A complete traversal still cannot substitute for missing conversion evidence. The oracle does not validate venue rules, live execution, default frequencies, calibration, input admission, or economic suitability. Reviewer sign-off and any non-fixture use remain withheld.
