# Knowledge revocation and rollback propagation (INT-029)

Issue: #1097. Contract: `tools/intel/contracts/revocation-notice.v1.json` (`intel.revocation-notice.v1`). Code: `tools/intel/lib/revocation.mjs`, applied by the INT-028 client (`docs/intel/sync.md`) through `revocationHooks()`. Tests: `test/intel-revocation.mjs`.

This is part of the internal engineering-intelligence system. It is not a customer-facing feature.

## The notice

The `release` identity (grant `revocation.publish`) signs one notice. It is published at `revocations/latest` in the same signed envelope as a manifest, with payload type `intel.revocation-notice.v1`. A signature over a manifest therefore never verifies as a notice.

```
{ schema: "intel.revocation-notice", version: 1, channel,
  sequence, previous_notice_sha256, issued_at, expires_at, min_generation,
  revoked_generations: [ { generation, reason_code } ],
  revoked_records:     [ { record_id, digest | null, reason_code } ],
  rollback_to: { generation, manifest_sha256 } | null }
```

- **Cumulative.** Every notice lists every earlier entry. A client that missed notices is correct after reading the latest one.
- **Chained.** Sequence `n + 1` names notice `n` in `previous_notice_sha256`. `min_generation` never goes down.
- **Record entries.** `digest` revokes one version of a record. `null` revokes every version of that record id.
- **`rollback_to`.** It must be at least `min_generation` and not revoked.
- **Reason codes:** `poisoned`, `secret-leak`, `rights-withdrawn`, `incorrect`, `superseded`, `compromised-key`, `other`.

Publisher helpers (pure; the private key is passed in and never stored):
- `buildNotice()` builds the next notice. It keeps earlier entries, and adds the dependents of newly revoked records.
- `signNotice()` signs it.
- `dependentClosure()` and `admissionPlan()` list the records whose `depends_on` reaches a revoked one, and the INT-025 candidates to move to `revoked`.

## What the client does

1. **First.** Before it looks at any manifest, the client fetches and verifies the notice. If the notice cannot be fetched, the run is `offline` or refused, and **no release is activated**. Someone who blocks only the revocation path cannot push a release past it. A client that has never applied a notice serves nothing.
2. **Succession.** The client refuses:
   - a lower sequence: `notice-rollback`;
   - the same sequence with other bytes: `notice-equivocation`;
   - a broken chain: `notice-chain-mismatch`;
   - a dropped entry: `notice-drops-entry`;
   - a lowered `min_generation`: `notice-min-generation-lowered`.
3. **Records.** Revoked records leave retrieval at once, together with every record whose `depends_on` reaches one transitively (or reaches a record missing from the generation). No new release is needed: the active generation stays and the sync reports `unchanged`.
4. **Generations.** A revoked generation, or one below `min_generation`:
   - is dropped from the retained list, and its directory is pruned;
   - if it is the active one, the client rolls back to `rollback_to` when that generation is retained locally and verifies. Otherwise it **fails closed** with `revoked`. It never downloads an older generation to roll back to.
   - A newer generation that is not revoked activates later, and clears the fail-closed state. A client that has already failed closed also rolls back when a later notice names a retained `rollback_to`.
5. **New manifests.** A manifest that is not already active is refused with `revoked` if it is revoked, below `min_generation`, or lists revoked content. Revoked bytes therefore never reach a client that does not hold them.
6. **Staleness.** Once the applied notice passes `expires_at`, retrieval fails closed with `stale` until a fresh notice is applied. An expired notice from the channel is refused with `notice-expired`.
7. **Local state.** The applied notice is kept as its signed envelope (`revocations/notice-<sha256>.json`) and re-verified on every read. `state.json` holds only its digest and the fail-closed flag. Clearing that field gives `stale`, and editing or deleting the file gives `local-tampered`. When `state.json` has lost the applied notice (after `recoverState()` or a local edit), the highest-sequence stored notice with a good signature becomes the floor, also when it has expired or its key was revoked or has ended, so replaying an older notice is refused. `recoverState()` also starts the client failed closed until its next good sync. Deleting the whole client directory resets the floor: a new device is protected from the first notice it applies.

A crash before `fetch-revocation` or `apply-revocation` leaves the previous notice in force, and the next sync applies the new one. A notice file that `state.json` does not name yet counts as not applied.

**A replaced release key.** Once the key that signed the applied notice is revoked in the client's keyring, or its window has ended, nothing is served. The old notice still counts as the floor: its bytes must match the digest in `state.json` and its signature must be that key's, so an edited store gives `local-tampered` as before. The next notice must be signed by a usable key and must succeed the old one: a higher sequence, every earlier entry, the same or a higher `min_generation`. Whoever holds the old key can therefore neither issue a notice nor lower the floor. The current notice signed again by the new key, unchanged, is accepted too.

