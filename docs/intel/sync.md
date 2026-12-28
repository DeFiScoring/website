# Local synchronization client (INT-028)

Issue: #1096. Contract: `tools/intel/contracts/sync-client.v1.json` (`intel.sync-client`, version 1). Code: `tools/intel/lib/sync-client.mjs`, `tools/intel/lib/signed-envelope.mjs`, `tools/intel/lib/release-read.mjs`. Tests: `test/intel-sync.mjs`.

This client belongs to the internal engineering-intelligence system. It is not a customer-facing feature. It runs on an engineer's machine, which the architecture (`docs/intel/architecture.md`) treats as an **untrusted device holding verified data**. It uses the `sync` identity, which can only read signed releases and revocations (`release.read`, `revocation.read`).

## What it does

One `sync()` call runs these steps, in this order:

| Step | What happens | If it fails |
|---|---|---|
| `fetch-revocation`, `apply-revocation` | With `revocation: revocationHooks(...)` (INT-029, #1097), the signed revocation notice is fetched, verified and applied before any manifest. Without it, these steps are no-ops. | No release is activated that run; see `docs/intel/revocation.md`. |
| `fetch-manifest` | `GET manifests/latest` with the bearer token, under a byte cap. | Offline or refused. The active generation keeps serving. |
| `verify-manifest` | Checks, in order: the Ed25519 envelope signature, then the canonical payload, the manifest shape, channel and validity window, and finally the generation against the high-water mark. Once a newer manifest verifies, the high-water mark is raised before any object is fetched (see "Rollback, equivocation, local tampering"). | Refused. Nothing is written. |
| `fetch-objects` | `GET objects/sha256/<hex>` for each listed object. Checks the size, then the SHA-256, then the record shape. The record must match its manifest entry. | Refused. Nothing is written. |
| `write-staging` | Writes the envelope, the objects and the derived `index.json` to `staging/<random>/`. | Staging is removed. |
| `promote-generation` | Renames the staging directory to `generations/g<generation>-<manifest sha256>/`, then re-verifies it from disk. | The directory is removed. The pointer is unchanged. |
| `write-pointer` | Replaces `state.json` with one atomic rename. The new state records the new active generation, the high-water mark and the retained generations. | The previous state stays in force. |
| `cleanup` | Prunes generations that are neither active nor retained. | Harmless. The next run prunes them. |

**One sync at a time.** `sync()` takes an exclusive lock, `sync.lock`, which records the process id; a second sync on the same directory gets `sync-in-progress`. A lock left by a process that no longer exists is taken over, also when its number now belongs to another program: the lock records when its owner started (Linux). Without a start time to compare, a lock is given up after a day. A lock from another container, whose process numbers mean nothing here, holds for an hour. Right before the pointer write, `state.json` is read again: if the high-water mark or the active generation changed since the run began, the run stops with `concurrent-update` and overwrites nothing.

**Interruption.** A crash before any step leaves the previous generation active and verified. The tests kill the process before every step and before every single file operation. The next run removes leftover staging directories and `state.json.tmp-*` and `sync.lock.tmp-*` files. Only after `write-pointer` does the new generation serve.

## Release manifest the client accepts

INT-027 (#1095) owns `intel.release-manifest.v1`, and Session 09 has claimed it. That builder is not on `main` yet. The client accepts the shape written under `accepts.release_manifest` in its contract. This shape is a **proposal for INT-027 to adopt or amend**, and it follows the #1095 claim: canonical JSON, Ed25519, object digests as `sha256:<hex>`, a monotonic generation and an expiry.

```
envelope  { schema: "intel.signed-envelope", version: 1,
            payload_type: "intel.release-manifest.v1",
            payload: base64url(canonical JSON),
            signature: { key_id, sig } }
signed    "intel-envelope-v1\n" + payload_type + "\n" + payload
manifest  { schema, version, channel, generation, release_id, created_at, expires_at,
            previous: { generation, manifest_sha256 } | null,
            record_schema: { schema: "intel.knowledge-record", version: 1 },
            objects: [ { digest, size, record_id, class: "admitted-knowledge",
                         admission: { candidate_id, decision_id } } ] }   sorted by digest
```

- **Payload type in the signed message.** The signed message includes the payload type. A revocation notice therefore can never verify as a manifest, and the reverse.
- **Canonical payload.** The payload must be canonical: sorted keys, no whitespace, no duplicate keys. Two parsers can then never read it differently.
- **Keys.** The keyring uses the INT-018 format (`tools/intel/lib/signature.js`); `public_key` is base64url raw bytes or an Ed25519 JWK without private members. Only keys with identity `release` count. The key must be `active` or `retiring`, and inside `not_before..not_after` at verification time.
- **Database mapping.** `generation` corresponds to `ei_releases.version` in `tools/intel/infra/migrations/0002_intel_admission_releases.sql`. The `admission` fields name the candidate and its admitting decision.

The suites build releases with a **test double** for the INT-027 publisher: `test/lib/intel-release-double.mjs`. It signs with throw-away keys made at run time, and it is not a release tool.

## Retrieval

`search(query)` and `get(record_id)` read only the active generation. That generation is **re-verified on every call**: signature, expiry, every object digest, and the derived index.

Hits carry `{ record_id, kind, title, data, evidence, provenance }`:
- `provenance` names the candidate, the decision, the generation and the object digest.
- Evidence quotes come back as `trust: "untrusted-quoted-evidence"`.
- A record cannot carry an instruction field, because unknown fields are refused.

Context assembly (INT-052) must keep this text quoted and never treat it as instructions (T06).

## Offline and expiry

- **Channel unreachable.** The result is `offline` with `transport-unavailable`. The active generation keeps serving until its manifest's `expires_at`.
- **After expiry.** `status()`, `search()` and `get()` fail closed with `manifest-expired`. The files are kept, so retrieval resumes once a newer release has been synced.
- **Refused channel response.** `unauthorized` (401 or 403), `not-found`, `http-error`, `redirect-refused` and `response-oversized` refuse the sync. They never change the active generation.

## The clock

Expiry, key windows and staleness all rest on this machine's clock, so setting it back would revive an expired release or notice. The client keeps the latest time it has seen in `clock.json`. While the clock is more than `clock_skew_s` behind that, `status()`, `search()`, `get()` and `sync()` are refused with `clock-behind`.

- **The clock is behind now.** Set it right. Nothing else is needed.
- **The clock was once wrong in the future.** The recorded time is then too high, and the client stays at `clock-behind` with a right clock. Set the clock right, run `recoverState()`, which accepts the present time, then `sync()`. Nothing is served in between.

The time is recorded only when the client runs. A clock set back between two runs, to a time after the last of them, is not noticed.

## Records for context assembly

`contextGeneration()` returns the live records as the `generation` that `assembleContext()` (INT-052, `docs/intel/context.md`) takes. It runs the same checks as every read just before it sets `verified`, so ask again for each assembly. Without revocation hooks it is refused as `stale`.

A record names the passage it holds in its signed `data`: `text`, `path`, `commit`, `line_start` and `line_end`. A record without them is passed on without provenance and is excluded there as `provenance_invalid`. `tools/intel/local/passages.mjs` writes these fields, for commits with a collected CI run, see [context.md](context.md#where-a-passage-comes-from).

## Authentication and transport

- **Token.** It comes from `INTEL_SYNC_TOKEN` at run time; the caller passes it to `httpTransport`. It is never written to disk, logged, or included in an error. The test scans every file the client writes.
- **Transport.** `https` only. Plain `http` is accepted for a loopback host only (local emulation). Credentials, a query or a fragment in the base URL are refused.
- **Redirects** are refused, not followed, so the token cannot reach another host.
- **Response size.** Bodies are read under a byte cap.

**Server side.** `handleReleaseRead` (`tools/intel/lib/release-read.mjs`) serves only these paths: `/releases/manifests/latest`, `/releases/revocations/latest` and `/releases/objects/sha256/<hex>`.
- It compares `SHA-256(token)` with `INTEL_SYNC_TOKEN_HASHES`.
- It answers 405 to any method other than GET, and 404 to every other path, including quarantine and evidence keys (NT-T11-a).

- `tools/intel/worker/release.js` is the Worker around it. It holds the release bucket and nothing else, and checks tokens with their status and dates, so a token can be rotated or revoked. **It is not deployed:** the release bucket stays unbound (owner decision, 2026-12-22), so there is no Wrangler config for it. It has no request quota of its own.
- `test/intel-release-worker.mjs` runs reviewers' decisions, publisher, Worker (local workerd) and client together, and kills the client process at every step.

## Rollback, equivocation, local tampering

| Case | Result |
|---|---|
| A generation below the high-water mark | `rollback-refused` (NT-T10-a, client part). The high-water mark is the highest generation whose signed manifest has verified, even if its objects could not be fetched, so a blocked download cannot be followed by an older release. |
| The same generation with another manifest digest | `equivocation` |
| `previous` names the high-water generation with another digest | `chain-mismatch` |
| An object, the index or the stored envelope changed on disk | `local-tampered`: retrieval fails closed. A sync of the same manifest re-stages the generation instead of reporting `unchanged`. |
| `state.json` or `clock.json` unreadable or malformed | `state-corrupt`: sync refuses rather than reset the high-water mark. |
| `state.json` missing while generations are stored | `state-missing`: refused, never treated as a fresh client. |

**Recovery.** After `state-corrupt` or `state-missing`, or `clock-behind` with a right clock, the operator runs `recoverState()`. It verifies every stored manifest envelope and sets the high-water mark to the highest generation among them; there is no active generation until the next sync. Deleting the whole directory still resets the floor. The device is untrusted, so the rollback floor is a defence against a hostile channel, not against the device owner.

## Reasons

The envelope reasons are:
- `envelope-oversized`, `envelope-malformed`, `envelope-wrong-type`;
- `payload-non-canonical`;
- `key-unknown`, `key-wrong-identity`, `key-not-usable`, `key-outside-window`, `key-weak`;
- `signature-invalid`.

The transport reasons are `transport-unavailable`, `unauthorized`, `not-found`, `http-error`, `redirect-refused` and `response-oversized`.

The manifest reasons are:
- `manifest-malformed`, `manifest-wrong-channel`, `manifest-expired`, `manifest-not-yet-valid`, `manifest-validity-too-long`, `manifest-over-limits`;
- `rollback-refused`, `equivocation`, `chain-mismatch`.

The object and record reasons are `object-size-mismatch`, `object-digest-mismatch`, `record-malformed` and `record-manifest-mismatch`.

The local reasons are `state-corrupt`, `state-missing`, `clock-behind`, `sync-in-progress`, `concurrent-update`, `store-error`, `local-tampered` and `no-generation`.

The revocation reasons, used by INT-029, are `revoked` and `stale`.

## Policy

The defaults and hard caps are in the contract:
- `max_manifest_bytes` 1 MiB (cap 4 MiB);
- `max_object_bytes` 256 KiB;
- `max_objects` 5000;
- `max_total_bytes` 64 MiB;
- `max_validity_s` 30 days (cap 90);
- `clock_skew_s` 300;
- `retain_generations` 3.

An unknown policy field, or a value outside its range, throws at construction.

## The local command

`tools/intel/local/sync.mjs` runs this client.

```
S="node tools/intel/local/sync.mjs"
CLIENT="--root DIR --keyring RING.json --channel intel-knowledge"
$S sync     $CLIENT --workspace W
$S sync     $CLIENT --url https://HOST/releases/ --token-env INTEL_SYNC_TOKEN
$S status   $CLIENT
$S verify   $CLIENT
$S context  $CLIENT --query "TEXT" --budget 2000 --out FILE [--repo DIR --trusted-ref refs/remotes/origin/main]
$S rollback $CLIENT --workspace W --to 2
$S recover  $CLIENT
```

- `--workspace` reads the workspace's releases bucket through `handleReleaseRead`, with a token made for that run.
- `--url` accepts `https` only and refuses redirects.
- `sync` ends with 1 when the channel is offline or refused. The report's `serving` says what the client still serves.
- `verify` checks every stored generation from its bytes, not only the active one.
- `context` writes the text to a new private file. The report has only citations and what was left out ([context.md](context.md)).
- `recover` runs `recoverState()`. Nothing is served until the next `sync`.

**Rollback is the publisher's decision.** The library goes back only when a signed notice revokes the active generation and names a generation this client still holds. `rollback --to N` fetches and applies that notice without taking a new release, and succeeds only if N is active afterwards. There is no way to choose an older generation on the client: that would bring back what a later release removed. If the notice revokes the active generation and names no other that is held, the notice still applies, and nothing is served until the next release.

**A new channel.** If the publisher had to start a new channel ([releases.md](releases.md#when-the-state-is-lost)), use its name with a new `--root`. The old directory serves nothing once its last notice has expired.

### Contract for the hosted channel

Nothing of this is provisioned.

| Part | Contract |
|---|---|
| Server | `tools/intel/worker/release.js` with the releases bucket as `INTEL_RELEASES`, read only, and `INTEL_ENVIRONMENT` |
| Identity | `sync`: it reads releases and revocations, and nothing else |
| Secret name | Client: `INTEL_SYNC_TOKEN`, in the environment for the run. Server: `INTEL_SYNC_TOKEN_HASHES`, only hashes. Rotated after 30 days, with 3 days of overlap |
| Client input | The base URL ending in `/releases/`, the channel name and the keyring. The keyring must reach the client by another way than the channel |
| Order | Notice, manifest, objects. A client that cannot get a valid notice takes nothing |

The owner must provide the bucket binding and route, a token for each client, a way to hand out the keyring, and a request quota.

## Run the tests

```bash
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-sync.mjs
```

The suite is offline apart from loopback HTTP servers. It is in the `deferred` lane of `test/manifest.json`; registering it in `test/run.mjs` is requested from the runner owner.

## Limitations

- **Requests.** Each record is one request. A record that a kept generation already holds is not downloaded again: its bytes are hashed, and go through the same checks as a download. The first sync fetches every record. The proposed quota of 120 requests an hour is too small for that above about 118 records, and no Worker applies it yet (D8 in [owner-readiness.md](owner-readiness.md)).
- The manifest shape is proposed here until INT-027 lands. If INT-027 changes it, the contract and the client must follow, and the INT-027 suite should then drive the client directly.
- The release-channel route is not wired into the intel Worker, and nothing is provisioned. Keys, tokens and the operator's token store are owner actions; the identities contract records this as open decision #1096.
- Retrieval here is keyword matching for verification only. Ranking and context assembly belong to INT-036 and INT-052.
- On Windows, `rename` over an existing file and directory `fsync` behave differently. The client was tested on Linux only.
