## Unreleased — Signed-out evidence endpoint and cohort export (#222)

- `GET /api/v1/assets/{id}/evidence[?as_of=|?snapshot=][&format=json|csv]`
  (`worker/handlers/v1/evidence.js`): the evidence of one asset in one
  published risk snapshot. Each driver lists its features and their
  observations, with value, unit, source, #119 status and age. Withheld,
  stale and licence-restricted rows are labelled; no number is invented.
  The #184 evidence items (stance, counterevidence) and the override
  markers in force at publication are served as `evidence_items`. Read-only,
  cached per snapshot, no recompute and no provider call.
- `?format=json|csv` is built by `assets/js/research-export.js`, so the
  endpoint, the JSON file and the CSV file carry the same snapshot and values.
- Asset page export: a feature from several sources is withheld if any source
  is restricted. An unweighted (worst-of) model's weight is `unavailable`,
  not `observed`. An unknown asset answers with the matching tickers and
  where to search.
- Research index: "Download CSV/JSON" exports every row the index shows for
  one ranking snapshot, with the snapshot id and as-of on each row.
- Tests: `test/v1-evidence.mjs` (new, deferred lane until a runner line is
  added) and new checks in `test/research-export.mjs`. `test/v1-dispatch.mjs`
  and `test/v1-payloads.mjs` cover the new route.
