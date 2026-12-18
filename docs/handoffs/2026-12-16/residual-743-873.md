# Residual checks across #743–#782 and #843–#873

Date: 2026-12-16 · Branch `claude/dreamy-sagan-udye7x` · Fixtures only: no live billing, no inference, no external connections, no real devices.

This register records the outcome of 50 residual checks. It is organized by the issue that owns each one (check 50). Verdicts:

- **pass**: the behaviour was already correct and is now pinned by a test.
- **fixed**: a defect was found, corrected and tested.
- **partial**: the core rule holds and is tested, but part of the issue is not built.
- **gap**: nothing exists yet to verify.

Each check names the test that proves it. Every suite named here runs under the loopback-only net guard. No figure, screenshot or device result below was produced on real hardware.

Test files added or extended: `test/pro-reports.mjs`, `test/pro-acceptance.mjs`, `test/pro-review.mjs`, `test/pro-ui.cjs`, `test/portfolio-membership.mjs`, `test/proof-binding.mjs` (new), `test/portfolio-cutoff.mjs`, `test/flow-reconcile.mjs`, `test/loan-health.mjs`, `test/model-compare.mjs`, `test/usage-ledger.mjs`, `test/agent-plan.mjs`, `test/connector-boundary.mjs` (new).

## Pro reports (#743, #744, #774–#782)

| # | Check | Owner | Verdict | Evidence |
|---|---|---|---|---|
| 1 | Drafts preserve their selected portfolio revision | #776 | pass | `pro-reports` check 1 |
| 2 | Saving does not silently refresh inputs | #776 | pass | `pro-reports` check 2 |
| 3 | A resumed draft shows whether its source data is stale | #776 | fixed | The app never passed a clock, so a draft never looked stale. `sourceFreshness()` was added, and a resumed draft now shows `#pr-freshness`. Tested in `pro-reports` check 3 and `pro-ui` (resumed draft). |
| 4 | Templates cannot add fields outside the permitted scope | #777, #744 | fixed, partial | Unknown section ids reached the preview and the JSON export, labelled `undefined`. `normalizeLayout()` now drops them and the preview lists them as `refused_sections` (`pro-reports` check 4). |
| 5 | Exceptions-only previews state which sections are omitted | #777 | fixed | `omitted_sections` (with a reason) appears in the preview, JSON, CSV and print (`pro-reports` check 5). |
| 6 | Subtotals reconcile across asset classes | #775 | pass | `pro-acceptance` check 6 |
| 7 | Local export does not upload the portfolio | #778 | pass | `pro-acceptance` check 7 (local delivery only) |
| 8 | Exports identify revision and snapshot | #778 | pass | `pro-acceptance` check 8 (JSON, CSV, print and file name) |
| 9 | Issued copies only after the required approval | #780 | pass | The route returns `approval_required` (409). `approvalRecheck()` was added for the job step (`pro-review` check 9). |
| 10 | Signing metadata identifies the exact issued bytes | #780 | pass | `pro-review` check 10 |
| 11 | Recipient access expires at the configured boundary | #781 | fixed | Expiry was compared as strings, so access ran up to 1 s late; mandates had the same flaw. `instant()` and `stillValid()` fix both (`pro-review` check 11). |
| 12 | Corrected reports link to their superseded version | #781 | fixed | The corrected copy had no back-link, and a correction could point to another book or a withdrawn copy. `history().supersedes` and replacement validation fix this (`pro-review` check 12). |
| 13 | Period comparisons use comparable cutoffs | #782 | fixed | Periods were ordered as strings and cutoffs were never checked. `cutoffComparability()` was added (`pro-review` check 13). |
| 14 | Recurring drafts do not send without current authorization | #782 | pass | The module has no send path, and `permitted()` is asked on every tick (`pro-review` check 14). |
| 48a | A report correction stays in force after a restore | #781 | fixed | Corrections were not in `pro_revocation_log`, so restoring an older backup served the old copy as current. Corrections are now logged and `reconcileAfterRestore` re-links them (`pro-review` check 48). The proposed SQL gains a `correction` kind and a `detail` column. |

Still open:

- **#744:** field-level permissions beyond the recipient's quantity redaction.
- **#780:** no production queue consumer is wired to `processIssueJob`. The signing key and R2 bucket are owner items.
- **#782:** the schedules tick is not wired to a cron trigger or a route.
- **#743:** `/api/v2/reports` is not routed in `worker/index.js`.
- **All of the above:** persistence needs a migration slot; the SQL is still a proposed fixture.

## Wallets (#844–#848)

