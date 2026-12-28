# The intel pipeline: from a signed batch to staged evidence

Issues: #1081, #1084, #1085, #1086, #1087, #1088, #1092. Status: **built and tested locally; not deployed; both ingestion switches are off.**

| | |
|---|---|
| Ingest Worker | `intel-ingest`: `tools/intel/worker/ingest.js`, role `tools/intel/lib/ingest-role.mjs` |
| Processor Worker | `intel-engine`: `tools/intel/worker/index.js`, role `tools/intel/lib/pipeline.mjs` |
| Reviewer entry points | `tools/intel/lib/review.mjs` |
| Upkeep and retention | `tools/intel/lib/upkeep.mjs` |
| Shared state | `tools/intel/lib/d1-stores.mjs` on migration `0004_intel_pipeline_state.sql`; what ingest keeps in the bucket: `tools/intel/lib/r2-intake.mjs` |
| Test | `test/intel-pipeline.mjs` |
| What the owner must do before it runs | [owner-readiness.md](owner-readiness.md) |

This page covers how the parts connect. Each part's own rules are in
[ingest-api.md](ingest-api.md), [quarantine.md](quarantine.md),
[queue.md](queue.md), [r2-cas.md](r2-cas.md) and
[limits-and-shutdown.md](limits-and-shutdown.md).

## Two Workers (T17)

| | Ingest, `intel-ingest` | Processor, `intel-engine` |
|---|---|---|
| Meant to be reached from outside | yes, once the owner gives it a route | no; a reviewer's paths need a route of their own |
| Quarantine bucket | yes | yes |
| Queue | sends | receives, and sends lost or replayed work again |
| Database, evidence bucket | **never** | yes |
| Can it be deployed today | no deploy path accepts it | the gated workflow, under the deployment hold |

**The processor does not trust ingest.** It verifies the collector's signature
again, over the stored bytes, at the time R2 stored the receipt. Everything it
records comes from those signed bytes. So a taken-over ingest Worker can drop
or delay batches, and read or delete what is in quarantine, but it cannot make
or alter evidence.

Cloudflare has no write-only R2 binding, which is why "read or delete what is in
quarantine" remains.

## The path of one artifact

1. The collector signs a batch and posts it to the ingest Worker's `/ingest`.
2. Ingest checks the switches, signature, queue backlog, quota, format and
   classification, then writes the batch to the quarantine bucket. A refusal
   before that stores at most a used request id and a quota entry.
3. It writes a receipt, `inbox/<digest>`, with the signed request headers,
   **then** sends the queue message. If the send fails it answers 503 and the
   collector sends the batch again; the same bytes give the same object and the
   same unit of work.
4. The queue delivers the message to the processor. It reads the object and the
   receipt, verifies the digest and the signature, checks the format and
   classification again, and records the batch in D1. The receipt is deleted.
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
| `done`, `held` | A credential was found (`restricted`), ingest removed one, so the stored bytes are no longer the signed ones (`altered`), or a redaction leaves no valid record. The artifact stays in quarantine and is never evidence. |
| `done`, `waiting` | One batch of a split artifact. The batch that completes the set stages the whole. If one of them is held as `altered`, it cannot claim its part and the others stay `waiting`: look for the held batch of the same run. |
| `dead` | It can never succeed (`artifact_rejected`, for example a bad signature, or the quarantined object is missing or changed), or it failed three times over about six minutes. A dead-letter row records it. Sending the batch again does not revive it; that takes a reviewer's replay, or collecting the artifact again under a new batch id. |

- **Split artifacts.** The collector splits a large artifact into batches named
  `<id>.<n>of<total>`. `ei_quarantine_parts` records which part of which
  collection a batch is, so an earlier collection never interferes. The
  collector refuses an artifact over 16 MiB of records, the most the processor
  joins.
- **One name, one artifact.** A run attempt names an artifact once. Different
  content under a name already recorded is refused, and the first stays.
- **One part, one batch.** Two different batches that claim the same part are
  refused. If the artifact was already finished, it stays as it is.

## Lost messages

A message can be lost without losing the work:

- **Before the processor saw it**, the receipt is still in `inbox/`. After two
  hours upkeep queues it again.
- **After that**, the ledger row is there. After each queue batch, the processor
  sends again up to 20 units that have been open and untouched for two hours.
  Attempts keep counting, so a unit that always fails still ends as a dead
  letter.

This also covers messages the platform moved to `intel-work-queue-dlq`, so that
queue has no consumer. **Upkeep runs only when a queue batch is handled**
(INT-003 refuses crons). On a quiet queue, send one smoke message to start it:
`{"kind":"smoke","id":"resume"}`.

The same upkeep writes the dead-letter record of a unit that was given up just
before a crash.

## Retention

Unless the processor is `stopped`, at most every ten minutes, upkeep reads up to 3,000 keys of the quarantine
bucket, continuing where it stopped:

| Prefix | Rule |
|---|---|
| `quarantine/` | INT-006's decision: removed after 14 days, unless admitted evidence was made from it, or a legal hold names it. Evidence still waiting for a decision does not keep it: the whole artifact is already in the evidence bucket. A batch with a receipt or open work is kept until that is done. |
| `inbox/` | Removed when recorded in D1, or after 14 days once the ledger has the work. A receipt the ledger has never seen is queued again however old it is, so a long stop loses nothing. An unreadable one is reported and removed. |
| `nonce/` | Removed after a day; a request is only valid for 30 minutes at most. |
| `quota/` | Removed after two days; the longest window is one day. |
| `smoke/` | Removed after 14 days. |
| `incident/` | Copied into D1, then removed. |
| anything else | Reported in the log, never removed. |

