## Unreleased — Release evidence judges the static release on its own record (#584)

_S20; also #585 and #570._

- `scripts/release-evidence.mjs`: `collect --workflow pages.yml` now reads the
  Pages artifact (`pages-release-record` / `pages-release-record.json`,
  `RECORD_SOURCES`). A record of the other component is `mismatched` on
  `component`.
- `scripts/release-ledger.mjs` `identifyPublisher` and the `report` command
  take a declared static publisher (`--static-publisher worker|pages`, or
  `RELEASE_STATIC_PUBLISHER`; default `worker`, other values exit 2). With
  `pages`, `/release.json` is matched against the Pages ledger only, and
  `verified` also needs the Pages release to be verified by its own record.
  New findings: `static-run-unverified`, `static-run-reverify-failed`,
  `static-deployment-unverified`, `static-rollback-none`, `static-records-*`,
  `static-publisher-invalid` and `static-publisher-inconsistent`. Also a
  "Static release" summary row.
- Default behaviour is unchanged. Workflow wiring for the cutover is the S03
  handoff `docs/handoffs/2026-12-18/S20-attest-pages-evidence.patch`.
