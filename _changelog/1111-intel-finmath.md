## Unreleased — Intel qualified financial mathematics library (#1111, INT-043)

- New, internal only: `tools/intel/lib/finmath.js` is a pure library with no imports. It covers:
  - compensated summation;
  - exact BigInt decimals with seven named rounding modes and no default;
  - the standard normal CDF and its inverse, accurate in the far tail;
  - type-1 and type-7 quantiles;
  - PD (horizon, hazard, marginal, Vasicek/ASRF);
  - 12-month and lifetime ECL;
  - historical and parametric-normal VaR and Acerbi-Tasche ES.
- Every method states its units, rounding, assumptions, failure modes, references and evidence in `tools/intel/contracts/finmath.v1.json`. Methods that are not qualified (Monte Carlo, Cornish-Fisher and EVT VaR, sqrt-of-time scaling, Merton, rating migration, copulas, ECL staging) are registered as `pending` and refuse to run.
- Regression tests compare the library with `worker/lib/decimal.js`, `worker/lib/cap-math.js` and `scripts/validation/tail-risk.mjs`, and document where conventions differ. The site and the production Worker are unchanged.

Added `ecl12mReceipt`, a decimal 12-month ECL receipt with units, single named rounding, formula version and provenance. It reproduces the architecture proposal's example (PD 0.02, LGD 0.45, EAD 100000 USD → 900.00 USD) exactly. On the same inputs, the binary64 `ecl12m` returns 900.0000000000001.

Corrections: overflowing results are refused instead of returned as `Infinity` or `NaN`; `normCdf` is 0 or 1 far in the tails instead of `NaN`; historical ES can no longer fall one rounding step below VaR; holes in arrays are refused; and a caller can no longer mark a pending method as qualified.
- Variance is exact to rounding for values that differ by only a few steps, and historical ES works for any alpha.
- `stddev` of extremely small values no longer comes out as zero.
- `normPdf` keeps its digits for every x. Away from zero it lost up to 5.6e-14 relative against a stated 2e-15.
