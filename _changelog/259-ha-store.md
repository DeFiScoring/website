## Unreleased — Durable state for the replica controller, and a preflight for node manifests (#259, #257)

- Migration `0083_ha_controller_state.sql` adds three tables, and `worker/lib/chain/ha-store-d1.js` keeps the replica controller's route, fencing epoch, drains and session numbers in them. A restarted controller keeps its drains and never goes back to an epoch it already committed. Nothing in the Worker uses it yet.
- The database refuses to lower, delete or replace a stored epoch, and drain history cannot be rewritten.
- `scripts/node-manifest-preflight.mjs` checks every reviewed node manifest in one run. It also refuses a migration level that has no file, and two observations of one environment.
- Both were written for #841, which merged into another branch and never reached `main`.
- A replica that was drained, or whose drain was cancelled, serves again only
  after the controller has checked its network, its height and its block at the
  finalized checkpoint (owner decision of 26 December, #259). A refusal and its
  reason are stored. The columns are in `0083`, which is not merged yet.
