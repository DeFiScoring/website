# Intel service identities and secrets (INT-004, #1072)

Status: **proposed**. Claimed by session `DFS-20261219-INT-S02`. Audited on
`main` `0fb0165a`; no intel identity existed there.

| | |
|---|---|
| Contract | `tools/intel/contracts/identities.v1.json` (schema `intel.identities`, version 1) |
| Module | `tools/intel/lib/identities.mjs` (pure; imports nothing from `worker/`) |
| Scanner | `node scripts/intel-secret-scan.mjs` |
| Tests | `node test/intel-identities.mjs` |

This covers the internal Local AI Engineering Intelligence system only. It is
not a customer-facing feature, and it reuses nothing from the production
Worker's identity code (`worker/lib/request-identity.js`, `worker/lib/admin.js`).
That keeps the two separate: no intel identity can name a production Worker,
database, environment or secret, and no production identity appears here.

## Identities

| Identity | Principal | Does | Never |
|---|---|---|---|
| `collector` | trusted GitHub Actions job on the default branch | submits CI artifacts with digests | reads anything back, admits, signs |
| `processor` | the intel Worker's own bindings (no shared secret) | verifies, quarantines, queues, writes metadata and artifacts | admits, signs, reads releases |
| `reviewer` | named human approver of a protected GitHub environment | reads quarantine and candidates, records admission decisions | submits, stores, signs, publishes |
| `release` | GitHub Actions job in a protected environment | builds, signs and publishes releases and revocations | submits, admits |
| `sync` | local synchronization client | reads signed releases and revocations | writes anything |

## Permission matrix

Rendered from the contract by `permissionMatrixMarkdown`; the test fails if this
table and the contract differ. Everything not marked `allow` is denied.

<!-- intel-permission-matrix:start -->
| Action | Resource | collector | processor | reviewer | release | sync |
| --- | --- | :---: | :---: | :---: | :---: | :---: |
| `ingest.submit` | `ingest-endpoint` | allow | — | — | — | — |
| `quarantine.write` | `quarantine` | — | allow | — | — | — |
| `quarantine.read` | `quarantine` | — | allow | allow | — | — |
| `queue.produce` | `work-queue` | — | allow | — | — | — |
| `queue.consume` | `work-queue` | — | allow | — | — | — |
| `metadata.write` | `metadata-db` | — | allow | — | — | — |
| `metadata.read` | `metadata-db` | — | allow | allow | allow | — |
| `artifact.write` | `artifact-store` | — | allow | — | — | — |
| `artifact.read` | `artifact-store` | — | — | allow | allow | — |
| `admission.decide` | `admission` | — | — | allow | — | — |
| `admission.read` | `admission` | — | — | allow | allow | — |
| `release.build` | `release-manifest` | — | — | — | allow | — |
| `release.sign` | `release-manifest` | — | — | — | allow | — |
| `release.publish` | `release-channel` | — | — | — | allow | — |
| `release.read` | `release-channel` | — | — | — | — | allow |
| `revocation.publish` | `revocation-list` | — | — | — | allow | — |
| `revocation.read` | `revocation-list` | — | — | — | — | allow |
<!-- intel-permission-matrix:end -->

Separation of duties (the validator refuses a contract in which one identity
holds both): `ingest.submit`/`admission.decide`, `ingest.submit`/`release.sign`,
`admission.decide`/`release.sign`, `quarantine.write`/`admission.decide`,
`artifact.write`/`release.sign`. `sync` is read-only.

## How a request is decided

`authorize(contract, request, { now, revocations })` denies unless every step passes,
in this order. The reason codes are fixed (`REASONS`):

1. Well-formed request (`identity`, `action`, `resource`, `environment` strings), else `malformed-request`.
2. Known identity (`unknown-identity`), not revoked as a whole (`identity-revoked`).
3. Known action (`unknown-action`).
4. Neither the resource nor the environment is a production name (`production-resource`):
   Worker `defiscoring`, D1 `defi_health`, environments `production`,
   `pages-preview`, `pages-production`, `github-pages`.
5. Environment is one of `intel-local`, `intel-staging`, `intel-production` (`environment-not-intel`).
6. Resource starts with `intel-` (`production-resource`) and is of the class the
   action acts on: `intel-<class>` or `intel-<class>-<suffix>` (`resource-mismatch`).
7. The identity holds the action (`not-granted`).
8. For an identity with credentials: a declared credential name and a key id
   (`credential-missing`, `credential-mismatch`); the key id is not revoked
   (`key-revoked`); its issue time is known (`credential-age-unknown`) and it
   is younger than `rotation_max_days` (`credential-expired`).

Decisions are logged only through `decisionLogLine`. It writes the decision, the
reason, the identity, action, resource and key id. It never writes a credential
value, a token or a signature.

## Secrets: names and stores

