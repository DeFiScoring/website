## Unreleased — Node controller: tested in a real Worker, and what that found (#1632, #259, #214, #257)

- `test/workerd-node-controller.mjs` runs the replica controller, the dispatch gate and the operator notices in a
  test-only Worker, with parallel requests, revoked credentials, crashes and restarts.
- A drain no longer completes while a node is still answering a read, or while its instance still has the route.
- Two saves at once from one controller no longer look like a second controller.
- Results can now be stored under the route's fence (`fencedBatch`). A controller that lost the route writes nothing.
- A credential revoked elsewhere now moves the route at the next tick, and no session opens on one revoked meanwhile.
- The dispatch gate recognises a real service binding (it took one for a database), and refuses a name listed twice.
- A drain of an unknown instance, or with a reason the database cannot hold, is refused.
- Open for the owner: `docs/decisions/replica-failback-259.md`. Nothing in the Worker calls the controller yet.
