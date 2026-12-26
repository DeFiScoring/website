# Routing revisions (#258)

Owner: #258. Code: `worker/lib/chain/routing-policy.js`. Schema: `migrations/0022_routing_revisions.sql`.
Tests: `test/routing-revisions.mjs`. Builds on the provider registry (#204) and the capability router (#205).

## Scope

A routing policy applies to one **scope**: `env × chain_id × capability × workload`
(`workload` defaults to `default`). Scopes are independent: applying a policy on one chain never
moves another chain's pointer.

## Content

```json
{
  "allocations": [
    { "endpoint_id": "A", "endpoint_version": 3, "traffic_bps": 7000, "standby_rank": null, "failure_domain": "dom-1" },
    { "endpoint_id": "C", "endpoint_version": 5, "traffic_bps": 3000, "standby_rank": null, "failure_domain": "dom-2" },
    { "endpoint_id": "D", "endpoint_version": 2, "traffic_bps": 0,    "standby_rank": 1,    "failure_domain": "dom-2" }
  ],
  "budgets": { "max_attempts": 3, "max_unit_cost_micros": null }
}
```

- Each allocation references a registry endpoint **at a version**. A content whose versions no longer
  match the registry is `endpoint_version_stale` and cannot be proposed or applied.
- Primaries (`traffic_bps > 0`) must sum to exactly 10000. Standbys have `traffic_bps = 0` and a unique
  `standby_rank ≥ 1`. At least two allocations are required (`no_fallback`).
- Every endpoint must be routable for the scope's capability under the registry rules
  (verified capability, identity checked, traffic-bearing state, no simulator in production).
- A single failure domain across all allocations is a warning, not an error.
- The **content hash** is SHA-256 of the canonical JSON (allocations sorted by endpoint id, fixed keys).

## Lifecycle

| Step | Function | Guarantees |
| --- | --- | --- |
| Preview | `preview(db, registry, {scope, content})` | Validation, typed diff against the active revision, hash. Writes nothing. |
| Propose | `propose(...)` | Requires actor, reason and an idempotency key. Same key + same scope + same content → the existing revision (`replayed`). Same key with anything else → `idempotency_conflict`. Records the active revision as `parent_revision_id`. |
| Approve | `approve(db, {revisionId, contentHash, actor})` | `contentHash` must equal the revision's (`approval_hash_mismatch`); approver ≠ proposer (`self_approval`). Content and approval hash are immutable (triggers). |
| Apply | `apply(db, registry, {revisionId, expectedActiveId, actor, reason})` | Compare-and-swap of `routing_active`: refused when the pointer moved (`active_conflict`), when the revision was proposed against another parent (`stale_parent`), or when the content is no longer valid against the live registry (`not_valid_at_apply`). Pointer move, status changes and the outbox event are one D1 batch. |
| Reject | `reject(...)` | Proposed or approved revisions only. |
| Rollback | `rollbackCandidates`, `proposeRollback` | Only revisions that were once active, are not current, and whose endpoints are all still routable. The content is copied, rebased on live endpoint versions, and proposed as `kind = rollback`; approval and apply are as usual. History is never rewritten. |

Concurrent edits from the same parent: exactly one apply succeeds; the other gets `active_conflict`,
then `stale_parent` on retry, and must be re-proposed.

## Effective policy

`resolveEffective({revision, registry, revocation, now})` filters the desired revision through the live
registry:

- An endpoint that the registry has quarantined, retired, seen on the wrong network, or that lost the
  capability is **excluded**, however fresh the cached policy (`status: degraded`).
- If `revocation.asOf` is missing, or further than `maxRevocationAgeMs` (default 5 min) from now in either direction, the result is
  `fail_closed` and the router serves nothing.
- `no_policy` when the scope has no active revision; `no_eligible_endpoint` when nothing remains.

`createPolicyCache` caches active revisions per isolate (warm/cold); cache freshness never decides
eligibility.

## Policy-constrained router

`createPolicyRouter({registry, adapters, revision, revocation}).read(op, request, {routingKey})`:

- Attempt order: weighted pick among primaries by a stable hash of `routingKey`, then the remaining
  primaries, then standbys by rank; capped by `budgets.max_attempts`.
- Falls back on retryable errors only (`unavailable`, `rate_limited`, `timeout`); `wrong_network` is
  reported and skipped.
- An operation whose capability differs from the policy's is refused (`policy_scope_mismatch`).
- `routing` carries `desiredRevisionId`, `effectiveStatus`, `servedEndpointId`, `servedEndpointVersion`,
  `servedAs`, `fallbackReason`, `excluded`, `attempts`, and a `trace`
  (`revisionId`, `contentHash`, `endpointId`, `endpointVersion`, `op`, `request`, `block`) from which the
  input can be reconstructed at its checkpoint via `provider_registry_versions`.

## Not in this slice

- No HTTP routes that change a policy (coordinated on #200); the admin console is #244. Reads go through
  the policy router only in the [chain reader](chain-reader.md), which is off by default.
- ~~Step-up for approve/apply is #242; permissions come from #239.~~ Done 2026-12-18 (S24), see below.
- Durable audit (#236) consumes `routing_events` as an outbox; the relay is not built here.
- Health-driven drain and failback are #259; enrollment transitions are #214.

## Authorization (2026-12-18, S24; S12 criterion 44)

Worker code changes routing only through `routingAdmin` (`propose`, `proposeRollback`, `reject`, `approve`,
`apply`). Each call takes the `requirePrincipal` context (`{ user, principal, mode }`) and refuses before
writing anything:

| Operation | Permission (scope = env × chain × capability × workload) | Step-up (`routing.publish`, class `routing`) |
|---|---|---|
| propose, proposeRollback, reject | `routing.publish` | — |
| approve | `routing.publish` | grant bound to `{ op: "approve", revision_id, content_hash }` |
| apply | `routing.publish` | grant bound to `{ op: "apply", revision_id, content_hash, expected_active_id }` |

- Refusals: `forbidden` (detail is the `authorize()` reason), `step_up_required`, `step_up_unavailable`.
  Proposer ≠ approver (`self_approval`) is unchanged and does not consume the grant.
- The grant's consumption is appended to the same D1 batch as the status change or pointer move (`extra`). A grant
  consumed by a competing request aborts the change: no approval, no event.
- `routing.publish` is `planned`, so in `AUTHZ_MODE=legacy` no one can publish through `routingAdmin`.
- The raw functions keep their signatures for tests and the simulator. `test/control-plane-adversarial.mjs` fails if
  a module under `worker/` imports `propose`, `approve`, `apply`, `reject` or `proposeRollback`.
- Record: `docs/verification/2026-12-18-s24-control-plane-defects.md`.
