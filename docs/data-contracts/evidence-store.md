# Immutable evidence store (#196)

Contract version: **1** · Module: `worker/lib/evidence-store.js` · Fakes: `test/lib/fake-r2.mjs`, `test/lib/fake-evidence-manifest.mjs` · Tests: `test/evidence-store.mjs`

Every published figure needs the bytes behind it, so that a reviewer can reconstruct a dated score or cap from what the source actually returned. This module fixes the rules for storing those bytes. It is the interface plus in-memory fakes, and the D1 manifest table: `migrations/0032_evidence_objects.sql` (slot registered on #200) holds the manifest rows, written through the D1 adapter in `worker/lib/evidence-runtime.js` and exercised by `test/evidence-runtime.mjs`. **No binding or route is added here.** The R2 binding (with a separate non-production bucket, #80) and the admin hash-lookup route line are still to come; the lookup handler and replay manifests are below.

## Object classes and prefixes

| Class | Prefix | Retention class | Holds |
|---|---|---|---|
| `evidence` | `evidence/` | `evidence_raw` | Raw upstream responses (asset-level only in M1). |
| `artifacts` | `artifacts/` | `model_artifact` | Model parameters and cards by version (#112). |
| `replay` | `replay/` | `replay_frozen` | Frozen replay datasets (#199, #118), referenced by hash, and the copy of each published rank snapshot (#165, [snapshot-builder.md](snapshot-builder.md)). |

The duration of each retention class is fixed in #193. Here a class is only a name that a lifecycle rule refers to.

Object key: `<prefix>sha256/<first 2 hex>/<64 hex>`, the SHA-256 of the stored bytes.

## Rules

1. **Content-addressed, create-only.** `putObject` hashes the bytes, writes the object only if the key is absent, and inserts the manifest row only if the ref is absent (`INSERT … ON CONFLICT DO NOTHING`). Writing the same bytes a second time is a no-op that returns `duplicate`. The module has no update, overwrite or set function, and the suite pins the exported function list. Whether R2's own conditional writes, bucket lock or versioning should back this up is evaluated in #193 against the current Cloudflare documentation.
2. **Redaction before write.**
   - The request is stored only as its credential-free identity (#305 `safeLocator` in `worker/lib/evidence.js`; the request body is not part of it, because a POST body can carry a wallet address). Headers are never stored.
   - A body that matches a credential pattern, or contains a secret value the caller sent (as written or encoded), is rejected (`credential_in_body`), and nothing is written.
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

- **Object:** `stored`, `duplicate` (no-op), `rejected`, `write_failed`, `expired` (tombstone). `write_failed` carries a reason: `bucket_write_failed`, `manifest_write_failed` or `object_mismatch`. `rejected` has the reason `licence_conflict` when the same bytes were stored under an open licence and now arrive under one that is not: the row keeps its first licence, so they would go on being shown as open. The other way round is a `duplicate`, and stays restricted. `object_mismatch` means bytes already sat at the content key but did not hash to it. Create-only storage cannot replace them, so no row is recorded and publication is withheld.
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

## Replay manifests

A frozen replay dataset (#199, #118) is a list of exact `evidence/` objects, stored as one content-addressed object under `replay/`.

- `freezeReplayManifest(store, { id, description?, evidence_refs }, { now })` de-duplicates and sorts the refs, then reads every member with `readObject`. It refuses (`rejected`, `members_unverified`, with `problems: [{ref, state}]`) if any member is `missing`, `tampered`, `expired` (tombstoned) or not an `evidence/` object (`not_evidence`).
- The manifest bytes are canonical JSON: `{ format: "replay-manifest/1", id, description, objects: [{ref, size, evidence_type, source_id, observed_at}] sorted by ref, objects_hash }`. `objects_hash` is the SHA-256 of the canonical `objects` array. No clock value is in the bytes, so freezing the same set again, in any order and at any time, gives the same ref. When the stored bytes still match, that re-freeze is a `duplicate` no-op. The freeze time is the manifest row's `ingested_at`.
- The manifest is stored with `putObject` (class `replay`), so it is create-only like every other object: there is no function that rewrites it, and a re-freeze never puts it again. A re-freeze is a `duplicate` no-op only while the stored bytes still hash to the manifest ref; replaced or missing bytes are withheld (`manifest_object_mismatch` or `manifest_object_missing`) and left unchanged (#755).
- `verifyReplayManifest(store, ref)` re-reads the manifest (bytes replaced out of band are `manifest_tampered`), recomputes `objects_hash`, and re-verifies every member. A member is reported by its read state (`tampered`, `missing`, `expired`) or as `changed` when its manifest row no longer matches the frozen entry. It returns `{ ok, state, ref, id, objects_hash, count, problems }`.

Tests: `test/evidence-store.mjs` (fakes) and one round trip over the D1 and R2 adapters in `test/evidence-runtime.mjs`. `test/datasets/*/manifest.json` (#199) is a different thing: it lists repository files by sha256, not stored evidence.

## Admin hash lookup

`worker/handlers/admin/evidence.js` `handleAdminEvidence(request, env, url)`:

- `GET /api/admin/evidence/<ref>` or `GET /api/admin/evidence?ref=<ref>`, `ref = sha256:<64 lowercase hex>`; `verify=1` re-hashes the stored bytes when the bucket is bound (and re-verifies members for a `replay/` manifest). Without a bucket, metadata is still served and verification is `unavailable` (`no_evidence_bucket`).
- Admin only, through the shared `requireAdmin` gate (`worker/lib/admin.js`): 401 signed out, 403 not admin. 400 for a malformed ref, 404 for an unknown one, 405 for any method but GET.
- Read-only, and metadata only: the manifest row (source, licence, times, size, state, tombstone) and the public availability. The stored bytes are never returned, whatever the licence class.
- The route line in `worker/index.js` is requested from session 03 (#200). Until then `test/admin-evidence.mjs` calls the handler directly.

## Preview and production buckets

`test/evidence-runtime.mjs` holds the rule for #80: once `EVIDENCE_BUCKET` is bound in `wrangler.jsonc`, the production binding must have a `preview_bucket_name` different from its `bucket_name`, and no non-production `env` may bind the production bucket. The rule is proven on synthetic configurations now. Against the real `wrangler.jsonc` it is inert until the owner adds the binding.

## Not in this version

- The `wrangler.jsonc` R2 binding and the separate non-production bucket (#80, owner step). The isolation check above becomes live when the binding is added.
- The admin lookup route line in `worker/index.js` (the handler exists; S03).
- A publisher that writes `observations.raw_hash` from a stored object. The release-checklist orphan query ("every published observation reference has a manifest row") is in `docs/smoke-checklist.md` and is run against migrations `0020` and `0032` in `test/evidence-runtime.mjs`. That proves the query, not production coverage: until a publisher exists, a zero result says nothing about real data.

The `evidence_objects` migration was listed here in earlier revisions. It now exists as `migrations/0032_evidence_objects.sql`.

## Release check: every market row has a manifest row

`evidenceCoverage(db)` in `worker/lib/raw-evidence.js` counts the price and
supply rows whose `evidence_hash` has no row in `evidence_objects`:

| State | Meaning |
|---|---|
| `complete` | Every row has one |
| `incomplete` | At least one does not; `tables` says how many in each table |
| `no_rows` | Nothing has been ingested, so there is nothing to confirm |

It has not been run on production data. Ingestion is off there.
