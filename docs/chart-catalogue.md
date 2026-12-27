# Chart catalogue

Issue #534 · parent #108 · text and table equivalents: [chart-tables.md](chart-tables.md) (#137) · colours: design tokens (#533)

Every chart answers one question, uses the form listed for that question, and states what it shows. All Chart.js charts are drawn through `assets/js/charts.js` (constructor, colours, table first); ready-made forms are in `assets/js/charts-forms.js`, loaded only by pages that use them. `test/canvas-inventory.mjs` (in `npm test`) reads the two tables below. It fails when a chart names no entry, or is constructed anywhere else.

## Required labels

Each chart shows a title, and under it the **unit**, **period**, **source** and **as-of** time. A label that was not supplied reads "not stated"; it is never guessed. Series whose points have no recorded date are labelled by position ("2 mo earlier", "latest"), not by dates counted back from today.

## Entries

| Entry | Question | Permitted form | Table equivalent |
|---|---|---|---|
| `trend` | How did one quantity change over time? | Line; bars for counts or shares per period. One unit per chart. | One row per point, oldest first; gaps and stale points are rows |
| `ranking` | Which items are largest or smallest? | Bars from zero, one colour | One row per item, in plotted order |
| `composition` | What is the whole made of? | Ring or stacked bar, at most 6 parts, each part labelled | Part, value, share of the stated total |
| `distribution` | How are values spread? | Histogram or box plot with the sample size | Bin or quantile, count |
| `relationship` | Do two quantities move together? | Scatter plot, both axes labelled, sample size stated | One row per pair |
| `risk-matrix` | Where do items sit on two risk dimensions? | Grid with both dimensions named and a text label in each cell | Item, dimension 1, dimension 2 |
| `flow` | What moved from where to where? | Sankey or ordered table; inflow and outflow reconcile | From, to, amount |
| `dependency` | What does this rely on? | Node and edge view with the recorded edge kind | From, to, kind, evidence date |
| `contribution` | What adds up to this result? | Waterfall, only where the model is additive | Component, contribution, running total |
| `limit` | How does actual compare with a target or limit? | Paired bars, limit always labelled | Item, limit, actual, difference |
| `events` | What happened, in what order? | Dated markers on one time axis | Date, event, source |
| `threshold` | How far is this from a stated threshold? | Bar or line with the threshold drawn and labelled | Value, threshold, distance |

## Restricted forms

| Form | Allowed only when |
|---|---|
| Three-dimensional chart | Never |
| Gauge | The number and its drivers are shown beside it as text |
| Part-to-whole chart | At most 6 parts of one stated total. More parts: `ranking` bars, or group the rest as "Other" with its members in the table |
| Radar chart | Never for scores; use `ranking` bars |
| Dual axes | Never. Two units are two charts on the same time axis |
| Animation | It carries no meaning, and stops under reduced motion |
| Green-to-red scale | The colour is a severity band from the quantity contract, and the band is also written as text. Never as a generic "good to bad" for any metric |

## Gaps and stale intervals

- A missing value is `null`: a gap in the chart, a "No value" status in the table, and a count in the summary. It is never zero.
- A stretch with no snapshot on an evenly spaced axis is a labelled break (see chart-tables.md).
- Stale points (`staleFrom`) are dashed, use a different marker, are never joined to observed points, and are marked "Stale" in the table.

## Charts drawn today

| Chart | Drawn by | Entry | Decision |
|---|---|---|---|
| `score-trend` (overview) | `assets/js/dashboard-home.js` | `trend` | Keep |
| `score-trend` (score page, SVG) | `assets/js/dashboard-score.js` | `trend` | Keep as SVG; now has a table, and a missing score is a gap |
| `risk-target-chart` | `assets/js/dashboard-risk.js` | `composition` | Keep |
| `risk-bars-chart` | `assets/js/dashboard-risk.js` | `limit` | Keep |
| `portfolio-diversification-chart` | `assets/js/portfolio-rwa-exposure.js` | `composition` | Convert when a portfolio has more than 6 priced holdings (follow-up) |
| `portfolio-correlation-chart` | `assets/js/portfolio-rwa-exposure.js` | `ranking` | Converted: one colour in place of a green-to-red scale |
| `custody-metrics-chart` | `assets/js/custody-por.js` | `ranking` | Converted |
| `custody-history-chart` | `assets/js/custody-por.js` | `trend` | Converted: position labels in place of invented weekly dates |
| `issuer-trend-chart` | `assets/js/issuer-due-diligence.js` | `trend` | Converted |
| `legal-heatmap` | `assets/js/legal-compliance.js` | `ranking` | Converted; retitled, it is a bar chart |
| `legal-trend` | `assets/js/legal-compliance.js` | `trend` | Converted |
| `liquidity-onchain-chart` | `assets/js/liquidity-redemption.js` | `trend` | Converted |
| `liquidity-redemption-chart` | `assets/js/liquidity-redemption.js` | `trend` | Converted |
| `oracle-failures-chart` | `assets/js/oracle-integrity.js` | `trend` | Converted |
| `oracle-freshness-chart` | `assets/js/oracle-integrity.js` | `trend` | Converted |
| `rwa-market-chart` | `assets/js/rwa-asset-score.js` | `ranking` | Converted |
| `yield-stress-chart` | `assets/js/yield-risk-adjusted.js` | `ranking` | Converted; keeps its "illustrative curated values" caption |
| `yield-history-chart` | `assets/js/yield-risk-adjusted.js` | `trend` | Split from a dual-axis chart |
| `yield-correlation-chart` | `assets/js/yield-risk-adjusted.js` | `trend` | Split from a dual-axis chart |
| `defi-health-chart` | `assets/js/health-score.js` | `trend` | Not rendered by any page; add a table before use |

The risk-profiler tiles (`DefiCharts.heatmap`) match no entry. They are a DOM grid, one tile per holding: name, chain, value and risk. The holdings feed sends no risk number today, so the tiles are neutral and say "not rated", and the card is called "Holdings by value". A holding that does have a number prints it as "risk n/100" on a green-to-red tile, and only then is the card called "Portfolio risk heatmap". That colour scale is not tied to the severity bands. Decision: keep, and move it to `ranking` if ratings per holding arrive.

## Specialist views

Specifications only. None is built, and no page may show one on fixture data without the demo label.

| View | Entry | Data owner | Status |
|---|---|---|---|
| Contribution waterfall (additive models only) | `contribution` | #187 | not built |
| Scenario results | `distribution` | #231 | not built. Uses #231's fixed wording and shows no probability |
| Exit-size ladder | `threshold` | #522 | not built |
| Peg monitor on aligned time axes | `trend` | #189 | not built |
| Operator concentration | `composition` | #230 | not built |
| Change attribution | `contribution` | #232 | not built |
| Coverage matrix | `risk-matrix` | #177 | not built |
