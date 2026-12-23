## Unreleased — Score trend: a stretch with no snapshot is a break in the line (#534)

- The wallet score trend used to draw two snapshots ten days apart as one
  ordinary step. Such an interval now plots as a break labelled "no snapshot
  (N days)", appears as its own row in the data table, and is counted in the
  chart's summary sentence.
- `docs/chart-catalogue.md` lists each chart question, the form allowed for it,
  the required labels and a decision for every chart drawn today. Charts are
  constructed only in `assets/js/charts.js`, and `test/canvas-inventory.mjs`
  fails on a chart with no catalogue entry or one constructed elsewhere.
- Charts print their unit, period, source and as-of time. A label that was not
  supplied reads "not stated".
- RWA research charts no longer label points with dates counted back from
  today; the records hold the order of the values, not their dates. Points from
  a record past its review date are dashed and marked stale.
- The combined yield and BTC correlation chart is now two charts.
- The score page trend no longer plots a snapshot with no score as 0.
