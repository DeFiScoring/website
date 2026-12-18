# Control-plane defects closed on #359, verification 2026-12-18

Session DFS-20261218-S24. Gap-fill on PR #359 (`claude/festive-shannon-bntnaa-enrollment` @ `c0bdeeca`) for the defects S12 recorded in `docs/verification/2026-12-16-security-authz.md` (#944). Issues: #258, #242, #244, #257, #259. Claim: #200 comment 7826345846.

Synthetic fixtures only: generated wallet keys, invented endpoint, chain and principal ids, fake secret values built at runtime and never printed, `fetch` disabled. No node was enrolled and no role was granted. No route, binding, secret, migration, workflow or live infrastructure was touched.

## What changed

| # | S12 criterion | Defect at `c0bdeeca` | Change | Files |
|---|---|---|---|---|
| 1 | 42, 48 | `applyNodeOperation` read `NODE_OPERATIONS[op]` with no own-property check. `POST /api/admin/nodes/{id}/constructor` by any signed-in user returned the Worker `env` (secrets) in a 200 body. | The operation table has no prototype and is read only through `Object.hasOwn` (`isNodeOperation`). The handler resolves the operation and checks its permission (`nodeOperationPermission`) **before it reads the body or dispatches**, and the library authorizes again. | `worker/lib/chain/enrollment.js`, `worker/handlers/admin/nodes.js` |
| 2 | 40, 43 | `addCredential` accepted a new reference naming a revoked reference's secret, so the revoked value could come back. | `addCredential` refuses a secret name held by a revoked reference (`secret_revoked`). `verifyCredential` refuses a value whose fingerprint belongs to a revoked or retired reference on any endpoint, which catches the same value re-stored under a new name. A secret that a live reference still names stays shareable (decision 2a: it was never deleted). | `worker/lib/chain/credentials.js` |
| 3 | 44 | Routing propose, approve and apply checked only that an actor id was present and that proposer ≠ approver. Two principals with no role published a policy. | New `routingAdmin` entry point in the same library. It checks `routing.publish` against the revision's scope (env × chain × capability × workload). Approve and apply also need a step-up grant bound to `{op, revision_id, content_hash}` (apply also binds `expected_active_id`), consumed **in the same D1 batch** as the change. The raw functions stay for tests and the simulator. A lint fails if any module under `worker/` imports them. | `worker/lib/chain/routing-policy.js` |
| 4 | 42, 47 | `runRestoreGuards` re-applied role and credential ends but not endpoint ends, so an endpoint retired after the backup came back `serving` and egress reached it. The registry's `updateEndpoint` moved `retired` → `serving` with no state machine. | `reapplyEndpointEndsAfterRestore` reads the newest succeeded `node.transition` audit row per endpoint and re-applies `retired` or `quarantined` when the restored row is less restrictive. It only ever lowers; a retirement also clears the locator and revokes live references. Each re-application is an audited `node.restore_guard` row. In the registry, retirement is terminal: no patch may leave `retired`, add traffic or set a locator on a retired endpoint. | `worker/lib/restore-guard.js`, `worker/lib/provider-registry.js`, `worker/lib/audit.js` |
| — | (hardening) | `changeCredential` used `kind in CHANGE_KINDS` (prototype lookup). It is only called with internal constants. | `Object.hasOwn`. | `worker/lib/chain/credentials.js` |

No public API, migration or schema changes. The new error codes are `unknown_operation` (now also for inherited names), `secret_revoked`, `forbidden`, `step_up_required` and `step_up_unavailable` on routing, and `endpoint_retired`.

## Role × action matrix for the touched actions

Rendered from `worker/lib/permissions.js` `MATRIX` and `worker/lib/step-up.js` `STEP_UP_POLICY` at this branch. This record does not change the matrix. It changes where the matrix is enforced.

| Action | owner | infra_operator | model_publisher | data_steward | analyst | auditor | support | Step-up |
|---|---|---|---|---|---|---|---|---|
| `registry.read` | yes | yes | yes | yes | yes | yes | — | — |
| `registry.endpoint.update` | yes | yes | — | — | — | — | — | routing |
| `traffic.allocate` | yes | — | — | — | — | — | — | routing |
| `endpoint.quarantine` | yes | — | — | — | — | — | — | routing |
| `registry.endpoint.retire` | yes | — | — | — | — | — | — | routing |
| `credentials.rotate` | yes | — | — | — | — | — | — | credentials |
| `routing.publish` | yes | — | — | — | — | — | — | routing, two-person |

