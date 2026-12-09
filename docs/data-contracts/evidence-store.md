# Data contract: immutable evidence store (#196)

Module: `worker/lib/evidence-store.js`. Manifest: `evidence_objects` (migration `0032`). Bucket binding: `EVIDENCE_BUCKET`, **not bound yet**. Tests: `test/evidence-store.mjs`.

## Objects

| Prefix | Class | Contents | Retention (#193) |
|---|---|---|---|
| `evidence/` | raw evidence | Upstream response bodies, redacted before write | Immutable. Kept while a published snapshot or the point-in-time archive (#118) cites it. A licence forbidding retention (#195) overrides this and keeps only hash and locator. |
| `artifacts/` | model artifacts | Model parameters and cards by version (#112) | Immutable; every published version kept. |
| `replay/` | replay datasets | Large frozen replay sets (#199) | Frozen sets immutable. Superseded sets kept until no test or archive references their hash. |

- Keys are content-addressed: `<prefix><sha256[0:2]>/<sha256>` of the stored bytes.
- Writes are create-only: an R2 conditional put with `etagDoesNotMatch: "*"`. A second write of the same bytes is `duplicate`, a no-op. The module has no update function, and the only manifest `UPDATE` is the lifecycle tombstone.

## Manifest row

`sha256`, `object_key`, `class`, `size`, `evidence_type`, `sub_kind`, `source_id`, `licence_id`, `request_locator` (`safeLocator()`: method, host, path and the sorted non-secret parameters), `param_hash`, `response_status`, `observed_at`, `ingested_at`, `status` (`stored` | `expired`), `expired_at`, `expired_reason`.

## Rules

- **Redaction before write.** Known secret values and credential-shaped parameters are replaced in the body before hashing. A body that is still credential-shaped is `rejected`. Wallet-scoped responses are `rejected` in M1: asset-level evidence only.
- **Failure rule.** `storeObservationEvidence()` turns the observation into `unavailable`, with no value, whenever its evidence is not stored (`write_failed`, `rejected`, or no bucket bound). A value is never published without evidence.
- **Read.** `getEvidence()` re-hashes the bytes. A mismatch is logged and returned as `tampered`, and the bytes are not served.
- **Public reference.** `evidenceReference()` returns hash, source, licence and times. Its state is `restricted` unless the licence allows raw bytes (#195), and `expired` after lifecycle deletion.
- **Lifecycle.** `expireEvidence(hash, reason)` deletes the bytes and keeps the row as an `expired` tombstone. A reason is required.

Object states: `stored`, `duplicate`, `rejected`, `write_failed`, `expired`.

## Binding and environments

No bucket is bound in M0. `docs/architecture/data-plane.json` lists R2 as an M1 component, with its plan availability unconfirmed. Until it is bound, every write is `write_failed`, so nothing that depends on evidence is published.

When the binding is added, `wrangler.jsonc` must give preview runs a different bucket (`preview_bucket_name`) from production (#80). `test/evidence-store.mjs` fails if they match.

## Not yet covered

- The `wrangler.jsonc` binding itself: an owner action once R2 is confirmed for the plan (#193, #202 row `paid-platform-features`).
- The internal admin hash-lookup endpoint.
- Wiring the ingestion write path (#144) to store evidence before writing observations.
- The release-checklist query: 100% of published M1 observations have a manifest row.
