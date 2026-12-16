## Unreleased — Regression fixtures for score, price and missing-data decisions (#590, #588, #587, #591, #73, #525, #592, #180)

Tests and fixtures only, apart from one comment in `worker/handlers/v1/rankings.js`.

- **#590:** `test/legacy-row-class.mjs` checks every in-scale legacy row against a
  literal list, independent of `holdBackCurrentScore`. Only the row with all four
  flags `real:false` is withheld. Mixed real/non-real rows keep 598 and 560 on
  the badge and the share card.
  - Before this change, a mutation that also withheld mixed rows passed every suite.
- **#591 / #590 precedence:** `test/fixtures/badge-score-cases.json` adds four
  legacy-blob cases. An out-of-scale score with all flags `real:false` is
  unavailable, with no-store; it is not "no scan yet". 575 with all flags false
  is "no scan yet". Mixed flags show 598. Cases may now supply their own
  `source_json`.
- **#588:** `test/observations.mjs` cites a superseded circulating supply and a
  superseded max supply by id; both still compute.
- **#587:** the comments in `rankings.js` and the check names in
  `read-api-v1-caps.mjs` cite the owner decision instead of "undecided".
- **#73 / prices:** `test/currency.mjs` adds:
  - With FX down, the DefiLlama tier leaves native ETH and tokens unpriced in
    JPY. Before this change, a rate-of-1 fallback mutation went unnoticed.
  - Unsupported fiat `XYZ` is labelled USD, with `requested_fiat: "XYZ"` and
    `fx.reason: rate_missing`, and gives the USD score.
  - A price-cache miss then a hit gives an identical score, band, status and
    coverage.
- **#525:** `test/overrides.mjs` rejects a missing, unknown or empty
  `reason_code` and stores nothing. A raw insert with an unknown code is refused
  by the schema CHECK. Before this change, deleting the `reason_code_required`
  check left the suite green.
- **#592 / #760:** in `test/score-boundaries.mjs`, every composite case is
  re-scored with its holdings and per-chain DeFi results reversed, and must give
  an identical score, band, adjustments, coverage and pillars.
- **#180:** `test/api-legacy-shapes.mjs` walks every pinned `/api/v1` payload
  (`test/fixtures/v1-payloads/*.json`). None may contain a `score_band`, a
  300–850 `score`, or a green/yellow/red band. This is the reverse of the
  existing legacy-route check.
