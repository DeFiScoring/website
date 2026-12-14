# Per-source trace through market ingestion (S07-N39)

For Session 05 (evidence and licences) and Session 04 (cohorts). Source: `test/source-trace.mjs` over the shared fixture `test/fixtures/ingest-market/run-25.json`. Offline, with a fixed clock.

```bash
node test/source-trace.mjs
```
```bash
node test/source-trace.mjs --json
```

The JSON output is byte-identical across runs, so it can be diffed.

There are four runs, each traced per source:

| Run | src:feed-a | src:feed-b |
|---|---|---|
| gated (recorded sources outside a test) | disabled `recorded-source-outside-test`; 0 requests, 0 rows, 0 evidence | same |
| healthy | 2 requests, 2 evidence bodies, 25 price and 25 supply rows; 39 observed, 11 stale | 6 requests, 6 bodies, 25 + 25 rows; 39 observed, 11 stale |
| replay (same responses) | same requests, 0 rows written, no new evidence; 50 unchanged | same |
| degraded (feed-b answers 503) | untouched: 25 + 25 rows | degraded `http-error`; 2 requests, 0 rows, 0 evidence; 20 `http-error`, **30 not attempted** |

Each source line has these fields: `gate` (state and reason), `requests`, `evidence_objects`, `rows_total`, `rows_written_this_run`, `outcomes` (per subject × dataset) and `not_attempted`.

**`not_attempted` is not a failure.** A source stops after its first failed batch per dataset and resumes from its cursor on the next run, so the remaining subject × dataset pairs have no outcome for that run. The trace counts them so that a missing outcome is never read as "nothing to report". A consumer that needs one answer per subject should treat these pairs as "not yet attempted this run". It should not treat them as unavailable, and it should not fill them from an earlier run without saying so.
