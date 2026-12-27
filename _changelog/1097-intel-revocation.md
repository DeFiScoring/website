## Unreleased — Intel knowledge revocation and rollback propagation (#1097, INT-029)

- New, internal only: `tools/intel/lib/revocation.mjs` defines signed, cumulative revocation notices (`intel.revocation-notice.v1`). They are published by the `release` identity, chained by sequence and digest, and carry an expiry, a `min_generation`, revoked generations and revoked records, and an optional rollback target.
- The INT-028 sync client applies the notice **before** any release.
  - **Records:** revoked records and their dependents leave retrieval at once. A manifest that is not already active and lists revoked content is refused.
  - **Generations:** a revoked active generation rolls back to a retained one, or fails closed. A revoked generation is never activated or kept.
  - **Notices:** a missing, older, forked or shrunk notice is refused. A release created after the applied notice is refused until a newer notice is applied, so a channel that withholds a notice cannot also deliver newer releases. An expired notice makes the client fail closed as stale.
- Nothing is published, deployed or provisioned, and no key is stored. The INT-025 admission `revoked` state is not wired yet.
- `test/intel-revocation.mjs` and `test/intel-sync.mjs`: a test that changes a signature now always changes it. About 1 run in 64 used to leave it as it was and fail.
- The published notice is now read by experience consolidation and promotion through `tools/intel/experience/notice-adapter.mjs`. Before, both refused it.
- Gaps found by an audit of the knowledge release path (#1093 to #1098, INT-025 to INT-030), now closed:
  - **Replaced key.** A client that holds a notice signed by a key that was later revoked, or that ended, now takes the next notice under the new key. Before, it stayed blocked until someone reset it. The old notice still sets the floor, and an edited store is still refused.
  - **Full disk.** A file is written completely or not at all. A cut-off notice can no longer stay under its final name.
  - **Clock.** A clock set back no longer revives an expired release or notice (`clock-behind`). `docs/intel/sync.md` says how to recover from a clock that was wrong in the future.
  - **Cut-off log.** A release is refused when the admission log no longer holds what the previous release, or the release being published, was built from. The knowledge service can be given log heads recorded elsewhere.
  - **Log check.** The admission log check now also asks for the evidence, rationale, data class and gate answers of every applied entry.
  - **Retired subjects.** A rejected or revoked subject cannot come back under another kind or through a merged identity.
  - **Names.** One person under a role name (`reviewer:jane`), a GitHub noreply address or an app account (`jane[bot]`) counts as one person in independence checks. Root-cause confirmations follow this as `rc/3`; older ledgers still load under their own rules.
  - **Release bytes.** A release file that starts with a byte order mark, or spells its signature in a second way, is refused.
  - **Context.** A record that builds on a revoked or missing one is left out of model context. The sync client's `contextGeneration()` is now the one source of verified records for it.
