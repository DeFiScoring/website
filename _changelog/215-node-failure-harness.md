## Unreleased — Nine node failures, run against simulated nodes (#215)

- Added: `test/node-failure-acceptance.mjs` runs wrong chain identity, stale revocation,
  missing registry tables, disagreeing nodes, incomplete batches, rate limits, missing index
  data, reorgs and duplicate events through the chain reader and the event follower.
- It shows one known limit: while the reader is on, one node that is wrong about a value is
  believed. Only the comparison mode finds it.
- Simulated nodes only. No network, endpoint or source is admitted by it.
