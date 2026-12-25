## Unreleased — Every abstention reason has a label on the research pages (#178)

- `assets/js/research-compare.js` gains labels for `subject_tombstoned`, `subject_excluded`, `subject_model_mismatch`, `class_model_not_ready` and `sources_in_conflict`. Before this change, a withheld row with one of these reasons showed the raw code.
- `assets/js/research-asset.js` gains labels for `subject_excluded` and `subject_model_mismatch`.
- `docs/models/snapshots.md` lists the closed set of reason codes that the v1 snapshot item read returns.
- `test/research-detail.mjs`: three checks, each of which fails on the previous code. The result is 665/665.
- `research-rating.js` is left alone because #932 edits it.

- Every page that has no score to show now says "Not scored". The RWA panels and the protocol scanner said "Not rated" or "No score".
- `GET /api/v1/models/{id}` lists the reasons a rating can be withheld for, for asset severity models.
- The legacy API values are unchanged, including `score_band: "unscored"`.
