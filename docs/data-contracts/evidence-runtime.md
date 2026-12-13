# Evidence store runtime (#196)

`worker/lib/evidence-store.js` (#369, Session 12) defines the store: content-addressed create-only objects, redaction before write, verify on read, tombstoned expiry, and no publication without evidence. It works through two injected interfaces, `{ bucket, manifest }`. This document covers their production implementations in `worker/lib/evidence-runtime.js`, and the table they write.

## Manifest: `createD1EvidenceManifest(db)` and migration `0032`

| Method | SQL |
|---|---|
| `get(ref)` | `SELECT * FROM evidence_objects WHERE ref = ?` |
| `insertIfAbsent(row)` | `INSERT … ON CONFLICT(ref) DO NOTHING`; true when this call created the row |
| `tombstone(ref, {rule, reason, at})` | `UPDATE … SET state='expired', … WHERE ref = ? AND state = 'stored'`; throws when no stored row matched |

The columns of `evidence_objects` are exactly the row `putObject` builds. Migration `0032` enforces the store's rules in the database as well:
- **No deletes.** A trigger refuses every `DELETE`.
- **One state change.** A trigger refuses every `UPDATE` except `stored` → `expired`, and that update may change only the tombstone columns. Provenance cannot be rewritten, and an expired row cannot be revived.
- **A complete tombstone.** An expired row must carry `tombstone_rule`, `tombstone_reason` and `expired_at`.
- **Valid keys.** `ref` must be `sha256:` followed by 64 hex characters, and `cls` must be one of `evidence`, `artifacts` or `replay`.

## Bucket: `createR2EvidenceBucket(r2)`

`putObject` calls `head()` before `put()`. Another invocation can write the same key in between. Its bytes are identical, but a plain R2 `put` would still overwrite the object and reset its upload time and metadata. The adapter sends the conditional header `If-None-Match: *` (as `onlyIf: new Headers(...)`), the form Cloudflare documents as create-only (R2 [conditional operations](https://developers.cloudflare.com/r2/api/s3/conditional-operations/)); the Workers API reference does not list `"*"` as a value of `etagDoesNotMatch`. So R2 refuses the second write. R2 reports the refusal by returning `null`, and the adapter reports it as `created: false`. The store's result is unchanged: the bytes are there.

## Wiring

`evidenceStoreFromEnv(env)` returns `{ bucket, manifest }` only when both `env.EVIDENCE_BUCKET` and `env.HEALTH_DB` exist. Otherwise it returns `null`, and callers follow `publishWithEvidence`'s failure rule: the observation is published `unavailable`, with value `null`.

**This slice adds no binding.** The R2 bucket, kept separate from any production bucket, is an owner and infrastructure step (#80). The binding name `EVIDENCE_BUCKET` is fixed here so that the later `wrangler.jsonc` change has one name to match.

## Tests

`test/evidence-runtime.mjs` runs #369's own `putObject`, `readObject`, `publicReference`, `expire` and `publishWithEvidence` against:
- the node:sqlite D1 shim with all migrations;
- a conditional-put R2 shim inside the suite, so it runs on #369's branch as well as on `main`.

It covers:
- duplicates;
- tampering;
- a racing writer;
- tombstones and refusing to re-create an expired hash;
- each trigger and check;
- R2 and D1 outages, including a retry that completes the row.

Removing the conditional put fails 2 checks.

## Not covered

- The R2 binding and bucket, plus a separate non-production bucket (#80).
- The admin hash-lookup route.
- Retention durations per class (#193).
- Licence classes, which stay provisional until #195.
- Confirming R2 conditional-write and bucket-lock semantics against current Cloudflare documentation. The docs host was unreachable from this session.
