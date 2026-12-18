# Verified identity linked to the SIWE principal (#238)

Version 2 (2026-12-15). History at the end.

Status: **design for the owner's decision.** No schema, route or enforcement is wired. What ships:
- the contract test `test/authz-identity-fields.mjs`, which pins the rule that already holds: email and display name are never an authorization source;
- `worker/lib/identity-link.js`, an option-neutral contract for the link. It refuses to link anyone until the owner records an option (see "Option-neutral contract" below).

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

**Recommendation, for the owner to decide:** A, with the verification recorded as a step-up-protected, audited activation by a verifier who is not the candidate. C can be added later in front of the console without changing the link model. B is a fallback where passkeys are unavailable.

## Proposed data model (not a migration yet)

The slot is requested on #200 once the option is chosen.

```sql
-- verified_identity: one row per principal; reference only, no personal data
CREATE TABLE verified_identity (
  principal_id      TEXT PRIMARY KEY REFERENCES users(id),
  record_ref        TEXT NOT NULL,     -- opaque reference into the private record (#237)
  method_class      TEXT NOT NULL CHECK (method_class IN ('passkey_in_person','passkey_remote','second_signer','external_idp')),
  verifier_id       TEXT NOT NULL REFERENCES users(id),
  status            TEXT NOT NULL CHECK (status IN ('pending','active','expired','suspended','revoked')),
  verified_at       INTEGER,
  expires_at        INTEGER,
  version           INTEGER NOT NULL DEFAULT 1,
  updated_at        INTEGER NOT NULL,
  CHECK (verifier_id <> principal_id)
);
-- option A only: authenticators bound at activation
CREATE TABLE principal_passkeys (
  credential_id     TEXT PRIMARY KEY,
  principal_id      TEXT NOT NULL REFERENCES users(id),
  public_key_cose   BLOB NOT NULL,
  sign_count        INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  revoked_at        INTEGER
);
```

No column holds a name, email, phone or document number. A static schema check would assert this in the migration's PR.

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

## Activation flow

1. The candidate signs in with SIWE. Their principal exists, with no link.
2. Out of band, the verifier checks the candidate against the private record (#237) using the chosen method. For option A, the candidate registers a passkey during that session.
3. The verifier calls the activation action with `record_ref`, `method_class` and a reason, under step-up (#242). Separation of duties: the verifier is never the candidate, and the first owner's activation follows the bootstrap process in #243.
4. One audited batch writes the link row and its audit row (#236), or neither.
5. Expiry is handled like role expiry in #292: met on read, marked, audited as `system:expiry`. Revocation and suspension are audited actions by the owner role.

## Enforcement point

The check goes in `requirePermission` (`worker/lib/admin.js`), after the role decision and only when the role decision allows. It applies to actions whose permission is marked `requires_identity_link` in `worker/lib/permissions.js`. It reads only `verified_identity.status` and `expires_at` for the principal id.

The `IDENTITY_LINK_MODE` switch takes three values:
- `off`: today's behaviour;
- `warn`: log a disagreement, as dual mode does;
- `enforce`: refuse.

Rollback is setting it back to `off`; the table stays.

The #296 matrix already lists "principal without an active identity link" as a pending cell. It becomes a real cell when the check exists.

## Console

The header shows the session's email beside "admin" today. It should read as a contact address: for example the label "Contact email (not used for access)", or no email at all in the console header. This is a copy change in `assets/js/admin.js`, made with the console owners.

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
- **Storage.** Storage is an interface with compare-and-set on `version`. `memoryLinkStore` is the reference. The D1
  table waits for the option.

Not wired: no route, no migration, and no call from `requirePermission`. Those are requests to S03 and the roles
owner, made once the option is recorded.

## Open decisions for the owner

1. Option A, B or C (recommendation: A).
2. Read-only access for roles without an active link (default proposed above).
3. Link lifetime before re-verification (no default proposed).
4. Who may act as verifier for roles other than owner.

`threat_model.md` describes the link contract and its fail-closed state. The option-specific threat notes are added once the option is chosen.

## History

- Version 2 (2026-12-15): added the option-neutral contract `worker/lib/identity-link.js`. It refuses to link until an option is recorded, and the link lifetime has no default.
- Version 1 (#359): options, recommendation, proposed schema, contract test for identity-like fields.
