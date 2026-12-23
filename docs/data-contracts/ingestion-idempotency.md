# Ingestion idempotency (#197)

Contract version: **1** · Library: `worker/lib/ingest-contract.js` · Fake store: `test/lib/fake-observation-store.mjs` · Tests: `test/ingest-contract.mjs` · Fixtures: the canonical #199 datasets (#332) in `test/datasets/<id>/`, loaded with `loadDataset`/`createReplay` from `test/lib/replay.mjs`

Any ingestion job must be safe to run twice. This contract defines what "the same work" means for an observation, and requires every job to write observations through one function, `applyBatch()`. Scheduling, leases, ticks, checkpoints and backfill mechanics belong to #109/#142 (`worker/lib/jobs.js`, session 07), and this library receives their `run_id` and `attempt_id` as inputs. Revision semantics match `pit-archive/1` (#245), so an archive export of these rows reproduces the same versions.

Each rule below names the fixture in `test/ingest-contract.mjs` that proves it.

## Rules

1. **Observation key.** The key is `(source_id, subject_id, evidence_type, sub_kind, dataset, time)`. `time` is `effective_at` if present, otherwise `observed_at`. For `chain_state` it is `eip155:<chain_id>@block_number:block_hash`. The envelope is main's #194 envelope (`worker/lib/evidence.js`, validated with `validateEnvelope`; a rejected envelope is dead-lettered). `subject_id` and `dataset` are required here. `dataset` is not yet in the #194 optional list, so the validator returns `accepted-with-warning` (`unknown_field_dataset`) until it is added there.
2. **Content hash.** It is `sha256` over `observation/1:` plus the canonical JSON of the envelope without its provenance fields: `ingested_at`, `locator`, `raw_ref` and `note`. Key order does not matter. The same fact fetched through two different requests (two pages, or a retry whose raw bytes differ) is one observation. Within one ingestion (the same `ingested_at`), the canonically smaller provenance is kept, so arrival order never shows in the stored row. Across ingestions, the earliest delivery wins. For `chain_state`, `observed_at` **must** be the block's time, not the time of the read: `observed_at` is part of the content hash, so a fetch-time stamp would make every re-read of an unchanged block a new revision.
3. **Replay writes nothing.** The same content under the same key is a duplicate and no row is written. Fixture `same-batch-x3`: a batch delivered three times leaves table contents byte-equal to one clean run, compared by export.
4. **Provider retries and at-least-once delivery.** Every batch carries an `attempt_id`, and a completed attempt is recorded together with its result in the same atomic batch. A repeated attempt returns the recorded result as `duplicate` and writes nothing. Fixture `lost-ack`: an attempt succeeds, its acknowledgement is lost, and the attempt repeats. Queue delivery and retry semantics are recorded in #193.
   - **The attempt id must change when the facts change.** Each attempt records `batchDigest(items)`, which is order-independent and ignores provenance fields. A reused `attempt_id` whose batch has a different digest is **refused** (`refused`, reason `attempt_id_reused`) and writes nothing, so a same-`as_of` restatement, a reorg replacement or a poisoned re-read is never swallowed as a replay. Callers should build ids with `attemptIdFor({ source_id, partition, cursor, as_of }, items)`, which is the page identity plus the first 16 hex digits of the digest. Session 07 found this hazard with #351's scheduler (#197).
   - **`run_id` stays required.** It is the provenance of every row and of every orphaning, so `applyBatch` does not accept `null`. When no `job_runs` row is open, the scheduler (#142) should open one rather than invent an id. Until then, a bridge may pass a derived id such as `ingest-tick-<now>`, as session 07's bridge does.
5. **Atomic batches.** A batch is applied all or nothing. Fixture `interrupted`: a batch that fails after 10 appends leaves no rows and no attempt record, and retrying the same attempt applies it once.
6. **Out-of-order data.** Observations are accepted in any arrival order. `latestOf()` chooses by effective time (block number for chain state) and then by ingestion time, never by arrival order. Fixtures `reversed-batch` (one batch applied in reverse order exports byte-equal), `reversed-pages` (transfer pages delivered in reverse, with one row repeated across pages and one from an older block, byte-equal to in-order delivery) and `out-of-order`.
7. **Late data.** An observation whose time is at or before the published cohort's `as_of` (`ctx.publishedAsOf`, from #198) is stored with `late: true`. A view tied to the published cohort (`excludeLate`) never changes because of it. Fixture `late`.
8. **Reorganizations.** `reconcileReorg()` compares stored `chain_state` rows in the re-read range with the canonical hashes. Every mismatch is marked `orphaned` with the run and the canonical hash as its reason. The row is kept, not deleted. Replacements carry a new key (the new hash) and are applied exactly once, like any observation. Fixture `reorg-replaced-block` (dataset `reorganization`):
   - block N is first read with one hash, and the tip then regresses by one block;
   - after the tip returns to N, re-reading block N gives a replacement hash, which is a new key applied once;
   - `reconcileReorg` keeps the replaced row and marks it `orphaned` with `reorg:<run>:<canonical hash>`, and `latestOf` returns the canonical block;
   - a second replay changes nothing;
   - if the chain returns to the first block, its last revision is appended again as current (`canonical_again`). Row states only move forward, so the orphaned row stays;
   - a page's own `block` counts too, so a replacement with no observations still retires the old rows. A block that names no `chain_id` uses the one chain the source has at that height, and is refused if there are several.

   Per-chain finality depth comes from #115.
9. **Restatements.** Different content under an existing key becomes a new revision `n+1` with `supersedes` set to the previous hash, `reason: "restatement"` and its own ingestion time. The previous revision is kept and marked `superseded`. A published snapshot references exact `(key, revision, content_hash)` triples and is never rewritten. Fixture `restated-tvl` (dataset `restatement`): the first and restated TVL are both kept as two revisions with distinct ingestion times. The published snapshot is byte-identical before and after, and re-reading the restated value is a duplicate. A correction back to an earlier value is still a new revision.
10. **Ambiguity.** Two different contents for one key at the same `ingested_at` are refused and dead-lettered as `ambiguous_restatement`, matching `pit-archive/1`.
11. **Poison input.** A malformed record, an envelope the #194 validator rejects, or an envelope missing its identity goes to a dead-letter row with the reason and the evidence reference, and is counted. A batch with dead letters reports `partial`, or `failed` if nothing else was stored, and never `success`. Fixture `poison-1-in-10`: nine observations are stored, one is dead-lettered as `malformed_record`, and the batch is `partial`. This fixture is built in memory by corrupting one of ten `clean-cohort-25` responses, because #332 has no 1-in-10 scenario. Fixture `malformed-body` (dataset `malformed-body`): every truncated body is dead-lettered and never stored as zero, and the batch is `failed`.
12. **One writer.** No file under `worker/` may `INSERT`, `UPDATE`, `REPLACE` or `DELETE` the `observations` table except `worker/lib/ingest-contract.js`, which the facts check in the suite enforces. The table name follows #175. If it changes, the pattern changes with it.

## States

- **Observation:** `current`, `superseded` (revision n), `orphaned` (reorg). `late: true` marks a row that was stored but not published. Dead-lettered records live in their own rows.
- **Batch:** `success`, `partial`, `failed`, `duplicate` (a repeated attempt with the same facts) or `refused` (a reused attempt id with different facts).

## Store interface

`store.batch(async (tx) => …)` is atomic. Inside it:

- `tx.getAttempt(id)` and `tx.putAttempt(id, result)`;
- `tx.revisions(key)`, ordered by revision;
- `tx.append(row)`, which must fail on a duplicate `(key, revision)`;
- `tx.setState(key, revision, state, reason?)`;
- `tx.setProvenance(key, revision, { locator, raw_ref })`, which changes provenance only and never the fact;
- `tx.deadLetter(record)`;
- `tx.scan(predicate)`.

Outside a batch, `store.scanAll(predicate)` reads.

A row is `{ key, series, revision, content_hash, supersedes, state, state_reason?, late, ingested_at, run_id, reason, envelope }`.

The D1 implementation needs the observation table from #175 plus revision, state and late columns, and a dead-letter table and an attempt table. Those wait for a migration slot from #200. The fake store models D1's all-or-nothing batch. Atomic upserts must also be tested in the local Workers runtime (#82).

## Fixtures (#199 datasets, #332 format)

| Fixture | Dataset | Source of truth for the expected values |
|---|---|---|
| `same-batch-x3`, `lost-ack`, `interrupted`, `reversed-batch` | `clean-cohort-25` | `manifest.expect.block` |
| `reversed-pages` | `out-of-order-pages` | `manifest.expect` (`rows`, `unique_rows`, `duplicate`, `out_of_order`) |
| `reorg-replaced-block` | `reorganization` | `manifest.expect` (`reorg_at`, `replaced`, `by`, `tip_regressed_to`) |
| `restated-tvl` | `restatement` | `manifest.expect` (`first`, `restated`, `keep_both`) |
| `poison-1-in-10` | `clean-cohort-25`, one value corrupted in memory (fixture-only) | the test |
| `malformed-body` | `malformed-body` | `manifest.expect.reason` |
| `late`, `out-of-order` | built inline | the test |

Every replayed request must match its dataset. The suite fails if any request is unmatched or any response is exhausted.

## Not in this version

- The migration (#175 table, #200 slot).
- Adapters. Forward ingestion and backfill both have the `contract` sink ([`ingest.md`](ingest.md#the-contract-sink)), but no real adapter supplies envelopes yet.
- Late marking through the sink. It passes no published as-of, so no row is flagged `late` until the authoritative cohort record is decided (#198).
- Exporting to `pit-archive/1` JSONL, offered to #245.
