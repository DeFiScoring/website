# Account sign-in methods: unlink, sign out everywhere, deletion

Version 2 · #255 · tested by `test/account-matrix.mjs`

An account can have up to three sign-in methods: a wallet (SIWE), Google
(OIDC) and a verified email address. This page records how a method is
removed, how every session ends, and what account deletion erases. It also
records the recovery and collision flows that are designed but not built.

## Status

| Piece | Code | Route | Status |
|---|---|---|---|
| Remove a wallet | `handleWalletUnlink` (`worker/handlers/wallets.js`) | `DELETE /api/wallets/{address}` | live on `main` |
| Remove email or Google | `handleIdentityUnlink` (`worker/handlers/account-session.js`) | `DELETE /api/auth/identities/{provider}` | route and account page |
| Sign out everywhere | `handleSignOutAll` (`worker/handlers/account-session.js`) | `POST /api/auth/sessions/revoke-all` | route and account page |
| Complete delete list | `eraseAccount` (`worker/lib/account-delete.js`) | `POST /api/account/delete` | live |
| Recover a lost method | none | none | designed below, not built; not advertised in the UI |
| Identity-collision recovery | none | none | designed below, not built; not advertised in the UI |

The account page offers removal of email or Google only while another method
is linked, and says when a recent sign-in is needed. It does not offer
recovery, which is not built.

The page names the account by the address it signs in with. `GET
/api/auth/identities` returns that address to its owner as `email_address`
(`null` without an email method), because `users.email` is a contact address
and may be another one. Without it the page shows the shortened wallet.

## Linking a wallet, and when a 401 ends the session

`401` alone does not mean that the session has ended. The pages
(`assets/js/auth.js`) take it as ended only for the answer `requireSession()`
gives without one: `unauthorized`, with any reason but
`session_hmac_key_unset`. `POST /api/wallets/link` also answers `401` for a
signature that does not verify, such as `signature_address_mismatch` or
`unknown_or_expired_nonce`. The person then stays signed in, reads that the
wallet was not linked, and can sign again.

## Removing email or Google

`DELETE /api/auth/identities/{provider}`, where `provider` is `email` or
`google`. Wallets are removed with `DELETE /api/wallets/{address}`, which
follows the same rules.

| Condition | Answer |
|---|---|
| no session | `401 unauthorized` |
| provider other than `email` or `google` | `400 invalid_provider` |
| session older than 10 minutes (`RECENT_FACTOR_MS`) | `403 recent_signin_required` |
| the method is not linked to this account | `404 identity_not_linked` |
| it is the last way in (no other identity, no linked wallet, no primary wallet) | `409 last_signin_method` |
| otherwise | `200 { success: true, removed, sessions_ended }` |

- The recency check, the last-method check and the delete are one statement,
  so a session revoked or expired in between removes nothing.
- Sessions do not record which method created them. Any other walletless
  session may have come from the removed method, so they all end in the same
  D1 batch. The current session stays. Wallet sessions stay, because they are
  tied to a wallet that is still linked.
- Afterwards, signing in with the removed identity starts a separate, empty
  account. Accounts are not merged.
- Every answer is `cache-control: no-store`.

## Sign out everywhere

`POST /api/auth/sessions/revoke-all` ends every session of the account,
including the one making the request, and clears the cookie. It needs a
valid session but not a recent one, because it only takes access away.
The answer is `200 { success: true, sessions_ended }`. The account, its
methods and other accounts' sessions are unchanged.

## Deletion

The route refuses before anything is erased while Stripe would charge the
account again: `409 subscription_active`, with the way to the billing portal.
A subscription that is already cancelled for the end of its period does not
block. A subscription row that cannot be read answers
`503 subscription_check_unavailable`, also with nothing erased. The other
refusals, for owners and role holders, are in `docs/owner-lifecycle.md`.

`eraseAccount` deletes, children before parents, every row tied to the
account. The list does not rely on `ON DELETE CASCADE`:

- alert deliveries, events, observations and rule state, then alert rules and
  channels;
- quotas, watched wallets, API key usage and API keys;
- portfolio positions, import runs and sources, then portfolios;
- staff notes about the account (removed by cascade on D1 today as well);
- the email address given to an advisor for product updates, when it is the
  address the account signs in with. Another address is not known to belong to
  the account, so it stays until its owner asks;
- the subscription, sign-in identities, sessions and linked wallets;
- per proven wallet: health scores, watchlists, community votes and, when
  `INTEL_SALT` is set, intel events;
- the user row, last.

Each statement is independent. A failed table is reported in `errors` and the
rest still run. `test/account-matrix.mjs` runs the helper with foreign keys
off in all 11 method combinations. It also fails when a new table with a
`user_id`, or a foreign-key descendant of one, is missing from the list.

### On the account page

"Delete my data" opens a dialog (`account/index.html`) that lists what is
deleted and what stays. Change that list together with `eraseAccount`. The
request goes out once, after a tick box and a second button. The page says
"deleted" only for a `200`:

| Answer | What the page does |
|---|---|
| `200` | says the account was deleted and shows the sign-in card |
| `207` with `errors.account_risk` | the account and session are still there: the dialog stays and says so |
| any other `207` | signed out; says only part was deleted and gives the address for the rest |
| `401` | shows the ended session |
| `409`, `503` | the dialog stays with the `message` of the answer |
| anything else, or no answer | asks for the session again and says what is known from it |

"Download my data" gives the account export when signed in, and the export by
address (`?address=`) to anyone. When a part could not be read, the page says
that the file is incomplete.

## Not built: recovery and collisions (design note)

These are proposals. They need backend work, a staging check and owner
decisions before the UI mentions them.

- **Lost method.** A person who still has another linked method signs in with
  it and links a replacement. That works today. A person who has lost every
  method has no self-service path. Recovery would need a verified contact
  channel and a waiting period. The waiting period is an open owner decision,
  and no default is assumed. Until then, the only path is support. Support
  never moves an identity between accounts on the strength of a matching
  alert email.
- **Identity collision.** A method that already belongs to another account
  cannot be linked (`linked_conflict`, `wallet_owned_by_another_user`). The
  message must not say which account owns it. The proposed recovery is to sign
  in to the other account with that method, remove it there (or delete that
  account), then link it here. This uses only the flows above and needs no
  merge.
- **Privileged accounts.** Administrators sign in with a wallet only. The
  separate step-up for privileged roles is #238 and #242.

## History

- 2026-12-26: download and deletion on the account page; `email_address` in
  the answer of `GET /api/auth/identities`.
- Version 2 (2026-12-23, S02): the unlink and sign out everywhere routes, and
  their controls on the account page.
- Version 1 (2026-12-15, S09): unlink of email and Google, sign out
  everywhere and the complete delete list, as handlers and helpers with
  tests; recovery and collision flows recorded as design only.
