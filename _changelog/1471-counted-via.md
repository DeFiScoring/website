## Unreleased — A wrapped token is called "counted" only when its original is (#1471, #164)

- When totals leave out an original asset (no price, withheld or excluded), its
  wrapped versions are now listed as `underlying-not-counted`. They used to be
  listed as counted through it. No total changes.
- An asset withheld because its bridged or wrapped versions do not add up now
  lists the versions left out, and why. They used to be missing.
  `GET /api/v1/assets/{id}/capitalization` gains `netting_status` and
  `netting_reason`.
