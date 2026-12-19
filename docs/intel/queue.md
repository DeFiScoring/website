# Intel queue processing, retries and dead-letter handling (INT-017, DeFiScoring/website#1085)

Status: **proposed**. Contract version `1`. Internal engineering-intelligence
pipeline only: not a customer-facing feature, holds no customer data and is not
part of the published site (`tools/` is excluded from the site build).

- Code: `tools/intel/lib/queue.js` (Worker compatible: no `node:` imports, no network)
- Contract: `tools/intel/contracts/queue-message.v1.json`
- Tests: `test/intel-queue.mjs` (offline, in-memory adapters and a queue emulator)

```
node --import ./test/lib/net-guard.mjs test/intel-queue.mjs
```

## Position and purpose

```
GitHub Actions -> trusted collector -> authenticated Worker -> quarantine (R2 + manifest rows)
  -> QUEUE (this module: idempotent consumer, retry, DLQ, replay, reconcile) -> independent admission
  -> signed releases -> local synchronisation
```

After the collector's quarantine `put` succeeds (DeFiScoring/website#1084), the
Worker enqueues one `artifact.ingested` message. The consumer turns at-least-once,
possibly duplicated, possibly interrupted delivery into exactly one recorded
outcome per artifact, isolates poison, and leaves an audit trail for every
manual intervention.

## Delivery semantics assumed (Cloudflare Queues)

- At-least-once: a message can arrive more than once, in the same or a later
  batch, on two consumers at once, or after a consumer died mid-way.
- A message has `id`, `body`, `attempts` (1-based), `ack()` and
  `retry({ delaySeconds })`. A message neither acked nor retried is acked when the
  batch handler returns; a throw from the batch handler retries the whole batch.
- The platform's `max_retries` and `dead_letter_queue` are a backstop only. The
  consumer settles every message explicitly and never throws from `processBatch`.

`memoryQueue()` emulates this (batches, delays against an injected clock,
redelivery, platform `max_retries` and dead-letter queue) for integration tests.

## Message contract v1

Strict: unknown fields are rejected and nothing is coerced. The body is read once
through quarantine's `snapshotPlain` (own enumerable data properties only), so
getters, symbol keys, Proxies and non-plain prototypes are refused and later
mutation cannot change what was validated.

| Field | Rule |
| --- | --- |
| `v` | integer `1` |
| `message_id` | ULID (Crockford base32, 26 chars) or lowercase UUID; one per enqueue |
| `kind` | `artifact.ingested` |
| `digest` | `sha256:<64 lowercase hex>` (quarantine digest) |
| `provenance_id` | `prov_<32 hex>`; must be recorded in quarantine for `digest` |
| `enqueued_at` | UTC ISO-8601 ending in `Z`, a real date |
| `producer` | collector instance id |
| `replay_of`, `replay_count` | optional, together only: root message id of a replay lineage and the effect's 1-based replay number (max 3). Only the replay path may set them: see "Lineage verification" |

Body size limit: 2048 bytes. Keys `__proto__`, `constructor` and `prototype` are
`forbidden_key`. Bodies may arrive as objects, JSON strings or UTF-8 bytes.

A malformed body is **poison**: it is written to the dead-letter store under
`poison_<sha256 of raw body>` with a reason and a redacted, truncated copy of the
raw body, then acknowledged. It is never retried and never delays other messages
in the batch. Re-delivered poison updates the same record.

## Idempotency keys

| Key | Purpose |
| --- | --- |
| `message_id` | Duplicate-delivery index. A `message_id` reused with a different `(kind, digest)` is poison (`message_id_conflict`); the first binding stands. |
| effect key `<kind>:<digest>:<provenance_id>` | The unit of work: "admit this artifact under this provenance". Two messages for the same artifact and provenance are one effect: the second is acknowledged as a duplicate. A message with a wrong `provenance_id` is a different effect, so it can never dead-letter the valid message for the same digest. |

