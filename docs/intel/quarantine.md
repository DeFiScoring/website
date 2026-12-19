# Intel quarantine storage and artifact provenance (INT-016, DeFiScoring/website#1084)

Status: **proposed**. Contract version `1`. Internal engineering-intelligence
pipeline only: this is not a customer-facing feature, holds no customer data and
is not part of the published site (`tools/` is excluded from the site build).

- Code: `tools/intel/lib/quarantine.js` (Worker compatible: no `node:` imports, no network)
- Contract: `tools/intel/contracts/quarantine.v1.json`
- Tests: `test/intel-quarantine.mjs` (offline, in-memory adapters)

```
node --import ./test/lib/net-guard.mjs test/intel-quarantine.mjs
```

## Purpose

Quarantine is the first place an artifact produced by a GitHub Actions run is
stored after the trusted collector uploads it. Nothing in quarantine is trusted:
it is held, content addressed and attributed to the run that produced it, until
independent admission (DeFiScoring/website#1085 onward) decides whether it may
become part of a signed release.

```
GitHub Actions -> trusted collector -> authenticated Worker -> QUARANTINE (R2 objects + manifest rows)
  -> D1 / Queues -> independent admission -> signed releases -> local synchronisation
```

Quarantine answers two questions and nothing else:

1. Are these exactly the bytes that were uploaded? (content address, verify on read)
2. Which repository, commit, workflow run and attempt produced them? (provenance rows)

## Key layout

| Item | Format |
| --- | --- |
| Digest | `sha256:<64 lowercase hex>` over the exact stored bytes |
| Object key | `quarantine/sha256/<64 lowercase hex>` |
| Object metadata | `digest` (must equal the key's digest), `contract` (contract version at write) |

The key is derived only from the computed hash, never from caller input, so a
caller cannot choose or traverse a path. A `digest` argument on read must match
`^sha256:[0-9a-f]{64}$` exactly; anything else (`../`, uppercase hex, wrong
length, a bare hex string, a full key, trailing characters) is `invalid_digest`.

## Immutability policy

- Writes are **create-only**. The module asks the store for a conditional create
  (`onlyIf: { etagDoesNotMatch: "*" }`) with R2's `sha256` integrity check, then
  reads the object back and re-hashes it. An existing key is never overwritten.
- Re-uploading identical bytes is an idempotent no-op on the object store; it may
  append a provenance row (below).
- Different bytes can never be stored under an existing digest. If the store
  holds other bytes under a key (out-of-band overwrite, broken adapter, lost
  race) the put is refused with `tampered` or `immutable_conflict`, no provenance
  is added, and an incident row is recorded.
- The module has no delete or update function.

**Owner / infrastructure action (not provisioned here):** the production R2
bucket for quarantine should enforce write-once at the bucket level as well
(R2 bucket lock / retention rule on the `quarantine/` prefix), and the Worker's
D1 role should have no `UPDATE` or `DELETE` on the quarantine tables. Policy in
code is a second line, not a substitute. No bucket, binding or table is created
by this change.

## Provenance record

Every field is validated strictly; unknown fields are rejected.

| Field | Rule |
| --- | --- |
| `repository` | `owner/name`; name not `.`/`..` and no `..` |
| `commit` | 40 lowercase hex characters |
| `workflow` | 1 to 200 of `A-Za-z0-9 _./()-`, no leading or trailing space |
| `run_id` | positive integer (number or decimal string); stored as a string |
| `run_attempt` | integer 1 to 1000 (no string coercion) |
| `artifact` | 1 to 128 of `A-Za-z0-9_.-`, not starting with `.`, no `..` |
| `collector` | collector instance id, `^[a-z0-9][a-z0-9_.-]{0,63}$`; must equal the caller identity's `id` when one is presented |
| `declared_digest` | optional `sha256:<hex>`; must equal the computed digest |

A provenance row is distinct per `(digest, repository, commit, run_id,
run_attempt, artifact)`. Its id is `prov_` plus the first 32 hex characters of
the SHA-256 of that tuple, so the same upload always yields the same id. The
same tuple arriving with a different `workflow` or `collector` is refused as
`provenance_conflict` rather than merged.

Intended D1 shape (the schema itself belongs to INT-019, DeFiScoring/website#1087;
this change adds no migration). `commit` maps to a `commit_sha` column.

| Table | Columns |
| --- | --- |
| `quarantine_objects` | `digest` (PK), `key` (unique), `size`, `contract_version`, `created_at` |
| `quarantine_provenance` | `provenance_id` (PK), `digest`, `repository`, `commit_sha`, `workflow`, `run_id`, `run_attempt`, `artifact`, `collector`, `declared_digest`, `contract_version`, `recorded_at`; unique on the row tuple |
| `quarantine_incidents` | `kind`, `digest`, `key`, `detail`, `recorded_at` |

The manifest adapter interface is `getObjectRow(digest)`, `putObjectRow(row)`,
`listProvenance(digest)`, `insertProvenance(row)`, `recordIncident(row)`.
`memoryManifest()` implements it for tests and local emulation.

## Access

Identities follow the INT identity set (DeFiScoring/website#1072, not yet merged):
`collector`, `processor`, `reviewer`, `release`, `sync`. An identity is a role
string or `{ role, id }`.

| Identity | quarantine.write | quarantine.read |
| --- | --- | --- |
| collector | yes | no |
| processor | no | yes |
| reviewer | no | yes |
| release | no | no |
| sync (local clients) | no | no |

Rules, in order:

1. Unknown or missing identity: `denied`.
2. `sync` (local client): `local_client_denied`, before any injected policy is
   consulted. Local clients can never read quarantine; they receive only signed
   releases.
3. No `authorize` function: `denied`. `authorize` must return exactly `true`;
   any other value or a throw denies.
4. The table above is a ceiling: an injected `authorize` cannot grant a role
   an action outside it (`denied`).

`defaultQuarantinePolicy` implements the table and can be passed as `authorize`.

## Read rules

A read returns bytes only when all of these hold:

1. The caller may read (above) and the digest is well formed.
2. The object exists (`not_found` if neither object nor row exists; `missing` if
   the manifest row exists and the object does not).
3. A manifest row exists (`unregistered` otherwise: the object was not written
   through quarantine).
4. The stored bytes hash to the key digest (`tampered`), the object metadata
   digest equals the key digest (`metadata_mismatch`), and the manifest row's
   key and size agree with the object (`tampered`).
5. At least one provenance row is recorded, and when `expect` is given, one
   single row matches every field in it (`provenance_mismatch`). Fields from
   different rows never combine. Unknown or mistyped `expect` fields are
   `invalid_expect`.

On any failure no bytes and no provenance are returned. `tampered` and
`metadata_mismatch` are recorded with `recordIncident`.

## Failure reasons and operator actions

| Reason | Meaning | Operator action |
| --- | --- | --- |
| `denied` | Identity unknown, no authorizer, or action outside the role | Check the caller's identity and the authorizer wiring; never widen the role table to fix a caller |
| `local_client_denied` | A local client (`sync`) asked for quarantine | Expected; local clients use signed releases. Investigate if seen from a pipeline component |
| `invalid_identity` | Identity `id` malformed | Fix the collector identity configuration |
| `invalid_provenance` | Provenance failed the contract (detail names the field) | Fix the collector payload; do not relax the contract |
| `invalid_bytes` | Body was not bytes | Fix the caller |
| `invalid_digest` | Read digest not `sha256:<64 lowercase hex>` | Fix the caller; repeated traversal-shaped input is worth a security look |
| `invalid_expect` | `expect` has unknown, empty or mistyped fields | Fix the caller |
| `too_large` | Body over the limit (default 50 MiB) | Split the artifact or agree a new limit in the contract |
| `digest_mismatch` | Collector's declared digest differs from the computed one | Treat as corruption in transit; re-run the collector, do not retry blindly |
| `collector_mismatch` | `provenance.collector` differs from the caller's id | Possible spoofing; check the collector credential |
| `immutable_conflict` | Other bytes found under a digest key during create | Incident: freeze writes, compare the stored object with the run's artifact, check bucket lock |
| `provenance_conflict` | Same run tuple re-sent with a different workflow or collector | Investigate the run; the first record stands |
| `not_found` | Neither object nor manifest row | Nothing was quarantined under this digest |
| `missing` | Manifest row present, object absent | Incident: object deleted or lost; restore from the run artifact if still retained, never re-create from another source |
| `unregistered` | Object present without a manifest row | Incident: something wrote outside quarantine; do not admit |
| `tampered` | Stored bytes, or the manifest row, disagree with the digest | Incident: preserve the object for analysis, block admission of the digest, check bucket lock and access logs |
| `metadata_mismatch` | Object metadata digest differs from the key | Incident: treat as tampering |
| `provenance_mismatch` | No recorded row matches the expected provenance, or none recorded | Admission must refuse; check which run actually produced the bytes |
| `store_error` | Object store or manifest failed | Retry later; no partial success is reported |

## Limitations

- In-memory adapters only. The R2 adapter (`r2Objects`) is a thin shape mapping;
  whether the R2 binding honours `onlyIf: { etagDoesNotMatch: "*" }` on `put`
  must be confirmed in the Worker integration (INT-013, DeFiScoring/website#1081).
  The module's read-back verification catches an adapter that does not.
- A create followed by a failed manifest write leaves an object without a row
  (`unregistered` on read) until the same upload is retried, which completes
  the row. Reconciliation is part of admission/queue work.
- Identities are role strings until the identity contract (DeFiScoring/website#1072)
  lands; authentication of the caller happens in the Worker (INT-013/INT-014),
  not here.
- Bucket lock, retention and D1 grants are infrastructure actions for the owner.

## Dependencies

- DeFiScoring/website#1069: INT programme and architecture.
- DeFiScoring/website#1072: identity contract (`collector`, `processor`, `reviewer`, `release`, `sync`).
- DeFiScoring/website#1081 (INT-013) and DeFiScoring/website#1082 (INT-014): authenticated Worker ingest that calls `put`.
- DeFiScoring/website#1087 (INT-019): D1 schema for the manifest tables.
- DeFiScoring/website#1085, DeFiScoring/website#1086: queue processing and signatures that consume `read`.
