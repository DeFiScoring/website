## Unreleased — Methodology hub: one page per model card (#220)

New public pages at `/methodology/models/`, linked from the methodology
page. No route, flag, migration or rating changes.

- The hub lists every rating model with its registered version, registry
  state, readiness-gate state and whether its overall ratings are published.
  Today it states that 0 of 6 asset classes have passed the gate, so every
  overall asset rating is withheld.
- Each model card has its own page: what it measures, its direction and
  horizon, required inputs, intended and prohibited uses, exclusions, known
  limitations, validation status and change history.
- The pages are generated from the model cards and the model registry by
  `scripts/methodology-hub.mjs`; a test fails if a committed page drifts from
  them, so no version or gate state is typed by hand.

Displayed ratings dated and linked to the methodology; override dates fail closed; cap read lineage walk (#220, #184, #166)

- #220: `DefiCitation` (`assets/js/rating-citation.js`) links the
  methodology beside the rating record (`methodology(r)`, default
  `/methodology/#asset-risk`), in the HTML and text forms. The rating
  permalink page links it beside the model version.
- #220: the protocol score pill (`risk-badge.js`), the RWA headline
  (`rwa-asset-score.js`), the wallet score page (`dashboard-score.js`), the
  score breakdown modal (`score-breakdown.js`) and the report record
  (`reviewer-report.js`) state an as-of date and link `/methodology/`. An
  unknown date reads "date unavailable", never the time of the page load.
- #220: `test/rating-citation.mjs` lints an explicit list of rating
  renderers instead of four research scripts, and runs each dated renderer.
  `dashboard-watchlist.js` is listed as a known gap (open PR #917).
- #220: `methodology.md` no longer hand-types "Version 2.0 · Last Updated";
  the header reads the wallet model version from `_config.yml`.
- #184: `overrideState` treats an override whose start, expiry or review-by
  date cannot be read as `expired` (`override_dates_invalid`), so a row
  stored by hand with `expires_at = 'never'` or `''` never applies.
  `createOverride` refuses an unparseable review-by date. The proposed D1
  trigger is in `test/fixtures/overrides/proposed-override-dates-trigger.sql`
  (S03 migration request).
- #166: `test/read-api-v1-lineage.mjs` walks every ranked row from the list
  read to the detail read to the observation row, current and addressed by
  snapshot id (lane `deferred`; runner line requested on #200).
- `GET /api/v1/methodology/changes` lists model versions put into use or
  withdrawn, and reissued ratings, newest first.
- Every entry comes from a stored record. A version without a change note says
  so. Data-source, coverage and policy changes have no register yet, so none
  is listed.
- The research changelog and rating record pages use it in live mode, which is
  still off.
