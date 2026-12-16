## Unreleased — Pages on main: build once, verify the release candidate, then promote (#81)

Scripts and tests only on this branch; the workflow change is
`docs/handoffs/2026-12-15/S02R-pages-promote.patch` (sha256
`49e48a8386c4f056b81c38ed8c072778f81491cde3fd9f08cd6a87eb65b8b24a`), for
session 03 (#200). It applies on top of
`docs/handoffs/2026-12-15/S02-S03-integration.rebased-cabd152a.patch`
(sha256 `9b15d0aed5e4d82544c5c8969dee647879520ab0c547a8e2277671409b3dd5c6`,
the S02→S03 patch rebuilt on main `cabd152a`). Model and owner steps:
`docs/release-promote.md`.

- `scripts/pages-promote.mjs`: the release-candidate branch `rc-<sha12>`,
  the verified candidate's identity, and production's pre-upload check
  that the candidate it promotes is this revision and this artifact digest.
- `scripts/pages-deploy-meta.mjs`: accepts a preview record on
  `rc-<sha12>` of the build revision.
- `scripts/pages-outcome.mjs`: new failing end state `candidate-failed`
  (nothing promoted, production unchanged).
- `test/dependabot-config.mjs`: the heartbeat exception accepts the S03
  patch's `attest` gate (main + patch was 43/45; now 45/45).
- The patch: jobs `rc` and `verify-rc` in `pages.yml`; `production` runs
  only after `verify-rc` and re-checks the digest; `verify-production`
  unchanged (immutable URL and alias, two steps).
- `CI verdict` (#698) is the required check on main (owner, #78); "Pages
  result" and "Tests result" stay workflow-internal. Wiring the Pages build
  and parity into `CI verdict` is listed as an S03/#698 requirement.
