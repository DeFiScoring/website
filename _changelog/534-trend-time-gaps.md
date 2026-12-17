## Unreleased — Score trend: a stretch with no snapshot is a break in the line (#534)

- The wallet score trend used to draw two snapshots ten days apart as one
  ordinary step. Such an interval now plots as a break labelled "no snapshot
  (N days)", appears as its own row in the data table, and is counted in the
  chart's summary sentence.
