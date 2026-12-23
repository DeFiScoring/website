# Portfolio intelligence: integration reconciliation (S36, 2026-12-18)

The #862 follow-up passes checks 4.2 and 4.4 by quoting the compiled task manifest at its pinned price revision. An accepted quote now also fails if presented for another plan under a fresh reservation key. The reservation itself carries the account's plan decision (#1020). [Analysis-plan verification](../data-contracts/analysis-plan.md)

Session **DFS-20261218-S36**. Parents #715 and #843. Claim: https://github.com/DeFiScoring/website/issues/843#issuecomment-7838595789.
Base: `main` @ `6aa93c70`. Branch: `claude/magical-meitner-foahp9`.

**Scope.** The seams *between* features that other sessions built independently. No child issue (#844–#873) was taken over, and no other session's branch was edited. Open PRs were inspected only with read-only `git merge-tree`.

**Safety.** Synthetic fixtures only:
- no paid AI, Workers AI binding, wallet, deploy, flag or price change;
- `fetch` is replaced by a function that throws.

**Artifacts.**
- Suite: `test/integration-pi-s36.mjs`, 43 checks.
  - Run `node test/integration-pi-s36.mjs` for a readable report, or add `--json` for machine output.
  - `S36_STRICT=1` exits 1 while any GAP remains.
  - Manifest lane: `deferred`. Runner registration is requested from S03 on #200.
- This record.

Result on main `6aa93c70`: **31 PASS, 12 GAP, 0 FAIL**. After the #1018 fix (§10): **39 PASS, 9 GAP, 0 FAIL** of 48. After the #1019, #1020 and #1023 follow-ups: **47 PASS, 3 GAP, 0 FAIL** of 50. With #1021 and the recovered #860, #861 and #862 follow-ups: **51 PASS, 1 GAP, 0 FAIL** of 52; the remaining gap is the known valuation adapter (#850). Each GAP reproduces a defect and names its issue. If a fix lands and a GAP stops reproducing, the check turns to FAIL so that this record gets updated. That behaviour was mutation-checked: editing the pricing row flips 3.3 to FAIL.

## 1. Dependency map

The arrow means "consumes the output of". State is given for main `6aa93c70`.

```
#844 membership ──► #847 sealed view ──► #850 loan health ─┐
   │  (proof #846)        │                #851 model compare├─► #871 Pro report bridge ──► #775 revision ─► #778 PDF/CSV/JSON
   │                      │                #849/#852 flows ──┘        (worker/lib/pro/portfolio-report.js)
   │                      ├─► #867 MCP / #869 local / #870 offline  (assistant projection = browser projection)
   │                      └─► #862 analysis plan ──► #860 quote ──► price acceptance ──► #858 reserve ──► #863 orchestrator ──► #857 receipt ──► #859 settle ──► #860 statement
   │                                ▲                    ▲                                   ▲               ▲ (S15, PR #994)
   │                                │ #853 news rights   │ #857 price book in force          │ #856 plan rights (hosted run)
   │                                └── (not wired, #1023)└── (not wired, #1021)              └── (not wired, #1020)
   └─► plan capacity #856 / tiers.js  (account tables are the count, #1024; no route yet)
#774 capabilities ──► GET /api/v2/reports/capabilities (PR #1014) ◄─ disagrees with ─► #856 plan rights, pricing page (#1019)
#797 ratings v2 (#898) ──► #800/#867 MCP (#995) ──► #807/#872 cross-channel rehearsal (#997) ──► #873 launch decisions (#972, S18 draft)
```

| Capability | Modules on main | Needs (upstream) | Feeds (downstream) | Not wired |
|---|---|---|---|---|
| Membership (#844) | `portfolio-membership.js`; store `membership-store-d1.js` (migration 0056, PR #973) | #255 accounts, #846 proof | #847, #871, #858 (membership version) | plan capacity (#1024), version in snapshot (#1018) |
| Proof binding (#846) | `proof-binding.js` | #844 | authority on members | routes |
| Sealed view (#847) | `portfolio-cutoff.js` | #844 snapshot, #785 admitted sources | #850, #851, #862, #867, #871 | private routes (#255, #745), snapshot version check (#1018) |
| Shared observation (#848) | `shared-observation.js`; storage in PR #998 | #847 | refresh jobs, alerts | no dedicated suite on main; covered only by `portfolio-usage-residual` (deferred) |
| Flows (#849, #852) | `flow-reconcile.js`, `flow-trace.js`, `/dashboard/flows/` | #844 membership | #871, #862 trade-flow specialist | real chain traces (#767, #785) |
| Loan health (#850) | `loan-health.js` | priced positions | #871, #862 | view rows → valued positions (known, recorded on #850) |
| Model compare (#851) | `model-compare.js` | view identity | #871, #862 | view has no `price_basis` field (the suite uses `policy_revision`) |
| News (#853–#855) | `assets/js/pro/news-sources.js`, `claim-groups.js`, `news-impact.js` | licence register | dossier view, #862 source specialist | paid path ignores `decideUse` (#1023) |
| Plan rights (#856) | `plan-rights.js` | `tiers.js` | #858 hosted runs, reports | disagrees with #774 and pricing (#1019); not bound to reserve (#1020) |
| Price book, receipts (#857) | `usage-pricebook.js`, `ai-adapter.js` | owner qualification | #860, #859 | plan uses the static book (#1021) |
| Reserve, settle (#858, #859) | `usage-ledger.js`, `price-acceptance.js`, `worker/do/payer-ledger-do.js` | #860 acceptance, #856 | #860 statement | Durable Object binding (S03 `wrangler.jsonc`) |
| Quote, statement (#860, #861) | `usage-statement.js`, `recurring-review.js`, `assets/js/pro/usage-*.js` | #857 | UI | plan-to-quote adapter (#1021) |
| Plan (#862) | `agent-plan.js` | #847 view | #860, #863 | #1020, #1021, #1023 |
| Orchestrator, claim checks, studio, eval (#863–#866) | **not on main**: S15 branch (PR #994) plus S08 hardening (#982) | #862, #858 | #871 commentary | merge collision (#1025) |
| MCP, keys, hosts, offline (#867–#870) | **not on main**: PR #995 (S10 port), duplicated in #994 | #797 resolver (#898), #847 | #872 | #1025 |
| Pro report bridge (#871) | `worker/lib/pro/portfolio-report.js` and `assets/js/pro/*` | #844, #847, #849, #850 | #775, #778 | stale snapshot accepted (#1018) |
| Cross-channel (#872) | **not on main**: PR #997, stacked on #995 | #995, #898, ledger | #873 | waits for #1025 |
| Launch decisions (#873) | draft rows `docs/verification/s18/release-gates-873.json` (all `untested`); PR #972 | everything above | owner | owner decision |

## 2. Engineering tasks: what was verified

| # | Task | Result | Evidence |
|---|---|---|---|
| 1 | Dependency map | Done | §1 |
| 2 | Multi-wallet membership contract | **Defect.** A view and a report accept a snapshot from an older membership version, and a member is silently dropped. Membership also ignored plan limits (fixed, #1024) | Checks 1.4, 1.5, 1.7 → #1018; check 7.1 → #1024 |
| 3 | Deterministic risk integration | Holds. Loan scopes use membership account ids. The breach is found with the pooled HF suppressed. Runs on one view compare; a missing basis or an older membership is refused. There is no valuation adapter from view rows to positions (known, recorded on #850) | 2.1, 2.2, 2.4–2.6 PASS; 2.3 GAP |
| 4 | Portfolio → report data contract | Holds when the snapshot is current: `pro-acceptance` 117/117, S18 oracle 79/79. Stale-snapshot defect as above | 1.7 → #1018 |
| 5 | Subscription entitlement | **Defect.** Capabilities, plan rights and the pricing page disagree with flags off. Plan names differ (`organization` vs `enterprise`) | 3.2–3.4 → #1019; 3.1, 3.7 PASS |
| 6 | Paid AI authorization | Fixed in the #1020 follow-up. The ledger obtains and verifies the current plan-rights decision before writing a hold | 3.5–3.6 PASS |
| 7 | Workers AI orchestration | Not on main (PR #994). Plan-scope gating on main holds (4.10). S08's 84-check hardening is only on the S15 branch | #1025 |
| 8 | Reservation and settlement | Holds end to end on main once an adapter is used: acceptance = hold = quote max; stale membership refused; plan hash in the fingerprint; settle once; receipt = capture; unqualified routes nonbillable. **Defect:** no plan→quote adapter, and the static price book | 4.1, 4.3, 4.5–4.15 PASS; 4.2, 4.4 → #1021 |
| 9 | API and MCP consistency | Not on main. #995 claims MCP structured content equals REST byte for byte; #997 rehearses 7 channels with 0 discrepancies. Two OpenAPI documents and duplicated MCP code across #994 and #995 | #1025 |
| 10 | External and local assistant boundary | Holds on main: assistant projection = browser projection; no tenant id or snapshot hash; rejected views serve no rows; MCP read is non-inference. `connector-boundary` 6/6 pins the import graph | 6.1–6.4 PASS |
| 11 | News and evidence permission | **Defect.** The paid path takes `news_rights` as a caller boolean and never calls `decideUse(model_ingestion)` | 5.2 → #1023; 5.1, 5.3 PASS |
| 12 | Incompatible schemas, duplicated services | See §4 | #1019, #1021, #1024, #1025 |
| 13 | Incomplete end-to-end journeys | See §5 | — |
| 14 | Cross-feature integration tests | `test/integration-pi-s36.mjs`, 43 checks | this record |
| 15 | Acceptance matrix | §3 | — |

## 3. Acceptance matrix (per capability)

Column key:
- **Own suite**: the feature's own suite and whether `npm test` runs it. `runner` means it is in `test/run.mjs`; `deferred` means it is listed in the manifest but not run in CI.
- **Seam check**: this suite's verdict.
- **Independent**: verification by a session other than the implementer.
- **Status** uses four values:
  - **V**: verified across seams and independently;
  - **I**: implemented and own-tested, but not independently verified;
  - **PR**: implementation only in an open PR;
  - **—**: no implementation.

| Issue | Capability | Where | Own suite (lane) | Seam check (S36) | Independent | Status | Release blocker |
|---|---|---|---|---|---|---|---|
| #844 | Versioned membership | main | portfolio-membership 40/40 (runner); membership-store-d1 (deferred, PR #973) | GAP #1018; PASS 7.1 (#1024) | S12 authz (#944, open); S18 none | I | #1018, #1024, persistence #973 |
| #845 | Add from chooser, mobile recovery | `book-return.js` only | residual only (deferred) | — | — | I (partial) | Claude Design frames, #833 |
| #846 | Proof bound to account and purpose | main | proof-binding 38/38 (runner) | — | #948 E2E (open) found and fixed the chain fallback | I | routes, #745 |
| #847 | Sealed view, common cutoff | main | portfolio-cutoff 25/25 (runner) | PASS 1.1–1.3, 1.6; GAP #1018 | S18 oracle (via the report) | I | #1018, private routes #255/#745 |
| #848 | Shared jobs vs tenant and paid runs | main (pure); storage PR #998 | **no dedicated suite**; residual (deferred) | — | — | I | #998, runner suite |
| #849 | Transfers and swaps | main | flow-reconcile 31/31 (runner) | — | S18 oracle (flows in the report) | V (fixtures) | real traces #767 |
| #850 | Isolated loan breach | main | loan-health 26/26 (runner) | PASS 2.1–2.2; GAP (no valuation adapter) | S18 oracle (exact HF); S18-F05 rounding finding | V (fixtures) | #791 bounds, #833 frames |
| #851 | Model comparison | main | model-compare 32/32 (runner) | PASS 2.4–2.6 | — | I | #833 frames; `price_basis` naming |
| #852 | Flow trace UI | main (`/dashboard/flows/`, flagged) | pro-flows 33/33 (runner); **no flow-trace suite** | — | — | I | #833 |
| #853 | News admission | main (`assets/js/pro`) | pro-news 64/64 (runner) | PASS 5.1; GAP #1023 | — | I | #1023, licence decisions |
| #854 | Origin groups, disputes | main | pro-news (runner) | — | — | I | — |
| #855 | Disputed news → holdings | main | pro-news (runner) | — | — | I | #833 |
| #856 | Plan rights | main | plan-rights 35/35 (**deferred**) | GAP #1019; PASS 3.1, 3.5–3.7 | verified on S15 head by the PR #917 session (comments on #856) | I | #1019, runner |
| #857 | Receipts, price book | main | ai-adapter 22/22 (**deferred**); usage-ledger 64/64 (runner) | PASS 4.14; GAP #1021 | PR #917 session found the unversioned-charge gap; fixed on main | I | owner qualification (#857 items 3–4), #1021 |
| #858 | Atomic reservation | main (pure + DO class) | usage-ledger (runner); usage-billing (**deferred**) | PASS 3.5–3.5b, 4.5–4.9 | — | I | DO binding and trusted authority producer |
| #859 | Settle once | main | usage-settlement 31/31 (**deferred**) | PASS 4.11–4.13 | — | I | runner |
| #860 | Estimate, maximum, receipt, statement | main (+ `/dashboard/usage` view) | usage-statement 48/48 (**deferred**) | PASS 4.3, 4.13; GAP #1021 | — | I | #1021, #833 |
| #861 | Recurring AI ceiling | main | usage-statement / usage-billing (**deferred**) | — | — | I | runner |
| #862 | Analysis plan | main | agent-plan 35/35 (runner) | PASS 4.1, 4.10, 4.15; GAP #1020, #1021, #1023 | — | I | three seam defects |
| #863 | Orchestrator | PR #994 + #982 | agent-security 84/84 (on branch) | — | S08 adversarial | PR | #1025 |
| #864 | Claim checks vs ledger | PR #994 | on branch | — | S08 | PR | #1025 |
| #865 | Analysis studio | PR #994 | on branch | — | — | PR | #1025, #833 |
| #866 | 120-case benchmark | PR #994 | on branch | — | — | PR | #1025 |
| #867 | MCP portfolio reads | PR #995 (dup in #994) | mcp-portfolio 43 (on PR) | PASS 6.1–6.4 (projection on main) | — | PR | #1025 |
| #868 | ChatGPT and Claude qualification | PR #995 | mcp-hosts 32 (on PR) | — | — | PR | real-host test, owner |
| #869 | Desktop agent | PR #995 | mcp-desktop-client 17 (on PR) | — | — | PR | #1025 |
| #870 | Offline snapshot | PR #995; export on main | offline-packet 21 (on PR) | — | — | PR | #1025 |
| #871 | Multi-wallet personal Pro report | main | pro-acceptance 117/117 (runner) | GAP #1018 | **S18 oracle 79/79 (runner)** | V, except #1018 | #1018; human sign-off |
| #872 | Cross-channel rehearsal | PR #997 (on #995) | cross-channel 49 (on PR) | — | — | PR | #1025 |
| #873 | Launch decisions | drafts (#972, S18 json) | — | — | S18 rows all `untested` | — | owner |

## 4. Incompatible schemas and duplicated services

1. **Two entitlement deciders and a third published table** for one right: `capabilities.js`, `plan-rights.js` and `pricing/index.html`, behind three flags (none, `plan_rights_v2`, `pro_reports`). Plan names also differ (`organization` vs `enterprise`). → #1019
2. **Two membership stores** with independent limits: legacy `wallet_connections` and `watched_wallets` (capped) vs the #844 membership log. Fixed by #1024: the account tables are the count, and the log holds only wallets on the account.
3. **Plan task schema vs quote task schema**: `limits.{input,output}_tokens` vs `{est,max}_{in,out}`. The static book vs the effective-dated registry. → #1021
4. **Snapshot without a version** vs a view or report that asserts one. → #1018
5. **Duplicated MCP server, grants, host records and client** in #994 and #995. **Duplicated `ratings-v2.js`** and **two OpenAPI documents** in #994 and #898. #994 also conflicts with main's hardened ledger, price book and plan. → #1025
6. The model-compare run identity requires `price_basis`, but the sealed view exposes `policy_revision`. This is a naming gap; it is recorded here and needs no separate issue.

## 5. Incomplete end-to-end customer journeys

| Journey | Breaks at |
|---|---|
| Add two wallets → see the breached loan → export a Pro report | Membership routes (#847, #255) and persistence (#973) are not routed; capabilities disagree with pricing (#1019); a stale snapshot is accepted (#1018) |
| Quote → accept → run hosted analysis → receipt → statement | No plan→quote adapter (#1021); entitlement not bound (#1020); orchestrator not on main (#1025); no DO binding; routes `qualified:false` (intended) |
| Analysis with news context | Rights not enforced on the paid path (#1023) |
| Ask ChatGPT, Claude or a local agent about my portfolio | MCP not on main (#995, #1025); real hosts untested (#868) |
| Downgrade a plan with extra wallets | `applyPlanCapacity` pauses members in every book (#1024). Nothing calls it yet |
| Same decision across app, API, MCP and file | #997 is stacked on #995; blocked by #1025 |

## 6. Implemented but not independently verified

These are on main and have their own tests, but no session other than the implementer has checked them across a seam. Several of their suites are not run by `npm test`.

- `plan-rights.js` (#856). Suite **deferred**. The cross-seam check found #1019 and #1020.
- `usage-statement.js`, `recurring-review.js` (#860, #861). Suites **deferred**.
- `usage-settlement` (#859), `ai-adapter.js` (#857), `usage-billing` (#858). Suites **deferred**. This suite covers the happy path in §4 only.
- `membership-store-d1.js` (#844 persistence). Suite **deferred**.
- `shared-observation.js` (#848) and `flow-trace.js` (#852). **No dedicated suite on main.**
- `model-compare.js` (#851), `proof-binding.js` (#846), the news modules (#853–#855), `agent-plan.js` (#862). These have runner suites but no independent oracle.
- `portfolio-membership.js` and `portfolio-cutoff.js` (#844, #847). Covered by S18 only through the report oracle, which uses a current snapshot.

Independently verified on fixtures: #849, #850 and #871 (S18 oracle). #871 still carries #1018, and the human sign-off is open.

## 7. Claims, issues and blocked dependencies

**Claim.** S36 claimed only integration and coordination work on #843 (comment above). These issues were filed after duplicate searches. Each is scoped to one seam and cites its reproduction and the check in this suite. S36 does **not** claim their fixes: each fix belongs to the owner of the module it changes.

| Issue | Seam | Checks |
|---|---|---|
| #1018 | membership snapshot ↔ sealed view ↔ report / plan | 1.4, 1.5, 1.7 |
| #1019 | capabilities ↔ plan rights ↔ pricing | 3.2, 3.3 and 3.4 pass. Capabilities, plan rights and the pricing table read one switch, `pro_reports` (off). Turning it on stays an owner decision. |
| #1020 | plan rights ↔ payer reservation | 3.5–3.5b PASS in follow-up |
| #1021 | analysis plan ↔ quote ↔ price book | 4.2, 4.4 |
| #1023 | news permission ↔ paid analysis | 5.2 |
| #1024 | membership ↔ plan capacity | 7.1 |
| #1025 | merge collision #994 / #995 / #898 | merge-tree |

**Blocked dependencies (not S36's to unblock):**
- runner registration of the deferred suites (S03, #200);
- the Durable Object binding (`wrangler.jsonc`, S03);
- private portfolio routes (#255, #745);
- persistence (#973, #998);
- owner landing order (#1025);
- owner decision to turn `pro_reports` on (#1019);
- price qualification (#857).

## 8. Remaining release gates (from #843 "Release dependencies by capability")

| Capability | Gate state |
|---|---|
| Live holdings | Not releasable. #785–#791 are open; #848 storage is in a PR; #873 has no decision |
| Personal Pro reports | Fixture-verified (#871, S18). Release needs #1018, #1019, routes and persistence, #833 UI evidence and a human sign-off |
| Paid inference | Not releasable. Needs #1020, #1021, #1025, the DO binding, owner qualification (#857), the #866 benchmark and a #861 scheduled-use decision |
| Live news comparison | Not releasable. Needs #1023 and licence decisions (#853) |
| Read-only assistants | Not releasable. #995 is unmerged (#1025); real-host checks (#868) are not run; #872 rehearsal is stacked |
| External client work | Out of #843; #744, #745, #779–#781, #822 and #823 are open |

## 9. Delivery-status record

| Date (UTC) | Session | Main | State |
|---|---|---|---|
| 2026-12-23 | S07N | #1344 | #1020 fixed on the current payer object: checks 3.5, 3.5a and 3.5b are PASS. |
| 2026-12-23 | S07N | #1342 | #1019 fixed: checks 3.2, 3.3 and 3.4 are PASS. Sections 1–4 above keep the original finding. |
| 2026-12-22 | S08 | `54f6baf1` | #1024 fixed in the follow-up PR: check 7.1 is a PASS. 48 seam checks, 41 PASS, 7 GAP, 0 FAIL. |
| 2026-12-18 | S36 | `0696332b` | #1018 fixed in the follow-up PR: 48 seam checks, 39 PASS, 9 GAP, 0 FAIL. |
| 2026-12-18 | S36 | `6aa93c70` | 43 seam checks: 31 PASS, 12 GAP (7 issues + 1 known), 0 FAIL. 3 of 30 child capabilities are fixture-verified independently (#849, #850, #871*). 17 are implemented but not independently verified. 9 exist only in open PRs (#863–#870, #872). #873 has no decision. *#871 subject to #1018. |

## 10. Fix: #1018 (S36, follow-up PR)

S36 claimed #1018 (comment on the issue) and fixed it in a follow-up PR (PR #1027 merged before the fix commit was pushed). No open PR touches the changed files.

- `worker/lib/portfolio-membership.js`: `snapshotAt` records `membership_version`, the last event sequence known at `k`, inside the snapshot hash. A new helper, `versionKnownAt(book, k)`, computes it. A historical snapshot (`k` in the past) keeps its old version, so a later correction does not rewrite it.
- `worker/lib/portfolio-cutoff.js`: `sealView` refuses a snapshot without a version (`snapshot_unversioned`) and a claimed `membership_version` that differs from the snapshot's (`snapshot_version_mismatch`). The tenant check still runs first. If no version is given, the view takes the snapshot's.
- `worker/lib/pro/portfolio-report.js`: `reportInputFromPortfolio` refuses a snapshot whose version is not the book's (`snapshot_stale`). When the book's events are present, it recomputes the snapshot and refuses a mismatch (`snapshot_not_of_book`). This catches a snapshot that was relabelled and re-hashed, which `sealView` cannot detect because it never sees the book.

Checks 1.4–1.7b in `test/integration-pi-s36.mjs` are now PASS. New unit checks:
- `portfolio-cutoff` 29/29 (+4);
- `portfolio-membership` 42/42 (+2).

Mutation: removing the seal guard fails 1.5 and 1.5a; removing the recompute fails 1.7a.

Unchanged and passing: `pro-acceptance` 117, `s18-pro-report-oracle` 79, `pro-reports` 133, `membership-store-d1`, `portfolio-usage-residual` 82, `agent-plan` 35, `model-compare` 32, `connector-boundary` 6, `proof-binding` 38.

Snapshot hashes now include the version. Stored snapshot hashes, if any exist outside tests, would differ. No migration stores them today (#973 persists the event log, not snapshots).


### Session 19 follow-up · #1023

Check 5.2 now asserts that a caller flag cannot schedule the source specialist.
The worker planner takes a separate reviewed context scoped to the sealed book
and view. The plan records source decisions and pins the admitted model input
and evidence revisions. The orchestrator derives the prompt from that context
again before calling the model. Missing, removed, unlicensed and late evidence
is withheld, and caller-supplied claim text is ignored. Model ingestion of
licensed reporting stays closed under the current licence channel policy.

The registered context must come from a server-controlled evidence store and
authenticated audience and territory. This change exercises the planner and
orchestrator with synthetic fixtures. The live feed and licensing workflow are
outside this verification.

### Hosted authorization follow-up · #1020

S36 3.5 now exercises entitlement and reservation through the real plan-rights decision and payer ledger. Checks 3.5a and 3.5b cover denied account states and invalidation on plan and consent changes. A synthetic local workerd test also exercises persisted authority, revocation before dispatch and concurrent holds against one payer cap.

The [ledger contract](../data-contracts/usage-ledger-invariants.md#hosted-authorization-and-reservation-1020) describes the internal API. Live use still depends on the private workflow binding, the server-side producer of current authority records and route qualification.
