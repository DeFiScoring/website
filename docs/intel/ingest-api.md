# Intelligence ingestion endpoint

INT-013 (#1081). Code: `tools/intel/lib/ingest.js`. Contract:
`intel-ingest-api/2`, pinned by `tools/intel/contracts/ingest-api.v1.json`
(`intel.ingest-api.v1` in the INT-001 interface contract). Tests:
`test/intel-ingest.mjs`.

This is the authenticated front door of the internal engineering intelligence
system. It is not a customer-facing feature: it has no route on
defiscoring.com. The production Worker in `worker/` never imports it, and the
production `wrangler.jsonc` does not mention it. Nothing in this change
provisions, deploys or spends.

## What it composes

The endpoint adds no authentication or storage scheme of its own. It wires
the pipeline's contracts together, in the architecture's order (#1069,
`docs/intel/architecture.md`):

| Concern | Contract | Module |
|---|---|---|
| Signed request, audience, timestamp, nonce | INT-018 (#1086) | `signature.js` `verifyRequest` |
| Who may submit | INT-004 (#1072) | `collector` alone holds `ingest.submit` |
| Bindings and enablement | INT-002 (#1070) | the bindings.v1 names, with `INTEL_INGEST_ENABLED` set to `"1"` |
| Kill switch, quotas | INT-006 (#1074) | `INTEL_INGEST_STATE` must be `"enabled"`; `admit` injects `admitRequest` |
| Payload | INT-014 (#1082) | `validate.js` `validateBatch` |
| Customer data, credentials | INT-015 (#1083) | `redaction.js` `classifyRecord`, `createLogger` |
| Storage, provenance | INT-016 (#1084) | `quarantine.js` create-only `put` |

## Request

```
POST /ingest
Content-Type: application/x-ndjson          (or application/jsonl)
Content-Length: <bytes>                     (required)
x-intel-signature, x-intel-key-id, x-intel-identity, x-intel-audience,
x-intel-timestamp, x-intel-nonce, x-intel-content-sha256   (INT-018)

<JSONL batch>   (docs/intel/ingest-validation.md)
```

- **Audience:** `intel-ingest`. Configurable per deployment, but the request
  must be signed for exactly the configured value.
- **Batch header:** must carry the provenance INT-016 records:
  `source_run_id`, `source_run_attempt`, `source_workflow` and
  `source_artifact`, in addition to the required repository and commit. The
  header sits in the signed body, so the signature binds the provenance.

## Order of checks

Each step fails closed before the next one runs.

| # | Check | Failure |
|---|---|---|
| 1 | **Environment.** Only allowlisted names may be bound: INT-002's bindings and vars, the kill switch, and INT-004's verifier secrets. `INTEL_ENVIRONMENT` is `intel`, ingestion is enabled, and the kill switch reads exactly `enabled`. | 503 `misconfigured` or `ingest_disabled` |
| 2 | Route and method | 404, 405 |
| 3 | All seven signature headers present, checked before any byte of the body is read | 401 |
| 4 | Content type; declared length present, numeric, within the batch limit | 415, 411, 400, 413 |
| 5 | Body read with a running byte cap | 413 |
| 6 | `verifyRequest`: key and state, identity bound to the key, audience, time window, body digest, signature, then single-use nonce | 401. 503 if the verifier config or nonce store fails |
| 7 | The identity holds `ingest.submit` (only `collector`) | 403 |
| 8 | Per-identity quota, when `admit` is injected | 429, or 503 if its store fails |
| 9 | Strict validation; provenance fields present | 422 `invalid_batch`, `missing_provenance` |
| 10 | Classification of the header and of every record. Any customer data refuses the whole batch, and so does a known credential format in the header. Nothing is stored. | 422 `customer_data`, `credential_in_header` |
| 11 | **Credentials are removed.** Every `restricted` record is replaced by its redacted copy; every other line is kept byte for byte. The result is validated again. | 422 `not_redactable` (a marker does not fit the field, for example `record_id`) |
| 12 | Create-only write to quarantine at `quarantine/sha256/<hex>`. The provenance row names the verified key as `collector`. | 409 `rejected_by_store`, 503 `store_unavailable` |

**Success**

- 202: the object was created.
- 200: the identical bytes are already there (`duplicate: true`).

The body has these fields: `batch_id`, `digest`, `object_key`, `duplicate`,
`exact` (the stored bytes are the signed bytes), `records`, `accepted`, `accepted_redacted` and `quarantined`.

**Credentials are removed before anything is stored** (owner decision of
2026-12-22, CI24-05). Until contract `/1`, the exact bytes were stored.

- A redacted record is still `restricted`: it stays in quarantine and is never
  released. Its markers say so to every later reader.
- The original of such a record is lost, by decision. When bytes changed, the
  digest and object key are those of the stored bytes, and the provenance row
  has no `declared_digest`. A digest of the original is not kept, because it
  could be used to guess a weak password.
- A batch without a credential is still stored as the exact signed bytes.
- **Limits.** Only what INT-015 detects is removed. An uncertain token
  (`high_entropy`) in the batch header does not refuse the batch, because
  artifact and repository names can look like one, so it is stored.
- Redaction can change a field another value was derived from. An INT-007
  assertion whose `name` was redacted no longer matches its `key`, so a
  processor must not expect the restricted records of a batch to pass
  INT-007's cross-checks.

## Responses and logs

Every response has `request_id` (also in `X-Request-Id`), plus
`Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

- **Error bodies** hold a fixed `code`, and for 422 also `reason`, `line` and
  a declared field `path`.
- **401** never says why: no reason is sent, and `WWW-Authenticate:
  IntelSignature realm="intel-ingest"` is set. The precise reason (for
  example `bad_signature`, `replay`, `key_revoked` or `wrong_audience`) is
  in the log line only.

The log is one JSON line per request through `createLogger`. It holds:

- `request_id`, `status`, `duration_ms` and `contract`;
- when known: `identity`, `code`, `line`, `path`, `batch_id`, `object_key`,
  `records`, `quarantined` and `bytes`.

Body bytes, signatures and keys cannot reach it.

## Wiring into the Worker

INT-002's Worker (`tools/intel/worker/index.js`, #1144) answers `/ingest` with
503 until this lands. Once #1144 and the stores exist, its `/ingest` branch
becomes a call to:

```js
createIngestHandler({
  registry,                                   // INT-007 schemas (#1075)
  keyring: (env) => loadKeyring(JSON.parse(env.INTEL_COLLECTOR_VERIFY_KEYS)),
  nonces,                                     // shared nonce store, INT-019 (#1087)
  quarantine: (env) => createQuarantine({ objects: r2Objects(env.INTEL_QUARANTINE), manifest, authorize }),
  admit,                                      // INT-006 admitRequest over a shared counter store
})
```

`test/fixtures/intel/ingest/entry.js` is exactly this wiring, using the
in-memory nonce store and manifest. The test runs it in workerd.

## Tests

```bash
node --import ./test/lib/net-guard.mjs test/intel-ingest.mjs
```

1. **workerd (Miniflare), with an in-memory R2 bucket.** Offline: outbound
   fetches are recorded and refused, and `cf` is off. It covers:
   - R2 create-only (`onlyIf: { etagDoesNotMatch: "*" }`) is honoured by
     workerd, which answers INT-016's open question;
   - 404 and 405;
   - anonymous requests, including one with an oversized body;
   - a 12-case signature matrix: missing header, unknown key, unknown key
     id, revoked key, identity not the key's, wrong audience, old and future
     timestamps, and body, path, query or content type changed after
     signing;
   - replay;
   - a reviewer signature without the grant;
   - content type, length and chunked bodies;
   - validation errors, missing provenance, and customer data (nothing is
     stored);
   - a mixed batch, whose stored bytes hold no credential and whose other lines
     and provenance row are checked, plus a
     second collector key;
   - an idempotent retry;
   - the log, which holds no canary, key or signature;
   - eight environment cases: ingestion disabled; the kill switch at drain,
     stopped or `enabled ` with a trailing space; the wrong environment; a
     production D1; a KV namespace; an unknown variable.
2. **Direct.**
   - A body longer than its `Content-Length`.
   - Malformed lengths.
   - A failing nonce store, quota, quota store, keyring or quarantine store.
   - The header-only batch with an empty registry.
3. **Contract drift and isolation.**
   - The contract file matches the module.
   - `ingest.js` imports only its siblings and fetches nothing.
   - `worker/` and `wrangler.jsonc` do not reference it.

**Mutation check.** Disabling any one of the following makes the suite fail:

- the binding allowlist, the kill switch or the enable gate;
- the grant check, the anonymous pre-check or the running cap;
- the provenance requirement, provenance from the verified key, or the
  customer-data refusal;
- the generic 401 body, or the pinned audience.

## Dependencies and limitations

This branch is stacked on #1148 (INT-018), #1149 (INT-016), #1082 (INT-014)
and #1083 (INT-015). It must merge after them.

- **Record schemas (INT-007, #1075).** Until they land, only header-only
  batches pass.
- **Shared nonce store (INT-019, #1087).** The in-memory store is per isolate,
  so replay protection across instances needs the shared store.
- **Quarantine manifest in D1 (INT-016/INT-019).** The tests use the
  in-memory manifest.
- **The processing queue message (INT-017, #1085).** The architecture has
  the Worker enqueue after the write. That is left to INT-017, so messages
  do not pile up in the DLQ before a consumer exists.
- **Live resources, keys and the account decision (INT-002 #1070, INT-004
  #1072).** These are owner actions.
