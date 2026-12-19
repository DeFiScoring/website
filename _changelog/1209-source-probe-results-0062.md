## Unreleased — Source monitor: migration 0062 and the probe-results store (#1209)

For #201. Nothing calls the store yet. Scheduling is #193's and the probe
credentials are S07's.

- `migrations/0062_source_probe_results.sql` adds one table, kept apart from
  every product table. It is additive.
- New `worker/lib/source-probe-results-d1.js` stores monitor results and reads
  them back in the exact probe-result shape. It refuses any row that carries a
  URL or a credential. Times are compared as epoch milliseconds.
- `test/source-monitor.mjs` now also runs the persistence checks
  (`node-sqlite` prerequisite).
