## Unreleased — End-to-end acceptance evidence for portfolios, reports, usage and connectors (#948, #843, #846, #757)

- New frozen-fixture suites: `test/e2e-portfolios.mjs`, `test/e2e-evidence-reports.mjs`
  and `test/e2e-usage-connectors.mjs`. They drive one synthetic book through the modules
  on `main` and print a PASS, FAIL or GAP line for each of 49 acceptance criteria.
  They use no network, paid AI or billing. The record is in
  `docs/release-evidence/2026-12-16-portfolio-e2e.md`.
- `worker/lib/auth.js`: an EIP-1271 proof that names an unsupported chain is
  unverified. It is no longer checked against Ethereum mainnet (#846 AC2).
- `worker/lib/alert-state.js`: a stored rule's own `threshold` is no longer
  shadowed by the kind's default trigger. A health-factor rule set at 1.2 was
  evaluated at 1.5.
