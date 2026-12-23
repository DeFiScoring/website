# The intel pipeline: from a signed batch to staged evidence

Issues: #1081, #1084, #1085, #1086, #1087, #1088, #1092. Status: **built and tested locally; not deployed; both ingestion switches are off.**

| | |
|---|---|
| Worker | `tools/intel/worker/index.js` |
| Roles | `tools/intel/lib/pipeline.mjs`: `ingestRole`, `processorRole` |
| Shared state | `tools/intel/lib/d1-stores.mjs` on migration `0004_intel_pipeline_state.sql` |
| Test | `test/intel-pipeline.mjs` |
| What the owner must do before it runs | [owner-readiness.md](owner-readiness.md) |

This page covers how the parts connect. Each part's own rules are in
[ingest-api.md](ingest-api.md), [quarantine.md](quarantine.md),
[queue.md](queue.md), [r2-cas.md](r2-cas.md) and
[limits-and-shutdown.md](limits-and-shutdown.md).

## The path of one artifact

1. The collector signs a batch and posts it to `/ingest`.
2. The Worker checks the switches, signature, queue backlog, quota, format and
   classification, then writes the batch to the quarantine bucket. Every
   refusal before that write stores nothing in R2.
3. It records the work in `ei_queue_effects` as `received`, **then** sends the
   queue message. If the send fails it answers 503 and the collector sends the
   batch again; the same bytes give the same object and the same unit of work.
4. The queue delivers the message. The processor reads the object back from
   quarantine, verifies its digest and provenance, and checks the format and
   classification again. It does not trust that ingest did.
5. It converts the batch to INT-007 records, validates them as one artifact,
   and checks that they speak about the run named in the provenance.
6. It applies INT-015's redactions, so an on-chain address is stored as a
   marker. Ids and keys are hashes of names, so those are derived again
   (`tools/intel/ci/rekey.mjs`) and the result is validated once more.
7. It stores the artifact in the evidence bucket at `sha256/<digest>` and adds
   `ei_artifacts`, `ei_provenance` and `ei_evidence` rows. The evidence is
   `staged`. Nothing here admits it: that is a reviewer's decision (INT-025).

## How a unit of work ends

| Result | Meaning |
|---|---|
| `done`, `staged` | The whole artifact is evidence. |
| `done`, `held` | A credential was found, or a redaction that leaves no valid record. The artifact stays in quarantine and is never evidence. |
| `done`, `waiting` | One batch of a split artifact. The batch that completes the set stages the whole. |
| `dead` | It can never succeed (`artifact_rejected`, or the quarantined object is missing or changed), or it failed three times over about six minutes. A dead-letter row records it. Sending the batch again does not revive it; that takes a reviewer's replay, or collecting the artifact again under a new batch id. |

- **Split artifacts.** The collector splits a large artifact into batches named
  `<id>.<n>of<total>`. `ei_quarantine_parts` records which part of which
  collection a batch is, so an earlier collection never interferes. The
  collector refuses an artifact over 16 MiB of records, the most the processor
  joins.
- **One name, one artifact.** A run attempt names an artifact once. Different
  content under a name already recorded is refused, and the first stays.

## Lost messages

The ledger row is written first, so a message can be lost without losing the
work. After each queue batch, the Worker sends again up to 20 units that have
been open and untouched for two hours. Attempts keep counting, so a unit that
always fails still ends as a dead letter.

This also covers messages the platform moved to `intel-work-queue-dlq`, so that
queue has no consumer. **The sweep runs only when a queue batch is handled.**
On a quiet queue, send one smoke message to start it:
`{"kind":"smoke","id":"resume"}`.

The same upkeep writes the dead-letter record of a unit that was given up just
before a crash.

## Shutdown and resume

| Switch | Effect |
|---|---|
| `INTEL_INGEST_ENABLED` not `1` | `/ingest` answers 503 and touches no store. |
| `INTEL_INGEST_STATE` = `drain` | `/ingest` answers 503. Queued work is finished. |
| `INTEL_INGEST_STATE` = `stopped`, missing or misspelt | `/ingest` answers 503. Queued messages are put back for an hour, unread. |

After about four hours of `stopped`, waiting messages reach the platform's
dead-letter queue. To resume: set the switch, then send one smoke message.

Smoke messages work in every state. They only write an empty `smoke/<id>`
marker to the quarantine bucket.

## Isolation

- The Worker runs only with the bindings of
  `tools/intel/contracts/bindings.v1.json`. Any other binding, a missing one, or
  an unknown `INTEL_ENVIRONMENT` makes both `/ingest` and the queue refuse.
- Its whole module graph is inside `tools/intel` (tested on the bundle).
- Ingest is not given the evidence bucket. This is code-level separation only:
  the Worker still holds every binding, so the T17 split
  ([architecture.md](architecture.md)) is still required before it gets a route.
- `nodejs_compat` is on for `node:crypto` and `Buffer`. Bindings are not copied
  into `process.env`.

## Limitations

- **Replay has no entry point.** The library supports a reviewer's replay, but
  no HTTP route or tool offers it, and INT-004 gives the reviewer no queue
  action. The Worker therefore refuses replay and reconciliation.
- **Retention.** No code deletes quarantine objects or metadata, and the 0004
  tables refuse deletion except for expired nonces and quota windows. An R2
  lifecycle rule on `quarantine/` would leave rows whose object is gone; a
  backup then reports `reference_unresolved`. The retention job has to come
  first (INT-006, #1074).
- **Two different artifacts under one name, processed at the same moment**, can
  leave the refused one in the evidence bucket. No evidence row names it.
- **Tested locally only**, in node and in workerd with emulated D1, R2 and
  Queues. Remote latency, D1 limits under load and the real `metrics()` figures
  are untested.
- **`/healthz` is unauthenticated** and lists binding names. Remove it or put it
  behind authentication before the Worker gets a route.