**Keep an ended release key in the clients' keyring, marked `revoked`.** Do not delete its entry while a client may still hold a notice it signed. Without the entry the client cannot check that notice, so it applies no other one and answers `key-unknown`, also after `recoverState()`. Putting the entry back as `revoked` is enough; it never makes the key usable.

**A damaged stored notice** has the same effect when `state.json` is lost as well: `local-tampered`, and no other notice is applied. Restore the file, or start a new client directory. A new directory has no floor of its own, so check first that the channel serves the newest notice.

## Reasons

- **Notice shape and time:** `notice-malformed`, `notice-wrong-channel`, `notice-expired`, `notice-not-yet-valid`, `notice-validity-too-long`, `notice-over-limits`.
- **Succession:** `notice-rollback`, `notice-equivocation`, `notice-drops-entry`, `notice-min-generation-lowered`, `notice-chain-mismatch`.
- **Channel:** `notice-missing`.
- **Retrieval:** `revoked`, `stale`, `local-tampered`.

Envelope and transport reasons are the INT-028 ones.

## Policy

The defaults, with hard caps in the contract:
- `max_notice_bytes`: 1 MiB;
- `max_notice_validity_s`: 2 days (cap 30). It is also the most a client can go without a fresh notice before failing closed, and the longest a hostile channel can delay a newer revocation by replaying the last applied one;
- `max_entries`: 10000;
- `clock_skew_s`: 300.

## Operations

- **Revoke a record:** publish the next notice with the record (and its dependents; `buildNotice` adds them). Clients drop it at their next sync.
- **Revoke a release:** publish the next notice with the generation and a `rollback_to` that clients retain. Clients keep 3 generations by default. Then publish a new, clean generation.
- **Key compromise:** revoke the generations signed by that key, mark the key `revoked` in the clients' keyring, and publish the next notice and release under a new key. Clients that hold a notice signed by the old key take both at their next sync. Keep the old key's entry in the keyring: without it the stored notice cannot be recognised, and the client stays at `key-unknown`. The keyring change itself is an owner action. If the thief managed to publish before that, clients may hold a very high sequence or generation signed by the old key and answer `notice-rollback` or `rollback-refused`; `recoverState()` clears it, because it counts only what a usable key signed.
- **Keep notices fresh:** publish at least once per validity period, even when nothing has changed. Otherwise clients fail closed as `stale`. This is the "stale clients fail closed" policy.

## Run the tests

```bash
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/intel-revocation.mjs
```

## Architecture reference

The architecture proposal (v1.0, 17 December 2026) numbers this work differently from the GitHub issues. Its section 09 (knowledge admission and local synchronization) and its backlog item INT-016 (local sync: verified generation, offline retrieval and revocation-aware rollback) are covered here by GitHub issues INT-028 (#1096) and INT-029 (#1097). It defines no manifest signing algorithm, release schema or notice schema; those are proposed in `tools/intel/contracts/sync-client.v1.json` and `revocation-notice.v1.json`.

## Release binding

A release is activated only under a notice issued no earlier than the release itself (`created_at` ≤ the applied notice's `issued_at` + `clock_skew_s`); otherwise the sync is refused with `notice-older-than-release` and the previous release stays active. The publisher therefore issues, or re-issues, a notice with every release. This implements the architecture's rule that current revocations override old snapshots (architecture proposal, section 09): a channel that withholds a newer notice cannot also deliver newer releases.

## Limitations

- **Suppression window.** A channel that keeps serving the last applied notice can keep the client on releases created before that notice, so a newer revocation is delayed by at most that notice's validity (default 2 days); after that the client fails closed. Release binding (above) stops newer releases being activated meanwhile. No client can learn of a revocation it never receives; the bound is the notice validity. Proposal to INT-027 (#1095): each manifest also carries `min_revocation_sequence`.
- **Chain across gaps.** `previous_notice_sha256` is checked for sequence `n + 1` only. When a client skips notices, it checks that the new one keeps every earlier entry and does not lower `min_generation`, but not the digests in between. A fork across a gap needs the release key.

- INT-025 (#1093) has not landed. `admissionPlan()` returns the candidates to move to `revoked`, but nothing writes them to `ei_admission_decisions` yet.
- Revoked object bytes remain inside a still-active or retained generation directory until that generation is pruned. They are excluded from retrieval, not erased. For `secret-leak`, also revoke the generation, so its directory is pruned at the next sync.
- No notice is published anywhere, and no key exists. Publishing and key custody are owner actions.
