## Unreleased — Network admission lists two test modes (#739, D8)

Research prototype only, on simulated data. Nothing here is product code or
backend behaviour.

- `pass3/O24Desk` now lists the 25 mainnet decisions plus two test modes:
  Sepolia (testnet) and fixture mode (no network, recorded fixtures). The
  test modes are listed apart, are never published and have no live switch.
  Filters read "All 27" and "Test modes 2". The empty state says "Show all 27".
- Blocked networks' data path now reads "Not admitted · bridge records only",
  and the detail says Ethereum-side bridge records are not coverage of that
  network. "Bridge-only view" no longer appears.
- `pass3/O24Phone` triage text names both test modes. The Coverage3 U176 row
  and README decision D8 are updated, and D8 is marked resolved.
- New browser check `test/prototype-713-o24-test-modes.cjs` (17/17 in
  emulation), added as a tests.yml step.
