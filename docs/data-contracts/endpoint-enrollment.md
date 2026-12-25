# Endpoint enrollment (#214)

Code: `worker/lib/chain/enrollment.js`, `worker/handlers/admin/nodes.js` (not yet routed).
Schema: `migrations/0035_endpoint_enrollment.sql`. Tests: `test/endpoint-enrollment.mjs`.
Builds on the registry (#204), durable audit (#236), roles (#239) and step-up (#242).

A provider-chain endpoint earns traffic through recorded steps. Changing configuration is never enough.
`provider_endpoints.enrollment_state` is still what routing reads. The tables in this migration hold the history and
the evidence behind each step.

## States and transitions

| Kind | From | To | Permission | Step-up |
| --- | --- | --- | --- | --- |
| `register` | none | registered | `registry.endpoint.update` | if enforced |
| `start_verification` | registered, verification_failed, quarantined | verifying | `registry.endpoint.update` | if enforced |
| `verification_passed` / `_failed` | verifying | shadow / verification_failed | `registry.endpoint.update` | if enforced |
| `approve_canary` | shadow | canary (first rung) | `traffic.allocate` | **yes** (routing class) |
| `increase` | canary, serving | serving (next rung) | `traffic.allocate` | **yes** |
| `roll_back` | canary, serving | previous rung, or shadow at 0 | `endpoint.quarantine` | if enforced (routing class) |
| `quarantine` | verifying, shadow, canary, serving | quarantined | `endpoint.quarantine` | if enforced (routing class) |
| `guard_quarantine` | shadow, canary, serving | quarantined | automatic (`system:guard`) | — |
| `retire` | any except retired | retired (locator reference cleared) | `registry.endpoint.retire` | if enforced |

`verification_failed` is stored as registry state `verifying` with `last_verification = 'fail'`. Any transition not
in the table is refused with `invalid_transition`. For example, registered → canary is refused.

## Rules

1. **One batch per transition.** It writes the registry change (a new attributed version), the transition row (actor,
   kind, reason, from/to state and bps, and an evidence reference such as `verification:<id>`, `shadow:<id>` or
   `health:<ref>`), any evidence rows, the step-up consumption, and the durable audit row (`node.transition`).
   The registry write is a compare-and-swap on the version. If it loses, a batch guard aborts the whole batch,
   audit row included, and the result is 409 `version_conflict`.
2. **Approvals that add traffic**, increases included, need a passing shadow report younger than `max_report_age_ms`
   and newer than the latest start of verification (`shadow_report_predates_verification`), an approver who is
   not the registrant, `traffic.allocate`, and step-up whenever the routing class is enforced.
3. **Verification** checks identity against the chain's expected network id and genesis hash, then probes each
   declared capability through the adapter: latest/finalized head, `state_at_block` balance at the finalized block,
   `archive` at the declared earliest block, and a small `logs` range. Indexer capabilities have no read-only probe
   yet and are never marked verified. A pass needs correct identity and at least one verified capability. Every
   capability's verdict is recorded, and a failed capability never becomes routable.
4. **Shadow** sends the same read-only requests to the candidate and the reference at finalized blocks, comparing
   block hash and balance. An answer without a block hash is an error, and an endpoint cannot be its own reference. Nothing the candidate returns is served: the test drives 500 user reads through the
   routing-policy router (#258) with a revision that wrongly lists the shadow endpoint as a primary, and asserts on
   each result's `routing.servedEndpointId` (never the shadow endpoint), on the router's exclusion reasons
   (`state_shadow`, `no_traffic_allocation`), and that the shadow adapter is never called, even when the reference
   is down. A mutation (the same registry with the endpoint routable) serves it, so the check is not vacuous. The report is checked against stored criteria:
   minimum samples (a repeated question counts once), zero finalized mismatches, maximum error ratio and maximum head lag. The seeded values are
   provisional (`provisional = 1`); the real numbers come after baseline measurement under #209.
5. **The automatic guard** quarantines a shadow, canary or serving endpoint on `finalized_divergence`,
   `wrong_network` or `unhealthy`, with no human action. It writes an `endpoint_events` row for operators. A
   divergence found by a shadow run on a live endpoint triggers it directly.
6. **The allocation ladder** is stored configuration (`[100, 1000, 5000, 10000]` bps by default). The first rung is
   canary.
7. **History is append-only.** That covers transitions, verifications and shadow reports. `versionAt` recovers the
   endpoint configuration in force at any transition.

## Registry fix included

`endpointUpdateStatements`, now shared by `updateEndpoint`, puts a `batch_guards` statement straight after the version
UPDATE, keyed on `changes()`. Before this fix, two updates of the same endpoint in the same millisecond could both
pass the `(version, updated_at)` condition: the loser closed the winner's open history row, leaving none open. The
test reproduces that case.

## Operator notices

`worker/lib/chain/endpoint-notices.js`, table `endpoint_notices` (migration 0084). Tests: `test/endpoint-notices.mjs`
(`--workerd` repeats them on D1 in local workerd).

`relayEndpointNotices(db, { sender, now })` sends one notice for each automatic quarantine (`guard_quarantine` in
`endpoint_events`). Manual steps send none: a person took them, and they are in the audit log.

| What happens | Notice becomes | Sent again? |
|---|---|---|
| The sender accepts it | `sent`; `endpoint_events.delivered_at` is set in the same batch | No |
| The sender refuses it | `retry_scheduled`, then `failed: max_attempts` after four attempts | Until the limit |
| It is not known whether it went out | `failed: outcome_unknown` | No |
| No sender is configured | Unchanged; nothing is written | It waits |

- A notice is claimed before it is sent, so overlapping runs send it once. `sent` and `failed` are final in the database.
- Each notice is claimed at the moment it is sent. A run stops claiming after half a lease (`sending_lease_ms`), and a
  send with no answer by then is `outcome_unknown`. So a slow sender cannot make another run write off notices that
  were never tried.
- `unresolvedNotices(db)` lists the quarantines whose notice is not confirmed as sent, newest first, with the reason.
- The message holds registry ids, the cause, the former state and share, and the time. It holds no locator, and
  the sender's error text is not stored.
- Not wired: no route or cron calls it. The recipient and the channel are an owner decision (#214).

## Not in this slice

- **Routes and the admin UI** (state, allocation, last verified block and hash, health fields; desktop and 390 px
  keyboard-only). Routes are deferred through #200; the UI belongs to #244. `endpointSummary` returns what the UI needs.
- **Server-side adapters** for verification and shadow runs against a real endpoint (#212 HTTPS, #213 connector).
  Until then these are library calls driven by simulator adapters (#206).
- **Health-driven guard input** (#209) and the per-request-key deterministic split, which belongs to the routing
  revisions in #258. `traffic_bps` here is the endpoint's ceiling, and #258 allocates within it.

## History

- 2026-12-15 (S09 integration): retire checks its own permission, `registry.endpoint.retire` (owner decision on #214,
  2026-12-10: "Retire needs its own permission"). Manual quarantine and roll back take step-up when the routing class
  is enforced (same decision: "every node action ... Step-up: each one"). The automatic guard still needs none.
- 2026-12-15 (S09): shadow is proven unserved by response lineage (`routing.servedEndpointId`), not only by
  `traffic_bps = 0`. Removed the stale "not in this slice" line on credential revocation: retire has revoked the
  endpoint's live references in the same batch since 9f9122ea. The rehearsal on the simulator is recorded in
  `docs/ops/enrollment-rehearsal.md`.
- 2026-12-15 (S09): verification through an adapter that gates identity itself (#212 HTTPS) records `wrong_genesis` or
  `wrong_network` from the adapter's refusal, instead of `identity_unavailable`. Found by the rehearsal.
- 2026-12-18 (S24; S12 criteria 42, 47, 48): `NODE_OPERATIONS` has no prototype and is read only through
  `isNodeOperation` (own keys), so `constructor`, `toString`, `__proto__` and similar names are `unknown_operation`
  (404). `handleAdminNodeTransition` resolves the operation and checks `nodeOperationPermission(op)` before it reads
  the body; the library authorizes again. Retirement is terminal in the registry (`endpoint_retired` for any patch that
  leaves `retired`, adds traffic or sets a locator). After a restore, `runRestoreGuards` re-applies `retired` and
  `quarantined` from the newest `node.transition` audit row per endpoint. It only lowers, and records
  `node.restore_guard`. Record: `docs/verification/2026-12-18-s24-control-plane-defects.md`.
