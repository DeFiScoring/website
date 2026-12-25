## Unreleased — Node runtime: reorgs, leases, health and shadow evidence (#1390, #208, #209, #213, #214, #258, #259)

Fixture-only modules. No route, binding, migration or network changes, and no endpoint is enrolled.

- #208: a chain that reorganises and later returns to the first branch gets those blocks' observations back; they stayed missing. Replaying from an old block no longer moves the checkpoint back. A reorg without a finality policy halts instead of throwing. A follower started at an anchor switches to the source that agrees with it instead of halting.
- #209: lag is measured against endpoints that are not quarantined and heads inside the window. An unanswered finalized head is unknown, not 0. A comparison without hashes no longer closes a divergence. A failback ends every failover on its chain, so the next outage notifies again.
- #259: a reply is checked again after the node answers, so concurrent, revoked, fenced or expired replies are refused. A lease ends at its last second, not at the next tick. A serving instance that reconnects can serve. A slow check of a stale standby no longer removes the instance that took over meanwhile. Failback is refused while routing is disabled, and a restore naming an unknown instance changes nothing.
- #213: a session that ends while a signature is being checked stays ended. An answer that arrives after a revocation is discarded.
- #214: shadow reports count a repeated question once, treat an answer without a block hash as an error, and refuse an endpoint as its own reference. Traffic increases need a fresh passing report, and a report from before the latest verification does not count.
- #258: a revocation time in the future is not fresh. Rejecting a rejected revision records nothing. A published input at the checkpoint's height on another fork is refused.
