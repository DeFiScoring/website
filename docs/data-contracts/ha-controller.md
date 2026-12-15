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
  readValue: async (adapter, key, block) => envelope,   // the scored read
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
  replaced.
- **Promotion order:** the preferred instance first, then the same node, then id
  order. A stale standby (more than `maxStandbyLag` behind the checkpoint) is
  skipped and recorded.
- **Drain:** a drain is persisted and can be cancelled. It is blocked without a
  fresh independent spare unless forced; a forced drain records coverage loss.
  "Independent" is a level (#423): another process on the same machine, another
  machine on the same site, or another site. The preview names each spare's level,
  and a spare counts only at or above `drainRequires`.
- **Host loss:** losing a machine takes its node and every connector on it at once;
  the route never stays on a lost machine or site. Every promotion records the
  independence of the new instance from the one it replaces.
  It cannot complete while reads are in flight.
- **Failback:** needs re-verified identity, a node caught up to the checkpoint,
  and the same hash at the checkpoint.
- **Restore:** restoring a configuration starts with routing disabled. Revocations
  are not configuration and are kept.

## What the live controller adds

- **Identity:** compared with the registry's network id and genesis. An adapter
  that answers with another network is refused (`wrong_network`).
- **Checkpoint:** from the #208 checkpointer. A reply pinned to a different hash
  at the checkpoint is rejected (`checkpoint_hash_mismatch`), and failback
  evidence must equal the canonical hash.
- **Revocation:** read from the credential store on every connect, reply and
  failback, so a revocation recorded elsewhere is enforced without a `revoke`
  call.
- **Persistence:** route, epoch, preferred instance, routing state, drains and
  the session sequence live in `store`. A restarted controller never reuses an
  epoch and keeps a disabled routing state and in-force drains.
- **No time or network of its own:** no wall clock, randomness, network or test
  imports (asserted).

## Durable store (proposed tables)

`worker/lib/chain/ha-store-d1.js` makes `store` durable without changing the
controller, as `checkpoint-store-d1.js` does for the checkpointer:

```js
const durable = createD1HaStore(env.HEALTH_DB, chainId);
const store = await durable.load();     // empty, or the last commit
const co = createHaController({ ..., store });
await co.startDrain("a1", { reason: "os-update" });
await durable.commit(store);            // one atomic batch per action
```

- **Tables** (proposed, `test/fixtures/ha/proposed-ha-controller-state.sql`):
  `ha_routes` (serving, epoch, preferred, routing, session sequence, version),
  `ha_drains` (current drain per instance, reason, forced) and
  `ha_drain_events` (every drain state change, append-only).
- **Single writer per chain:** each statement is guarded on the commit id that
  only the winning `ha_routes` write sets. A writer that loaded an older
  version gets `version_conflict` and writes nothing.
- **Database guards:** the epoch and the session sequence never decrease; a
  cancelled or complete drain only reopens as `draining`; history cannot be
  updated or deleted.
- **Refused before writing:** an unknown store key (`unknown_key`), an invalid
  drain state (`invalid_drain`), and a store that lost a drain record
  (`drain_removed`).
- `test/ha-store-d1.mjs` applies the proposed SQL on top of every real
  migration in the D1 shim. It restarts the controller from D1 (epoch, session
  ids, disabled routing and an in-force drain survive), cancels a drain across
  a restart, and injects a failed batch.

## Not in this slice

- The deployed D1 backing for `store`. The store module exists
  (`worker/lib/chain/ha-store-d1.js`, below) but its tables wait for a
  migration slot on #200, and nothing in the Worker constructs it yet.
- The Worker route, and wiring to live connector sessions (#213 platform
  handler).
- The Super Admin drain and failback actions with step-up and audit (#214,
  #244).
- Node OS updates, disks, restarts and VM lifecycle. These stay with the external
  operator.

## History

- 2026-12-15: durable store over proposed tables (`ha-store-d1.js`); the
  migration slot is requested on #200.
