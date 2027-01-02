# Verified identity linked to the SIWE principal (#238)

Version 3 (2026-12-24). History at the end.

Status: **option A chosen by the owner on 2026-12-24: a passkey registered at enrolment.** It is built and off by default. Nothing is enforced until the settings below are made.

| Setting | What it does | While unset |
|---|---|---|
| `IDENTITY_LINK_OPTION` | `passkey` | No link can be proposed (503) |
| `IDENTITY_LINK_LIFETIME_MS` | How long a link lasts before the person is verified again. **Owner decision, still open** | No link can be activated (503) |
| `PASSKEY_RP_ID` | The host the passkeys belong to, for example the site's own. Changing it later makes every passkey useless | No passkey step starts (503) |
| `IDENTITY_LINK_MODE` | `off`, `warn` or `enforce` | `off`: as before |
| `ADMIN_ROLES_API_ENABLED` | Opens the routes, with the other role routes | The routes answer 404 |

People are named by role only: the designated owner, the verifier, the candidate. Identity details live only in the private record described in `docs/identity-hygiene.md` (#237).

## What exists now

- **The principal.** A principal is a `users` row created at the first SIWE sign-in and keyed by wallet.
- **Authorization.** It reads the session's user id, the legacy `is_admin` flag, and (from #292) role assignments. In `requirePrincipal`, the principal object handed to `authorize()` carries exactly `id`, `is_admin` and `assignments`.
- **`users.email`.** It is a contact field. The alert-channel path fills it when it is empty, and billing prefill reads it. No authorization decision reads it. That rule is now enforced by the test above instead of holding by omission.

## Requirements (from #238)

1. A privileged role needs an **active link** between the principal and an independently verified person. A wallet signature alone is not enough, and a verification alone is not enough.
2. The link stores **a reference only**: no name, email or document number in D1.
3. Activation is performed by a second party, is protected by step-up (#242) and writes a durable audit row (#236). Expiry and revocation are audited as well.
4. Email, display name, alert channels and leads are never read by authorization code.
5. A configuration switch can turn the requirement off if enrollment fails. The table stays.

## Options

| | A. Passkey (WebAuthn) bound at enrollment | B. Second independent signer | C. External identity provider in front of the console |
|---|---|---|---|
| **What proves "the verified person"** | A platform authenticator registered during an in-person or video verification by the verifier; every privileged session also asserts the passkey | A second key, held by the verified person on separate hardware, co-signs privileged sessions or actions | The provider's login (with its own MFA) gates `/admin/*` and `/api/admin/*`; the console then maps the provider subject to the principal |
| **Fits Workers** | Yes: WebAuthn verification is ordinary signature checking with WebCrypto (P-256, Ed25519); no third party | Yes: the same SIWE/EIP-191 verification already in `worker/lib/auth.js` | Depends on the provider and on the edge access product; needs configuration outside this repository |
| **New personal data in the platform** | None: credential id and public key only | None: a second address, which is a pseudonymous key and is stored only as a hash if preferred | The provider subject id (opaque); the identity data stays with the provider |
| **Phishing resistance** | High (origin-bound) | Medium (depends on signing UX) | Depends on the provider's MFA |
| **Recovery (#243)** | Register a new passkey after re-verification; old ones are revoked | Rotate the second key after re-verification | Through the provider's own recovery, which becomes part of the trust base |
| **Operational dependency** | None beyond the browser | Second device for every privileged session | An external vendor, its availability and its account administration |
| **Cost** | None | None | Possibly per-seat; not decided here |
| **Failure mode if mis-set** | Privileged actions refused (fail closed) | Privileged actions refused | Console unreachable if the provider is down |

**Chosen: A** (owner, 2026-12-24), with the verification recorded as a step-up-protected, audited activation by a verifier who is not the candidate. C can be added later in front of the console without changing the link model. B is a fallback where passkeys are unavailable.

## Data model (migration 0081)

| Table | What it holds |
|---|---|
| `verified_identity` | One row per principal: the opaque private-record reference, the option, the method class, the verifier, the state, the times and a version |
| `principal_passkeys` | The passkey's id, public key, signature counter and fingerprint, and whether it can be synced. States: `registered`, `proposed`, `active`, `revoked`. One active passkey per principal |
| `passkey_challenges` | One-use challenges, valid for five minutes, bound to the session that asked |
| `passkey_sessions` | The sessions in which the active passkey was used. The row ends with the session |

Rules for changes that meet:

- A passkey waiting to be verified cannot be exchanged from another open session (`passkey_from_other_session`). The person's page also marks a passkey that another session registered.
- An activation, suspension or revocation applies to the link version that was signed. A later version answers 409 `version_conflict`.
- An owner whose own link was suspended or revoked meanwhile cannot end someone else's, so two owners cannot end each other's links at once.

No column holds a name, email, phone or document number; `test/identity-link.mjs` checks the columns. The database itself refuses a link that starts active, a change to a revoked link, and a verifier who is the candidate.

## States

| State | Privileged actions | Read-only role access |
|---|---|---|
| no link | refused (`identity_link_required`) | per policy (default: allowed for `auditor`/`analyst`, refused for others) |
| pending | refused | as above |
| active | allowed if the role allows | allowed |
| expired | refused (`identity_link_expired`) | per policy |
| suspended | refused (`identity_link_suspended`) | refused |
| revoked | refused (`identity_link_revoked`) | refused |
| wallet changed | the link belongs to the old principal id and does not move; the new principal starts at "no link" | — |

## Enrolment

1. The candidate signs in with their wallet and holds a role. In `enforce` mode the role allows only reading until the link is active.
2. **With the verifier present**, the candidate registers a passkey (`POST /api/admin/identity/passkey/register`). Their screen shows a 16-character fingerprint.
3. The verifier checks the person against the private record (#237) and proposes the link with that fingerprint, the method (`passkey_in_person` or `passkey_remote`), the opaque record reference and a reason (`POST /api/admin/identity/{id}/propose`). The passkey must be the candidate's own, and still unbound.
4. The same verifier activates the link with a step-up (`POST /api/admin/identity/{id}/activate`). The step-up is always required here, even where step-up is not enforced. What the verifier signs names the account.
5. In each new session the person uses the passkey once (`POST /api/admin/identity/passkey/assert`). Without it, changes are refused with `identity_passkey_required`.

Proposal, activation, expiry, suspension and revocation each commit together with their audit row (#236), or not at all. Each also ends the person's passkey sessions and any step-up already granted.

| Event | What happens |
|---|---|
| Lost device | The person registers a new passkey and is verified again. The link is pending, and refuses, until it is activated. The old passkey is then revoked |
| Suspension | Changes and reading are refused. Lifting it is an activation with step-up; it keeps the old end date, because nobody was verified again |
| Revocation | Final for this principal. All their passkeys are revoked |
| Database restore | `runRestoreGuards` compares each link with the audit log. An older restored link gets the revocation or suspension the log records; any other becomes expired. Nothing is made active |
| Account deletion | Refused (409) for anyone with a link or who verified someone, as for role records |

## Passkey checks

`worker/lib/passkey.js` requires: the expected ceremony, the challenge, an `https` origin from `ALLOWED_ORIGINS` on the passkey host, no cross-origin frame, the host's hash, the person present and verified by the device, a P-256 or Ed25519 key, a valid signature, and a counter that grows (authenticators that do not count send 0).

Attestation is not evaluated: the verifier's match is what makes a passkey trusted, not its maker.

## Enforcement point

`requirePrincipal` (`worker/lib/admin.js`) reads the link's state and puts it on the principal. `authorize()` (`worker/lib/permissions.js`) then refuses an action the role allows, when the action needs a link and the link is not active. Every route and library that decides through `authorize()` is covered, the legacy admin flag included. The state can only refuse; it never allows.

`IDENTITY_LINK_MODE`:
- `off`: as before, with no database read;
- `warn`: allow, and log the refusal it would be;
- `enforce`: refuse.

An unknown value counts as `enforce`. If the link cannot be read, changes are refused (`identity_link_unavailable`).

**Order for turning it on.** Two owners first enrol each other while the mode is `off`, then `warn`, then `enforce`. With only one owner nobody can verify them, so `enforce` would leave no one able to change anything. Rollback is setting the mode to `off`; the tables stay.

## Console

The console header shows the wallet and "admin", and no email: the stored address is a contact detail, not proof of who someone is.

The **Identity** section (`assets/js/admin-identity.js`) covers the enrolment above: register a passkey and read out its fingerprint, use the passkey in this session, and, for the verifier, propose, activate, suspend and revoke. While the routes are off it says that verified identity is not switched on. The private reference is entered there but never shown again.

An identity refusal (403 with an `identity_…` reason) keeps the console open and says what to do. So does a role that lacks one action (`not_permitted`). Losing every role still closes the console and clears it. Test: `test/admin-identity-a11y.cjs`, 1280 and 390 px, with Chromium's virtual passkey device. A real device has not been tried.

## What this PR proves now

`test/authz-identity-fields.mjs` (14/14):
- **Static check.** `permissions.js`, `roles.js`, `admin.js`, `step-up.js` and `owner.js` never read email, display name, alert channels or leads. Permission names such as `leads.read` are allowed. Every `worker/lib` module that exports an authorization decision must be in the checked list.
- **Runtime, through the real router, in `legacy`, `dual` and `roles` modes:**
  - Setting `users.email` through the alert-channel path changes no decision.
  - Changing or clearing email and display name directly changes no decision.
  - Two principals sharing an email get independent decisions.
  - The principal handed to `authorize()` holds only `id`, `is_admin` and `assignments`.
- **Mutations.** Four mutations to `requirePrincipal` are each caught: a principal carrying email; display name granting admin; and two that hide the field name from the static check (email granting admin, inheriting a same-email principal's roles).

## Option-neutral contract (`worker/lib/identity-link.js`)

This is the part every option shares. It is tested in section 3 of `test/authz-identity-fields.mjs`. Each case runs
once under each of A, B and C with a fake adapter, and the outcomes must be identical.

| Recorded unknown | Configuration | While unset |
| --- | --- | --- |
| The option (A, B or C), `IDENTITY_OPTION` | `IDENTITY_LINK_OPTION` = `passkey`, `second_signer` or `external_idp` | No link can be proposed or activated: `identity_option_unrecorded` (503). Revocation and suspension still work. |
| Link lifetime, `LINK_LIFETIME` | `IDENTITY_LINK_LIFETIME_MS` | Activation refused: `link_lifetime_unset` (503). |

Enforcement switch `IDENTITY_LINK_MODE`: `off` (default, today's behaviour), `warn`, `enforce`. An unrecognised value
is treated as `enforce`.

- **Privileged actions.** Every mutating permission counts as privileged, until `permissions.js` marks
  `requires_identity_link` per action. Unknown actions fail closed.
- **Lifecycle.** The transitions are data (`LINK_TRANSITIONS`): none → pending → active → expired, suspended or
  revoked. A suspended link can be re-activated. An expired link is re-verified as a new pending link. `revoked` is
  terminal.
- **Expiry.** An active link is expired from `expires_at` onwards (`now >= expires_at`). `expireLink` marks it and
  records `system:expiry` as the actor.
- **Decision.** `requireActiveLink(env, store, principalId, action)` answers 403 with a stable code from
  `LINK_REFUSALS`: `identity_link_required`, `identity_link_pending`, `identity_link_expired`,
  `identity_link_suspended` or `identity_link_revoked`.
- **Separation of duties.** The verifier is never the candidate. Activation is done by the same verifier, under
  step-up. Suspension and revocation need someone other than the link holder, and a reason.
- **Reference only.** `record_ref` must be opaque: 8–128 characters from `[A-Za-z0-9._:-]`. A value containing
  `@`, a wallet address or a run of six or more digits is refused.
- **The option's own step** is an adapter `{ option, methodClass, verify(evidence) }`, which the chosen option
  supplies. Its `option` must equal the recorded one, and its method class must belong to that option.
- **Audit.** Each write returns the audit record to commit with it: `identity.link_propose`, `_activate`, `_expire`,
  `_suspend` or `_revoke`.
- **Storage.** Storage is an interface with compare-and-set on `version`. `memoryLinkStore` is the reference.

The D1 storage, the passkey steps and the state `authorize()` reads are in `worker/lib/identity-store.js`. The tests are `test/identity-link.mjs` (through the real router, with a synthetic authenticator) and `test/authz-identity-fields.mjs`.

**Not built yet:** the console pages for registering and using a passkey.

## Open decisions for the owner

1. ~~Option A, B or C.~~ A, 2026-12-24.
2. Read-only access for roles without an active link (default proposed above).
3. Link lifetime before re-verification (no default proposed).
4. Who may act as verifier for roles other than owner.

`threat_model.md` describes the link and what the passkey does and does not stop.

## History

- Version 3 (2026-12-24): the owner chose option A. Migration 0081, the passkey steps, the routes and the check in `authorize()`, all off by default.
- Version 2 (2026-12-15): added the option-neutral contract `worker/lib/identity-link.js`. It refuses to link until an option is recorded, and the link lifetime has no default.
- Version 1 (#359): options, recommendation, proposed schema, contract test for identity-like fields.
