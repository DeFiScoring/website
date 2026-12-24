## Unreleased — Regenerate a report from its stored inputs and verify it (#234)

- `worker/lib/report-regenerate.js`: `regenerateSnapshot(record, deps)` rebuilds a record's typed snapshot from its stored identifiers only, through the producer that made it: an `asset` report through research-export (`build`) from the stored published snapshot and the licence register stored under `registry_version`; a `portfolio_exposure` report through the #120 RWA report builder from stored holdings and module snapshots. Other report types answer `unsupported_kind`. A missing stored input answers `input_missing` naming it; a store that answers with another snapshot, register or model version answers `input_mismatch`. Current data is never used in their place.
- `regenerateAndVerify(record, deps, { artifacts })` recomputes the content hash, compares it with the stored hash (`verifyStored`, `verifyRegeneration`), re-renders every format and compares each stored artifact byte for byte (`verifyArtifact`), with per-format field differences.
- `test/report-regenerate.mjs` (41 checks, offline, on the committed Aurelia research fixture): two regenerations byte-identical with the stored hash; pruned snapshot or register gives `input_missing`; a changed register version or register content, a tampered artifact and an altered stored record give a mismatch with the differences listed. Runner line requested on #200.

### A page for saved exports

`/dashboard/exports/` lists the reports saved with an account. Each can be
downloaded again as PDF, CSV, JSON or HTML, rebuilt from its stored inputs and
compared, or deleted after a second question. A report whose rating was corrected
or replaced says so. A status that could not be checked is never shown as
current. Anyone can check a report's ID and hash without seeing its content.

The routes stay off until the owner sets how long reports are kept, and the page
is not linked from the dashboard yet.
