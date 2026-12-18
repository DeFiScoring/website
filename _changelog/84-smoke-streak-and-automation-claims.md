## Unreleased — Smoke streak in the evidence report; no stale automation claims (#84)

- `scripts/release-evidence.mjs` `report`: `smoke.consecutive_unverified`
  (from `consecutiveUnverified()`, which nothing called before), a "Smoke
  streak" summary row, and `smoke-unverified-repeated` (`attention`) at two
  in a row. Kept apart from the attestation streak and from score freshness.
- `scripts/refresh_scores.py`: the docstring no longer says the content
  "stays fresh"; `test/toolchain.mjs` refuses that claim.
- Docs that said `test/publishers.mjs`, `test/workflow-guards.mjs` or
  `test/access-refusals-worker.mjs` "fails when …" now say that no runner
  line or workflow runs them yet (#200).