The reason for a removal is recorded in `ei_quarantine_removals` **before** the
object is deleted. The manifest rows stay, and a backup accepts the missing
object only because that record exists. For a legal hold, add a row to
`ei_retention_holds`; a hold can be released but not deleted.

Evidence, metadata and audit rows are not removed by anything yet. Their
periods are a year or more.

## A reviewer's replay

A dead letter is sent again only by a reviewer:

```
POST /review/replay      {"message_id": "<id>", "reason": "<why>"}
POST /review/reconcile   {}
Authorization: Bearer <the reviewer's own token>
```

- The Worker holds only hashes, in `INTEL_REVIEWER_TOKEN_HASHES`, each tied to a
  person, a status and a validity window ([identities.md](identities.md)). One
  malformed entry refuses every review.
- The kill switch and the reviewer quota apply.
- Each replay is audited under the person's id with the reason.
- A replayed batch goes through every check again. **Replay cannot turn a
  refused batch into evidence.**
- `reconcile` compares the bucket with the manifest and records objects without
  rows and rows without objects.

## A reviewer's decisions

```
POST /review/open        {}                      what waits for a decision
POST /review/held        {"digest": "sha256:…"}  why a batch is held
POST /review/decide      {"command": "…", …}     one decision
```

- `decide` takes `open_review`, `approve`, `reject`, `revoke` (admission),
  `crosswalk` (merge and unmerge), `record_right`, `revoke_right` and
  `record_derivation` (a derived item never gets more than its parents). The
  libraries that own the rules decide; `tools/intel/lib/knowledge.mjs` loads the
  logs, saves the result and uses the Worker's clock only.
- **A token is not enough.** `INTEL_REVIEWER_GRANTS` lists who holds
  which role or duty and until when. It is a Worker secret, never a variable in
  the config: this repository is public. Without it every decision is
  refused (`no_grants`). Rights need the `rights-steward` duty. Nobody can
  approve their own submission.
- A refused admission decision is saved too, in the audit. If a log changed
  meanwhile the answer is 409 and nothing is saved.
- `held` names the detector, line and field, never the content. A part of a split
  artifact can be held because of another part: ask about the digest that `open`
  gives as `held_by`.
- A decision containing something like a credential is refused.
- Decisions obey the kill switch (`admission.decide`).

**A held batch cannot be released.** Correct the source, or have a waiver
reviewed for an uncertain finding ([redaction.md](redaction.md)), and collect the
artifact again under a new batch id.

`intel-engine` has no route, so today none of these paths can be reached.

## Shutdown and resume

| Switch | Effect |
|---|---|
| `INTEL_INGEST_ENABLED` not `1` | `/ingest` answers 503 and touches no store. |
| `INTEL_INGEST_STATE` = `drain` | `/ingest` answers 503. Queued work is finished. |
| `INTEL_INGEST_STATE` = `stopped`, missing or misspelt | `/ingest` answers 503. Queued messages are put back for an hour, unread. No upkeep runs, so nothing expires. |

Each Worker has its own `INTEL_INGEST_STATE`: set it on `intel-ingest` **and** on
`intel-engine` ([limits-and-shutdown.md](limits-and-shutdown.md)).

After about four hours of `stopped`, waiting messages reach the platform's
dead-letter queue. To resume: set `intel-engine` to `drain`, send
one smoke message, and set `intel-ingest` last.

Smoke messages work in every state. They only write an empty `smoke/<id>`
marker to the quarantine bucket.

## Isolation

- Each Worker runs only with its own bindings of
  `tools/intel/contracts/bindings.v1.json`. Any other binding, a missing one, or
  an unknown `INTEL_ENVIRONMENT` makes it refuse. INT-003 also refuses an
  inventory that would give ingest the database, evidence, releases or a queue
  consumer.
- Both module graphs are inside `tools/intel`, and ingest's holds no database
  code (tested on the bundles).
- `nodejs_compat` is on for `node:crypto` and `Buffer`. Bindings are not copied
  into `process.env`.

## Limitations

- **An unsigned copy can block a genuine batch.** A taken-over ingest Worker that
  stores a real batch's bytes without its signature makes that batch `held`, and
  sending the same bytes again does not change it. Collecting the artifact again
  does. The recorded sender is `unverified`, never a name the ingest Worker chose.
- **A removal hides a later loss.** Once retention has removed a batch, neither
  the backup check nor reconcile reports that digest as missing, also when the
  batch was sent again and then lost.
- **One record that looks like a credential holds its whole artifact.** The test
  runner withholds such check names before the file is written
  ([ci-instrumentation.md](ci-instrumentation.md)); an artifact from before that
  change, or from another producer, is still held.
- **Quota entries are counted by listing them.** Near the limit, many requests at
  the same moment can all be refused; more than the limit are never admitted.
  At the daily limit a count takes 20 list calls per request.
- **Two different artifacts under one name, processed at the same moment**, can
  leave the refused one in the evidence bucket. No evidence row names it.
- **Tested locally only**, in node and in workerd with emulated D1, R2 and
  Queues. Remote latency, D1 limits under load and the real `metrics()` figures
  are untested.
