# Connector high availability: offline replay scenarios (#259, simulator slice)

`node test/node-ha.mjs` drives the declarative timelines in
`test/sim/scenarios/ha/*.json` over the fixture chain (#206). The topology
(`topology.json`) has two sites, **node A with two connector instances on the
same host** (one failure domain) and node B on the other site.

| Scenario | What must happen |
|---|---|
| `replica-disconnect` | The sibling connector on the same host takes over. The promotion is marked `same_failure_domain`. |
| `site-loss` | Failover to the other site, `redundancy_exhausted` reported. After restore, failback with evidence. |
| `fenced-delayed-reply` | A lease expires and the epoch is bumped. The late reply from the old session is rejected (`fenced_epoch`); the read is served once by the new instance, and a repeat is a `duplicate`. |
| `incompatible-version` | A connector below the minimum protocol version is refused and never routed. |
| `drain-cancel-mid-read` | New reads move to the spare. The in-flight read on the draining instance is still accepted. The drain can't complete while that read is in flight, and it can be cancelled. Returning to the preferred instance is a failback with evidence. |
| `restart-restore` | Failback is refused while the restarted node is behind the checkpoint, and allowed once it catches up. |
| `divergent-failback` | Failback is refused when the returning node's hash differs at the checkpoint. |
| `stale-standby` | A lagging standby is not an independent spare. Drain is blocked; a forced drain records the coverage loss. |
| `no-spare` | A single connector cannot be drained. |
| `single-revocation` | Revoking one connector's credential stops it. Its sibling and the other node stay usable. |
| `recovery-preserves-revocation` | Restoring a configuration taken before a revocation keeps the revocation and starts with routing disabled. |

After every scenario the suite checks:
- each observation was accepted once per (key, checkpoint), with node, instance, session, epoch and the canonical checkpoint hash;
- nothing was accepted from a revoked instance;
- every failback carries same-checkpoint evidence;
- every route change raises the fencing epoch.

**The controller under test** is `test/sim/ha-oracle.mjs`, an executable
specification and not the coordinator. Session 08's live controller can be
run through the same timelines by implementing the verbs in `DRIVER_VERBS`,
and exposing `events`, `observations`, `acceptCount`, `route`, `instances`
and `revoked`. Node OS updates, disks, restarts and VM lifecycle stay with the
external operator. These timelines only model what the Cloudflare control
plane sees.

**Limits.** Latency, back-pressure and duplicate *transport* frames are not
modelled. The minimum version, lease length and standby-lag bound are fixture
values, not recommendations.
