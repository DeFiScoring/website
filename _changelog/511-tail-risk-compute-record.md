## Unreleased — Tail-risk compute record: fit time and memory per asset (#511)

- `scripts/validation/tail-risk-compute.mjs` measures each of the nine tail-risk methods, and all of them together, on four synthetic assets of 1000 returns. Each row gives the median and maximum fit time, the heap allocated, the heap retained, and the process peak RSS. The record names its runtime and venue: offline tooling, not measured on Workers, no #202 row needed.
- `docs/models/tail-risk-compute.json` holds the record. `test/validation-tail-risk.mjs` refuses one with a missing row, no venue, or no exposed GC. The compute note in `docs/models/market-tail-risk.md` links it.
