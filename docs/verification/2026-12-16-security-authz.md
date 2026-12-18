# Security and authorization criteria, verification 2026-12-16

Session S12, verification only. Base `main` @ `580e24bb`. Synthetic identities only: `example.com/.org/.net` emails, deterministic throwaway wallet keys, invented tenant, book and endpoint ids, fake secret values and a stubbed `fetch`. No live data, credential, production setting or provider was touched. No code outside `test/` and this record was changed.

**Status words.** *Main*: met by code on `main`. *Branch*: met only in unmerged code (named). *Partial*: some of the criterion holds. *Not met*: a confirmed defect or a missing control. *Owner*: needs an owner decision or action.

## How to reproduce

| Suite (new, fixture-only) | `main` | With unmerged code |
|---|---|---|
| `test/security-authz-routes.mjs` | 135/135 | — |
| `test/security-authz-identity.mjs` | 85/86, 4 gaps (1 FAIL: criterion 48) | — |
| `test/security-authz-sharing.mjs` | 34/35, 20 gaps (1 FAIL: criterion 48) | 83/89 with `SECAUTHZ_PRO_ROOT` = `claude/inspiring-carson-zplqv9` and `SECAUTHZ_DIST_ROOT` = `claude/eloquent-lamport-b2r2wt` |
| `test/security-authz-control-plane.mjs` | 45/45, 15 gaps | 89/92 with `SECAUTHZ_359_ROOT` = PR #359 @ `c0bdeeca` |

```
node --no-warnings test/security-authz-routes.mjs
SECAUTHZ_359_ROOT=<#359 checkout> node --no-warnings test/security-authz-control-plane.mjs
```

A `GAP` line means the control does not exist in the code under test; it never counts as a pass. On 2026-12-16 two suites failed on criterion 48 (below). On current main that leak is gone: routes, identity and control-plane pass and are in `test/run.mjs`. `security-authz-sharing` still fails and stays out of the runner.

Existing suites re-run for this record. On `main`: admin-audit 88/88, flow 18/18, account-matrix 165/165, account-export 21/21, admin-session 41/41, audit-links 107/107, routing-revisions 76/76, reliability-restore 20/20, crypto-known-answers 62/62, control-plane-observe 30/30, node-manifest 95/95, preview-consent 46/46, auth-google, auth-email and wallet-factor (node:test) pass. At #359 head `c0bdeeca`: roles 177/177, admin-authz 835/835, step-up 91/91, owner-lifecycle 104/104, authz-identity-fields 36/36, chain-credentials 129/129, roles-restore 18/18, node-restore-credentials 34/34.

S14's governance record (`docs/verification/2026-12-16-governance.md` on `claude/gallant-clarke-365o9k-gov` @ `11e38cd3`, results on #200) already probes #236–#243 and #255. Where it does, this record cites it and does not repeat the probe.

## Criteria

