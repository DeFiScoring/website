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

Every field is validated strictly; unknown fields are rejected. The provenance
object is read once into a snapshot of its own, enumerable, string-keyed data
properties, and only the snapshot is validated and stored. Getters, symbol keys,
non-enumerable or inherited properties (including a polluted
`Object.prototype`), class instances and Proxies whose traps throw are
`invalid_provenance`. No string field may contain a control character
(U+0000 to U+001F, U+007F to U+009F). `expect` on read follows the same rules
(`invalid_expect`).

| Field | Rule |
| --- | --- |
| `repository` | `owner/name`; name not `.`/`..` and no `..` |
| `commit` | 40 lowercase hex characters |
| `workflow` | 1 to 200 of `A-Za-z0-9 _./()-`, no leading or trailing space |
| `run_id` | positive integer (number or decimal string); stored as a string |
| `run_attempt` | integer 1 to 1000 (no string coercion) |
| `artifact` | 1 to 128 of `A-Za-z0-9_.-`, not starting with `.`, no `..` |
| `collector` | collector instance id, `^[a-z0-9][a-z0-9_.-]{0,63}$`; must equal the caller identity's `id` (`collector_mismatch`) |
| `declared_digest` | optional `sha256:<hex>`; must equal the computed digest |

A provenance row is distinct per `(digest, repository, commit, run_id,
run_attempt, artifact)`. Its id is `prov_` plus the first 32 hex characters of
the SHA-256 of `JSON.stringify([hex, repository, commit, run_id, run_attempt,
artifact])` (`run_id` as a string, `run_attempt` as an integer), so the same
upload always yields the same id and no two tuples share an encoding. The same
tuple arriving with a different `workflow` or `collector` is refused as
`provenance_conflict` rather than merged.

Concurrent writers: D1 enforces the primary key and the unique tuple. If
`insertProvenance` (or `putObjectRow`) fails, for example with
`UNIQUE constraint failed` because another request inserted the same row first,
quarantine re-reads the rows: an equal row is an idempotent success
(`provenance_created: false`), a different `workflow` or `collector` is
`provenance_conflict`, and no row at all is `store_error`.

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
`collector`, `processor`, `reviewer`, `release`, `sync`.

Both `put` and `read` take an identity object `{ role, id, ...extra }`:

- It must be a plain object whose properties are own, enumerable data
  properties. A bare role string, a missing identity, an array, a getter or a
  throwing Proxy is `invalid_identity`.
- `role` must be one of the identities above (`denied` otherwise).
- `id` must match `^[a-z0-9][a-z0-9_.-]{0,63}$` (`invalid_identity`).
- For `quarantine.write`, `provenance.collector` must equal `id`
  (`collector_mismatch`).
- Extra keys (for example a reference to the authenticated credential) are
  allowed. `authorize` receives a frozen snapshot of the identity, never the
  caller's object.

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

**`authorize` must bind the declared identity to the authenticated principal.**
Rules 2 and 4 are applied to the *declared* `role`, because this module does not
authenticate anyone. The Worker's `authorize` must derive the principal from
authentication (INT-013/INT-014) and return `true` only when that principal's
role and id equal `identity.role` and `identity.id`. An authorizer that only
checks "is this a valid credential" lets a `sync` credential declare
`role: "processor"` and read quarantine; `test/intel-quarantine.mjs` (R7)
demonstrates exactly that, alongside a binding authorizer that refuses it.

`defaultQuarantinePolicy` implements the table and can be passed as `authorize`
in tests and local emulation; it does not authenticate and is not suitable as the
production authorizer.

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

On any failure no bytes and no provenance are returned. The object is fetched
from the store once; its bytes are copied once and that same copy is hashed,
verified and returned, so an adapter cannot swap the bytes after verification.

## Input handling and errors

- `bytes` must be a `Uint8Array` or `ArrayBuffer` that is not backed by a
  `SharedArrayBuffer`; other typed arrays, `DataView`, Proxies and look-alike
  objects are `invalid_bytes`. The body is copied once on entry; only the copy is
  hashed and stored, so the caller mutating its buffer mid-put has no effect.
- `put` and `read` never throw and never reject, whatever the arguments
  (including `put()`, `put(null)`, throwing getters, throwing clocks and
  adapters).
- `store_error` carries one fixed `detail`: `adapter_error` (an adapter threw),
  `clock_error` (`now()` threw or did not return a non-empty string),
  `create_refused` (the create-only put was refused and no object is present),
or `internal_error` (anything else). Adapter error text is
  never returned. Pass `log` to `createQuarantine` to receive
  `{ event: "store_error", op, error }` with the raw error; a throwing `log` is
  ignored.
