# DFS-20261218-S39 handoff: security triage, suspension enforcement, shared-secret route

**Base:** `main` @ `76276ffc`. **Branch:** `claude/admiring-pasteur-qsrmy7`. **Claims:** [#200](https://github.com/DeFiScoring/website/issues/200#issuecomment-7838752019), [#127](https://github.com/DeFiScoring/website/issues/127#issuecomment-7838752364).

Synthetic fixtures only. No route binding, migration slot, workflow, secret, credential, permission or production setting was touched. Nothing was deployed, and no production system was tested.

Finding details that are not already public stay out of this record (#127, `SECURITY.md`). The advisory text is held by the owner to file.

## Access

| Source | Result |
|---|---|
| Code scanning alerts | HTTP 403 to this session |
| Dependabot alerts | HTTP 403 to this session |
| Secret scanning alerts | Refused by the session proxy |
| Repository advisories (read) | Empty list |
| Repository advisories (create) | Refused by the session proxy (HTTP 403), as for the earlier #127 session |

Alert triage by disposition is therefore still an owner step.

## Findings (redacted)

| Id | Area | Severity | State |
|---|---|---|---|
| S39-F1 | Suspension enforcement: one credential path did not follow account suspension | Moderate. An enforcement bypass of an operator control. No other tenant's data is exposed | **Fixed in this branch**, with regression and mutation checks |
| S39-F2 | `POST /api/account/retention/run`: a shared-secret mutation with no audit row, and a non-constant-time token comparison | Low. Already recorded publicly in `docs/admin-audit.md` ("retire it") | **Patch handed to S03** (`worker/index.js` is a shared file) |
| S39-F3 | Data exposure on a documented account route | Moderate (privacy) | **Deferred by the owner on 2026-12-18 ("leave it for now"). Not fixed.** The fix changes published account copy (S11) and the DSAR process. The recommended fix is in the private text |

## What changed

| File | Purpose |
|---|---|
| `worker/lib/api-keys.js` | The key lookup reads the owning user row in the same statement. A suspended or missing owner gets `401 account_unavailable`. Keys are not revoked, so lifting a suspension restores them |
| `test/api-keys.mjs` | Suspension is driven through `PATCH /api/admin/users/{id}`, then lifted. Also covers the orphaned-key case. 53 checks (was 43) |
| `threat_model.md` | Elevation of Privilege: suspension MUST stop every credential type |
| `_changelog/127-api-key-suspension.md` | Release note |
| `docs/handoffs/2026-12-18/S39-retire-retention-token.patch` | The S03 patch for F2. It removes the route and updates the `worker/index.js` comments and the `SECRETS.md` row |

No shared integration file is edited. `test/api-keys.mjs` is already in the runner, so no SUITES line is needed.

## Verification against the original failure conditions

| Check | `main` | Branch |
|---|---|---|
| `test/api-keys.mjs` | 49/53. The 4 new suspension and orphan checks fail: the key is served (200) and metered | **53/53** |
| Mutant: suspension guard removed | — | 50/53 (caught) |
| Mutant: missing-owner guard removed | — | 52/53 (caught) |
| F2 probe: legacy route with the correct token | 200 (prune runs, no audit row) | 404 with the patch applied; the audited `/api/admin/retention/run` still answers 401 without a session |
| `admin-audit`, `routing-acceptance`, `account-matrix` with the F2 patch applied | — | 94/94, 31/31, 176/176 |
| `git apply --check` of the F2 patch on `76276ffc` | — | applies |
| `scripts/changelog.mjs --check` | — | 0 problems |

## Reviewed with no new finding

| Area | What was checked |
|---|---|
| Session invalidation | `requireSession`, `optionalSession`, `createSession`, `findOrCreateUser`, OAuth and email sign-in (`account-session.js`) and the recent-factor SQL each refuse a suspended account. Suspension deletes the sessions. Admin rights are re-read from the user row on each `/api/admin/*` call |
| Account deletion | Erases sessions explicitly. API keys go by FK cascade, and the F1 fix also refuses a key that has outlived its owner |
| Export contents | The signed-in export (`account-export.js`) omits key hashes, signatures and session ids |
| Cache authorization | `public` caching is used only on address-keyed public chain reads (wallet score, portfolio, protocols, badges, cards). Account and admin responses do not use it |
| Secret handling | No key-shaped literal is in tracked source. No Worker secret is logged or returned |
| Dependencies and build | `npm audit`: 0 at every severity. Every `uses:` is pinned to a full SHA, and CI enforces this. Every workflow sets top-level `permissions`. No `pull_request_target`. Every lockfile entry has `integrity` |
| Tenant isolation and authz routes | Covered by S12's open #944 (49 criteria). Not repeated |

## Reconciliation

- **#106:** no child is redone. #119 and #124 are open with their owners, #126 needs live evidence, and #127 is this record. The #106 gate box for #127 stays unticked until the owner files the advisory and triages the alerts.
- **#117:** F2 is the "shared-secret route" item in `docs/admin-audit.md`. The `threat_model.md` line "There is no promote endpoint" is stale (#117 names it). It is left to #117's role design.
- **Coordination:** S12 (#944), S17 (#988 and its report-issue patch) and S33 (#751 recipient path) were not touched. Sessions 24, 30 and 32 work on files that do not overlap these.

## Requests

- **S03:** apply `S39-retire-retention-token.patch` (the decision is already recorded in `docs/admin-audit.md`). Then set the contract-index entry "retire shared-secret POST /api/account/retention/run" to `main`. Operators move to `POST /api/admin/retention/run` with an admin session and a reason.
- **Owner:** file the private advisory text for F1–F3, triage the code scanning and Dependabot alerts, and decide F3. Reference only the advisory identifier on #127.

## Remaining blockers

- Alert triage needs access this session does not have.
- Filing the advisory needs owner access.
- F2 stays live until S03 applies the patch.
- F3 is deferred by the owner (2026-12-18). The route is unchanged. Revisit it with the private advisory, and do not reopen it without the owner.