No secret value is in the repository, in a test fixture, or in a log. The
contract holds names; the validator refuses any `value`, `secret`, `token`,
`password`, `private_key`, `key_material`, `plaintext` or `pem` field, and
any string shaped like a secret. Test values are built at run time.

| Credential | Identity | Holder store | Verifier | Rotate within | Overlap |
|---|---|---|---|---|---|
| `INTEL_COLLECTOR_SIGNING_KEY` | collector | GitHub environment secret, `intel-collector` | Cloudflare Worker secret `INTEL_COLLECTOR_VERIFY_KEYS` on `intel-ingest` and `intel-engine`, which verifies again | 90 days | 7 days |
| `INTEL_REVIEWER_TOKEN` | reviewer | GitHub environment secret, `intel-review` | Cloudflare Worker secret `INTEL_REVIEWER_TOKEN_HASHES` on `intel-engine` (format: `tools/intel/lib/token-list.mjs`) | 30 days | 3 days |
| `INTEL_RELEASE_SIGNING_KEY` | release | GitHub environment secret, `intel-release` | public keys `INTEL_RELEASE_PUBLIC_KEYS` in the release trust root (INT-027) | 180 days | 14 days |
| `INTEL_SYNC_TOKEN` | sync | supplied at run time by the operator (open decision #1096) | Cloudflare Worker secret `INTEL_SYNC_TOKEN_HASHES` on the release Worker (`tools/intel/worker/release.js`, not deployed; format: `tools/intel/lib/token-list.mjs`) | 30 days | 3 days |

`processor` has no shared secret: its capabilities are the intel Worker's
bindings, which INT-003 (#1071) restricts to an allowlist.

Production secrets (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_PAGES_API_TOKEN`,
`ATTEST_HEARTBEAT_URL`) are never reused; the validator refuses those names.

## Rotation

Each credential is addressed by a key id; verifiers accept a list of key ids.

1. At `rotation_max_days - overlap_days`, `credentialStatus` reports `rotate-now`.
2. Issue a new key id; add its verifier entry (`wrangler secret put` on the
   intel Worker, or the release trust root for public keys) **before** the holder changes.
3. Replace the holder's GitHub environment secret with the new key.
4. After the overlap, remove the old key id from the verifier.
5. A key past its `not_after` is refused, and no verifier accepts a longer window
   than `rotation_max_days` plus `overlap_days`: `validateKeyring` refuses a whole
   keyring with such an entry (an identity without a credential may have at most
   `max_rotation_days`), and the token lists do the same. A reviewer's token is
   refused already at `rotation_max_days` (`credential-expired`) for a decision.

The issue time of each key id is operational state held with the verifier, not
in the repository.

## Revocation

What works is the entry's `status` in the Worker secret that verifies it:

| To revoke | Set `status` to `revoked` in | On |
|---|---|---|
| a collector key | `INTEL_COLLECTOR_VERIFY_KEYS` | `intel-ingest` **and** `intel-engine` |
| a reviewer's token | `INTEL_REVIEWER_TOKEN_HASHES` | `intel-engine` |
| a sync token | `INTEL_SYNC_TOKEN_HASHES` | the release Worker (not deployed) |

- **One key:** set its status, then rotate the holder. Do not remove the last
  entry: an empty token list, like a malformed one, answers 503.
- **A whole identity:** set the status of every one of its entries.
- `authorize` also accepts a `revocations` list (`identity-revoked`,
  `key-revoked`), but no Worker loads one. Adding an entry to it anywhere stops
  nothing.
- **Signing key compromise:** revoke the key, then publish a revocation notice
  for every release it signed (INT-029, #1097).

## Owner actions (none taken by this change)

Nothing here creates, reads or rotates a live identity or secret. When INT-002
(#1070) has provisioned the intel resources, the owner:

1. Creates GitHub environments `intel-collector`, `intel-review` and
   `intel-release` with required reviewers and the default branch as their only
   deployment branch.
2. Generates each key outside the repository and stores the values in those
   environment secrets and in the intel Worker's secrets.
3. Records each key id and issue time with the verifier.

## Dependencies and limits

- INT-001 (#1069) is the architecture and threat model. This contract follows
  the flow named there (Actions → collector → Worker → quarantine → D1/Queues →
  admission → signed releases → local sync) and is to be reconciled with its ADR.
- INT-003 (#1071) enforces binding allowlists for `processor`.
- INT-013 and INT-018 (#1081, #1086) check the signature, replay and the
  submitting identity at the ingestion route. They do not call `authorize`; only
  a reviewer's decision does (`tools/intel/lib/knowledge.mjs`). INT-026 (#1094) extends reviewer
  separation of duties to named people.
- Limits: the module decides; it does not authenticate. Verifying a signature or
  token and resolving it to `{ identity, credential }` belongs to INT-013/INT-018.
