# Failover rehearsal FO-REH-2026-12-13 (simulated nodes)

**Result: passed, 26/26 checks.** Run on 2026-12-13 at 23:20 UTC, offline, on simulated nodes only. No real node, credential, locator or network request was involved.

This is the dated rehearsal result that #244 asks the console's history section to link. The console's node history carries the reference `health:FO-REH-2026-12-13`. It is the evidence on the automatic-guard row of the rehearsed owner node, and it names this file.

## What was run

| | |
|---|---|
| Revision | `9a51af3`, a local merge of #438 `671ce28` and #359 `ab9a9ce`. It was not pushed. The record's id was then corrected to the UTC date: the rerun gives the same 26/26. |
| Command | `FAILOVER_REHEARSAL_OUT=<path> node test/failover-rehearsal.mjs` |
| Fixture | `test/sim/scenarios/node-journey.mjs` (#206 simulator). The owner node `OWN` (provider `owner-node`, owner class `designated_owner`) holds a 5% canary share in the routing revision. The managed provider `INC` (`cloud-a`, `third_party`) holds 95%, and `SB` (`cloud-b`) is the standby. |
| Principals | Generated test keys only: an operator and an approver (both `infra_operator`), an analyst and an auditor. |
| Same run | `admin-nodes-view` 91/91, `endpoint-enrollment` 77/77, `node-journey` 39/39, `node-ops-payloads` 34/34, `admin-acceptance-s08` 28/28, `npm test` all suites passed |

On #438 alone, the 4 steps that need #359 (R4–R7) are recorded as `not_run`, never as passed. The other 12 checks pass there.

## Timeline and results

| Step | What happened | Decided by | Result |
|---|---|---|---|
| R1 baseline | 11 routing keys land on `OWN`. The finalized follower is served by `OWN`. | `routing-policy.js` `createPolicyRouter.read` | pass |
| R2 disconnect mid-run | `OWN` disconnects halfway through a 22-read batch. The first 11 reads are served by `OWN`. The next 11 are served by `INC` with reason `unavailable` and the same value. No read failed, and the standby was not used. | `createPolicyRouter.read` | pass |
| R2 lineage | The fallback read is traced to `INC` / `cloud-a`, intended `OWN` / `owner-node`. Attempts `OWN:false,INC:true`, plus the revision id. | `input-trace.js` `traceInput` | pass |
| R2 follower | The checkpointer fails over to `INC` and advances to block 27. | `checkpoint.js` `round` | pass |
| R3 console | Health shows `OWN` unhealthy and "failed over from", `INC` healthy and "failed over to". The fleet table shows both states, with `OWN` "disconnected" and "Last health probe failed (unavailable)". | `health.js` `adminHealthView` → `admin-nodes-view.js` `withHealth` + `renderFleet` | pass |
| R3 stale marker | The value last refreshed from `OWN` (block 24) shows **stale**. After the fallback read it shows current, with the "backup data source" note and "INC (intended OWN; fell back: unavailable)" / "cloud-a (intended owner-node)". | `freshness` → `renderScoreSource` | pass |
| R4 guard | Sustained unhealthy: automatic quarantine by `system:guard`, allocation 0, evidence `health:FO-REH-2026-12-13`. `OWN` is no longer attempted. | `enrollment.js` `guard` | pass |
| R5 no silent failback | `OWN` reconnects and probes healthy, yet nothing routes to it while it is quarantined. | `createPolicyRouter.read` | pass |
| R6 failback | Refused without a reason, for the analyst and for the auditor. Then re-verification, a shadow run against `INC` (22 samples, 0 mismatches) and a canary approval by a second person. Each step had a reason and a step-up signature. The operator who re-verified was refused (`approver_started_verification`). After approval, `OWN` serves its keys again as primary with the same value. | `startVerification`, `recordVerification`, `runShadow`, `approveCanary` | pass |
| R7 history | History reads `guard_quarantine, start_verification, verification_passed, approve_canary`. Every failback row has a human actor and a reason naming this rehearsal. There is one audit row per transition and the audit chain verifies. The auditor's node detail shows the history with this rehearsal's reference and no actions. No locator reference appears in history or audit. | `history`, `verifyAuditChain`, `renderNodeDetail` | pass |

## Finding fixed during the rehearsal

The first run failed R6e. An endpoint with no registrant on record could be re-verified after a quarantine and approved back to canary by the same operator, because `approveCanary` compared the approver only with the registrant. #359 `ab9a9ce` adds `verifierOf()`. Canary approval now also refuses whoever started the current verification, with `approver_started_verification` (403). #438 `671ce28` words the refusal in the console. `endpoint-enrollment` covers the rule with a seeded endpoint, and that check fails with the rule removed.

A second gap was closed on #438. The console's enrollment mappers set health, connection and fallback state to null, so the console could not show a failover. `withHealth()` now merges the #209 health rows.

## Mutations (each must turn the rehearsal red)

| Mutation | Checks that failed |
|---|---|
| `withHealth` returns its input unchanged | R3b |
| Verifier rule removed from `approveCanary` | R6e |
| Guard leaves the endpoint in canary with its allocation | R4a, R4b, R5, R6a |
| Router never retries a retryable error | R2b, R2c |

## What this does not show

- **Console actions.** The console stays read-only by the owner's decision of 2026-12-10 (`docs/dev/node-ops-role-decision.md`). The guard and failback ran through the #359 library functions that the node handlers call. Those handlers are not wired into `worker/index.js` yet (#200).
- **Real nodes.** Both the owner node and the managed provider are simulator adapters. Nothing here measures real failover time, network behaviour or a hosted provider.
- **Freshness budget.** The 600 s budget is a fixture value. Production budgets come from #109.
- **Stale marker for customers.** Neither the public API nor a customer page renders chain-derived data yet (#209, #110/#111), so the stale marker was checked in the console only.
