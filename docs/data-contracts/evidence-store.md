# Immutable evidence store (#196)

Contract version: **1** · Module: `worker/lib/evidence-store.js` · Fakes: `test/lib/fake-r2.mjs`, `test/lib/fake-evidence-manifest.mjs` · Tests: `test/evidence-store.mjs`

Every published figure needs the bytes behind it, so that a reviewer can reconstruct a dated score or cap from what the source actually returned. This module fixes the rules for storing those bytes. It is the interface plus in-memory fakes, and the D1 manifest table: `migrations/0032_evidence_objects.sql` (slot registered on #200) holds the manifest rows, written through the D1 adapter in `worker/lib/evidence-runtime.js` and exercised by `test/evidence-runtime.mjs`. **No binding or route is added here.** The R2 binding (with a separate non-production bucket, #80) and the admin hash-lookup route are still to come.

## Object classes and prefixes

| Class | Prefix | Retention class | Holds |
|---|---|---|---|
| `evidence` | `evidence/` | `evidence_raw` | Raw upstream responses (asset-level only in M1). |
| `artifacts` | `artifacts/` | `model_artifact` | Model parameters and cards by version (#112). |
| `replay` | `replay/` | `replay_frozen` | Frozen replay datasets (#199, #118), referenced by hash. |

The duration of each retention class is fixed in #193. Here a class is only a name that a lifecycle rule refers to.

Object key: `<prefix>sha256/<first 2 hex>/<64 hex>`, the SHA-256 of the stored bytes.

## Rules

1. **Content-addressed, create-only.** `putObject` hashes the bytes, writes the object only if the key is absent, and inserts the manifest row only if the ref is absent (`INSERT … ON CONFLICT DO NOTHING`). Writing the same bytes a second time is a no-op that returns `duplicate`. The module has no update, overwrite or set function, and the suite pins the exported function list. Whether R2's own conditional writes, bucket lock or versioning should back this up is evaluated in #193 against the current Cloudflare documentation.
2. **Redaction before write.**
   - The request is stored only as its credential-free identity (#305 `safeLocator` in `worker/lib/evidence.js`; the request body is not part of it, because a POST body can carry a wallet address). Headers are never stored.
   - A body that matches a credential pattern, or contains a secret value the caller sent, is rejected (`credential_in_body`), and nothing is written.
   - Wallet-scoped responses are rejected in M1 (`wallet_scoped_not_stored`), so no personal wallet data enters the bucket.
3. **Manifest row**, one per object. It holds:
   - `ref`, `key`, `cls` and `size`;
   - `state`;
   - `request_identity` and `response_status`;
   - from the #194 envelope: `evidence_type`, `sub_kind`, `source_id`, `licence_id`, `observed_at`;
   - `licence_class`, one of the provisional classes in `worker/lib/licence-class.js` until the #195 register resolves `licence_id`;
   - `ingested_at`;
   - `tombstone_rule` and `tombstone_reason`.
4. **Verify on read.** `readObject` re-hashes the bytes. A mismatch is reported as `tampered`, and the bytes are not returned.
5. **Public reference.** `publicReference` returns hash, source, type and times, never bytes. Its availability is one of:
   - `available` when the licence class is openly redistributable;
   - `restricted_by_licence` otherwise (the #195 register replaces the class rule);
   - `expired`.
6. **Deletion only by lifecycle rule.** `expire(ref, { rule, reason })` deletes the bytes and keeps the manifest row as a tombstone (`expired`, with rule and reason). An expired hash is never silently re-created.
7. **No evidence, no publication.** `publishWithEvidence` stores the raw bytes first.
   - If the evidence is stored, or was already there, the observation is published with `raw_ref`.
   - On any other outcome (rejected, bucket write failed, manifest write failed) it is published as `unavailable` with `value: null` and `reason: evidence_<state>[:detail]`.
   - A retry after a manifest failure completes the row without a second write to the bucket.

## States

- **Object:** `stored`, `duplicate` (no-op), `rejected`, `write_failed`, `expired` (tombstone). `write_failed` carries a reason: `bucket_write_failed`, `manifest_write_failed` or `object_mismatch`. `object_mismatch` means bytes already sat at the content key but did not hash to it. Create-only storage cannot replace them, so no row is recorded and publication is withheld.
- **Read:** `ok`, `tampered`, `missing`, `expired`.
- **Public reference:** `available`, `restricted_by_licence`, `expired`.

## Fixtures (synthetic only)

`test/evidence-store.mjs` covers:

- identical bytes written twice;
- bytes differing by one character;
- a request whose URL and headers carry a fake key, plus a response that echoes it;
- a body matching a credential pattern, and a wallet-scoped response;
- a bucket write failure and a manifest write failure;
- a read after the stored bytes were altered in the shim;
- a lifecycle deletion;
- a licence-restricted reference.

## Not in this version

- The `wrangler.jsonc` R2 binding and the separate non-production bucket. A configuration test that previews cannot write the production bucket depends on #80.
- The admin lookup route.
- A publisher that writes `observations.raw_hash` from a stored object. The release-checklist orphan query ("every published observation reference has a manifest row") is in `docs/smoke-checklist.md` and is run against migrations `0020` and `0032` in `test/evidence-runtime.mjs`. That proves the query, not production coverage: until a publisher exists, a zero result says nothing about real data.

The `evidence_objects` migration was listed here in earlier revisions. It now exists as `migrations/0032_evidence_objects.sql`.