| # | Criterion | Status | Evidence | Owner |
|---|---|---|---|---|
| 1 | Every sensitive action has an explicit required role | **Partial** (main) / **Branch** (#359) | Main: one admin flag; every `/api/admin/*` route refuses a non-admin (routes suite); the flag can't be set by a header. #359: 40 permissions, each with a role (admin-authz 835/835; S14 #239/#240). Routing publish has no permission check on main or in #359 (see 44). | #239, #240 |
| 2 | Authorization is checked server side on every protected route | **Main** | 25 session and 18 admin route/method pairs refuse a caller with no session and change no row; positive controls show the same routes work for the owner and for an admin. Legacy wallet-keyed routes are excluded: private triage (#226). | — |
| 3 | UI hiding is never the only control | **Main** | Admin pages are public static files; every admin API they call refuses a signed-in non-admin (routes suite). | — |
| 4 | Owner role cannot be inferred from an email | **Main**, **Branch** | Admin comes only from `users.is_admin`, bootstrap only from a wallet. With owner-email env vars set, email sign-in, Google with the same verified email, and a matching `users.email` all get 403 (identity suite). #359: email changes none of 40 decisions (S14 #238). | — |
| 5 | Verified identity is bound to the correct SIWE principal | **Main** | Email and Google sessions land on the `account_identities` owner, keyed by subject, not by a matching contact email (identity suite; auth-email, auth-google). | — |
| 6 | Identity linking can't cross accounts without proof | **Main** | Linking another user's email, Google subject or wallet is refused with ownership unchanged; each link proof is bound to its session and needs a sign-in in the last 10 minutes, re-checked at write time (identity suite; account-matrix). | — |
| 7 | Session cookies use the required attributes | **Main** | `ds_session`: `Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` (cross-site: `SameSite=None; Partitioned`). `__Host-ds_google_flow`: `HttpOnly; Secure; SameSite=Lax; Max-Age=600`, no Domain, cleared at callback. | — |
| 8 | Callback state is single use | **Main** | A second callback with the same state is refused with no token exchange; two concurrent callbacks give one session; a state paired with another flow's cookie or past expiry is refused. | — |
| 9 | PKCE rejects mismatches | **Main** | S256; the verifier is stored server side and its hash matches the challenge sent; a client-supplied verifier is ignored; a provider rejection fails closed with no user or session; a missing or altered binding cookie is refused before any token request. | — |
| 10 | Redirects reject external hosts | **Main** | Worker redirects go only to fixed locations whatever `next`/`return_to`/`redirect_uri` say; the client `appDestination` refuses external hosts and `javascript:`/`data:`. | — |
| 11 | Redirects reject protocol-relative URLs | **Main** | `//`, `///`, `/\`, `\\`, `/\/`, `\/`, tab/newline tricks and single- and double-encoded `%2F`/`%5C` are refused or kept on the app origin. | — |
| 12 | Logout revokes the session and clears cookies | **Main** | For wallet, email and Google sessions the `sessions` row is deleted, the old cookie gets 401, and the cookie is cleared with `Max-Age=0`; only the presented session ends. | — |
| 13 | Denied login creates no partial account | **Main** | No change in users, sessions, identities, wallets or subscriptions for Google `access_denied`, bad state or claims; a bad SIWE signature, expired nonce or message; a wrong or expired email code. | — |
| 14 | Unavailable session state cannot loop | **Main** | With D1 down or a table missing: `/api/auth/me` 500, wallet sign-in 401/500, Google start 503, Google callback one redirect to `/account/?auth_error=google`; the account page never auto-navigates with `auth_error`. | — |
| 15 | Wallet proof binds the exact address | **Main** | Key A over a message naming B is refused at sign-in and link; the stored wallet equals the signer; editing the address after signing is refused. | — |
| 16 | Wallet proof binds the exact chain | **Partial** | The chain id is signed. But no expected-chain check exists (`worker/lib/auth.js` `verifySiwe`; a sign-in naming chain 424242 is accepted); sessions and `wallet_connections` record no chain; for an unknown chain id the contract-wallet check falls back to chain 1 (`auth.js:294`). | #238, #844 |
| 17 | Wallet proof binds its purpose | **Main** | A sign-in nonce can't link and a link nonce can't sign in (`siwe_nonces.link_session_id`); linking requires the link statement. Feature-level purpose binding is #745 (PR #895). | — |
| 18 | Wallet proof binds the membership revision | **Not met** | No proof references a revision; `portfolio-membership.js` has `book.version`, but neither `verifySiwe` nor `handleWalletLink` reads it. | #844, #745 |
| 19 | Replayed wallet proofs are rejected | **Main** | Replay, a high-s malleated copy, three concurrent submits (one session) and a replayed link proof are all refused. | — |
| 20 | Export includes only the user's records | **Main** | Two accounts seeded in all 15 exported tables; neither `collectAccountExport` nor the route returns the other's values. The route still returns only profile, identities and wallets (module not wired: S03 request on #200). | #255, #822 |
| 21 | Deletion handles dependent records per policy | **Partial** | With foreign keys on, no dependent row remains and the other account is untouched; the handler still relies on cascade for 8 tables (account-matrix `FK_OFF_KNOWN`). Complete deletion is in #875. | #255 (#875) |
| 22 | Export/deletion can't be triggered by another account | **Main** | B's session with A's id in the query or body exports or deletes only B; no session, a forged cookie and a cross-site Origin are refused. | — |
| 23 | Tenant ids are checked on reads and writes | **Partial** | Main: user B can't read, change or delete A's watched wallets, alert rules, channels or API keys by id (routes suite); usage-ledger and agent-plan pass. Branches: Pro books, reviews, consent and MCP grants pass. **Not met:** `worker/lib/dev-keys.js` `revokeKey`/`rotateKey` (`claude/eloquent-lamport-b2r2wt`) never check the caller's tenant. | #798 |
| 24 | Private books can't be guessed by id | **Partial** | Pro books answer another tenant's id and a nonexistent one identically. **Not met:** `ratings-v2.js:277` answers `unsupported_kind` before the tenant gate, so it reveals that another tenant's id exists. Neither branch generates its own ids (injected `random()`). | #779, #800 |
| 25 | Consent is scoped to recipient and purpose | **Partial** (branch) | Consent is scoped by book, purpose and user; MCP grants by host, scope and book. **Not met:** in `claude/inspiring-carson-zplqv9`, withdrawing `client_share` consent leaves recipient links working, and a link works with no consent (`worker/lib/pro/distribution.js` `createGrant`/`checkGrant` never read `pro_consent_receipts`). | #779, #781 |
| 26 | Recipient links expire at the configured time | **Partial** (branch) | MCP grants end exactly at expiry. **Not met:** Pro links and client-viewer mandates compare ISO strings (`distribution.js:48`, `books.js:51`); with the handler's millisecond clock a whole-second expiry stays open up to 999 ms. | #781 |
| 27 | Revocation blocks cached recipient access | **Branch** | After revocation a conditional request gets 404 (not 304), no ETag, served copies are `no-store, private`, MCP refuses the next call. Main has only the verdict function (PR #924, #754). | #754, #781 |
| 28 | Revocation survives a database restore | **Not met** | Main keeps no revocation record outside the database. The Pro branch's `reconcileAfterRestore` needs a revocation log kept outside the restored D1, which does not exist; MCP grants are in memory. | #751 (blocked, S14) |
| 29 | Revoked links stay blocked during replay | **Branch**, **Main** (API keys) | Re-sending the original grant, proposal or token after revocation is refused; main refuses a revoked API key (`api_key_revoked`). | #751, #781 |
| 30 | Audit records actor, scope, reason, timestamp | **Main** | admin-audit 88/88; S14 probes (#236). | — |
| 31 | Audit redacts tokens, keys and credentials | **Main** | A fake credential is stored only as `redacted:<hash>` (S14 #236). #359: no fake value in any table or audit row (control-plane suite). Main's `provider-registry.js` `updateEndpoint` stores a free-text reason holding a key-shaped value; #359 adds the guard. | #210 (#359) |
| 32 | Audit failure blocks protected mutations | **Main** | A forced audit-insert failure rolls back the mutation (`audit_unavailable`) (S14 #236). | — |
| 33 | Before/after values complete without secrets | **Main** | Every contract field present; credentials redacted (S14 #236). | — |
| 34 | Step-up challenges expire | **Branch** (#359) | step-up 91/91; refused after its window (S14 #242). | #242 |
| 35 | Step-up challenges can't be reused | **Branch** (#359) | Replay refused; the database refuses a second consumption (S14 #242). | #242 |
| 36 | Role grants require the intended step-up | **Branch** (#359) | Role grants and revocations require step-up; wrong action, payload or principal refused (S14 #242). | #242 |
| 37 | Last-owner protection covers concurrent changes | **Branch** (#359) | owner-lifecycle: two concurrent revocations of the last two owners give one 200 and one 409; one batch revoking both is rolled back. | #243 |
| 38 | Recovery and revocation leave no orphaned credentials | **Branch** (#359) | Revoke ends sessions and voids outstanding step-up grants; lost-key recovery revokes the subject's owner assignment and sessions in the same batch (owner-lifecycle). Retiring an endpoint revokes its credential reference (control-plane). | #243 |
| 39 | Node credentials are references, not plaintext | **Partial** (main) / **Branch** (#359) | Main: manifest check refuses 8 secret shapes; registry allows only `bind:`/`cred:`. Gaps: the manifest preflight accepts unknown keys (a `credential_refs[i].value` holding a token passes), and main stores a key-shaped reason in plain text. #359 refuses both. | #210 |
| 40 | Rotation invalidates old references | **Branch** (#359) | After rotate and retire only the new reference resolves; no outbound request carries the old value; replaying activate or verify on the old one is refused. | #210 |
| 41 | Egress limits apply after rotation | **Branch** (#359) | After rotation, loopback, private, `.internal`, plain-http, userinfo, redirects, caller targets, write methods and quarantined endpoints are refused before any request; rate budgets are not reset. | #210 |
| 42 | Enrollment refuses invalid transitions | **Not met** (#359) | Every invalid edge tested is refused and history is append-only. **Defect:** `applyNodeOperation` (`worker/lib/chain/enrollment.js:536`) looks the operation up without an own-property check, so inherited names such as `constructor` resolve. The registry `updateEndpoint` path also moves `retired` → `serving` with no state machine (main and #359). | #214 (#359) |
| 43 | Retired credentials can't be reactivated by replay | **Branch** (#359), gap | Replays of activate, verify, add, register, start-verification and approve-canary are refused. Gap: `addCredential` accepts a new reference naming a revoked reference's secret, so the revoked value can return (not a replay). | #210 |
| 44 | Unauthorized routing changes don't take effect | **Partial** | Self-approval, unapproved and rejected revisions and a missing actor are refused. No role or step-up check exists for propose/approve/apply on main or in #359; two principals with no role published a policy. | #258, #242 |
| 45 | Routing approval is bound to the exact hash | **Main** | Mismatched, missing and other-content hashes refused; triggers make content, hash and approval hash immutable. | — |
| 46 | Conflicting revision updates fail safely | **Main** | Concurrent applies from one base: one wins, the other `active_conflict`, one pointer move; retry gets `stale_parent`. #359 credential and enrollment races record one change. | — |
| 47 | Restored control-plane state can't re-enable revoked endpoints | **Not met** | Main: restoring the registry brings an endpoint retired after the backup back as eligible. #359: `runRestoreGuards` re-revokes credentials and roles but restores a retired keyless endpoint to `serving`, and egress reaches it. | #210, #214, #257 |
| 48 | Auth failures use non-sensitive messages | **Not met** | Normal refusals are codes only, and email, Google and nonce paths don't reveal whether an account exists. **Defect on main:** the top-level `catch` in `worker/index.js` returns `"Internal error: " + e.message`, so a storage failure on `/api/auth/me`, sign-in or signed-in export sends database error text (table names, driver message) to the client. **Defect in #359:** the node operation lookup above lets a signed-in non-admin get the Worker environment back in a 200 body; the route is not yet wired. | S03 (main), S09 (#359) |
| 49 | Security fixtures use example identities only | **Partial** | The four new suites use only reserved example domains and generated keys. `test/flow.mjs:14` sets `ADMIN_BOOTSTRAP_ADDRESS` to the deployed value from `wrangler.jsonc` instead of a fixture key. | #237 |

## Defects, for their owners

1. **Main, criterion 48 (S03, `worker/index.js`).** The top-level `catch` returns the exception message. Suggested change: return `{ success: false, error: "internal_error" }` and log the message server side. Both failing suites then pass.
2. **#359, criteria 42 and 48 (S09).** `applyNodeOperation` uses `NODE_OPERATIONS[op]`; use `Object.hasOwn(NODE_OPERATIONS, op)` first (as `credentials.js` already does). Also check that the handler authorizes before dispatch.
3. **#359, criterion 47 (S09).** Extend `runRestoreGuards` to re-apply endpoint retirements and quarantines recorded after the backup.
4. **#359, criterion 43 (S09).** `addCredential` should refuse a secret name or fingerprint that belongs to a revoked reference.
5. **#258/#242, criterion 44.** Routing propose/approve/apply need a permission and step-up check; today authorization is left to an unwritten handler.
6. **Pro reports branch, criteria 25 and 26.** Grants must check `client_share` consent at read time; compare expiry as epoch milliseconds, not strings.
7. **Distribution branch, criteria 23 and 24.** `revokeKey`/`rotateKey` must check the caller's tenant; `postStress` must run the tenant gate before the kind check.
8. **Main, criterion 16.** Refuse unknown chain ids in `verifySiwe` and in the contract-wallet check instead of falling back to chain 1; decide whether the principal is chain-scoped.

## Owner-only

- Private triage (#226) of the legacy wallet-keyed routes; details are not in this public record.
- Whether a wallet principal is per chain or chain-independent (criterion 16), and whether wallet proofs must name a membership revision (criterion 18).
- The step-up freshness window and enforcement switch (#242), the role mapping and cut-over (#239), and the recovery waiting period (#243), as recorded by S14.
