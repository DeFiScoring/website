# Chart text and table equivalents

Issue #137 · parent #108 · helper `assets/js/chart-table.js` (`window.DefiChartTable`) · styles in `assets/css/states.css`

A chart canvas is never the only presentation of its data. Every chart goes through `DefiChartTable.attach(canvas, spec)` (`DefiCharts.draw` and `DefiCharts.series` call it first), which builds three things from the **same data object** the chart plots:

1. **A summary.** One sentence: range, latest value, extremes, and gaps. It is the canvas's `aria-describedby`, and the canvas gets `role="img"` plus an `aria-label`.
2. **A "View data" disclosure.** A native `<button>` with `aria-expanded` and `aria-controls`, and a visible focus ring.
3. **A native table.** The `<caption>` holds the title, units and as-of time in UTC. Column headers carry `scope="col"`, and the first column is the row header. Numbers use tabular figures.

Rules:
- **Missing values.** A missing value is a status badge (`DefiStatus.badge("unavailable", { text: "No value" })`), never `0`. The chart plots a gap (`null`), not a zero.
- **Missing time intervals (#534).** On a chart whose x axis lists snapshots rather than a time scale, a stretch with no snapshot would look like one ordinary step. Where two snapshots are more than twice the usual spacing apart (and over two days), insert a gap entry: a `null` point labelled "no snapshot (N days)", a table row of its own, and a count in the summary sentence. The wallet score trend does this (`withGaps` in `assets/js/dashboard-home.js`).
- **No chart library.** The table does not need Chart.js. When the library is missing, hide the canvas and attach with `expanded: true`: the table becomes the presentation.
- **Loading.** `DefiChartTable.loading(canvas, spec)` marks the region `aria-busy` and keeps no stale rows.

## Rank table contract (public index, #217)

- **Markup.** Ranks are a native `<table>`. The caption states the snapshot date and the universe denominator (for example "ranked 18 of 25 assets in cohort").
- **Row headers.** The asset name is the row header (`<th scope="row">`).
- **Sortable columns.** Sortable headers carry `data-sort="number|text"`. `DefiChartTable.sortable(table)` turns them into buttons, so they work with Tab, Enter and Space.
- **Sort state.** The active column has `aria-sort="ascending|descending"`; the other columns have none. Each sort is announced through the view's live region.
- **Values.** Each cell's sort value is in `data-value`. A cell without one (unranked, withheld, unavailable) sorts last in both directions, so a missing value never reads as the smallest number.

## Inventory

`test/canvas-inventory.mjs` (in `npm test`) fails when a `<canvas>` appears in a template or script without a row in [chart-catalogue.md](chart-catalogue.md), or without being listed as non-data. It also fails when a chart is constructed outside `assets/js/charts.js`, or when a page draws charts without loading the helpers.