| # | Check | Owner | Verdict | Evidence |
|---|---|---|---|---|
| 15 | Membership changes are auditable and reversible | #844 | fixed | Events had no actor and there was no revert. Events now record an opaque actor, and `revertChange()` appends an inverse event that names its target (`portfolio-membership` check 15). |
| 16 | Watched accounts never imply proof of ownership | #844 | pass | `portfolio-membership` check 16. The shell label reads "Watched address — not verified as yours". |
| 17 | Recovery does not lose membership choices | #845 | core landed on main | Corrected 2026-12-17: when this register was written the code was not on this branch. Commit 359a7dc5 on main added `assets/js/pro/book-return.js` (save before the wallet hand-off, one-use recovery to the same book, selection and filters; a changed wallet asks for confirmation). Covered by `test/portfolio-usage-residual.mjs` T3 (fixtures, no device run). |
| 18 | Proof expires or is invalidated when its binding changes | #846 | fixed (core) | New `worker/lib/proof-binding.js`. A proof binds tenant, book, account, network, purpose, kind and membership generation. It can be used once, it expires, and a withdrawal or relink invalidates it (`proof-binding`). |
| 48b | A wallet-link revocation stays in force after a restore | #844, #846 | fixed | A restored backup brought back a removed link, and a proof bound to it became valid again. New `removalsOf()` and `reconcileAfterRestore()` re-apply removals from the outside log, which also invalidates the proof again (`proof-binding` check 48). |
| 49 | Mobile account and portfolio recovery preserves tenant boundaries | #845, #847 | partial | The recovery path, revert, restore reconcile and proof completion each refuse another tenant (`proof-binding` check 49). There is no mobile recovery UI to exercise. |
| 19 | Endpoints reject cross-tenant portfolio ids | #847 | fixed (core) | `sealView` would seal any snapshot under any tenant id. Snapshots now carry an opaque `tenant_ref`, and a mismatch returns `not_found`. `bookForTenant()` answers a foreign id exactly like an unknown id (`portfolio-cutoff` check 19). |
| 20 | Shared observations do not start tenant-specific paid work | #848 | core landed on main | Corrected 2026-12-17: commit 359a7dc5 on main added `worker/lib/shared-observation.js`, which groups jobs with no tenant, book or payer and projects alerts and AI runs per book. Covered by `test/portfolio-usage-residual.mjs` T6. Check 46 still pins that connector reads cannot reach the ledger. |

Still open:

- **#845:** wiring `book-return.js` into the Pro shell and a real-device run (none collected).
- **#846:** UI, persistence, SIWE wiring and live contract-state reads.
- **#847:** authenticated routes, which need the account boundary (#255) and the purpose binding (#745).
- **#848:** storage and a scheduler for the shared jobs; the projection contract exists.
- **Membership:** the event log and the removal log need storage. The restore guarantee depends on the removal log being kept outside the book's backups.

## Portfolio (#849–#852)

| # | Check | Owner | Verdict | Evidence |
|---|---|---|---|---|
| 21 | Flow reconciliation keeps fees and transfers distinct | #849 | fixed | A fee paid by a non-member was booked as the book's own cost. A receipt larger than the amount sent was netted silently. Both are now refused (`flow-reconcile` check 21). |
| 22 | Isolated loan breaches appear before aggregates | #850 | fixed | Breaches already ranked first, but health factors sorted as strings ("10" before "2"). Ordering is now numeric; API, mobile and export each lead with breaches (`loan-health` check 22). |
| 23 | Deterministic models are compared on identical inputs | #851 | fixed | A missing basis compared equal to another missing basis, and runs did not record their inputs. Runs now carry the membership version, basis parameters and an input hash; `compareRuns()` refuses anything else (`model-compare` check 23). |
| 24 | Transaction links preserve source evidence | #852 | fixed (data), partial | Swap rows had no link to their receipts, and the report dropped fees. Now: event-ordered evidence refs carry through the revision, preview and CSV, and fee rows are kept (`flow-reconcile` check 24, `pro-acceptance` #852). |

Still open:

- **#852:** the flow-explorer UI, evidence drawer and revision comparison.
- **#850, #852:** design frames and #833 evidence.

## News (#853–#855)

| # | Check | Owner | Verdict | Evidence |
|---|---|---|---|---|
| 25 | News admission respects source permitted use | #853 | gap | No admission step exists. The licence register (`fieldDecision` per channel) is the mechanism it should call. |
| 26 | Grouping preserves distinct original publishers | #854 | gap | No code. |
| 27 | Disputed-news corrections preserve prior impact records | #855 | gap | No code. |

## Usage (#856–#861)

