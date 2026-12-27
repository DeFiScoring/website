## Unreleased — Workload isolation for shared provider budgets (#144)

- `worker/lib/workload-isolation.js`: lane admission for customer, ingest, backfill and replay work on one provider window.
  - A customer reserve that background work cannot take.
  - A backfill share capped beneath forward ingestion (#145).
  - Background shedding under customer pressure.
  - Replay at zero provider cost, from dataset transport into a `replay:*` sink only, never started from a request (#197).
  - Two-phase reserve/commit/release with idempotent op ids, per-window booking for out-of-order charges, and lapsing holds for interrupted jobs.
- `docs/data-contracts/workload-isolation.md`: the contract, the observability fields and the proposed alerts.
- `test/workload-isolation.mjs` with `test/fixtures/workload-isolation/scenarios.json`: 12 failure fixtures, 200 seeded interleavings, and a `clean-cohort-25` replay that leaves provider windows and the published store byte-identical.
- Unrouted and off by default. The shared ledger follow-up below needs no new binding.

Follow-up: shared ledger on D1 compare-and-set.

- `worker/lib/workload-isolation.js`: the ledger is now one atomic read-modify-write per decision (`update(key, fn)`).
  - Op ids are de-duplicated inside the window record that books the spend.
  - `commit`/`release` take the decision that `reserve` returned.
- `d1LedgerStore()` shares the ledger across isolates through compare-and-set on the existing `job_checkpoints` table (0016), with bounded retries. No new table, binding or migration slot. It follows the data-plane record (#193), which rejects Durable Objects as a second state store.
- `ledger_unavailable` (proposed default for the owner to confirm): customer calls are admitted and flagged degraded; background and replay are refused; a corrupt record is never overwritten.
- `pruneLedger()` removes old `lane-ledger` rows only.
- Window records stay small. Each op is stored as a compact entry, and only admitted ops with a cost and customer refusals are recorded, up to a cap. A refused background op is decided afresh on redelivery.
- `test/workload-isolation.mjs` 65/65 in about 1 s, adding D1 shim cases: a two-isolate CAS race, contention, unavailability, a corrupt record and pruning.

Follow-up: lane admission inside the job loops.

- `runScheduledIngest` and `runBackfillTick` accept an optional `opts.admission`.
  - Each provider page is reserved in the `ingest` or `backfill` lane and committed with what it used.
  - A refused page is not fetched, not counted as an attempt and not recorded as a gap. It is retried on the next tick.
  - Off unless a caller passes it. The cron dispatcher is unchanged.
- New helpers in `worker/lib/workload-isolation.js`: `opId`, `admitCall` and `settleCall`.
- `test/lane-admission-jobs.mjs`: 27 checks on the D1 shim. Five mutations, all killed.

Follow-up: ingestion needs the environment named.

- `runScheduledIngest` refuses unless `ENVIRONMENT` is exactly `production`, or
  `INGEST_ALLOW_NON_PRODUCTION=1` on an isolated database. Before, a deployment
  that did not set `ENVIRONMENT` could ingest once `INGEST_ENABLED` was on.
- Ingestion is off in production, so nothing changes there today. Turning it on
  now takes both settings.

Unreleased — Two ingestion runs at the same time store an observation once (#144)

- When two ingestion runs overlapped, both could store the same price or supply
  observation. A row is now written only if no other run has added one since it
  was read. A different value for the same time is kept as a restatement.
- A new test runs ingestion on the local Cloudflare runtime, fails every storage
  call once, and compares the result with an uninterrupted run. It also covers a
  restart, overlapping runs, a used-up budget and an outage of every source.
- Ingestion is switched off in production, so no stored data was affected.

Unreleased — Contract state of registered deployments can be ingested, off by default (#144)

- Added: the ingestion adapter `chain-state` stores contract state of registered deployments at a
  final block, with number, hash and parent hash. A failed read makes its page unavailable and is
  never stored as 0. It stores nothing until ingestion and the chain reader are switched on and a
  source is approved for it. Simulated chain only.
