## Unreleased — Wallet score age, backfill progress in health, evidence taxonomy 2, gap-aware volatility for #146, #148, #194 and #512 (#1067)

- `/api/wallet-score` adds `as_of` and a `freshness` object, read from the freshness registry. These fields are additive; existing fields are unchanged. `worker/lib/score-freshness.js` also lists expired inputs with a reason. It is not yet applied to the score itself, because that would change the frozen model and needs owner approval.
- Admin health adds `backfills`, the newest backfill plans with partitions done/total and gap counts. It is `null` when the job tables are absent.
- Evidence taxonomy version 2: `dataset` is an optional envelope field, the stale call-site rows are removed, and a stale call site now fails the evidence-types suite.
- `realizedVolatility` and `maxDrawdown` accept return-series builder output, so outage gaps are reported rather than bridged and a redenomination produces no artificial return. Bare-array calls are unchanged.
