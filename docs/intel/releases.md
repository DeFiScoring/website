# Intel signed release manifests (INT-027, DeFiScoring/website#1095)

Status: **proposed**. Contract `intel.release-manifest.v1`, version `1`.

This is part of the internal engineering-intelligence system only. It is not customer-facing and holds no customer data. `tools/` is not published by the site build.

- Library: `tools/intel/lib/release-manifest.mjs`. It uses WebCrypto only, so it runs in a Worker and in Node. It has no `node:` import, no network, no clock, and no key generation or storage.
- Offline verifier: `tools/intel/release-verify.mjs`
- Contract: `tools/intel/contracts/release-manifest.v1.json`
- Tests: `test/intel-release-manifest.mjs`. It implements threat `NT-T08-b`. Keys are generated at run time and discarded.

```
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-release-manifest.mjs
node tools/intel/release-verify.mjs --release <envelope.json> --keys <trusted-keys.json> --now <ISO> [--current <current.json>] [--objects <dir>]
```

## What is released

`buildManifest()` reads the INT-025 admission log, which must verify, and releases an item only if all of these hold:

1. its admission record, rebuilt from the verified log, is `admitted`, i.e. approved and not revoked;
2. its last approval carries the current digest and was allowed by the INT-026 reviewer gate (`gates.reviewer = allowed`);
3. its data class is releasable (`ci-public`, `ci-internal` or `knowledge-candidate`);
4. INT-023 usage rights still permit the release uses (default `storage`, `indexing`, `rag`) at `created_at`, so a licence withdrawn after approval excludes it;
5. its object bytes, read through the INT-020 CAS, hash to the approved digest.

After the first release, `previous` also carries the previous manifest itself. Its digest must be the one named (`previous-mismatch`), and the log must still begin with the entries that manifest recorded in `admission_log` (`admission-log-invalid`). A log whose end was cut off verifies on its own, and could hide a revocation. `publishChannel()` makes the same check against the release it publishes.

Everything else is listed in `excluded` with a reason, and nothing is dropped silently:

| Reason | Meaning |
|---|---|
| `unknown-item` | The item is unknown or its media type is invalid. |
| `not-admitted` | The item is in review, rejected or revoked. |
| `not-reviewer-authorized` | The approval never passed the INT-026 gate. |
| `data-class-not-releasable` | The data class may not be released. |
| `rights-not-permitted` | Usage rights no longer permit the release uses. |
| `object-missing` | The object bytes are not in the store. |
| `object-digest-mismatch` | The stored bytes do not hash to the approved digest. |
| `duplicate-item` | The item was listed more than once. |

The build itself fails with `malformed-input`, `admission-log-invalid`, `rights-check-unavailable`, `object-store-unavailable`, `invalid-generation`, `previous-mismatch`, `invalid-window`, `too-many-entries` or `empty-release`.

## The manifest

The manifest is canonical JSON: keys sorted, no whitespace. It has:
- `schema`, `version`, `generation` and `previous` (`{ generation, manifest_digest }`, or `null` for the first release);
- `created_at` and `expires_at` (at most 30 days apart);
- `release_uses`;
- `admission_log` (`{ length, head }`);
- one entry per object: item id, subject id, kind, data class, `digest`, `size`, media type, submitter, reviewer, decision time, and the approving audit entry's `admission_seq` and `admission_hash`.

The entries are sorted by item id. `release_id` is `rel_` plus 32 hex characters of the sha256 of the manifest without it, so it names the content.

**Reproducible.** The same admission log, items, rights answers, objects, generation and window give byte-identical manifests, whatever the input order. Ed25519 signatures are deterministic, so the signed file is identical too. The tests check both.

## Signing

- `signManifest()` signs the canonical manifest bytes with Ed25519 using the `release` identity's `INTEL_RELEASE_SIGNING_KEY` (see `intel.identities.v1`; reviewers cannot sign).
- The envelope is `{ manifest, signatures: [{ alg: "Ed25519", key_id, sig }] }`, and the stored file is its canonical JSON.
- The private key is supplied by the caller as a CryptoKey: in production, the GitHub environment `intel-release`. It is never written, logged or committed.

## Verification

`verifyRelease()` checks, in order:

| Step | Refusal |
|---|---|
| structure | `malformed-envelope`, `unsupported-schema` |
| canonical bytes, when the stored bytes are given; a byte order mark counts as a difference | `non-canonical` |
| every signature is by a trusted key, not revoked at the time of verification, and valid | `untrusted-key`, `key-revoked`, `signature-invalid` |
| release id | `release-id-mismatch` |
| time window, with 5 minutes of clock skew allowed | `not-yet-valid`, `expired` |
| generation against the active release: must be higher, and `previous` must name it | `rollback`, `previous-mismatch` |
| optional live admission check: every entry is still admitted at the same digest | `unapproved-record` |
| optional object check: every object's bytes and size | `object-tampered` |

A revoked key refuses every release it signed, including earlier ones. `created_at` is written by the signer, so it cannot show that a release predates a key's theft. After a key is revoked, publish the current content again under a new key.