`routing.publish` is `planned`, so it is not in `LEGACY_ADMIN_ACTIONS`. In `AUTHZ_MODE=legacy`, which is still production's mode, nobody can publish routing through `routingAdmin`. The test covers this, and it is the intended fail-closed state until the owner's role cut-over (#239). Step-up applies when `STEP_UP_ENFORCE` includes `routing` (or `all`). With no freshness window configured, approve and apply fail closed with `step_up_unavailable`.

## Threat model (the touched surfaces)

| Threat | Before | Mitigation now | Test |
|---|---|---|---|
| A signed-in non-admin names an inherited property as an operation to run `Object`/`Function` with attacker arguments, or to echo `env` | Reached `constructor` and returned `env` | Null-prototype table, own-key check, permission check before body read | A: 8 inherited names × 3 roles; env marker absent from the body |
| A caller without the permission makes the handler parse a large or hostile body | Body read before authorization | `checkActions` runs before `readBody` | A: `request.json` spy never called for analyst or infra |
| A compromised secret is brought back after revocation, under the same name or a fresh one | Accepted | Name refused at add; value refused at verify by fingerprint | B: same endpoint, other endpoint, renamed copy, concurrent adds |
| A role-less, out-of-scope or legacy principal publishes routing | Accepted (actor id only) | `routing.publish` for the revision's scope | C: 6 roles + no role + scoped owner + legacy flag |
| A stale session publishes routing without the verified person present | No step-up | Grant bound to op, revision, content hash and (apply) expected parent, single use | C: wrong hash, wrong op, other person's grant, replay, wrong parent |
| One grant is used twice in parallel, or consumed between check and write | n/a | Consumption is a statement in the change's own batch; the DB trigger refuses a second use and aborts the change | C: two racing approvals give one approval; competing consumption gives no approval and no event |
| A proposer approves their own change | Refused | Still refused; the refusal does not burn the grant | C |
| A restore re-enables an endpoint retired or quarantined after the backup | Came back `serving`, egress reached it | Audit-driven lowering guard plus terminal retirement in the registry | D: retire, quarantine, later re-verify respected, never raises, idempotent, tampered log refused |
| A registry write revives a retired endpoint | `retired` → `serving` accepted | `endpoint_retired` for state, traffic or locator | D: 4 refusals, 1 positive control |

**Cross-tenant access to node credentials and configuration.** Node credentials are platform-scoped, not tenant-scoped: no tenant-facing route reads `chain_credentials` or the registry. Isolation therefore rests on three things. First, the admin permission gate: every node and credential action is owner-only except `registry.read` and `registry.endpoint.update`. Second, scoped role assignments (`scopeCovers`); C shows an owner scoped to another chain is refused. Third, reference-only storage: no column accepts a value-shaped secret, and fingerprints only are stored. The control-plane manifest preflight refuses cross-environment references (`node-manifest`, `control-plane-observe` on main). Nothing in this change widens that.

## Evidence

Commands, run on this branch (base `c0bdeeca` plus this change), offline:

| Suite | Result |
|---|---|
| `node test/control-plane-adversarial.mjs` (new) | 63/63 |
| `routing-revisions`, `endpoint-enrollment`, `chain-credentials`, `node-restore-credentials` | 76/76, 106/106, 129/129, 34/34 (unchanged) |
| `roles`, `step-up`, `owner-lifecycle`, `admin-authz`, `roles-restore`, `admin-audit` | 177/177, 91/91, 104/104, 835/835, 18/18, 115/115 (unchanged) |
| `provider-registry`, `failover-rehearsal`, `runtime-acceptance-s08`, `node-journey`, `enrollment-actions-conformance`, `input-trace`, `node-acceptance` | 85/85, 27/27, 26/26, 39/39, 35/35, 36/36, 53/53 (unchanged) |
| `npm test` | see the PR description |

**Independent probe (S12, #944 @ `pr/944`).** `SECAUTHZ_359_ROOT=<checkout> node test/security-authz-control-plane.mjs`, run from a #944 worktree:

| Code under test | Passed | Failed | Gaps |
|---|---|---|---|
| #359 @ `c0bdeeca` | 89 | 3 | 7 |
| this branch | 94 | 0 | 5 |

Changed lines: [42] inherited operation names refused; [42] registry refuses `retired` → `serving`; [43] revoked secret cannot be re-attached; [48] no `env` in the body; [47] endpoint retired after the backup stays retired and unroutable.

The remaining 5 gaps:
- Three are labelled "(main)" by the probe. They close when #359 reaches main.
- The [39] manifest preflight gap.
- [44]. The probe drives the raw `propose`/`approve`/`apply`, which stay unguarded by design. The check lives in `routingAdmin`, and the lint keeps worker code off the raw functions. The probe needs a cell for `routingAdmin`; requested from S12.

**Mutation check.** Each fix reverted alone; the new suite must fail:

| Mutation | Failures |
|---|---|
| Inherited names resolve again | fails (1 + crash) |
| Handler skips the pre-dispatch permission check | 3 |
| Revoked secret-name check removed | fails (3 + crash) |
| Revoked fingerprint check removed | 2 |
| Routing permission check removed | 6 |
| Routing step-up skipped | fails (9 + crash) |
| Step-up consumption moved to a separate batch | 2 |
| Retirement no longer terminal in the registry | 5 |
| Restore guard skips endpoints | 5 |
| Restore guard allowed to raise (retired → quarantined) | fails: the terminal-retirement guard throws, so both layers hold |

## Residual risks and open items

1. **#359 is not mergeable.** It is 367 commits behind main and conflicted. Every control above, and the roles, step-up and owner-lifecycle stack it carries (#292, #296, #340 and #358 merged into stack bases after those reached main), is absent from production until a carrier merges main into #359 and it lands. This branch is stacked on #359 and changes no file outside it.
2. **No routing HTTP route exists.** `routingAdmin` is the only sanctioned entry, but nothing calls it yet (#244 console, via #200). When a handler is added, it must pass the `requirePrincipal` context and must not import the raw functions; the lint enforces the second part.
3. **Step-up enforcement and the freshness window are owner decisions** (#242). Until `STEP_UP_ENFORCE` includes `routing`, the permission check applies but step-up does not.
4. **The restore guard trusts the audit log.** A log rolled back to the same point as the data cannot be detected (as documented for roles). Registry-only changes (`updateEndpoint`) are versioned in `provider_registry_versions`, not in `admin_audit_log`, so the guard re-applies only audited workflow transitions.
5. **Retired-fingerprint refusal is global.** Rotating back to a value that a retired reference once carried, on any endpoint, needs a new secret value. This is intended; noted in case an operator expects otherwise.
6. Lookups of the form `TABLE[kind]` remain in `enrollment.js` (`TRANSITIONS`) and `interface.js` (`OPERATIONS`), but their keys come only from code constants, never from a request. No change made.
7. Unchanged from S12 and owner-only: chain scoping of the wallet principal (criterion 16), recovery (#243, blocked on #237/#238), role cut-over (#239).
