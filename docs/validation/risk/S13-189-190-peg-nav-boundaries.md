# #189 and #190 boundary fixes (DFS-20261218-S13, 2026-12-18)

- Branch `claude/s13-peg-nav-fixes` from main `6aa93c70`. Synthetic fixtures only; no network, provider or production access.
- Found by the independent calculation oracle in #987 (`docs/models/oracles.md` there defines `pegFeatures` and NAV age).
- Scope: four implementation defects in draft models (`0.1.0-draft`, thresholds null, gate not passed). Nothing is promoted, and no published figure changes, because neither model publishes.

## Defects and fixes

| # | Function | Defect on main | Fix |
|---|---|---|---|
| 1 | `pegFeatures` (#189) | A gap was added to the open episode *before* the observation was read. So the gap after a depeg's first observation counted in no episode, and the gap after the recovery observation counted in the recovered episode. A depeg at 0 min, next observation at 60 min, `max_age_seconds` 600: `unobserved_seconds` 0 and an exact 3,600 s recovery. | Read the observation first, then add the following gap to whatever episode is still open. Result: 3,000 s unobserved, `recovery_bound: "upper"`. |
| 2 | `pegFeatures` (#189) | Venue spread compared in binary floats: 1.1 − 1.0 = 0.10000000000000009 > 0.1, so a spread exactly at the limit was `conflicting`. | Round the spread to 10 dp before the check, as deviation already is. |
| 3 | `pegFeatures` (#189) | Points grouped by timestamp string: `…T00:00:00Z` and `…T00:00:00.000Z` were two instants with one venue each. | Group by parsed instant. The published timestamp is the smallest spelling seen, so output does not depend on input order. |
| 4 | `evaluateRwa` NAV (#190) | Age rounded to 2 dp before the limit checks: 3 days 5 minutes (3.0035) against a 3-day limit raised no note; the same up to ~7 minutes past the abstention limit and the disclosed bound. | Compare the exact age. `nav_age_days` is still displayed rounded to 2 dp. |

## Executed

| Check | Fixed branch | Main `6aa93c70` |
|---|---|---|
| `class-stablecoin` | 101/101 | 96/101: the 5 new #189 checks fail (the two at-limit controls pass on both) |
| `class-rwa` | 96/96 | 93/96: 3 of the 4 new #190 checks fail (the exactly-at-limit control passes on both) |
| `class-acceptance`, `class-gate` | 79/79, 56/56 | — |
| Oracle from #987 (`node test/class-oracle.mjs`) with these two modules | `peg_features` 55/55, `nav_age` 55/55; the only failure is the register check, because the four #189/#190 entries no longer differ | `peg_features` 46/55, `nav_age` 54/55, all registered |
| Oracle, seeds 1, 2, 3 × 400 random cases | `peg_features` 415/415 and `nav_age` 415/415 for each seed | registered differences only |
| Full `npm test` | 363/363 suites, 19,290 checks | — |

## Merge order with #987

Whichever of this PR and #987 merges second removes these four entries from `test/fixtures/class-oracle/known-divergences.json`: the `peg_features` field-scoped gap entry, `venue_spread_at_limit`, `mixed_timestamp_spellings`, and `nav_age_within_display_rounding_of_limit`.

## Not decided here (card questions on #190)

- A `valuation_at` after as-of gives a negative age, currently treated as fresh.
- A conflicting NAV still shows `nav_total`; the card withholds only when stale or undocumented. (Decided 2026-12-23: a conflicting NAV withholds it.)

## Remaining exclusions

Synthetic inputs only. This says nothing about data quality or outcomes. The models stay draft and unvalidated.