It returns `ok` with `release_id`, `generation` and `manifest_digest`. This covers the release side of T08 (NT-T08-b). The client side, which keeps the previous release active after a refusal, is INT-028's NT-T08-a.

The CLI prints one JSON line and exits:
- `0` when the release verifies;
- `1` when it is refused;
- `2` for bad input.

A keys file that holds a private key (`d`) is refused.

## D1

`d1ReleaseRow()` gives the INT-019 `ei_releases` row: id `rel_…`, `version` = generation, `manifest_bucket = 'releases'`, `signer_role = 'release'`, `signer_key_id`, and `manifest_digest`, the hex sha256 of the stored envelope bytes. That row must also exist in `ei_artifacts`.

`ei_release_members` cites `cnd_*` candidate ids and decision row ids. Mapping INT-025 `adm_*` item ids onto those rows is left to the persistence work.

## Releasing from a local workspace

`tools/intel/local/release.mjs` joins the libraries for a [local workspace](local.md).

```
R="node tools/intel/local/release.mjs"
$R keygen --key-out KEYFILE --keyring RING.json --key-id release-local-1 --valid-days 90
PLACE="--workspace W --heads H --state S --keyring RING.json --channel intel-knowledge"
SIGNER="--key-id release-local-1 --key-file KEYFILE --by RELEASER --grants GRANTS.json"
$R publish  $PLACE $SIGNER --valid-days 7 --notice-hours 48 [--item ID]
$R withdraw $PLACE $SIGNER --notice-hours 48 --reason incorrect --record RECORD_ID
$R withdraw $PLACE $SIGNER --notice-hours 48 --reason poisoned --generation 3 --rollback-to 2
$R notice   $PLACE $SIGNER --notice-hours 48
$R status   $PLACE
```

- **Key.** It comes from the file (mode 0600, outside any checkout) or the environment variable (`--key-env`) you name. Only `keygen` makes one. No command prints it. It must match the public key in the keyring.
- **Releaser.** `--by` needs a live grant with the duty `release-signer`. The registry refuses that duty to a reviewer. Whoever reviewed an item cannot sign its release, also not after changing duties. The command has no way to approve anything.
- **Logs.** They must still hold the heads kept in `--heads` ([log-heads.md](log-heads.md)). A log that was cut short releases nothing.
- **State.** `--state` is a directory apart from the workspace. It holds the last release, the last notice and which records were published. A bucket that lost or changed its pointers is refused; `--repair` writes them again.
- **Withdrawals.** A published record goes into the next notice by itself when its admission is revoked or its right ends. Notices are cumulative, so a withdrawn record id never returns. If a right is granted again, propose the passage again from a later commit that has a collected CI run.
- **Notices expire** after 48 hours at most. Then clients serve nothing. Run `notice` before that.
- **Interruption.** The next run looks at what clients can already read and goes on from there. It says so in `interrupted_run`.
- **Not decided here.** A notice hides a record, but only a reviewer can end its admission. `reviewers_must_revoke` lists those items.

`--by` is a name, not a login. On one machine it stops mistakes, not a person who controls the files.

### Contract for the hosted release job

Nothing of this is provisioned.

| Part | Contract |
|---|---|
| Identity | `release`, in the GitHub environment `intel-release`, with required reviewers. It cannot review, and reviewers cannot start it |
| Secret name | `INTEL_RELEASE_SIGNING_KEY`: a private Ed25519 JWK. Its public half is in `INTEL_RELEASE_PUBLIC_KEYS` and in every client's keyring. Rotated after 180 days, with 14 days of overlap |
| Inputs | Read access to the knowledge logs and the evidence bucket; the newest log heads; the reviewers' grant registry; the state of the last run |
| Output | Objects, then the notice, then the manifest, in the releases bucket, through `writeChannel()` |
| State | Kept where the bucket's writer cannot change it, for at least the release validity |
| Order | 1. settle the last run, 2. check the heads, 3. load the logs, 4. build the notice, 5. build, sign and check the release, 6. store the planned state, 7. write the channel, 8. store the state, 9. report the digests |
| One at a time | A concurrency group. The conditional writes refuse a second publisher, too |
| Schedule | A `notice` run at least every 24 hours, so that one failed run does not stop the clients |

The owner must provide the bucket and its binding, the environment and its reviewers, the key pair, the grant of the release signer, the place for the heads and the state, and the validity periods.

## Limitations

- **Nothing hosted publishes.** No job signs with a real key or writes to a hosted releases bucket. That waits on the owner-provisioned resources and the `intel-release` environment (INT-002, INT-005).
- **The local command releases no evidence quotes.** A record with quotes needs someone to vouch for their source, and there is no such input. Passages have no quotes. The CI evidence their approval cites stays in the admission log.
- **The local command does not write the `ei_releases` and `ei_release_members` rows** (see D1).
- **Live admission check is optional.** `isAdmitted` is optional in `verifyRelease` because a local client may not reach the admission log. Revocation reaching clients is INT-029.
