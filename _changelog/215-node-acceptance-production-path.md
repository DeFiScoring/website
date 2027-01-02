## Unreleased — Node track: production checkpointer in the acceptance suite, health values, connector review (#215, #209, #207)

Test and documentation changes only. No route, binding, migration or flag
changes. Nothing is enrolled or activated.

- The bring-your-own-node acceptance suite (#215) now runs the production
  checkpointer (#208) over the HTTPS (#212) and outbound-connector (#213)
  adapters for outcomes 1, 3 and 5. The readiness report names them as
  deciding modules. It still says every outcome is partly decided by a test
  double, because features come from the reference follower.
- Node health (#209): the admin view's seven fields are checked against
  expected values on every fixture, not only for presence.
- Outbound connector (#207): an independent review is recorded, with Option B
  and C limits read from Cloudflare documentation. One finding is in private
  security triage, so the design is not accepted yet.
- The suite also runs the production health (#209) and routing (#258)
  modules: a failed health probe triggers the failover, and the router skips
  the unhealthy endpoint.
- Outcome 6 also revokes a credential through the production credential store
  (#210): the revoked endpoint is refused before it is contacted, other chains
  are unchanged, and a credential revoked mid-request has its result
  discarded.

- Added: `test/node-failure-acceptance.mjs` runs wrong chain identity, stale revocation,
  missing registry tables, disagreeing nodes, incomplete batches, rate limits, missing index
  data, reorgs and duplicate events through the chain reader and the event follower.
- It shows one known limit: while the reader is on, one node that is wrong about a value is
  believed. Only the comparison mode finds it.
- Simulated nodes only. No network, endpoint or source is admitted by it.
- `npm test` now runs `test/node-failure-acceptance.mjs`.
- When every node is behind, or the reads have stopped, the last supply reading stays in use. The public answer and the pages showed it as if it were up to date. The asset page, the ranking and the comparison now mark it **Stale**, and the asset page names the block and its time.
- The API says the same in `supply_freshness`. The value stays as published: never changed, emptied or set to 0. The mark disappears with the next up-to-date reading.
- The limit is the existing budget of two days, which is still provisional. Only supply read from a chain is marked. A page of a past date or snapshot stays as it was published.
- No such reading is stored today, because the node reader is switched off. So nothing changes on the live site yet.
