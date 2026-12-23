## Unreleased — Residual class-evidence checks for RWA, NFT, derivative and stablecoin models (#171)

Covers #171, #172 and #187–#192 with synthetic fixtures only. Nothing is published, served or deployed.

- New `test/class-evidence-residual.mjs` runs 49 probes against the class
  models and cohort transforms. It lists 18 known gaps and fails when an
  unlisted gap appears or a listed one closes.
- New class evidence map at `docs/validation/class-evidence/2026-12-16.md`:
  a verdict, source and remedy for each of the 50 checks.
- Patches for files that open PRs owned at the time (#704, #933, #878), since
  applied (see the #190 note). They cover the following:
  - legal priority, instrument and custodian made visible;
  - attestation type and period;
  - evidence without a reviewer not read;
  - review state of excluded NFT collections;
  - leverage basis, staking and bridge edges, and LP valuation source;
  - peg window, reserve period and scope, and oracle dependencies;
  - as-of steward evidence in cohort replay.
- New `docs/methodology/nft-indicative-cohort.md`, the file #172 names. It
  defines eligible supply and the stale rule; the floor budget is still unset.
