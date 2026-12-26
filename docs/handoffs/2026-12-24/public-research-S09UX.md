# Handoff: signed-out research pages and their routes (`DFS-20261224-S09UX`)

Base: `main` at `a76ae67c`. Nothing here is merged. Session 04's handoff (#1514)
covers its own pull requests; this one covers what was left after them.

## Pull requests

| PR | Issue | What | Merge after |
|---|---|---|---|
| #1560 | #820 | Public service status. Scores are held while a feed is stopped. Off by default. | #1392 |
| #1561 | #535 | One number format for tables and the portfolio screen | free; overlaps #1493 in `portfolio-analysis.js` |
| #1562 | #234, #139 | "Verify a report" controls at least 24 px high | free |
| #1563 | #809 | Sample portfolio on the signed-out Overview. Off by default. | free |
| #1566 | #219 | Peer and comparison routes | #1387 |
| #1572 | #218 | Asset timeline route | #1566 |
| #1573 | #220 | Methodology changes route | #1572 |
| #1574 | #217 | Ratings route; the live asset index shows, filters and sorts by them | #1573 and #1512 |

None needs a migration. No setting is turned on.

## Requests for the integrator (#200)

- Runner lines after merge: `v1-compare`, `v1-timeline`, `v1-methodology-changes`,
  `v1-ratings`
  (Node only, a few seconds each). They are in `test/manifest.json` as `deferred`.
- #1387 is over the page-weight limit for the research index in a local build:
  scripts 187,402 bytes against 187,392. `main` is within it. Check
  `perf-baseline` in that pull request's CI run.
- #1479 adds a 28th request to the demo asset page. `perf-baseline` allows 27.
- #1400 moves handlers out of `worker/index.js`, which #1560 also changes.

## Tests

- Full `npm test` on the #1574 branch, which contains the other three routes: 546 of
  546 suites, 35,832 checks.
- `research-live-a11y` 675/675 in headless Chromium at 320, 390, 768 and
  1280 px and at 200% zoom, with the API down, partial and cut off.
- Session 04's open branches, checked together: 36 of 36 browser suites, and
  about 675 page loads with the API missing, denied, down, empty, malformed and
  cut off. One defect, fixed in #1562.
- `perf-baseline` fails for the home page in a local build on `main` too.
- **Not run:** a real phone or tablet, a screen reader, a real feed outage. All
  browser results use emulated sizes.

## Issues

| Issue | State | What closes it |
|---|---|---|
| #137, #534 | Closed | |
| #533 | Built | #1453 |
| #108 | Epic, open | Its child issues |
| #136 | Partly on `main` | #1387, #1512, then live mode turned on by the owner |
| #139 | Built | #1412, #1562 |
| #140 | Partly on `main` | #1420, then a recorded pass on real devices and with a screen reader |
| #216 | Built | #1499, then the owner's review of the journey |
| #217 | Built | #1387, #1412, #1479, #1512, #1574, then `research_entry` turned on by the owner |
| #218 | Routes built | #1387, #1572; contributions are not published |
| #219 | Routes built | #1387, #1566; recorded classes and sub-classes (#110) |
| #220 | Partly built | #1497, #1573; a public `/changelog/` whose text the owner approves |
| #222 | On `main` | Source licences for the API channel (#195). Until then every source value is withheld |
| #535 | Built | #1561 |
| #536 | Partly on `main` | The owner's ten report area names |
| #716, #717, #718, #722, #728 | Prototype built | #1498, #1510, then sessions with people |
| #741 | Built | #1511, #1522, then testing with people and devices |
| #809 | Built | #1563, linked frames (#833), real devices, `pro_shell` turned on by the owner |
| #820 | Built | #1392, #1560, feed evidence (#193, #195, #204), `PUBLIC_STATUS_ENABLED` turned on by the owner |

## Owner decisions

1. Licensed price and supply sources for public use (#195). Nothing public can
   show a source value until one is cleared.
2. When to turn on live research pages (`DEFI_RESEARCH_LIVE`) and the research
   entry (`research_entry`).
3. The ten report area names (#536).
4. The text of a public `/changelog/` and its footer link (#220).
5. The public read limit (#166).

## Next action

Merge #1387 (after its page weight is checked), then #1566, #1572, #1573, #1512
and #1574 in that order. Then ask Session 03 for the four runner lines.
