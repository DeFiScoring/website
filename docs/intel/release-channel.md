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

1. Replays the admission log. State never comes from a caller's item map. The log must still hold the entries the release was built from.
2. Verifies the INT-027 release: signature, window, generation chain, live admission and object bytes. A key revoked by publish time is refused, whatever `created_at` says.
3. Validates the current revocation notice. It refuses a revoked generation, and a notice issued before the release, because clients refuse that pair. Issue a notice with every release.
4. Asks the INT-023 rights check again for every item, now and for the release's uses. A right withdrawn since the build refuses the release.
5. Parses each candidate, derives its record, and validates it with the client's own validator.
6. Runs the INT-030 candidate check, including evidence, injection, secrets, separation of duties and revocation. Every flag needs an acknowledgement from the item's own reviewer.
7. Builds the channel manifest, validates it with the client's own validator, and signs it.

It returns `files`, a map of channel path to bytes, for `writeChannel()`.

## Compatibility

The `compatibility` section of the contract is the single mapping between the two sides: the versions, where every client field comes from, which release fields are not carried, the generation, key and notice rules, and the limits. `test/intel-channel-store.mjs` compares it with the installed modules, so neither side can change alone.

- **Limits.** A release may list 10,000 entries, but the client accepts 5,000 objects and a 1 MiB manifest by default. The client's limits bind, and `publishChannel()` applies them before signing.
- **Generations.** The publisher never skips one. A client that was offline goes straight to the latest.
- **Names.** `intel.release-manifest.v1` is both the release schema and the client's payload type. The envelope tells them apart.

## writeChannel()

`tools/intel/lib/channel-store.mjs` writes one release and its signed notice into the releases bucket.

1. **Check.** Verifies the notice, manifest and every object with the client's own code, then compares them with what the channel serves now. Nothing has been written yet.
2. **Objects.** Create-only, with a checksum, and read back. Damaged bytes under a digest key are replaced.
3. **Notice**, then 4. **manifest**. Each pointer is replaced only if it has not changed since the check, and is read back. The manifest goes last and makes the release visible.

If the publisher stops part-way, clients keep the previous release. The same call again finishes the job. Of two publishers, one gets `conflict`.

Each write returns a **floor**: the release and notice now in force. Record it outside the bucket and pass it to the next write, so that a bucket that was emptied or rolled back is noticed. `repair: true`, with the floor, writes over a damaged pointer. When the damaged pointer is the notice, pass the recorded notice as `floorNotice` too, so keep its signed bytes with the floor. The new notice must then carry every revocation of the recorded one.

| Reason | Meaning |
| --- | --- |
| `malformed-input` | An argument is missing or has the wrong form |
| `notice-refused` | The notice does not verify, has expired, is for another channel or is older than the release |
| `manifest-refused` | The manifest is missing, does not verify, has expired or exceeds the client's limits |
| `object-refused` | An object is missing, altered, not a valid record or not listed |
| `revoked-content` | The notice revokes this generation or one of its records |
| `channel-corrupt` | A pointer in the bucket does not verify |
| `channel-rolled-back` | A pointer is missing or below the recorded floor |
| `generation-rollback` | The generation is not newer than the one in force |
| `previous-mismatch` | The release does not link to the one in force |
| `succession-refused` | The notice is older than the one in force, forks from it or drops a revocation |
| `floor-notice-needed` | A repair without the recorded notice, so a dropped revocation could not be seen |
| `conflict` | Another publisher changed a pointer after the check |
| `read-back-mismatch` | The bucket did not return what was written |

`ok` means every step finished. A refusal in the check step writes nothing; `wrote` lists what was written in every case.

## revocationsFor()

Compares every published record with the admission log. A record whose item is no longer approved goes into `revoke`, ready for `buildNotice()`. Records are revoked by id, because a revoked subject is final in INT-025: a corrected artifact is a new subject with a new id.

`pending` lists admitted items that depend on a revoked one. The notice hides them from clients at once, but a reviewer must still revoke them in admission, or the next release build will include them and the publisher will refuse it.

## Limits

- Library only. `tools/intel/local/release.mjs` uses it for a local workspace ([releases.md](releases.md#releasing-from-a-local-workspace)). The hosted bucket binding, scheduling, the release key and the Worker route are not part of this. `channelReader()` is the `getObject` that `handleReleaseRead()` expects.
- Nothing is deleted from the bucket. Clients stop using a revoked record at once, but its bytes stay readable to a holder of the sync token. A leaked secret or withdrawn licence also needs its object deleted by the bucket's owner.
- The first release has no earlier one to compare with, and entries removed from the end that are newer than the last release are not noticed here. Record the log's head elsewhere and pass it to `createKnowledge({ recorded })`.
- The admission log is hash-chained, not signed. Whoever can rewrite the whole log can forge an approval; protecting the stored log belongs to the persistence work.
- The caller stores the previous channel manifest's sha256 next to the previous INT-027 manifest digest.

## Test

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-release-e2e.mjs
```

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/intel-channel-store.mjs
```

The second runs the whole path, release to sync to revocation, on an in-memory bucket and on Miniflare's R2.
