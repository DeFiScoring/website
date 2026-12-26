## Unreleased — Intel knowledge revocation and rollback propagation (#1097, INT-029)

- New, internal only: `tools/intel/lib/revocation.mjs` defines signed, cumulative revocation notices (`intel.revocation-notice.v1`). They are published by the `release` identity, chained by sequence and digest, and carry an expiry, a `min_generation`, revoked generations and revoked records, and an optional rollback target.
- The INT-028 sync client applies the notice **before** any release.
  - **Records:** revoked records and their dependents leave retrieval at once. A manifest that is not already active and lists revoked content is refused.
  - **Generations:** a revoked active generation rolls back to a retained one, or fails closed. A revoked generation is never activated or kept.
  - **Notices:** a missing, older, forked or shrunk notice is refused. A release created after the applied notice is refused until a newer notice is applied, so a channel that withholds a notice cannot also deliver newer releases. An expired notice makes the client fail closed as stale.
- Nothing is published, deployed or provisioned, and no key is stored. The INT-025 admission `revoked` state is not wired yet.
- `test/intel-revocation.mjs` and `test/intel-sync.mjs`: a test that changes a signature now always changes it. About 1 run in 64 used to leave it as it was and fail.
- The published notice is now read by experience consolidation and promotion through `tools/intel/experience/notice-adapter.mjs`. Before, both refused it.
