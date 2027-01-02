# Chain History API: cost harness and rollout gates (#1884)

Parent: #1871. Results: [history-costs.md](history-costs.md), written by the harness. Tests: `test/history-costs.mjs`.

**State: fixture baseline only.** No service was measured, no price is proposed and no stage is approved.

## Run it

```bash
node scripts/history-costs/run.mjs
```

It is offline and finishes in about a second. The same seed gives the same file, and a test fails when the file is stale.

## How it works

1. A seeded stream of requests runs through a model of the path: customer ledger, cache, source with up to three attempts, index, charge.
2. It counts the operations under six conditions: cold cache, warm cache, one large customer, repeated deliveries, throttled source, and standby source.
3. The counts are scaled to 1, 10 and 100 million requests a month.
4. Prices come from `load-prices.json`. **A price without a source and a real read date, or below 0, counts as unknown, not as zero.** Usage that is billed in steps counts as full steps.

**Limits of the model:** the operations per request are assumptions. It knows nothing about latency, memory or real traffic. It counts standby calls, but the two sources may cost different amounts.

## Fill in a missing value

In `history-cost-profiles.json`, replace `null` with a value, its source and the date somebody read it:

```json
{ "value": "0.00", "source": "where it was read", "read_on": "YYYY-MM-DD" }
```

A value of 0 also needs `why_zero`. Own hosts need at least two, because one has no redundancy.

**Collecting the history** (`collection`) has its own inputs: source calls for following the chain and for the first backfill, and the cost of writing segments and indexes. It runs without any customer. A provider charges for these calls, so there is no comparison without them.

Do not put a private quote here: this repository is public. A total appears only when every part has a value.

## Gates and stages

`scripts/history-costs/gates.mjs` holds the limits proposed in the issue.

- **Fixture evidence passes no gate.** A missing figure is `not_measured`. A limit that needs a measurement needs at least 1,000 samples; that number is proposed too.
- **Stages:** fixture baseline, test service, internal shadow, invited pilot, 1%, 10%, expansion. Each step needs its own approval, and no step can be skipped. From the shadow stage on, every gate must be passed.
- **A customer stage** also needs an owner role, an alert destination, support hours, an accepted margin, recovery limits and the previous eligible release.
- **Stop:** a wrong hash, billing drift, an expired right or a stale authority switches off that chain. A missing signal counts as bad.

[`history-evidence-template.json`](history-evidence-template.json) has one empty row per chain and method group.

## Still needed

| What | Who |
|---|---|
| Dated prices for Worker CPU time, ledger memory time, ledger rows written, batch compute, bandwidth and R2 storage | Someone who reads the official price pages |
| Size and growth of the history and the indexes, per network | Measured in #1876 to #1880 |
| Source calls and writes for collecting the history | #1875 and #1879 |
| Provider fees, or hosts, hosting, operation and rebuild costs | Owner |
| Support and payment costs, and the accepted margin | Owner |
| A test service for latency, soak, burst and recovery | Separate approval |