- `createQuarantine` throws only on misconfiguration: missing adapters,
  `maxBytes` that is not a safe integer from 1 to 512 MiB (`RangeError`), or a
  non-function `now` or `log` (`TypeError`).

## Incidents

`recordIncident` receives `{ kind, digest, key, detail, recorded_at }`, never
bytes. `detail` is a fixed sentence. Recorded kinds: `digest_mismatch`,
`collector_mismatch`, `immutable_conflict`, `missing`, `unregistered`,
`tampered`, `metadata_mismatch`. `not_found` and input-validation failures are
not incidents. A failing `recordIncident` does not change the result.

## Failure reasons and operator actions

| Reason | Meaning | Operator action |
| --- | --- | --- |
| `denied` | Identity unknown, no authorizer, or action outside the role | Check the caller's identity and the authorizer wiring; never widen the role table to fix a caller |
| `local_client_denied` | A local client (`sync`) asked for quarantine | Expected; local clients use signed releases. Investigate if seen from a pipeline component |
| `invalid_identity` | Identity not a plain `{ role, id }` object, or `id` missing or malformed | Fix the caller's identity wiring; role strings are no longer accepted |
| `invalid_provenance` | Provenance failed the contract (detail names the field) | Fix the collector payload; do not relax the contract |
| `invalid_bytes` | Body was not a `Uint8Array`/`ArrayBuffer`, or was backed by shared memory | Fix the caller |
| `invalid_digest` | Read digest not `sha256:<64 lowercase hex>` | Fix the caller; repeated traversal-shaped input is worth a security look |
| `invalid_expect` | `expect` has unknown, empty or mistyped fields | Fix the caller |
| `too_large` | Body over the limit (default 50 MiB) | Split the artifact or agree a new limit in the contract |
| `digest_mismatch` | Collector's declared digest differs from the computed one (incident) | Treat as corruption in transit; re-run the collector, do not retry blindly |
| `collector_mismatch` | `provenance.collector` differs from the caller's id (incident) | Possible spoofing; check the collector credential |
| `immutable_conflict` | Other bytes found under a digest key during create (incident) | Incident: freeze writes, compare the stored object with the run's artifact, check bucket lock |
| `provenance_conflict` | Same run tuple re-sent with a different workflow or collector | Investigate the run; the first record stands |
| `not_found` | Neither object nor manifest row | Nothing was quarantined under this digest |
| `missing` | Manifest row present, object absent (incident) | Incident: object deleted or lost; restore from the run artifact if still retained, never re-create from another source |
| `unregistered` | Object present without a manifest row (incident) | Incident: something wrote outside quarantine; do not admit |
| `tampered` | Stored bytes, or the manifest row, disagree with the digest (incident) | Incident: preserve the object for analysis, block admission of the digest, check bucket lock and access logs |
| `metadata_mismatch` | Object metadata digest differs from the key (incident) | Incident: treat as tampering |
| `provenance_mismatch` | No recorded row matches the expected provenance, or none recorded | Admission must refuse; check which run actually produced the bytes |
| `store_error` | Object store, manifest or clock failed; `detail` is a fixed code, never adapter text | Retry later; no partial success is reported. Read the raw error from the `log` sink |

## Limitations

- In-memory adapters only. The R2 adapter (`r2Objects`) is a thin shape mapping;
  whether the R2 binding honours `onlyIf: { etagDoesNotMatch: "*" }` on `put`
  must be confirmed in the Worker integration (INT-013, DeFiScoring/website#1081).
  The module's read-back verification catches an adapter that does not.
- A create followed by a failed manifest write leaves an object without a row
  (`unregistered` on read) until the same upload is retried, which completes
  the row. Reconciliation is part of admission/queue work.
- The identity shape `{ role, id }` is local to this contract until the identity
  contract (DeFiScoring/website#1072) lands; authentication of the caller, and
  binding the declared role and id to it, happen in the Worker's `authorize`
  (INT-013/INT-014), not here.
- Existence checks use `get`, not `head`: every path that finds an object also
  needs its bytes to verify them, so `head` would add a round trip.
- Bucket lock, retention and D1 grants are infrastructure actions for the owner.

## Dependencies

- DeFiScoring/website#1069: INT programme and architecture.
- DeFiScoring/website#1072: identity contract (`collector`, `processor`, `reviewer`, `release`, `sync`).
- DeFiScoring/website#1081 (INT-013) and DeFiScoring/website#1082 (INT-014): authenticated Worker ingest that calls `put`.
- DeFiScoring/website#1087 (INT-019): D1 schema for the manifest tables.
- DeFiScoring/website#1085, DeFiScoring/website#1086: queue processing and signatures that consume `read`.
