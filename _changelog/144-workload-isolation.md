## Unreleased — Workload isolation for shared provider budgets (#144)

- `worker/lib/workload-isolation.js`: lane admission for customer, ingest, backfill and replay work on one provider window.
  - A customer reserve that background work cannot take.
  - A backfill share capped beneath forward ingestion (#145).
  - Background shedding under customer pressure.
  - Replay at zero provider cost, from dataset transport into a `replay:*` sink only, never started from a request (#197).
  - Two-phase reserve/commit/release with idempotent op ids, per-window booking for out-of-order charges, and lapsing holds for interrupted jobs.
- `docs/data-contracts/workload-isolation.md`: the contract, the observability fields and the proposed alerts.
- `test/workload-isolation.mjs` with `test/fixtures/workload-isolation/scenarios.json`: 12 failure fixtures, 200 seeded interleavings, and a `clean-cohort-25` replay that leaves provider windows and the published store byte-identical.
- Unrouted and off by default. A durable shared ledger needs an owner-approved binding.
