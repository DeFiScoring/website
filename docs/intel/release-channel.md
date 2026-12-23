# Intel release channel publisher (DeFiScoring/website#1095, #1096, #1097)

Internal engineering-intelligence system only. Nothing here is customer-facing, deployed or wired.

`tools/intel/lib/release-publish.mjs` turns a signed INT-027 release into the files the INT-028 client reads. Contract: `tools/intel/contracts/release-channel.v1.json`.

## Why it exists

The two sides were built in parallel and use different formats. A signed INT-027 release handed directly to the client is refused.

| | INT-027 release | INT-028 channel |
| --- | --- | --- |
| Envelope | `{ manifest, signatures[] }` | `intel.signed-envelope` with a typed, encoded payload |
| Items | `entries[]`, by `item_id` | `objects[]`, by `digest`, with a `record_id` |
| Previous | `manifest_digest`, `sha256:<hex>` | `manifest_sha256`, `<hex>` |
| Ids | `adm_<32 hex>` | `cnd_…` and a decision number |
| Object bytes | any bytes | an `intel.knowledge-record` |

INT-027 stays the record of what was approved and why. The channel is the client's view of it.

## Candidate and record

A record names the decision that admitted it, and that decision approves a digest. The approved bytes therefore cannot contain the decision. What reviewers approve is a **candidate** (`candidateBytes()`), which has no provenance. `recordFrom()` derives the record from the candidate and its approving log entry, and adds nothing else.

The record's `candidate_id` is `cnd_` plus the first 24 hex characters of the `adm_` item id. The full 32 characters look like a credential to the INT-015 detector, so a real id would block its own release. A collision refuses the release.

## publishChannel()

In order, and refusing the whole release on the first failure:

1. Replays the admission log. State never comes from a caller's item map.
2. Verifies the INT-027 release: signature, window, generation chain, live admission and object bytes. A key revoked by publish time is refused, whatever `created_at` says.
3. Validates the current revocation notice. It refuses a revoked generation, and a notice issued before the release, because clients refuse that pair. Issue a notice with every release.
4. Parses each candidate, derives its record, and validates it with the client's own validator.
5. Runs the INT-030 candidate check, including evidence, injection, secrets, separation of duties and revocation. Every flag needs an acknowledgement from the item's own reviewer.
6. Builds the channel manifest, validates it with the client's own validator, and signs it.

It returns `files`, a map of channel path to bytes. Write the objects first, then the notice, then `manifests/latest`, so a client never sees a manifest whose objects are missing.

## revocationsFor()

Compares every published record with the admission log. A record whose item is no longer approved goes into `revoke`, ready for `buildNotice()`. Records are revoked by id, because a revoked subject is final in INT-025: a corrected artifact is a new subject with a new id.

`pending` lists admitted items that depend on a revoked one. The notice hides them from clients at once, but a reviewer must still revoke them in admission, or the next release build will include them and the publisher will refuse it.

## Limits

- Library only. Upload, scheduling and the Worker route are not part of this.
- The admission log is hash-chained, not signed. Whoever can rewrite the whole log can forge an approval; protecting the stored log belongs to the persistence work.
- The caller stores the previous channel manifest's sha256 next to the previous INT-027 manifest digest.

## Test

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-release-e2e.mjs
```
