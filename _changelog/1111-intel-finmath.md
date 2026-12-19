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
