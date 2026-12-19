# Intelligence ingestion Worker

INT-013 (#1081). Code: `workers/intelligence-ingest/` (`handler.js` holds the
logic and `worker.js` is the deployable entry; `auth.js`, `validate.js` and
`classify.js` are the parts). Contract: `intel-ingest-api/1`. Tests:
`test/intel-ingest.mjs`.

This is part of the internal engineering intelligence system. It is not a
customer-facing feature. The production Worker in `worker/` never imports it,
the production `wrangler.jsonc` does not mention it, and no deploy
configuration ships with it. Live resources (the Worker, its bucket, its key
secret, a route) belong to INT-002 (#1070) and INT-004 (#1072) and need the
owner's authorization. Nothing in this change provisions, deploys or spends.

## API

```
POST /v1/batches
Authorization: Bearer <token>
Content-Type: application/x-ndjson        (or application/jsonl)
Content-Length: <bytes>                   (required)

<JSONL batch: header line, then records>  (docs/intelligence/ingest-validation.md)
```

| Status | Body `error.code` | When |
|--------|-------------------|------|
| 202 | — | Stored. Body: `batch_id`, `object_key`, `records`, `accepted`, `accepted_redacted`, `quarantined`, `duplicate: false`. |
| 200 | — | Same bytes already stored. The same body with `duplicate: true`; nothing is written. |
| 401 | `unauthorized` | No token, or a token that is malformed, unsigned, signed with the wrong key, expired, not yet valid, for another audience or another identity. `WWW-Authenticate: Bearer realm="intelligence-ingest"`. |
| 403 | `forbidden` | Valid identity without `ingest:write`, or a batch for a repository the key may not write. |
| 404 / 405 | `not_found` / `method_not_allowed` | Other paths and methods. |
| 411 | `length_required` | No `Content-Length` (chunked upload). |
| 400 | `bad_content_length` | A `Content-Length` that is not a plain number of at most ten digits. |
| 413 | `batch_too_large` | Declared or actual body over the batch limit. |
| 415 | `unsupported_media_type` | Any other content type. |
| 422 | `invalid_batch` | Validation failed. `reason`, `line` and `path` come from the validator (a field path of declared names only), plus `contract`. |
| 503 | `misconfigured` | The binding check failed (see below). Every route. |

Every response has `request_id` (also in `X-Request-Id`), and the headers
`Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. No response
contains request content. 401 and 403 responses do not say **why**, so a
caller cannot probe which key ids exist. The reason (`wrong_audience`,
`unknown_key`, `repository_not_allowed`, …) is in the log line.

`GET /healthz` returns `{ok: true, contract}`, after the binding check.

## Order of checks

Each step fails closed before the next one runs:

1. **Bindings.**
   - Only `INTEL_INGEST_KEYS`, `INTEL_QUARANTINE` and the optional `INTEL_INGEST_ENV` may exist.
   - Any other binding (a production D1, KV, AI, or a second bucket) makes the Worker answer 503 to everything, so it cannot be useful with production bindings attached.
   - The keyset must parse, and every secret must be at least 32 bytes.
   - `INTEL_INGEST_ENV` may only be `local`, `test` or `staging`.
2. **Route and method.**
3. **Token** (see below).
4. **Content type**, then the **declared length**, before any byte is read.
5. **Body read** with a running byte cap, so a body longer than its declared length is still stopped.
6. **Validation** of the whole batch (INT-014, #1082).
7. **Repository scope.** If the key lists `repositories`, the batch header's `source_repository` must be one of them.
8. **Classification and redaction** of every record (INT-015, #1083).
9. **Storage**, as one object.

## Machine identity

The token is a compact JWS signed with HMAC-SHA-256 (`alg` `HS256`). The keyset is a secret binding:

```json
{ "<kid>": { "identity": "ci/github-actions", "secret": "<base64url, ≥ 32 bytes>",
             "scopes": ["ingest:write"], "repositories": ["owner/name"] } }
```

**Header**
- `alg` must be `HS256`. `none`, `RS256` and anything else is refused before a key is used.
- Only `alg`, `typ` and `kid` are allowed (no `jku`, `x5u`, …).
- `kid` must be in the keyset.

**Signature**
- The signature is checked with WebCrypto `verify` (constant time) before any claim is read.

**Claims**

| Claim | Requirement |
|-------|-------------|
| `aud` | Exactly `intelligence-ingest` |
| `sub` | Must equal the identity of the key that signed it, so one producer's key can never speak for another |
| `iss` | Required |
| `jti` | Required |
| `scope` | Must contain `ingest:write` as a whole word, and the key must also hold that scope |
| `iat`, `exp` | Integers |
| `nbf` | Optional |
| `exp - iat` | At most 900 s |

Clock skew is 60 s either way.

**Limits**
- A token is at most 4 KiB.

The identity used afterwards is the key's identity, not the claim's.

**Replay.** Replay of a still-valid token is not refused yet. That needs a
jti store and belongs to INT-018 (#1086). The required `jti`, the short
lifetime and the logged `token_id` are there so it can be added without
changing the token format. Until then a replay can at most store the same
batch again, and content addressing makes that a no-op.

**Minting.** `mintToken()` in `auth.js` serves tests and a future producer
helper. The Worker never mints. Key creation, distribution and rotation are
INT-004 (#1072): add a new `kid`, move producers over, then remove the old
one.

## Storage

One object per distinct batch, in the `INTEL_QUARANTINE` R2 bucket:

```
intake/v1/<sha256 of the request body>.json
```

The object holds:

- the contract versions, the request id, the identity and the token's `jti`;
- the receive time, the body's sha256 and the environment;
- the validated header and the summary counts;
- for each record: type, id, class, disposition, findings, and the
  **redacted** value.

The raw body is never stored, logged or returned. A reviewer who needs an
original goes back to the producer's run, named in the header
(`source_repository`, `source_commit`, `source_run_id`).

A key that already exists is not written again (head, then put). Two
identical uploads racing each other could both put, but the bytes are the
same, so the outcome is the same. Retention, access control on the bucket
and promotion out of quarantine are INT-016 (#1084).

## Logging

One JSON line per request, through `createLogger` from `classify.js`:

- `request_id`, `status`, `duration_ms`;
- when known: `identity`, `code`, `line`, `path`, `batch_id`, `object_key`,
  `records`, `quarantined`, `bytes`.

Fields outside that allowlist are dropped, and so is any string that trips a
detector. Tokens, keys and body content cannot appear.

## Record schemas

`worker.js` uses an empty registry until INT-007 (#1075) delivers the
artifact schemas. A header-only batch is accepted; any record is refused with
`unsupported_schema`. The tests run the same handler with a synthetic schema
(`test/fixtures/intel/ingest/entry.js`).

## Tests

```bash
node --import ./test/lib/net-guard.mjs test/intel-ingest.mjs
```

1. **Node.**
   - Token verification: a 26-case refusal matrix, tampering, skew and keyset parsing.
   - The binding check.
   - Direct handler calls for what an HTTP client cannot send (a body longer than its `Content-Length`, malformed lengths).
2. **workerd (Miniflare).** The real handler, bundled with esbuild, with an in-memory R2 bucket. Outbound fetches are recorded and refused, and `cf` is off, so the run is offline. Covered:
   - the authorization matrix over HTTP;
   - content type and length limits;
   - validation errors;
   - a mixed batch (clean, secret, secret field, uncertain, personal) and its stored, redacted object;
   - idempotent retry;
   - the binding allowlist with an extra D1, KV or bucket;
   - the deployable entry with no schemas.
3. **No-leak and isolation.**
   - Synthetic canaries and the random keys never reach a response, the bucket or a log line.
   - No outbound request is made.
   - The modules import only each other.
   - `worker/` and `wrangler.jsonc` do not reference this Worker.

Mutation check: disabling any one of the following makes the suite fail:

- the `alg` check, the audience, identity binding, signature, expiry, token scope or key scope;
- the binding allowlist, the running byte cap, repository scope or idempotency;
- classification;
- the generic 401/403 body.

## Not done here

- Replay store (INT-018, #1086).
- Production keys, bucket and route (INT-002 #1070, INT-004 #1072).
- Record schemas (INT-007, #1075).
- Quarantine retention and review (INT-016 #1084, INT-026 #1094).
- Rate limiting per identity, which needs a Durable Object or the platform rate limiter. Both are live resources, out of scope until INT-002.
