# Market quality flags and return series (`market-quality/1`)

Owner: #512 (Session 06). Module: `worker/lib/return-series.js`. Test: `test/return-series.mjs` (offline, synthetic).

A price or volume observation that is stale, thin, isolated or across a lifecycle boundary must not enter a return series unmarked. This contract defines the flags, the series the builder returns, and how features consume it. A bad print lowers **coverage and confidence** (#174); it never moves severity.

## Flags

Each limit below is configuration (`RETURN_SERIES_CONFIG.limits`). The shipped values are `null`: **to be set after baseline measurement**. A flag whose limit is `null`, or whose input is not held, is `not_evaluated` with a reason. It is never reported as passed.

| Flag | Definition | Required inputs | Failure mode it catches | Owner |
|---|---|---|---|---|
| `repeated_stale` | The primary source's value is identical to the previous interval's more than `repeated_stale_max_repeats` times in a row. `1.0` and `1.00` are the same value. The prints past the allowance are excluded. A print with a gap on both sides has no neighbour to compare with, so it is `unchecked`. | price per interval | a feed that stopped updating and repeats its last value | #512; limits from the #146 baseline |
| `thin_liquidity` | The interval's traded volume is below `thin_liquidity_min_volume`. The print is excluded. | volume per interval | a print set by one small trade | #512; volume source from #195 |
| `venue_outage_gap` | No primary-source observation in an interval. The point is a gap with value `null`. Consecutive gaps form one run. | price per interval | an outage bridged by a carried value | #512 |
| `inflated_volume` | Volume divided by depth at the print exceeds `inflated_volume_max_turnover`. This flags the **volume** (`volume_flags`); the price stays used. | volume and depth per interval | wash or reported volume inflating liquidity features | #512; depth source from #195 |
| `cross_source_outlier` | At least `cross_source_min_agreeing` other sources agree within `cross_source_max_deviation` of their median, and the primary print is outside it. The print is excluded. | the same interval from other sources | one venue's bad print | #512; source ranking stays with #161 |
| `lifecycle_break` | A registry edge (`redenominated_to`, `migrated_to`) changes the subject. Earlier points are adjusted by the edge ratio. A print from a subject that does not own the interval (the overlap of a migration) is excluded. | registry edges (#152) | an artificial return at a redenomination, or two contracts averaged in an overlap | #512; edges from #152 |

The ordering of sources and the disagreement rule for published values stay with #161. Freshness budgets stay with #146. Live-feed monitoring stays with #201.

## The series

`buildReturnSeries(spec, observations)` is pure.

- **Grid.** One point per interval from `window_start` to `window_end`. An observation belongs to `[t, t + interval)`. Per interval, the primary source's latest observation from the owning subject is the candidate. If two of them share the latest time and differ in value, the point is `excluded` with `conflicting_value`; the order they were listed in never decides. Another source with such a conflict is left out of the cross-source check.
- **Point states:**
  - `used`: a usable print;
  - `adjusted`: a usable print with `applied_ratio` and `edge_ids`;
  - `excluded`: a print removed by a flag, with `flags[]` and value `null`. A value that is not a positive decimal, or that leaves the number range once a ratio is applied, has the flag `unusable_value`;
  - `gap`: no print, value `null`, flag `venue_outage_gap`.
- **Stored values.** Each point keeps `stored_value_text` unchanged. A ratio is applied to a copy on read: a stored row is never rescaled.
- **Lifecycle.** The series is expressed in the last successor (`expressed_in`). The ratio is the edge's: units of `to` per unit of `from`, multiplied along the chain. A price per old unit is divided by it.
  - A `migrated_to` edge with no ratio keeps units (1:1).
  - A `redenominated_to` edge must state its ratio. If the ratio is missing, non-numeric or not positive, every point before the edge is `excluded` with `lifecycle_break`. It is never taken as 1:1, which would book the redenomination as a market loss. (Added 2026-12-16, residual verification.)
  - The same applies to an edge with no readable `effective_at`, an edge dated before the one that leads to it, and two edges from one subject that disagree. The same edge listed twice applies once. The order in which edges are listed never decides. When two edges from one subject name different successors, no print of either successor is used.
  - An edge has the shape `{ id, kind, from, to, ratio, effective_at, state? }`. The builder answers `state: "refused"` with a reason, and no feature, when an edge cannot be read (`lifecycle_edge_unreadable`: another shape such as a raw registry row, or an unknown kind or state), leads to itself (`lifecycle_edge_to_itself`), closes a loop (`lifecycle_edges_cycle`), or is a split or merger of the series' subject up to the end of the window (`lifecycle_edge_unsupported`). It is never skipped and then reported as evaluated.
  - A `disputed` edge is not applied: the points it would have scaled are `excluded`. A `closed` edge, and one of a kind that does not change the price scale, has no effect.
- **Unreadable times.** A primary print whose `observed_at` cannot be read belongs to no interval. It is listed in `unplaced_observations`, counted as `unreadable_time` in the lineage, and makes the feature `partial`.
- **Frozen.** The returned series cannot be changed, so a feature reads what was built.
- **Returns.** Log returns are computed only between **adjacent** intervals that are both usable. A gap or an excluded point is never bridged, and no value is carried forward. Volatility needs a positive `periods_per_year`; without one it is `insufficient` (`periods_per_year_invalid`).
- **Volume and depth** below zero are not measurements: the turnover check leaves that print `unchecked`.
- **Limits.** A figure exactly at a limit is within it. Figures are compared to 10 decimals, so binary rounding cannot push one over (1.1 against 1.0 is 0.1 away). Another source's price of zero or less is not a price and takes no part in the cross-source check.
- **Series states:** `sufficient` when usable points reach `min_points`. Otherwise `insufficient`, with `insufficient_reason` (`min_points_unset` while the limit is `null`, or `usable_<n>_of_<min>`).
- **Flag states**, per series:
  - `evaluated`, with `points_checked`;
  - `partial`, with `points_checked` and `points_unchecked`. The limit is set and the series holds the input, but some prints lack it: for example, a print with no volume in a series that has volume. Each such point lists the flag in `unchecked[]`. It is never counted as having passed. The cross-source check is `partial` too when some prints had too few other sources, or other sources that disagree with each other.
  - `not_evaluated`, with `limit_unset`, `input_unavailable:<input>` or `no_point_checkable`.
- **Volume findings.** `inflated_volume` flags the volume, not the price. Points keep their price state, and the series and lineage count volume findings separately (`volume_flag_counts`, `lineage.volume_flags`), apart from price exclusions.
  - Edges not supplied (`lifecycle_edges` undefined) means the registry was not read, so the lifecycle flag is `not_evaluated`. An empty list means it was read and holds no edge.

## Features

`seriesVolatility`, `seriesDrawdown` and `seriesLineage` take only a series returned by the builder. A bare price array or a hand-made object is refused. Each feature returns its value and a lineage record for #175:

`{ series_version, config_version, expected, used, adjusted, excluded: { count, reasons }, gaps: { intervals, runs }, coverage, flags, applied_edges, input_observation_ids, excluded_observation_ids }`

An insufficient series gives no feature value. It gives the reason and the lineage. Drawdown is taken over usable points only and reports `spans_gap` when a gap lies between its peak and trough.

The common-dimension features `realized_volatility` and `max_drawdown` (`worker/lib/common-dimensions.js`, #177) are wired to the builder. `realizedVolatility(series, { periods_per_year })` and `maxDrawdown(series)` called with a builder series delegate to `seriesVolatility` and `seriesDrawdown`. An outage gap is then reported in the lineage and never bridged, and a redenomination is applied as a ratio, so it makes no return. Any other object answers `insufficient` with `series_not_from_builder`. A bare price array keeps the reference behaviour in `docs/models/oracles.md`: it has no gaps by construction, and on a gap-free series both paths agree to 1e-12. `test/common-dimensions.mjs` checks all three cases (DeFiScoring/website#512).

## Feature record

`seriesFeature(feature_key, series, { metric_key, computed_at, periods_per_year })` returns the #175 record for `realized_volatility` or `max_drawdown`. `recordFeature` (`worker/lib/lineage.js`) stores it, and `lineageChain` returns it with the evaluation. No new table or column is needed.

| Field | Holds |
| :--- | :--- |
| `status` | `observed`; `partial` when any point was excluded or missing; `insufficient`, with no value, when the series gives none |
| `sampling` | Expected and used points, the gap runs, and under `series` the lineage above: excluded counts and reasons, volume findings, flag states, applied edges, excluded observation ids. A drawdown adds its peak, trough and `spans_gap`. |
| `missingness` | One entry per exclusion reason and for gaps, with its count, and one per check that was not made or only partly made (`not_evaluated`, `partial`). An unchecked flag is therefore never read as passed. |
| `definition_version` | The builder version and the configuration version |

Only the used observations are linked as inputs. When a registry edge joins two subjects, the feature belongs to the successor and each link keeps its own subject. `recordFeature` accepts another subject's observation only when the caller names it in `predecessors`.

No scheduled job calls this yet: with the shipped limits every series is `insufficient` (`min_points_unset`).

## Configuration and change control

- `configProblems(config)` refuses a configuration with:
  - no `version`;
  - an unknown limit;
  - `cross_source_min_agreeing: 0`, which would let sources that disagree judge the primary;
  - a negative or non-numeric limit;
  - any non-null limit without a `change_ref` (the reviewed PR or issue that set it).
- The builder answers `state: "refused"` for such a configuration instead of applying it.
- No limit is hard-coded. The test reads the shipped block and fails on any number in it.

## Input inventory

| Input | Held today | Flags it enables |
|---|---|---|
| Price per interval, primary source (`cap_observations`, #160) | yes; every licence row in `source-licences.md` is still `under_review`, so none is cleared for publication (#195) | `repeated_stale`, `venue_outage_gap` |
| Price from other licensed sources | only where a second source is registered with a recorded licence class (#195, #204) | `cross_source_outlier` |
| Registry lifecycle edges (#152) | yes (`registry_relationships`) | `lifecycle_break` |
| Traded volume per interval | no source chosen | `thin_liquidity`, `inflated_volume` |
| Depth at the print | no source chosen | `inflated_volume` |

The last two rows need a source and a licence decision under #195. No candidate is named there for either yet. Until one is chosen, those flags stay `not_evaluated`.

## Storage

None in this version. Flags are computed on read from stored observations, so no column or table is added and no migration slot is needed. A stored flag column, if it is ever wanted, is a later additive change that needs a slot allocated through #200.

## Rollback

Features fall back to unflagged series with coverage marked `not_evaluated`. Nothing stored changes.
