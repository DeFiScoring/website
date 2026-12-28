## Unreleased — Intel independent numerical reference implementations (#1112, INT-044)

- New, internal only: `tools/intel/lib/numref.js`, a second, import-free implementation of the INT-043 financial mathematics. It uses exact BigInt rationals and high-precision fixed point (exp, ln, square root, pi, the normal CDF and its inverse) and different algorithms throughout.
- `test/intel-numref.mjs` first qualifies the reference against textbook constants, table values and exact identities. It then compares `tools/intel/lib/finmath.js` with the reference on known-answer and adversarial fixtures (cancellation, ±1e308, subnormals, p at 2^-1074, ties, up to 100 ECL periods), using the documented tolerances in `test/fixtures/intel/finmath/tolerances.json`. Answers computed by the reference are pinned in `known-answers.json`.
- The site and the production Worker are unchanged.
- Reference default probabilities keep their digits for very small inputs. Below about 1e-60 they were 0 before.
- `test/fixtures/intel/finmath/vectors.v1.json` holds 98 cases for 14 methods as exact text, with units, formulas, tolerances, versions and a digest, for tests in other languages. The references also take rational arguments.
