# Intel cost limits, retention and emergency shutdown (INT-006, #1074)

Status: **proposed**. Claimed by session `DFS-20261219-INT-S02`. Audited on
`main` `0fb0165a`; the intel system had no limits there.

| | |
|---|---|
| Contract | `tools/intel/contracts/limits.v1.json` (schema `intel.limits`, version 1) |
| Module | `tools/intel/lib/limits.mjs` (pure; injected counter store and clock; imports nothing from `worker/`) |
| Tests | `node test/intel-limits.mjs` |
| Depends on | `tools/intel/contracts/identities.v1.json` (INT-004, #1072) for identity names |

**No spending is authorized.** The contract requires `spending.authorized: false`
and `spending.budget: null`; the validator refuses anything else. Every figure
below is a proposed starting value in usage units (requests, bytes, rows,
milliseconds), not a price. The designated owner confirms or changes them after
a baseline run. Nothing in the code raises a limit, a budget or a plan.

The production Worker's equivalents (`worker/lib/workload-isolation.js`,
`docs/architecture/data-plane.json` retention) were followed as patterns. They are not
imported or shared: the intel system has its own resources (INT-002, #1070).

## 1. Request and byte quotas

Fixed windows keyed by `floor(now / window_s)`. A request is counted against its
identity's window and then the global window; if either is over its limit,
neither keeps the request (it is subtracted again) and the answer is a refusal
with `retry_after_s` set to the end of the window that refused (1 h for the
identity, 24 h for the global cap). The store never over-admits; under
concurrency it can over-refuse briefly, which is the safe side. Fixed windows
allow up to twice a limit across one window boundary (the end of one window and
the start of the next); the global cap bounds that.

A store reply is trusted only when both totals are non-negative integers. A
thrown error or any other reply is `store-unavailable`, and whatever this call
already counted is taken back. If taking it back also fails, the count stays:
the identity is over-refused until the window ends, never over-admitted.

| Identity | Window | Requests | Bytes | One request |
|---|---|---|---|---|
| `collector` | 1 h | 600 | 256 MiB | 25 MiB |
| `reviewer` | 1 h | 300 | 1 MiB | 64 KiB |
| `sync` | 1 h | 120 | 64 KiB | 4 KiB |
| all identities together | 24 h | 20,000 | 2 GiB | — |

`processor` and `release` have no external request quota: the processor is
bounded by the queue (§3) and the release job by its environment approval.

Refusal reasons: `malformed-request`, `unknown-identity`, `object-too-large`,
`quota-requests`, `quota-bytes`, `global-requests`, `global-bytes`, and
`store-unavailable` (the counter store failed: **refuse**, never admit blind).

The counter store is injected. `memoryCounterStore()` serves tests and local
emulation. Reviewers' requests use `d1CounterStore()`
(`tools/intel/lib/d1-stores.mjs`): one atomic D1 row per window. The ingest Worker
has no database, so `r2CounterStore()` (`tools/intel/lib/r2-intake.mjs`) writes one
object per request and counts them. Backpressure reads the queue's own `metrics()`.

## 2. Retention classes

| Class | Store | Kept for | Rule |
|---|---|---|---|
| `quarantine` | R2 | 14 days | unadmitted artifacts; kept while `admitted` is true |
| `rejected` | R2 | 7 days | refused at admission; the decision itself stays in `audit-log` |
| `dead-letter` | queue | 14 days | exhausted retries (INT-017) |
| `operational-log` | logs | 30 days | never contains a secret value (INT-004) |
| `admitted-artifact` | R2 | 365 days | unless a live release cites it (`cited` true) |
| `metadata` | D1 | 400 days | run, artifact and provenance metadata |
| `audit-log` | D1 | 400 days | append-only decisions, including kill-switch changes |
| `release` | R2 | while referenced | signed manifests and their revocation notices, at least as long as the revocations |

`retentionDecision` answers one of:
- `delete`: the record's age reached the class's days.
- `keep`: within retention, cited by a live release, or kept while referenced.
- `hold`: a legal hold names the record; this wins over every class.
- `report`: unknown class, malformed record, malformed holds, unknown or
  future age (including impossible dates such as 30 February), or, for
  `quarantine` and `admitted-artifact`, an `admitted` or `cited` field that is
  missing or not a boolean (`unknown-admitted`, `unknown-cited`). An unknown
  citation is not "not cited". Such a record is **never deleted**; an operator
  classifies it.

The processor applies the `quarantine` class to the bucket
(`tools/intel/lib/upkeep.mjs`, [pipeline.md](pipeline.md)). Nothing applies the
other classes yet.

`sweepPlan` groups a batch into those four lists. Deleting is the caller's job,
and only for `delete`.

## 3. Queue backpressure

Read before a submission is enqueued.

| Metric | Defer (429, Retry-After 60 s) | Reject (503, Retry-After 300 s) |
|---|---|---|
| queue depth | ≥ 5,000 | ≥ 20,000 |
| age of the oldest message | ≥ 15 min | ≥ 60 min |

Rejection wins over deferral. Missing, negative or non-numeric metrics give
`defer` with `queue-state-unknown`: nothing is accepted onto a queue whose state
cannot be read.

## 4. Ingestion kill switch

One value, `INTEL_INGEST_STATE`, read at the start of every operation. Only the
exact strings `enabled`, `drain` and `stopped` count. Anything else is read as
`stopped`: missing, unreadable, `"Enabled"`, `" enabled"`, `"true"`, `1`.

| Operation | enabled | drain | stopped |
|---|---|---|---|
| `ingest.submit` | yes | no | no |
| `queue.consume` | yes | yes | no |
| `admission.decide` | yes | yes | no |
| `release.publish` | yes | no | no |
| `release.read` | yes | yes | yes |
| `revocation.publish` | yes | yes | yes |
| `revocation.read` | yes | yes | yes |

Revocations keep working when stopped, so a bad release can still be withdrawn
from clients during an incident (INT-029). An operation the table does not list
is refused in every state.

Each Worker reads its **own** copy: `intel-ingest` and `intel-engine` both have
an `INTEL_INGEST_STATE`, and changing one does not change the other.

### Shutting down

Immediate, and done on **both** Workers:

1. On `intel-ingest`, set `INTEL_INGEST_STATE` to `stopped`: submissions get 503.
2. On `intel-engine`, set it to `stopped`, or to `drain` to finish the queue
   first.

Stopping only one leaves the other running. Quarantined objects do not expire
while `intel-engine` is `stopped`: the walk that removes them also queues lost
work again, and a stop must start no work and destroy no evidence.

### Recovery (operator procedure)

**No code enforces the order or records the change.** The Workers read only the
present value, so `stopped` to `enabled` in one step would take effect.
`transition()` states the rules (it refuses that step as `recover-through-drain`)
and builds the audit record, but no Worker calls it: the operator follows the
steps and writes down the time, the reason and the approver.

1. **Find the cause.** Record it in the reason. Check the budget alerts (§5) and
   the dead-letter queue.
2. **`stopped` → `drain`** on `intel-engine`, with a named approver; leave
   `intel-ingest` `stopped`. The queue drains; no new submissions are accepted.
3. **Verify.** Backpressure answers `accept`, the dead-letter queue is triaged,
   and budget alerts are below 100%.
4. **`drain` → `enabled`** on `intel-engine`, then `enabled` on `intel-ingest`,
   with a named approver.
5. **Watch one full global quota window (24 h)**, then close the incident.

If the stored switch value is malformed (any value other than the three
states), it already reads as `stopped`. Recover from it the same way: the
`stopped` → `drain` step, with an approver, writes a canonical value again.

In `transition()`, every change returns an `audit` record (`class: audit-log`,
from, to, reason, approver, at). A missing reason (`reason-required`), a missing or
whitespace-only approver (`approver-required`) or a malformed time
(`malformed-time`) refuses the change. The approver rules live in the
contract. `validateLimits` refuses a contract in which any transition
back toward `enabled` lacks an approver, recovery through `drain` is
impossible, or `stopped` goes straight to `enabled`.

## 5. Budget alerts

Six usage metrics: `requests`, `ingested_bytes`, `stored_bytes`,
`queue_operations`, `d1_rows_written`, `worker_cpu_ms`. Each is compared with a
per-metric budget that the owner sets outside the repository.

| Used | Level | Action |
|---|---|---|
| ≥ 50% | info | notify |
| ≥ 80% | high | notify |
| ≥ 100% | critical | `recommend-stop`: an operator sets the kill switch to `stopped` |
| no budget | warn (`budget-not-set`) | none |
| no usage figure | warn (`usage-unknown`) | none |

An alert never spends, raises a limit or changes a plan. Where alerts are
delivered (email, chat, a status page) is an owner decision. INT-002 (#1070)
provisions it; it is not configured here.

## Dependencies and limits of this change

- INT-002 (#1070) provides the switch storage and the queue metrics.
- INT-004 (#1072) supplies the identity names; the validator cross-checks them.
- INT-013 and INT-017 (#1081, #1085) call `admitRequest`, `backpressure` and
  `operationAllowed` at the route and consumer.
- The figures are unmeasured proposals. #1069 (INT-001) and the owner set the
  final values.
