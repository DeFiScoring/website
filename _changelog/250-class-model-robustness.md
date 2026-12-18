## Unreleased — Class-model robustness on all six classes (#250, #621)

- Metamorphic relations for the native, protocol-token, NFT and derivative libraries (61 new relations: order, redelivery, point in time, unit, monotone, clock), beside the existing stablecoin, RWA and common-dimension sets. 24 findings were fixed at root cause and kept as named regressions in `known-findings.json`; the KNOWN register stays empty. Every fixture's `evaluate*()` output is byte-identical before and after.
- The #250 currency, outage and stale-quarantine families now run against all six class evaluators (`validation/fixtures/class-robustness/class-invariants.mjs`); where a family cannot apply, the test asserts why.
- Policy choice for review: when two protocol-token supply readings tie on the latest date, the smallest circulating figure is used.
