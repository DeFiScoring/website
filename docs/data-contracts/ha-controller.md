# Live HA controller for external node connectors (#259, runtime slice)

`worker/lib/chain/ha-controller.js` routes one chain's reads among the
connector instances attached to external nodes.

Session 13's executable specification states the rules:
`test/sim/ha-oracle.mjs`, `docs/dev/node-ha.md` (PR #374). This module is the
implementation the platform would run. `test/ha-controller.mjs` drives it
through the same 11 timelines with the same invariants, and checks step by step
that it agrees with the specification.

## Interface

```js
createHaController({
  nodes: [{ id, site, adapter }],          // #205 adapter per node (over its connector, #213)
  instances: [{ id, node, cred, version }],
  expected: { networkId, genesisHash },    // registry (#204)
  checkpoint: () => ({ number, hash }),    // verified finalized checkpoint (#208)
  credentialState: (credRef) => "active" | "revoked",   // #210
  readValue: async (adapter, key, block, { instance, session, epoch }) => envelope,   // the scored read, over that instance's session
  clock: () => seconds, minVersion, leaseSeconds, maxStandbyLag,
  store,                                   // persisted route, epoch, drains, session sequence
  drainRequires,                           // "process" | "machine" | "site" (default), from #423 topology data
})
```

It exposes the verbs `connect`, `heartbeat`, `tick`, `disconnect`, `siteLoss`,
`siteRestored`, `hostLoss`, `hostRestored`, `dispatch`, `deliver`, `read`, `startDrain`, `cancelDrain`,
`completeDrain`, `failback`, `revoke`, `snapshot`, `restore` and
`enableRouting`. It also exposes `events`, `observations`, `acceptCount`,
`route`, `instances` and `revoked`.

## Rules (as in the specification)

- **Fencing:** each route change raises the epoch, and a reply carrying an older
  epoch is rejected (`fenced_epoch`). The one exception is a draining instance
  finishing the reads its own session already holds.
- **Exactly once:** an observation is accepted once per (key, checkpoint), with
  node, instance, session, epoch and the checkpoint hash. A repeat is a
  `duplicate`.
- **Leases:** a lease that is not renewed expires, and the serving instance is
  replaced. The end of the lease counts from its last second, not from the next
  `tick`: no read, promotion or heartbeat succeeds after it. Only a new session does.
- **Reconnecting:** a new session on the serving instance gets a new epoch, so the
  old session's replies are fenced.
- **Promotion order:** the preferred instance first, then the same node, then id
  order. A stale standby (more than `maxStandbyLag` behind the checkpoint) is
  skipped and recorded. If another promotion settles the route while a standby is
  being checked, the slower one ends (`promotion_superseded`) and changes nothing.
- **Drain:** a drain is persisted and can be cancelled. It is blocked without a
  fresh independent spare unless forced; a forced drain records coverage loss.
  "Independent" is a level (#423): another process on the same machine, another
  machine on the same site, or another site. The preview names each spare's level,
  and a spare counts only at or above `drainRequires`.
  It cannot complete while a node is still answering a read (`in_flight`) or while
  its instance still has the route (`still_serving`). So `readValue` needs a time limit.
- **After a drain** the instance stays off the route until the controller itself has read the failback evidence from its
  node. This holds for a completed and for a cancelled drain, because maintenance may have started in both. `tick` reads
  the evidence, and so does every promotion or drain preview that considers the instance: evidence is never older than the decision
  that uses it. A replica that passes is `returned`, with the checkpoint and hash, and is a spare again. One that fails
  stays out with the reason in `refused` (`return_refused`, once per reason) and is tried again at the next `tick`.
  Moving the route back while another instance serves stays an operator's `failback`, except when the serving
  replica itself fails such a check: the next `tick` then moves the route off it.
- **Host loss:** losing a machine takes its node and every connector on it at once;
  the route never stays on a lost machine or site. Every promotion records the
  independence of the new instance from the one it replaces.
- **Failback:** needs re-verified identity, a node caught up to the checkpoint,
  and the same hash at the checkpoint.
- **Restore:** restoring a configuration starts with routing disabled. Revocations
  are not configuration and are kept.

## What the live controller adds

- **Identity:** compared with the registry's network id and genesis. An adapter
  that answers with another network is refused (`wrong_network`).
- **Checkpoint:** from the #208 checkpointer. A reply pinned to a different hash
  at the checkpoint it was sent for is rejected (`checkpoint_hash_mismatch`), also
  after the checkpoint has moved on, and failback evidence must equal the canonical hash.
- **Changes while a node answers:** epoch, session, lease, revocation and duplicate
  are checked before the read and again after it. Promotion and failback re-check the
  instance and the routing state after their own reads. Failback is refused while
  routing is disabled (`routing_disabled`).
- **Restore:** a configuration naming an unknown instance is refused before anything changes.
- **Revocation:** read from the credential store on every connect, reply and
  failback, so a revocation recorded elsewhere is enforced without a `revoke`
  call. `tick` also moves the route away from a revoked instance. `credentialState`
  is synchronous: the caller must refresh its copy before each action and after
  each read (`credentials.js` `withCredential` does the check around a read).
- **After a rotation** the instance keeps the reference it was configured with.
  Its replies are accepted while that reference is `retiring`, if the caller maps
  `retiring` to `active`. Once it is `retired`, the instance needs a controller
  built with the new reference, or a new session through the host below, which sets it.
- **Persistence:** route, epoch, preferred instance, routing state, drains and
  the session sequence live in `store`. On a cold restart a saved serving
  pointer is cleared and its epoch fenced. Reads wait for a verified new
  session. A disabled routing state and in-force drains survive the restart.
- **No time or network of its own:** no wall clock, randomness, network or test
  imports (asserted).

## Durable store (migration 0083)

`worker/lib/chain/ha-store-d1.js` makes `store` durable without changing the
controller, as `checkpoint-store-d1.js` does for the checkpointer:

```js
const durable = createD1HaStore(env.HEALTH_DB, chainId);
const store = await durable.load();     // empty, or the last commit
const co = createHaController({ ..., store });
await co.startDrain("a1", { reason: "os-update" });
await durable.commit(store);            // one atomic batch per action
```

- **Tables:**
  `ha_routes` (serving, epoch, preferred, routing, session sequence, version),
  `ha_drains` (current drain per instance, reason, forced) and
  `ha_drain_events` (every drain state change, append-only).
- **Single writer per chain:** each statement is guarded on the commit id that
  only the winning `ha_routes` write sets. A writer that loaded an older
  version gets `version_conflict` and writes nothing.
- **Results need the fence too.** A read changes no route, so a controller that
  lost the chain does not notice while it only reads. Store accepted results with
  `fencedBatch`, which checks the commit id in the same transaction:

  ```js
  await durable.fencedBatch(({ sql, binds }) => [
    db.prepare(`INSERT INTO results (key, value) SELECT ?, ? WHERE ${sql}`).bind(key, value, ...binds),
  ]);   // version_conflict: nothing was written, stop and load again
  ```

  It needs a commit by this store first (`commit_first`): having loaded the state
  is not owning it. The controller remembers accepted reads in memory only, so
  the results table needs its own unique key per (key, checkpoint).
- **One controller, many requests:** `load`, `commit` and `fencedBatch` of one store
  run one after another. Hold the controller in a Durable Object. A Worker isolate
  may not wait for another request's database call.
- **Commit before acting.** An epoch or session id that was handed out but not
  committed is lost if the process dies, and the next controller uses it again.
  So commit after each action, before anything relies on it. A writer that gets
  `version_conflict` has lost the route and must stop.
- **Database guards:** the epoch and the session sequence never decrease, and
  the row cannot be deleted or replaced to reset them; a cancelled or complete
  drain only becomes `returned` or reopens as `draining`, and `returned` needs a checkpoint and hash; history cannot be updated, deleted or replaced.
  Migration 0086 adds that a route keeps its chain id, and that a drain cannot be
  removed or renamed.
- **A drain needs a reason** (`drain_reason_required`), and its spares are checked
  again after the network reads, so drains asked for together cannot take the last one.
- **Times** are unix seconds in the controller and in the store.
- **Refused before writing:** an unknown store key (`unknown_key`) or field
  (`unknown_field`), an invalid drain state (`invalid_drain`), and a store that
  lost a drain record (`drain_removed`).
- **Restoring the database** brings back an older epoch. The database cannot
  detect that. Restore with routing disabled and every connector disconnected.
- `test/ha-store-d1.mjs` runs on every migration in the D1 shim. It restarts the controller from D1 (epoch, session
  ids, disabled routing and an in-force drain survive), cancels a drain across
  a restart, and injects a failed batch.
- `test/workerd-node-controller.mjs` runs the controller, this store, the dispatch gate and the
  operator notices through the host below in a test-only Worker (local workerd, `test/fixtures/node-controller/entry.js`),
  with parallel requests, two controllers for one chain, revocations during a read, and restarts.

## The host in the Worker

`worker/lib/chain/node-host.js` puts the parts together, and `worker/do/node-controller-do.js`
(`NodeControllerDO`) holds one host per chain. **Nothing binds the class**, no route or job calls it, and there is
no fallback inside it.

| What it needs | From |
|---|---|
| Expected network, finalized checkpoint, endpoint states, credentials | D1, read again before every action and after every node reply |
| Which connector runs on which machine and site | `NODE_TOPOLOGY`, reviewed configuration. The registry does not record this |
| The reviewed control-plane manifest | `CP_DESIRED` |
| Connections to the nodes | service binding `NODE_RELAY`: one JSON request, at most 10 s and 256 KiB per reply |
| A table for accepted reads | `hostOptions().persist` in a subclass. Without it the host answers no reads |
| Delivery of operator notices | service binding `NOTICE_SENDER`. Without it the notices wait in D1 |

- **Reading:** `dispatchNodeRead(env, { chain, key })` asks the dispatch gate first, then the chain's host. It never
  throws: a missing part gives `{ ok: false, reason }`.
- **An instance is usable** only while its credential lives, its endpoint is in `canary` or `serving` with a traffic
  share, and the chain is `active`. The controller reports any of these as `credential_revoked`.
- **After a rotation** a new `connect` takes the credential that is active now. No new controller is needed.
- **A failed write is not a result:** if a read could not be stored, it is not reported and may be tried again. A route
  change that could not be saved is saved before the next result is stored.
- **The alarm** (once a minute, from `start` to `stop`) probes the nodes ([`endpoint-health.md`](endpoint-health.md)), ends expired leases, moves the route off revoked instances and
  sends the notices. Each part runs even when the other fails.
- **Authorization is the caller's.** `drain`, `failback` and the other operations trust the binding. The Super Admin
  routes with step-up and audit (#214) must check first.

To activate it, all of these are still needed: the accepted connector design (`node-connector.md` §10), the binding and
its Durable Object migration in `wrangler.jsonc`, an export in the Worker entry and a results table.

## Owner decision: a drained replica needs evidence

Decided on 2026-12-26, option 3 of [`docs/decisions/replica-failback-259.md`](../decisions/replica-failback-259.md).

## Not in this slice

- The Super Admin drain and failback actions with step-up and audit (#214,
  #244).
- Node OS updates, disks, restarts and VM lifecycle. These stay with the external
  operator.
