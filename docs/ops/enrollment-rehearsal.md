# Enrollment rehearsal on simulated nodes (#214)

Recorded 2026-12-16 (Europe/Istanbul) from the offline suites on this tree.
No real node, credential, hostname or network call is used.

The walk is the enrollment path the operator fixture names
(`test/fixtures/node-ops/operator-actions.json`, checked by
`test/node-ops-fixtures.mjs`) run through the real registry and routing
modules in `test/node-journey.mjs`.

| Step | State change | What the suite asserts |
|---|---|---|
| Register | endpoint row starts `registered`, 0 bps | A registered endpoint is not routable. |
| Wrong genesis | verification fails | `probeEndpoint` and the checkpointer reject a different genesis even when the adapter trusts the node's own identity. Nothing is stored. |
| Verify | `registered` → `shadow` after identity and both heads match | A verified endpoint in `shadow` is still not routable (`state_shadow`). |
| Shadow | compared, never a scoring source | Shadow traffic is not served. The operator fixture requires `scoring_source === "shadow"` and ineligible routing. |
| Same checkpoint | candidate and incumbent | Finalized number and hash match; canonical rows are byte-identical. |
| Canary | `shadow` → `canary` at 500 bps | The proposer cannot approve their own revision. Answers equal the chain at the checkpoint. |
| Increase / disconnect | serving share, then OWN unhealthy | The checkpointer fails over to the incumbent. A key routed to OWN falls back as `unavailable`. Health names `failed_over_from`. |
| Failback | only after three eligible rounds | A candidate that returns on a divergent hash is refused (`checkpoint_hash_mismatch`). |
| Quarantine | emergency removal | The operator action table refuses step-up on quarantine so removal is not delayed. |
| Retire | `retired` is terminal | No action starts from `retired`. |

Invalid transitions in the operator fixture are refused by the action table.
Traffic-increasing actions (`approve_canary`, `increase_allocation`,
`failback`, `publish_routing_revision`) require step-up.

Audit rows for each real-module step are the journey gate ledger
(`NODE_JOURNEY_OUT`). Actor and reason on a registry update go through
`updateEndpoint` in `worker/lib/provider-registry.js`.

This record does not approve a real node. Activation after the rehearsal is
the #202 path: simulator, then shadow, then canary, then primary, and the
designated owner makes the final decision.
