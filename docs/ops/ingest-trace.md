# Local ingestion trace: healthy → degraded → recovered

Session 07 (S07-N41/N42). `test/ops-trace.mjs` drives one ingestion partition through the real cron entry (`scheduled()` → `runScheduledJob("ingest")` → `runScheduledIngest`). It uses a fake clock, a stubbed upstream (the synthetic fixture endpoint) and the node:sqlite D1 shim. Health is read the way admin health reads it: `jobLag(..., { queue: ingestLagQueue })`.

```
node test/ops-trace.mjs                   # 7 assertions
node test/ops-trace.mjs --json trace.json # also writes the trace (byte-identical across runs)
```

Offline, synthetic and credential-free: it contacts nothing but the stub.

## Trace (main `78727bc`, one partition, two pages per healthy cycle)

| Tick (every 30 min) | Upstream | `job_runs` outcome | Partition | Processing lag | job-lag | Requests | D1 statements | KV ops | Staged rows |
|---|---|---|---|---|---|---|---|---|---|
| 1 | healthy | ok | fresh | 1 min | idle | 2 | 16 | 0 | 3 |
| 2 | 503 | failed (`http_503`) | unavailable, attempt 1, backoff 5 min | 31 min | **healthy** | 1 | 12 | 0 | 3 |
| 3 | 503 | failed | unavailable, attempt 2 | 61 min | **healthy** | 1 | 12 | 0 | 3 |
| 4 | 503 | failed | unavailable, attempt 3 | 91 min | failing (warning names `http_503`) | 1 | 12 | 0 | 3 |
| 5 | healthy | ok | fresh, attempts 0 | 1 min | idle | 2 | 16 | 0 | 6 |

Processing lag is the tick time minus the partition's `last_complete_as_of`. The fixture's data is one minute old when served.

## What it shows

- **No fabrication:** a failed tick writes no rows, keeps the cursor, and the lag grows from the last complete as-of.
- **Bounded cost while degraded:** one request per tick (the same page is retried) and 12 D1 statements. A healthy two-page cycle costs 2 requests and 16 statements.
- **Recovery** resets attempts and returns lag to the source's own age with the next successful cycle.
- **Finding (threshold), resolved:** with the original threshold of 3, job-lag read `healthy` for the first two failed runs. The owner set `consecutive_failures` to **2** (2026-12-14), so job-lag reads `failing` from the second consecutive failed run, about one hour after the first failure on the `*/30` ingest. After one failure it still reads `healthy` with the partition due; the partition itself says `unavailable` with its error from the first failure. The other `DEFAULT_THRESHOLDS` stay provisional until the one-week baseline (#148).

## Not measured here

- CPU time and D1 rows read/written are `null`: the local runtime cannot report them.
- Request and statement counts are operations the Worker asked for (the #203 meters), not billed figures.
- Real provider latency, queue age under load and multi-partition contention are not exercised.
