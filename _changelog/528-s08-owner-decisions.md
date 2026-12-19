## Unreleased — Owner decisions recorded for outside compute, code analysis, validation roles and the research toolchain (#528, #510, #527, #530)

- #528: stay on in-repository tooling, CI and Cloudflare-hosted jobs, and revisit when a measured run exceeds them. The three outside-compute register rows stay undecided.
- #510: evidence-only use. The platform runs no analyser; the published-copy check in `test/facts.mjs` now also checks the decision record.
- #527: a separate person validates each model. Until #239 can enforce that, cards say "Reviewed internally by a second role". The card template quotes the definition of validated.
- #530: JavaScript only. `scripts/refresh_scores.py` (unpinned `yaml`) is replaced by `scripts/refresh-scores.mjs`, which writes the same fields with `js-yaml` from the lockfile.
- #580: the owner confirmed that missing TVL is served as unknown, superseding the 2026-12-13 record. The protocol-token supply tie-break and the derivative redelivery policies (#621) are recorded as reviewed in their cards.