| # | Check | Owner | Verdict | Evidence |
|---|---|---|---|---|
| 28 | Plan changes do not alter already accepted usage | #856 | fixed (ledger) | Settlement read the ledger's current multiplier, so a plan change repriced reserved work. The multiplier is now fixed at reservation; `changePlan()` applies to new reservations only (`usage-ledger` check 28). |
| 29 | Usage receipts include the price-book version | #857 | fixed | Receipt lines, run totals and usage journal entries now name the revision. Usage priced on another revision is not charged (`usage-ledger` check 29). |
| 30 | Concurrency cannot overspend a payer's ceiling | #858 | pass | Twelve concurrent reservations stay under the ceiling, plus the existing 2,000-sequence fuzz (`usage-ledger` check 30). |
| 31 | Retries and reversals settle exactly once | #859 | fixed | A callback arriving before dispatch used up its id, so the real one could never settle. Callback and refund ids could also be replayed against another job. Ids are now bound to one job and one amount (`usage-ledger` check 31). |
| 32 | Estimates stay below the hard maximum after fan-out | #860 | fixed (ledger), partial | A negative or duplicate allocation could lift a task above the maximum. Allocations must now be positive and unique (`usage-ledger` check 32). No estimate UI or statement view exists. |
| 33 | Recurring consent can be withdrawn before the next run | #861 | fixed | A reserved run could still dispatch after consent was withdrawn. `withdrawConsent()` releases undispatched holds and blocks new reservations (`usage-ledger` check 33). Report schedules re-ask permission on every tick (check 14). |

Still open:

- **#858:** the payer Durable Object is not built, so `PayerLedger` runs in memory only.
- **#857:** every route is `qualified: false` until a reconciled pilot; this is an owner decision.
- **#856:** plan-rights reconciliation with legacy allowances.
- **#860:** the estimate and statement UI.
- **#861:** a separate monthly AI ceiling.
- **Billing:** nothing is wired to billing, by design.

## Agents (#862–#866)

| # | Check | Owner | Verdict | Evidence |
|---|---|---|---|---|
| 34 | Plans bind to one frozen portfolio and the selected scope | #862 | fixed | A plan accepted any view, a book other than the selected one, and a specialist listed twice. Plans now need a sealed view of the selected book, list each specialist once, and are deep-frozen (`agent-plan` check 34). |
| 35 | Specialists cannot widen scope during orchestration | #863 | fixed (gate), partial | New `authorizeCall()` refuses any change to tools, fields, view, model, destination or limits, any spawn, and any plan edited after its hash (`agent-plan` check 35). No orchestrator exists to call it. |
| 36 | Disputed agent claims link to ledger evidence | #864 | gap | No code. |
| 37 | Mobile review exposes the same disagreements as desktop | #865 | gap | No studio UI. Loan-health projections already show API, mobile and export parity (`loan-health`), but that is #850, not #865. |
| 38 | Held-out cases stay hidden from template tuning | #866 | gap | No benchmark harness. |

## Connectors (#867–#870)

| # | Check | Owner | Verdict | Evidence |
|---|---|---|---|---|
| 39 | MCP reads return only contract-approved fields | #867 | gap | No MCP service exists. |
| 40 | Disclosure receipts identify destination and data scope | #868 | gap | No code. |
| 41 | A user-operated agent remains read-only | #869 | partial | Every tool a task can hold is a `read_` tool, and a write tool requested mid-run is refused (`agent-plan` check 41). The remote MCP service and the desktop reference client are not built. |
| 42 | Portable snapshots detect modification and truncation | #870 | fixed | Exports carried the revision digest but no seal over their own content. JSON gains `integrity` and CSV a closing seal row; `verifyExport()` reports `modified` or `truncated` offline (`pro-acceptance` #870). |
| 46 | Connectors never trigger paid fallback | #843, #867 | partial | Import-graph guard: the modules a connector read uses cannot reach the ledger, price book, plan compiler, `fetch` or an AI binding. A control case proves the walk detects a paid import (`connector-boundary`). |
| 47 | Local assistant use does not imply data was sent externally | #868, #869 | partial | The assistant projection equals the browser projection and carries no destination, disclosure or "sent" record (`connector-boundary`). There is no receipt UI to check the wording. |

## Acceptance (#871–#873)

| # | Check | Owner | Verdict | Evidence |
|---|---|---|---|---|
| 43 | Personal reports remain usable with AI disabled | #871 | pass | `pro-acceptance` §10: AC1 (zero AI balance, no external host) and AC3 (removing commentary changes no figure or digest; no charge hook). |
| 44 | App, API and offline results use the same frozen revision | #872 | partial | Preview, JSON, CSV and print carry one revision digest (check 8), and `verifyExport()` returns it offline (check 42). There is no report API route and no assistant path, so the rehearsal across all four surfaces cannot run. |
| 45 | Launch decisions separate product readiness from owner approval | #873 | gap | Documentation only. The decisions themselves belong to the owner. |

## Not changed, for the owner to decide

- **Deferred suites: resolved on 2026-12-17.** The seven portfolio suites (portfolio-membership, portfolio-cutoff, flow-reconcile, loan-health, model-compare, usage-ledger and agent-plan) moved from `deferred` to the runner lane in `test/manifest.json` and run in `npm test` under the enforcing net guard.
- **Flags.** `pro_reports` and `pro_shell` stay off in `_config.yml`.
- **Real-device and design evidence.** No real-device results, design frames or #833 evidence were collected. All UI evidence comes from Playwright against a local build.