The handler receives `ctx.effect_key` and must be idempotent for it (upsert keyed
by digest, create-only writes); the same digest can be processed once per
provenance id. The ledger result, not the handler's side store, is the
authoritative outcome.

Nothing is acknowledged silently. A duplicate of `done` work is acknowledged
(same artifact and provenance by construction). A duplicate of `dead` work
(`dead_duplicate`), a holder that lost its lease to a dead outcome
(`lease_lost`), and a message whose DLQ record was already replayed
(`superseded`) are acknowledged only after a DLQ row exists for that message:
the effect's own message gets a replayable `dead` row rebuilt from the ledger if
it is missing, any other message gets a `superseded` row naming the effect's
dead-letter.

### Lineage verification

`replay_of` and `replay_count` are accepted only on messages made by `replay()`.
Before claiming, the consumer (and `intakeDeadLetters`) checks that the ledger
recorded this `message_id` as replay number `replay_count` of this effect with
root `replay_of`, and that `replay_of` is a non-poison DLQ row of the same effect.
Anything else is poison `lineage_forged`, so a producer cannot spoof lineage or
burn the replay budget.

## Ledger state machine

States: `received`, `processing`, `retry`, `done`, `dead`.

| From | To | By |
| --- | --- | --- |
| (none) / `received` / `retry` | `processing` | claim (compare-and-set; attempts + 1; lease set) |
| `processing` with expired lease | `processing` | claim by a new holder; the old holder loses ownership |
| `processing` | `done` | complete (owner only) |
| `processing` | `retry` | release after a transient error (owner only) |
| `processing` | `dead` | permanent error, max attempts, bad result (owner only) |
| `processing` with expired lease | `retry` | reconcile: stale lease released |
| `received` / `retry` / expired `processing` | `dead` | reconcile (object missing) or platform dead-letter intake |
| `dead` / (none) | `received` | replay (reviewer, audited); attempts reset; message id and body become the replay's |
| `received` | `dead` | replay compensation when the send failed (`unrevive`) |

Every write is a compare-and-set. Completion, release and dead-lettering check
that the caller still owns the lease, so a holder that was presumed dead and
returns late gets `lease_lost` and cannot overwrite the outcome. The ledger
compare-and-set runs **before** the DLQ row is written, so a stale holder never
writes or downgrades the newer holder's DLQ row; what it saw is appended to the
attempts log (`intel_queue_attempts`) instead. A crash between the
compare-and-set and the DLQ write leaves the message unacknowledged; its
redelivery is a `dead_duplicate` that rebuilds the row from the ledger before
acknowledging.

**Leases are not renewed.** A handler that runs longer than `lease_s` loses its
lease: the next delivery re-claims the effect, so the handler runs twice and
uses two attempts (a consistently slow handler can exhaust `max_attempts`). Set
`lease_s` above the p99 handler time (the default 120 s assumes handlers finish
in well under two minutes). A delivery that
finds a live lease held by someone else is retried after the remaining lease time
(`busy`); a delivery that finds `done` or `dead` is acknowledged without running
the handler.

Consequences (all covered by tests): duplicates in one batch, across batches, 10x
redelivery and concurrent consumers all run the handler once; a crash after a
partial write, or a transient error after a partial write, converges to the same
final ledger state and effect store as a clean run.

## Retry policy and backoff

| Setting | Default | Bounds |
| --- | --- | --- |
| `max_attempts` | 5 | 1 to 10 (hard cap) |
| `base_delay_s` | 10 | 1 to 3600 |
| `max_delay_s` | 600 | 1 to 43200, and at least `base_delay_s` |
| `lease_s` | 120 | 10 to 900 |

Out-of-bounds or unknown settings throw when the consumer is created, so a
misconfigured consumer never starts.

`delay(n) = min(max_delay_s, base_delay_s * 2^(n-1) + floor(r * base_delay_s))`,
`r = random()` in [0, 1) (injectable, so tests are deterministic). Delays never
decrease as `n` grows. With defaults and `r = 0`:

