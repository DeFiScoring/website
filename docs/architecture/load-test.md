# Capacity and cost methodology (#203)

Status: **offline replay baseline only.** No live load test has been run, and none can be until an isolated environment (#80) exists. Nothing here touches production, configures a vendor or spends money.

## What runs today

`node scripts/loadtest/driver.mjs [--out file]` replays the synthetic datasets of #199 through the real ingestion contract (#197) and cohort promotion (#198). It uses fake KV/D1 counters, a fail-closed replay fetch and no bindings. A run takes well under a second and is deterministic: two runs are byte-identical apart from the recorded `commit`.

| Workload | What it shows |
|---|---|
| `ingestion` (25 / 100 / 400 subjects) | subrequests per subject, rows written, cohort row bytes, promotion |
| `public_reads` (1000) | KV reads vs D1 reads per 1000 public reads after a crawl |
| `cache_cold` | D1 reads needed to rebuild the served view; rebuilt view is identical |
| `backfill` (7 days, then a rerun) | rows written; the rerun writes nothing (idempotent) |
| `failure` (`timeout`) and `outage_partial` (`partial`) | the two outage datasets from the #193 load plan: no fabricated values; strict crawl abandoned below min coverage; last complete cohort still served, marked stale |

The committed result is `docs/architecture/load-results/replay-baseline.json`. `test/loadtest.mjs` fails if a fresh run differs from it. Regenerate it with the command above, `--out` pointing at that file, and review the diff.

## Limits

Each limit row names its `data_plane_id`, its id in `docs/architecture/data-plane.json` (#193, PR #341). That record holds the confirmed value, plan, docs link and date; this baseline never restates a limit value. Once #341 is merged, `test/loadtest.mjs` checks every id exists there. Each row has one of these statuses:

- `modelled_offline`: derived from counted operations in the replay, e.g. subrequests per crawl. This is not a measurement on Cloudflare.
- `not_exercised`: the replay cannot say anything, e.g. CPU ms, D1 database size or KV write rate. `value` is null.
- `measured` / `limit_reached`: reserved for a live run in an isolated environment. Never produced offline.

Counts are operations, not timings. The driver records no latency, because a laptop timing says nothing about the edge.

## Cost

`docs/architecture/load-prices.json` lists each billed unit with its official pricing URL. Every `usd_per_million` and `read_on` is deliberately **null**. The cost model reports `unpriced` with the missing units until a person reads each price from the official page and records the date. Undated or partial prices are never used, and no figure is filled in from memory.

## Production guard

`guardTarget` reads `wrangler.jsonc` and refuses:

- the production hosts and their subdomains;
- `<worker>.*.workers.dev`;
- any production KV/D1/R2 id;
- any live host other than localhost, until #80 provisions an isolated environment.

A refused run returns `state: "invalid"` and does no work.

## Not in scope (owned elsewhere)

- Scheduled ingestion, job state and freshness wiring: session 07 (#263/#268/#273/#278/#283).
- Bindings, migrations and routes: wait for #200 slots.
- Licence/vendor decisions #195/#202: pending owner approval.

## Relation to the #193 load-test plan

#341's plan lists cold-start cohorts, outage datasets and backfill, all against an isolated environment. This baseline is the offline half of that plan: the same workloads over the same #199 datasets, counting operations instead of measuring time. Its pass criteria need confirmed limits and a live run. Those are compared only once #193's cells are confirmed and #80 exists. D1 growth is reported per crawl; daily growth needs the crawl frequency from the #146 budgets.

## Next steps once unblocked

1. When #80 exists: add a `live` mode against the isolated worker only, run with low concurrency, and record `measured` limits next to the offline model.
2. Fill `load-prices.json` from the official pages, with dates, to turn the counts into $/1000 assets and $/1000 reads.
3. When #196's store lands in this stack, count `evidence_writes`. They are currently `not_exercised`.
