# Content-addressed R2 artifact storage (INT-020, #1088)

Status: **provisional**. Interface `intel.cas-store`. This is the internal
engineering intelligence system only. Nothing here is public or
customer-facing.

| | |
|---|---|
| Module | `tools/intel/lib/cas.mjs` (Web APIs only, so it runs in a Worker and in node) |
| Test double | `tools/intel/lib/r2-memory.mjs` (offline tests only) |
| Contract | `tools/intel/contracts/r2-cas.v1.json` |
| Metadata | `ei_artifacts` and friends in the intelligence D1 (`docs/intel/d1-schema.md`, #1087) |
| Tests | `test/intel-r2-cas.mjs`, run against the double, the local workspace's bucket ([local.md](local.md)) **and** Miniflare's local R2 |

## Keys

Every object lives at `sha256/<digest>`, where `<digest>` is the lowercase hex
SHA-256 of its exact bytes.

- **The store derives the key from the bytes.** `put()` takes bytes, never a key, so no caller can place bytes under another digest.
- **Malformed digests are refused** (`invalid-digest`) before any bucket call:
  - uppercase hex;
  - the wrong length;
  - traversal such as `../`;
  - a full key passed where a digest is expected;
  - whitespace.

The same key is recorded in `ei_artifacts.object_key`, and a D1 CHECK
enforces it.

## Buckets and access

The design has three private buckets: quarantine, evidence and releases
(bindings `INTEL_QUARANTINE`, `INTEL_EVIDENCE`, `INTEL_RELEASES`, per #1069 and
#1070). This store is used for evidence and releases. INT-002 binds only the
first two today: the owner dropped the release bucket on 2026-12-22 until
releases are built (INT-027), and `INTEL_RELEASES` stays reserved for it.

- **Quarantine stays with #1084.** The INT-016 store (#1084, session 06) owns quarantine. Reconciliation accepts `quarantine` so it can cover it too.
- **The module opens nothing.** It has no public-URL, presigned-URL or `r2.dev` code, and a test checks this.
- **Bucket privacy is configured elsewhere.** Turning off public access, the `r2.dev` subdomain and custom domains is bucket configuration. That belongs to INT-002 and INT-003 (#1070, #1071), which provision and check the buckets. This module only reads and writes through the Worker's bindings.

## Writes

`put(bytes, { mediaType })` works in five steps:

1. **Hash the bytes.** Then refuse anything over `maxBytes` (64 MiB by default) and any media type that contains a line break.
2. **Check for an existing object.** If `head(key)` finds one, nothing is written and the result is `deduplicated`.
3. **Write conditionally.** Otherwise `put(key, bytes, { sha256, onlyIf: { etagDoesNotMatch: "*" } })`.
   - R2 rejects an upload whose bytes do not match `sha256`.
   - The condition means an existing key is never overwritten, even when two writers race, or when `head` was stale (both cases are tested).
4. **Read back and re-hash.**
   - A mismatch after this put fails with `readback-mismatch`.
   - A corrupt *existing* object fails with `existing-corrupt`.
   - The corrupt object is left as found for investigation and is never silently "repaired".
5. **Return** `{ status: "stored" | "deduplicated", digest, key, size }`.

`storeArtifact()` stores the object first and then calls `recordArtifact()` to
insert the `ei_artifacts` row. D1 therefore never names an object R2 doesn't
have.

`recordArtifact()` is idempotent:
- an identical row is a no-op;
- a row that disagrees on size, media type or schema id is a `metadata-conflict`, never an update.

## Reads

`get(digest)` re-hashes the bytes on every read. It also compares R2's recorded
sha256 and the object size.

- **Corrupted bytes are never returned.** The read raises `CasError` `corrupt-object`, `checksum-mismatch` or `size-mismatch` instead.
- **`verify(digest)`** reports the same checks without throwing.

## No overwrite, no delete

The store has `put`, `get`, `has` and `verify`, and nothing else. A test pins
that list.

- **Admitted evidence cannot be replaced.**
  - Edited bytes get a new digest.
  - The original object can't be overwritten, because of the conditional put.
  - The D1 triggers from #1087 stop the row or the evidence from being repointed.
- **Deletion is not a store operation.** Removing an object (for example a confirmed orphan) is a manual operation that needs owner authorization. It is outside this module and out of scope here.

## Reconciliation (report only)

`reconcile({ bucket, bucketName, db })` lists the bucket, page by page, and
reads `ei_artifacts` for that bucket using keyset pages. It writes nothing:
the test checks that the put, delete and row counts are unchanged.

| Code | Meaning |
|---|---|
| `orphan-object` | The object exists in R2 but has no `ei_artifacts` row. |
| `missing-object` | A row exists but its object is missing. |
| `invalid-key` | The key is not `sha256/<64 lowercase hex>`, for example a stray upload. |
| `size-mismatch` | The object's size differs from the recorded size. |
| `content-mismatch` | The bytes don't hash to the key (`verifyContent: true`, the default). |
| `checksum-mismatch` | R2's recorded sha256 differs from the key. |

**Severity:**
- `critical` for admitted evidence (`ei_evidence.state = 'admitted'`) and for release manifests (`ei_releases`);
- `warning` for everything else.

**Report shape:** `{ schema: "intel.cas-reconciliation", version: 1, bucket, generated_at, content_verified, ok, critical, counts, findings }`.

**Incomplete listing:** if R2 reports a truncated listing without a new cursor, reconciliation stops with `list-incomplete`. A partial listing would otherwise report every unlisted object as missing.

**Determinism:** findings are sorted, so the same state gives the same report.
This also holds across page sizes.

## Tests

```bash
node test/intel-r2-cas.mjs
```

The storage scenarios run against both the in-memory double and Miniflare R2:
- dedup;
- R2 checksum rejection;
- corruption at rest;
- races;
- stale `head`.

Adversarial inputs, the readback failures, the D1 integration, admitted
evidence, reconciliation, private access and contract consistency use the
double plus the D1 shim.

Mutation checks were run by hand:
- **Disabling the re-hash** fails 10 checks, on both backends.
- **Removing `onlyIf`** fails the race and stale-`head` checks on both backends.

These checks also found and fixed a race in the double itself. It checked the
condition before an `await` and wrote after it, while R2's condition is atomic.

## Limitations

- **No real R2.** Miniflare emulates R2 locally (workerd). Nothing ran against a real R2 bucket, because none is provisioned (#1070 needs owner authorization).
- **Throughput.** Reconciliation hashes every object when `verifyContent` is on, which is O(bytes). For large buckets, run it with `verifyContent: false` and sample content checks separately. Scheduling it, for example from a cron, is not part of this PR.
- **Object size.** Objects are bounded by `maxBytes`. Multipart uploads above 64 MiB are not implemented.