| Attempt | 1 | 2 | 3 | 4 | 5 |
| --- | --- | --- | --- | --- | --- |
| Delay (s) | 10 | 20 | 40 | 80 | 160 (then dead-letter) |

Attempts count **claims of the effect key** in the ledger, not platform
deliveries, so crashes count too. A transient failure at `attempts >= max_attempts`
dead-letters with `max_attempts_exceeded`. A claim beyond `max_attempts` (a
handler that kills the consumer every time) dead-letters without running the
handler again.

Error classes:

| Handler outcome | Result |
| --- | --- |
| returns a JSON value up to 2048 bytes | `done` |
| throws `PermanentError` or returns `{ permanent: true, reason }` | dead-letter now (`permanent_error`, or `artifact_missing` / `artifact_rejected` / `bad_result` when given) |
| returns something not storable (too large, cyclic) | dead-letter now (`bad_result`) |
| throws anything else (including `TransientError`, `null`) | retry with backoff until `max_attempts` |
| throws something unreadable (throwing `message`/`name` getters, Proxy traps) | transient, `error_class` `UnreadableError`, `last_error` `unreadable_error`; bounded by `max_attempts` |
| returns something unreadable (throwing getters, Proxy) | dead-letter now (`bad_result`) |

`ctx.readArtifact()` (when a quarantine instance is passed) reads as the
consumer's own identity `{ role: "processor", id }` (default id
`intel-queue-consumer`), checks that `provenance_id` is recorded for the digest,
and classifies quarantine failures: `store_error` and `unregistered` (collector
put interrupted before the manifest row) are transient; a read with no provenance
rows yet is transient; `missing` and `not_found` are `artifact_missing`;
everything else (`tampered`, `metadata_mismatch`, `denied`, unknown provenance id)
is `artifact_rejected`.

## Outcomes reported by `processBatch`

| Outcome | Settlement | Meaning |
| --- | --- | --- |
| `done` | ack | handler ran and the result was recorded |
| `duplicate` | ack | effect already done (or platform dead letter for done work) |
| `dead_duplicate` | ack | effect already dead-lettered; only a replay revives it |
| `busy` | retry after remaining lease | another holder has a live lease |
| `retry` | retry with backoff | transient failure below the limit |
| `dead` | ack after the DLQ record is written | permanent failure or limit reached |
| `poison` | ack after the DLQ record is written | malformed message |
| `lease_lost` | ack if the effect is done or dead, else retry | this holder's lease expired and someone else took over |
| `store_error` | retry (never ack) | ledger, DLQ or clock failed; nothing is lost |
| `superseded` | ack after a DLQ row exists | this message's DLQ record was replayed (the replay message carries the effect), or a platform dead letter arrived while a live holder owns the effect |

## Dead-letter records

Fields: `dlq_id`, `message_id`, `effect_key`, `poison`, `body`, `raw`, `reason`,
`error_class`, `error_message`, `attempts`, `platform_attempts`, `first_seen_at`,
`last_seen_at`, `dead_at`, `state` (`dead`, `replayed`, `superseded`),
`replayed_by`, `replayed_at`, `replay_message_id`.

- The record is written **before** the message is acknowledged. If the write
  fails, the message is retried, not acknowledged.
- The ledger compare-and-set comes first; a holder that lost its lease never
  writes the row. `insert` is create-only; `put` never changes a `replayed` row
  and never downgrades `dead` to `superseded`.
- `error_message` and `raw` are redacted and then truncated to 512 characters.
  JSON `\uXXXX` escapes are decoded first. Redacted: GitHub, Slack, AWS, JWT and
  Stripe-style keys; PEM private keys; URL credentials; provider RPC path keys
  (`/v2/<key>`, `/v3/<key>`); bearer/basic tokens; `key=value` and `key: value`
  where the key name contains `secret`, `token`, `password`, `api key`, `auth`,
  `cookie`, `credential`, `private key`, `privkey`, `signature`, `mnemonic` or
  `seed` (so `access_token`, `client_secret`, `aws_secret_access_key`); header
  names with a space separator (`X-Api-Key <value>`); seed phrases after a
  `mnemonic` / `seed phrase` keyword (best effort, 12 to 24 words); any run of 64
  hex characters, `0x` optional (the shape of a raw private key; digests in free
  text are redacted too, the record's structured `effect_key` and `body.digest`
  are not); and opaque runs of 32+ characters except a 40-character git commit
  SHA. Each rule has a test fixture only it catches. `error_class` must match
  `^[A-Za-z][A-Za-z0-9_]{0,63}$` or is recorded as `Error`.
