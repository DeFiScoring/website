# Step-up for sensitive admin actions (#242)

Version 3 (2026-12-15). History at the end.

Code: `worker/lib/step-up.js`, `worker/handlers/admin/step-up.js`. Schema: `migrations/0030_step_up.sql`.
Tests: `test/step-up.mjs`. Builds on roles (#239) and durable audit (#236).

A session shows who signed in, which may have been up to 30 days ago. A **step-up grant** shows that the same
principal approved *this exact change* just now. Grants are kept server-side, are single-use, and are bound to
the principal, the action and the digest of the change. The client only holds the grant id.

## Policy

`STEP_UP_POLICY` has one row for every permission in `worker/lib/permissions.js`; the test fails if a
permission has no row. Every read-only action is `required: false`. These actions require step-up:

| Action | Class | Two-person |
| --- | --- | --- |
| `users.admin_flag` | roles |  |
| `registry.endpoint.update` | routing |  |
| `registry.endpoint.retire` | routing |  |
| `endpoint.quarantine` | routing |  |
| `credentials.rotate` | credentials |  |
| `routing.publish` | routing | yes |
| `traffic.allocate` | routing |  |
| `model.promote` | model | yes |
| `model.rollback` | model |  |
| `corrections.apply` | override |  |
| `evidence.override` | override | yes |
| `roles.grant` | roles |  |
| `roles.revoke` | roles |  |
| `recovery.execute` | roles | yes |
| `policy.update` | roles | yes |

Every node action the owner (Super Admin) holds requires step-up, manual quarantine and rollback included. The
owner decision on #214 (2026-12-10) reads: "Super Admin | every node action: canary, allocation, drain, rollback,
quarantine, rotate, revoke, retire, register and verify | Step-up: each one", and "`owner` gains ...
`endpoint.quarantine` and `credentials.rotate`, all behind step-up." The automatic guard quarantine
(`system:guard`) is not a principal's action and needs no step-up, so a bad endpoint still stops receiving traffic
without waiting for a person.

The two-person column is data, checked by `checkTwoPerson(action, {proposerId, approverId})`: the approver of a
change cannot be its proposer. Routing revisions (#258) already enforce this rule at approval.

## Flow

1. `POST /api/admin/step-up/challenge {action, resource, payload}`. A challenge is issued only for an
   action the caller is allowed to take on that resource. The server computes
   `payload_digest = sha256(canonical({action, resource, payload}))`, mints a 16-byte nonce, and returns a
   human-readable statement. The statement covers the environment, action, principal, wallet, summary, digest,
   nonce, issue time and expiry. The challenge lasts 5 minutes. The summary is written by the server from the
   same values as the digest (`describeChange`); nothing the page sends is used. For a change it has no words
   for, the summary gives the action and the ids it names, and says that the details are only in the digest.
2. The principal signs the statement with their primary wallet (EIP-191 `personal_sign`, method class
   `wallet_signature`).
3. `POST /api/admin/step-up/verify {challenge_id, signature}`. The signer must be the challenged principal's
   wallet, and the caller must be that same principal. Expiry uses the server clock only, and a challenge is
   expired when `now >= expires_at`. The grant is then fresh for `STEP_UP_FRESHNESS_MS`.
4. The mutation carries `step_up_grant` in its body, or the `x-step-up-grant` header.
5. `POST /api/admin/step-up/cancel` cancels the caller's own challenge. The console keeps the form, so the user
   can request a new challenge without re-entering anything.

Without a usable grant the mutation answers **403** with
`{error: "step_up_required", action, payload_digest, challenge, reason?}`. The `reason` field is one of
`grant_not_found`, `grant_principal_mismatch`, `grant_consumed`, `grant_not_verified`,
`grant_action_mismatch`, `grant_payload_mismatch` or `grant_expired`.

## Single use, enforced in the database

The grant is consumed by inserting a row into `step_up_consumptions`. That insert runs in the same D1 batch as
the mutation and its audit row. A `BEFORE INSERT` trigger aborts the whole batch unless the grant is
`verified`, unexpired, and bound to the same principal, action and digest. `checkStepUp` runs before any write
and only explains the outcome; the trigger is the authority. If two requests race on one grant, exactly one
change commits and the other gets `step_up_required`. The binding columns of a grant are immutable.

## Configuration

| Variable | Meaning | Default |
| --- | --- | --- |
| `STEP_UP_ENFORCE` | Comma-separated list of classes to enforce, or `all`. | unset: nothing enforced. A name that is not a class, or a value that names none (`,`), enforces every class. |
| `STEP_UP_METHODS` | Enabled method classes. `none` disables step-up. | `wallet_signature` |
| `STEP_UP_FRESHNESS_MS` | How long a verified grant stays usable, in whole milliseconds. | **unset: step-up unavailable** |

Rollout is per class, starting with `roles`, as the issue asks. Rollback means removing the class from
`STEP_UP_ENFORCE`. Once policy changes are routed, that change is itself a `policy.update`, which requires step-up
and two people; the break-glass path is #243.

### The freshness window is a recorded unknown

The issue says the initial value is "to be set after a usability baseline". No baseline has been run, so the
value is not decided and the code has no default (`STEP_UP_FRESHNESS` in `step-up.js` records this). While
`STEP_UP_FRESHNESS_MS` is unset, empty, or not a positive whole number:

- no challenge is issued and no outstanding challenge is verified;
- every enforced action, and the always-stepped-up owner ceremony (#243), answers **403
  `step_up_unavailable`** with `reason: "freshness_unset"`, even when the caller holds a grant verified earlier;
- routine actions are unaffected, and nothing is written by any refusal.

A grant keeps the window it was verified under (`freshness_ms` on the grant row). Raising the setting later does
not extend an issued grant. Test suites set a fixture value; it is not a recommendation.

## Safe failure states

`STEP_UP_FAILURE_STATES` lists every refusal. Each is a 4xx with a stable code, none writes the change, and the
console keeps the form so the user can try again.

| State | Status | Error | Reason |
| --- | --- | --- | --- |
| No method enabled | 403 | `step_up_unavailable` | `no_method` |
| Freshness window unset | 403 | `step_up_unavailable` | `freshness_unset` |
| Required, no grant sent | 403 | `step_up_required` | |
| Grant unknown, another principal's, consumed, not verified, for another action or payload, expired | 403 | `step_up_required` | `grant_*` |
| Challenge expired | 403 | `challenge_expired` | |
| Challenge cancelled | 409 | `challenge_cancelled` | |
| Challenge already verified | 409 | `challenge_verified` | |
| Signature by another key or over an edited statement | 403 | `signature_mismatch` | |

Grant expiry uses the server clock: a grant is expired when `now >= grant_expires_at`.

## Audit

A stepped-up mutation's audit row stores `step_up_json`:
`{method_class, grant_id, verified_at, freshness_ms, nonce_ref: "sha256:<16 hex>", payload_digest}`.
The row never stores the signature, the raw nonce or the statement. `step_up_json` is part of the row hash when
present, so editing it breaks the chain. Rows written before this column existed keep their hashes.

## Wired now

| Path | Action | Payload bound |
| --- | --- | --- |
| `PATCH /api/admin/users/{id}` with `is_admin` | `users.admin_flag` | `{is_admin}` on `{user_id}`. A request that also has `suspended` is refused (`one_change_per_confirmation`) |
| Role grant (`grantRole`) | `roles.grant` | `{role_id, scope, expires_at}` on `{principal_id}` |
| Role change (`changeRole`) | `roles.grant` | the changed fields, on `{assignment_id}` |
| Role revoke (`revokeRole`) | `roles.revoke` | `{}` on `{assignment_id}` |

Other required actions (`credentials.rotate`, `routing.publish`, `traffic.allocate`,
`registry.endpoint.update`, `model.*`, `evidence.override`, `corrections.apply`, `recovery.execute`,
`policy.update`) have no route yet. Each one calls `checkStepUp` and passes `stepUp` to `recordAudited` when
its route lands.

## Not in this slice

- A second factor or passkey method. The mechanism is an owner/security decision under #238, and smart-contract
  (ERC-1271) wallets cannot step up until it is made.
- `step_up_required` cells in the role × action matrix (#240). These are requested from the matrix owner,
  together with the route wiring; see "Requested" below.
- The freshness value (owner, after a usability baseline) and enabling `STEP_UP_ENFORCE` in production.

## Requested

**Route-level matrix cells (#240, `test/admin-authz.mjs`).** Once `/api/admin/step-up/*` and the role routes are
wired, replace the PENDING line "principal without a completed step-up" with real cells. Run the matrix twice: with
`STEP_UP_ENFORCE=all` and a fixture `STEP_UP_FRESHNESS_MS`, and with `STEP_UP_FRESHNESS_MS` unset. For every routed
action whose `STEP_UP_POLICY` row is `required: true`, assert the following:
- an allowed principal without a grant gets 403 `step_up_required`;
- the same principal with a grant for that exact change gets the allowed status;
- with the window unset, the result is 403 `step_up_unavailable`;
- a denied principal still gets 403 `forbidden`, because step-up never reveals more than the permission check.

Status (2026-12-24): `roles.grant` and `roles.revoke` also run through the router, with a used, an expired and
someone else's confirmation refused (`test/admin-authz.mjs`, "life").

Status (2026-12-15): these four cells run in `test/admin-authz.mjs` for `users.admin_flag` through the router and
for `roles.grant`, `roles.revoke`, `credentials.rotate`, `registry.endpoint.update`, `endpoint.quarantine` and
`registry.endpoint.retire` through their handlers. Every handler answers a step-up refusal, `step_up_unavailable`
included, with the library's body flat (`{ error, reason, ... }`). The route-level run for roles, credentials and
nodes waits for S03 routing; the remaining required actions wait for a handler that serves them.

**Console flow.** Built for the one change the console can already make that needs step-up: the admin flag in the
Users section (`assets/js/admin-step-up.js`). The reason is a required field of the account dialog. The node, model and source sections stay read-only by owner decision
(#244). `AdminStepUp.run({ api, send, action, resource, payload, change })` sends the change, and only when the server
answers `step_up_required` opens a dialog with the change, its before and after, the reason and the text to sign.
Cancelling, a declined signature, the wrong wallet and an expired request each say that nothing was changed and keep
the reason and the note. `step_up_unavailable` offers only Close. A step-up refusal no longer sends the operator to
the "no longer has access" card. Test: `test/admin-step-up-a11y.cjs`, desktop and 390 px, keyboard only.

The signed text is written by the server from the same values as the digest (`describeChange`), so a page cannot
describe one change and have another signed. For an action without a server description the caller's summary is still
used; add one when such an action gets a console flow.

Limits: the wallet must be a browser extension (`window.ethereum`). WalletConnect and smart-contract wallets cannot
confirm here.

## History

- Version 3 (2026-12-15): `registry.endpoint.retire` (new permission) and `endpoint.quarantine` require step-up,
  routing class, per the #214 owner decision. Version 2 said quarantine was deliberately not stepped up; that is
  superseded. The requested matrix cells run at handler level; handlers surface `step_up_unavailable` flat.
- Version 2 (2026-12-15): the freshness window has no default. Unset or invalid means step-up is unavailable and
  enforced actions fail closed (`reason: freshness_unset`). Added the failure-state table and the requested
  matrix cells and console checklist.
- Version 1 (#340): policy, challenge flow, single-use grants, provisional 5-minute window.
