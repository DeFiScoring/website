# Market ingestion: price and supply observations (#162)

Status: **library and fixtures only; not scheduled.** The job is off unless
`MARKET_INGEST_ENABLED` is `"1"`. Adding the job to `scheduled()` in
`worker/index.js` and giving it a cron trigger in `wrangler.jsonc` are shared
edits, coordinated through #200. No live source can run until its licence
and redistribution class are recorded (#161, #114, #195).

| | |
|---|---|
| Job name | `market-ingest` (rows in `job_runs`, checkpoints in `job_checkpoints`, #142) |
| Handler | `worker/handlers/ingest-market.js` (`runMarketIngest`, `scheduledMarketIngest`, `lastCompleteSet`) |
| Adapter contract | `worker/lib/sources/contract.js` |
| Reference adapter | `worker/lib/sources/json-feed.js` (`json-feed-v1`; names no vendor) |
| Writes | `price_observations` and `supply_observations` (#160), through `worker/lib/observations.js` only |
| Tests | `test/ingest-market.mjs`, on recorded responses in `test/fixtures/ingest-market/` |

## Flow

For each enabled source and each of its datasets (`price` or
`supply:<definition>`), one **partition** is walked in subject-id order. It
starts after the partition's checkpoint and proceeds in batches of the
adapter's `batch_size`:

1. **Request.** The adapter describes the request. `callSource` sends it
   through the injected transport, with one timeout. It returns either the
   body with its SHA-256, or a typed failure. Adapters never call `fetch()`
   themselves, so the #194 call-site inventory is unchanged.
2. **Evidence.** The raw body goes through the evidence store of #196 before
   any row is written: `opts.evidence` is what `evidenceStoreFromEnv(env)`
   returns. The store checks the body for credentials and records a manifest
   row. Each row then carries `evidence_locator = evidence://<object key>` and
   `evidence_hash`. Without a store the run fails as `evidence_unavailable`:
   nothing is requested and no row is written. A body the store refuses, for
   example `evidence_credential_in_body`, backs off like a failed source.
   Recorded fixtures may pass a plain `{ put }`, which has no manifest.
3. **Parse.** The adapter turns the body into one record or outcome per
   subject. Numbers are read as their exact source text (`parseExactJson`),
   never through a float.
4. **Append.** Each record is written as one row through
   `appendPrice`/`appendSupply`, or not written at all (below).
5. **Checkpoint.** The partition's cursor advances past the subjects that
   completed. When the list is exhausted, the partition records a completed
   cycle (`cycle`, `last_complete_at`) and starts over next run.

Subjects come from the caller (`subjects`, or `listSubjects(env)`). Each
subject carries the provider ids it maps to per source (#154). A subject
without a mapping for a source is `unavailable` for that source and is not
requested.

## States

**Run** (`job_runs.outcome`):
- `ok`: every partition completed.
- `partial`: some progress, but a batch failed or a budget ran out.
- `failed`: no progress.
- `skipped`: switched off, no enabled source, or no subjects.

**Per subject and source** (`outcomes` in the run result):

| Outcome | Row written? | Meaning |
|---|---|---|
| `observed` | yes | new observation, or a restatement (below) |
| `observed-zero` | yes, `status = observed_zero` | a supply the source reports as 0 |
| `stale` | yes, `status = stale` | the source's own time is older than the dataset's freshness budget. `reason` is `source-time-stale` or `source-time-beyond-withhold`. |
| `unchanged` | no | same natural key and value as an existing row |
| `unavailable` | no | the subject is missing from the response, or has no provider mapping |
| `malformed` | no | the record could not be read exactly. This includes a price of 0, a negative value, an exponent, or a supply of another definition. |
| `overtaken` | no | another run stored a different value while this response was under way; the page is read again |
| `timeout`, `http-error`, `rate-limited`, `empty-success` | no | the whole batch failed |

**Source** (`sources` in the run result):
- `healthy`;
- `degraded`: a batch failed this run;
- `disabled`: operator switch, unlicensed, redistribution unrecorded, no register row in force for this source, no right to store the response (#195), or a recorded source outside tests.

## Rules

- **No row for a failed fetch.** Nothing writes `0` or an `unavailable` row
  for a failure. An `unavailable` row would make "latest as of T" hide the
  last good value. The failure lives in the run result and the run's
  `job_runs` row.
- **Idempotent.** The natural key is source, subject, definition, source
  observation time and value (with its unit: quote currency or decimals).
  - An existing row with that key is `unchanged`.
  - The same key with a different value is appended with `supersedes`
    pointing at the row it restates. No row is ever updated.
  - Runs may overlap. The check and the append are one statement: a row is
    written only while the newest row with its key is the one the run read.
    A run that loses reads again.
  - A response may restate only a row that was stored before the response was
    asked for. Otherwise nobody can tell which of the two the source said last:
    the outcome is `overtaken`, nothing is written, and the page is read again.
    After a database restore row numbers start again, so the run also checks
    that the newest row it noted is still the same row. If not, it is overtaken.
  - A scheduled tick stamps its rows with its start. A tick that started earlier
    can still ask later; the row it writes is then stamped no earlier than the
    row it restates, so it is read as the newer one.
  - The read before each request counts in the cost record, also when the
    request fails.
  - A record without a source time is stored at its receipt time with
    `reason = source-time-missing`. It is deduplicated by the response's
    content hash, so replaying that response writes nothing.
- **Out of order is fine.** An older observation that arrives after a newer
  one is appended. `latestPrice`/`latestSupply` (#160) order by observation
  time, so "latest as of T" stays correct.
- **A failed run changes nothing that was complete.** The previous rows stay
  readable. `lastCompleteSet(env, source, dataset, now)` reports when the
  partition last completed a full cycle and that cycle's freshness (#146).
  A failed or partial run does not move it.
- **Budgets** (`DEFAULT_BUDGETS`, provisional until #114 measures a baseline):
  - `maxSubrequests` 40;
  - `maxRowsWritten` 1000;
  - `maxWallMs` 25 000.

  When a budget runs out, the run ends `partial` with `job_runs.error_class =
  budget:<which>`. The checkpoint has then advanced only past completed
  subjects, and the next run resumes there.
- **Metrics for #114.** Each run records:
  - in `job_runs`: `subrequests_used`;
  - in `job_runs.detail` (JSON): `rows_read`, `rows_written`, `wall_ms`
    and `raw_stored`.

  The shared scheduler (`runScheduledIngest`) writes the same record. A sink
  that does not count its reads leaves `rows_read` as `null`. The record covers
  forward and backfill work together, and the rows a page stored before it failed.
- **Separate failure domain.** `scheduledMarketIngest()` never throws. A
  programming error inside the run is recorded as a `failed` run and logged,
  and the caller continues with re-scoring and alert scanning.
- **Licence gate.** A live source runs only with a recorded `licence_id`
  (not `unregistered`) and a recorded `redistribution` class. The vocabulary
  of those belongs to the licensing work (#195), so the gate checks presence
  only. Recorded sources run only when the caller passes
  `allowRecorded: true` (tests).
- **Envelope.** Every row's evidence is validated as a `market_feed`
  envelope (#194) before it is written. A rejected envelope makes the record
  `malformed`.

## Reference adapter: `json-feed-v1`

An adapter exposes two functions:
- `request(dataset, providerIds, at)` returns `{ method, url }`;
- `parse(dataset, text, providerIds)` returns a `Map` from provider id to a
  record or outcome, or throws `SourceFailure('malformed' | 'empty-success')`.

```
GET <base_url>/price?ids=<sorted,comma-separated>
{ "data": [ { "id": "a-01", "price": 1.23, "currency": "usd", "ts": 1764590400 } ] }

GET <base_url>/supply?ids=...&definition=circulating
{ "data": [ { "id": "a-01", "amount": "1000000000000000000000007", "decimals": 18,
              "definition": "circulating", "ts": 1764586800 } ] }
```

`ts` is in unix seconds and is optional. Values may be JSON numbers or
strings; both are read exactly. Supply is in base units.

## Fixtures

`test/fixtures/ingest-market/run-25.json` holds synthetic recorded responses:
25 subjects and two sources, with batch sizes 25 and 10. Prices are written
with more digits than a double holds. Regenerate it with
`node test/fixtures/ingest-market/generate.mjs` only if the reference shape
changes.

## Which subjects are asked for

`registrySubjects()` (`worker/lib/ingest-subjects.js`) reads the inclusion
decision in force (#153) and each provider's own id for the subject (#154):

- `included` and `unranked` subjects are asked for. An unranked subject may
  only lack data. `excluded`, `pending` and undecided subjects are not.
- A disputed mapping, or two current ids for one subject, is left out and
  returned under `skipped` with the reason. No id is ever guessed.
- A failed read throws, so it cannot look like an empty, finished cycle.

## Not here yet

- **Registration.** The scheduler and its cron exist and are off
  (`INGEST_ENABLED`), and no market source is registered. When ingestion
  throws, alert scanning and re-scoring still run
  (`test/cron-completion.mjs`).
- **FX ingestion and queue consumption.** These come once #114 introduces
  Queues.
- **A read-only live-source monitor.** It will not be a merge check (#83).