- `superseded`: a trail row for a message that did not carry the effect's
  outcome (a duplicate of dead work, or a platform dead letter while another
  holder owned the effect). It names the effect's dead-letter and cannot be
  replayed; replay the effect's `dead` row.

Platform dead letters (Cloudflare gave up after `max_retries`, e.g. during a
ledger outage) are consumed by `intakeDeadLetters(batch)`, recorded with reason
`platform_dead_letter`, and become replayable like any other record.

## Replay runbook

Who: a **reviewer** only. Identities are plain objects `{ role, id }` (same shape
as quarantine, DeFiScoring/website#1072); a bare role string is
`invalid_identity`. The injected `authorize(snapshot, "queue.replay")` receives a
frozen snapshot and must bind role and id to the authenticated principal; it must
return exactly `true`. No authorizer means deny. `sync` (local clients) is refused
by a hard rule before the authorizer is consulted, and the role table is a
ceiling (processor, collector and release can never replay).

| Role | `queue.replay` | `queue.reconcile` |
| --- | --- | --- |
| collector | no | no |
| processor | no | yes |
| reviewer | yes | yes |
| release | no | no |
| sync | no | no |

Steps:

1. Find the record (`dlq.list()` / the `intel_queue_dlq` table) and read `reason`,
   `error_class`, `error_message` and `attempts`. Fix the cause first: replaying
   an unchanged failure only uses up the lineage's replay budget.
2. Call `replay({ identity: { role: "reviewer", id }, message_id, reason })` with
   a specific reason (1 to 500 characters, no control characters).
3. The consumer, in this order: checks the gate and inputs; requires the record to
   be `dead`, not poison, and the effect's current dead-letter; requires the
   effect to be `dead` (or to have no ledger row): `received`, `processing` and
   `retry` are refused with `effect_in_flight`, `done` with `effect_done`; refuses
   when the **effect** already has 3 replays (`replay_limit`, counted per effect
   key across lineages); then:
   1. **appends the `queue.replay` audit record** (who, when, why, message id,
      prior DLQ and ledger state, replay number, new message id; outcome
      `authorized`);
   2. `revive`: compare-and-set `dead` -> `received` under the new message id,
      replay count + 1, replay recorded in the ledger (`intel_queue_replays`);
   3. sends the new message (`replay_of` = root id, `replay_count` = the effect's
      replay number);
   4. marks the record `replayed`;
   5. appends `queue.replay.result` with outcome `enqueued`.
4. Failures. Audit write fails: refused (`audit_failed`), nothing changed.
   `revive` fails: nothing enqueued, result `failed` / step `revive`. Send fails:
   `unrevive` puts the effect back to `dead` and undoes the replay count, result
   `failed` / step `send`, `enqueue_failed`. Marking fails: the message is already
   enqueued, result `failed` / step `mark_replayed`, `replay_incomplete`. Every
   replay that passed step 1 has a `queue.replay.result` row.
5. Resume. If a replay stopped after `revive` (mark failed, or send and its
   compensation both failed), call `replay` again on the same record: it audits
   `queue.replay` with outcome `resume`, re-sends the recorded replay message if
   it was never claimed (a duplicate send is harmless), marks the record and
   writes result `resumed`. It never revives twice or uses another replay.
6. After a replay, the old message can no longer claim the effect; its
   redeliveries are acknowledged as `superseded`.
7. Refused attempts are audited as `queue.replay.denied`.

The audit store is append-only (`intel_queue_audit`; no UPDATE/DELETE grants).

## Reconciliation runbook

`reconcile({ identity, authorize, inventory, ledger, dlq, now })` (or
`consumer.reconcile({ identity, inventory })`) for processor or reviewer
identities. `inventory` lists object keys under `quarantine/` (`r2Inventory`
pages the R2 binding) and manifest object rows. Each lister returns an array
(complete) or `{ keys | rows, complete }`.

Reconcile trusts the inventory to say what is missing, so it reads it first: if
either listing throws, is not a list, has malformed entries or is not complete
(`r2Inventory` reports incomplete when a page has no `objects`, a truncated page
has no cursor, or the page cap is hit), reconcile returns `inventory_incomplete`
and changes **nothing** (no lease release, no finding, no dead-letter). Re-run it
when the listing is complete. Then, in order:

1. **Stale leases** (`processing` past `lease_until`): released to `retry`; the
   claim already counted towards `max_attempts`.
2. **Object without manifest row** (`unregistered`, a collector put interrupted
   after the object write): recorded as an `orphan_object` finding. Never deleted
   (quarantine is immutable) and no provenance is reconstructed. Operator: find
   the collector run and re-run the same upload, which completes the row; if no
   run claims the bytes, treat as an incident (something wrote outside quarantine).
3. **Manifest row without object** (`missing`): recorded as `missing_object`.
   Pending work for the digest (`received`, `retry`) is dead-lettered with
   `artifact_missing` under the effect's **current** message id (after a replay,
   the replay's id) as a new `dead` row; a `replayed` row is never changed, so
   the record stays replayable. Work with a live lease is left alone and counted
   as deferred; work already `done` is flagged `missing_after_done` and not
   changed.
   Operator: incident (object lost after registration); restore from the run's
   artifact if still retained, then replay.
4. Keys under the prefix that are not quarantine keys: `foreign_key` finding.

The report has counts per category (`found`, `recorded`, `released`,
`dead_lettered`, `after_done`, `deferred`). Findings are keyed by `(kind, key)`;
a second run reports the same `found` counts and changes nothing.

## Reasons

Poison: `malformed_body`, `too_large`, `forbidden_key`, `unknown_field`,
`missing_field`, `bad_version`, `bad_message_id`, `bad_kind`, `bad_digest`,
`bad_provenance_id`, `bad_timestamp`, `bad_producer`, `bad_replay`,
`message_id_conflict`, `lineage_forged`.

Dead-letter causes: `permanent_error`, `max_attempts_exceeded`, `bad_result`,
`artifact_missing`, `artifact_rejected`, `platform_dead_letter`.

Error classification: `unreadable_error` (recorded as `last_error`; transient).

Replay and reconcile refusals: `denied`, `local_client_denied`,
`invalid_identity`, `reason_required`, `not_in_dlq`, `already_replayed`,
`not_replayable`, `replay_limit`, `effect_done`, `effect_in_flight`,
`audit_failed`, `enqueue_failed`, `replay_incomplete`, `inventory_incomplete`,
`store_error`.

## Intended D1 shape (owned by INT-019, DeFiScoring/website#1087; no migration here)

| Table | Columns |
| --- | --- |
| `intel_queue_messages` | `message_id` (PK), `effect_key`, `first_seen_at`, `last_seen_at`, `deliveries` |
| `intel_queue_effects` | `effect_key` (PK), `kind`, `digest`, `provenance_id`, `state`, `attempts`, `owner`, `lease_until`, `message_id`, `body`, `result`, `last_error_class`, `last_error`, `dead_reason`, `replays`, `first_seen_at`, `updated_at`, `done_at` |
| `intel_queue_replays` | `effect_key`, `message_id`, `count`, `parent`, `root`, `audit_id`, `at`; PK `(effect_key, count)` |
| `intel_queue_attempts` | `effect_key`, `message_id`, `owner`, `outcome`, `error_class`, `error_message`, `at`; append-only |
| `intel_queue_findings` | `kind`, `key`, `digest`, `first_seen_at`; PK `(kind, key)` |
| `intel_queue_dlq` | the dead-letter record fields; PK `dlq_id` |
| `intel_queue_audit` | `audit_id`, `action`, `actor_role`, `actor_id`, `at`, `reason`, `message_id`, `effect_key`, `prior_state`, `replay_count`, `new_message_id`, `outcome`, `step`; append-only |

Each ledger method maps to one conditional statement, for example claim:
`INSERT ... ON CONFLICT(effect_key) DO UPDATE SET state='processing',
attempts=attempts+1, owner=?, lease_until=? WHERE state IN ('received','retry') OR
(state='processing' AND lease_until <= ?) RETURNING *`, and complete:
`UPDATE ... SET state='done' WHERE effect_key=? AND state='processing' AND owner=?`.

## Proposed Wrangler configuration (not applied)

This change does not edit `wrangler.jsonc`, create queues or deploy. For the
owner, the intended consumer configuration is:

```jsonc
// proposed only; queue names and limits for owner review
"queues": {
  "producers": [{ "binding": "INTEL_INGEST", "queue": "intel-ingest" }],
  "consumers": [
    {
      "queue": "intel-ingest",
      "max_batch_size": 10,
      "max_batch_timeout": 5,
      "max_retries": 20,              // backstop above the module's max_attempts (cap 10) plus busy retries
      "dead_letter_queue": "intel-ingest-dlq",
      "max_concurrency": 2
    },
    { "queue": "intel-ingest-dlq", "max_batch_size": 10, "max_retries": 5 } // drained by intakeDeadLetters
  ]
}
```

`max_retries` should stay well above `max_attempts`, because `busy` and
`store_error` retries also count as platform deliveries.

## Failure modes

| Failure | Behaviour |
| --- | --- |
| Consumer crashes mid-handler | lease expires; next delivery re-claims; idempotent handler converges; repeated crashes dead-letter at the claim limit |
| Consumer returns after its lease was taken | `lease_lost`; outcome unchanged |
| Ledger or DLQ store down | `store_error`, message retried, never acked; platform DLQ after `max_retries`, then `intakeDeadLetters` |
| Clock unreadable | `store_error`, retried |
| Poison flood | each poison message is one DLQ upsert and an ack; valid messages keep flowing |
| Audit store down | replay refused |
| Replay interrupted after revive | `replay_incomplete` or `enqueue_failed`; calling replay again resumes |
| Handler slower than `lease_s` | runs twice (no lease renewal), two attempts used; raise `lease_s` |
| Inventory listing truncated or failed | `inventory_incomplete`, nothing changed |

## Limitations

- In-memory adapters only. The D1 ledger, DLQ, findings and audit adapters
  belong with the schema (DeFiScoring/website#1087). Their compare-and-set
  statements must be verified against D1 in that work.
- The Worker `queue()` entry point and producer wiring belong to the authenticated
  ingest Worker (DeFiScoring/website#1081); this module is the library it calls.
- Leases are wall-clock based and never renewed; clock skew between consumers
  shortens or extends them. Keep `lease_s` above the p99 handler run time.
- Redaction is pattern based (best effort). It over-redacts (any 64-hex run,
  `/v2/<token-with-a-digit>` paths) rather than under-redacts, and cannot catch a
  secret with no recognisable shape or keyword.
- Identities follow the proposed identity contract (DeFiScoring/website#1072), which
  is not merged; authentication happens in the Worker, not here.
- Queue creation, `max_retries` and the dead-letter queue are owner actions.

## Dependencies

- DeFiScoring/website#1069: INT programme and architecture.
- DeFiScoring/website#1072: identity contract (`processor` consumes, `reviewer` may replay).
- DeFiScoring/website#1081: authenticated Worker that enqueues and hosts the consumer.
- DeFiScoring/website#1084: quarantine storage and provenance read by the handler.
- DeFiScoring/website#1087: D1 schema for the ledger, DLQ, findings and audit tables.
- DeFiScoring/website#1086: signatures and admission downstream of `done`.
