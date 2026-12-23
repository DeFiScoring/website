# Evidence authorization, history reconstruction and revocation (2026-12-18, DFS-20261218-S33)

Scope: #751 (gap-fill), #744 and #746 (verification only). Base revision: `main` @ `6aa93c70`. PR: #1030. Claim: #200 comment 7838563445.

**Evidence records:** [`s33/evidence-records.json`](s33/evidence-records.json). Each record gives the revision, inputs, expected and observed results, and limitations.

> **Not a review.** This is AI verification from a separate workstream. All inputs are synthetic, no network was used, and nothing was deployed or enabled. A synthetic pass does not enable external use.

## Results

| Issue | What S33 did | Outcome |
|---|---|---|
| #751 | Gap-fill on the Pro recipient path (#1030) | 5 defects on main fixed (F01–F05). New suite: 45/45, 8/8 mutations caught |
| #744 | Verified S14's #940 against current main and probed it independently | 236/236 on a clean merge. **Two findings for S14** (F06, F07) |
| #746 | Verified main and S11's #930 with an independent oracle | 20/20 on both; 6/6 mutations caught |

Full `npm test` on #1030: 363/363 suites, 19,279 checks.

## #751, criterion by criterion (Pro recipient path only)

| Criterion | State after #1030 | Evidence |
|---|---|---|
| 1. A restricted profile cannot enter exports, API responses or MCP context | **Recipient exports: met on fixtures.** Datasets, API and MCP: not on main. The MCP Worker (#800) and S15's distribution layer are on unmerged branches | section 1 |
| 2. Revoke after enqueue; replaying twice gives no output and one disposition | **Met on fixtures** (archive consent and approval) | section 3 |
| 3. A restore before withdrawal leaves stale authorization unusable; missing or older records keep access closed | **Met on fixtures** for grants, copies, mandates, consents and corrections. Sessions, keys, wallet links and identities are #941's | sections 4, 5 |
| 4. Retention holds, expiry and residual copies | **Semantics documented**; holds, deadlines and periods are owner decisions | `docs/data-contracts/pro-revocation-restore.md` §5 |
| 5. Repeatable offline record; zero unauthorized reads before resuming | **Met on fixtures** (`restoreReport`, `resume_allowed`) | section 6 |

Still open for #751 as a whole: the #941 ledger, R2 provisioning, a real isolated restore, KV and cache classes, the MCP grant store (in memory on S15's branch), and the training or evaluation eligibility decision. **#751 should not close.**

## #744 findings (for S14, draft #940)

- **F06, `distributionGate` fails open.** When `rights` is omitted or null, or a field's decision is missing, unrecognised or `"Deny"`, the gate returns `proceed`. Only the exact string `deny` blocks. Criterion 1 says unknown terms block a use even on a paid plan. The evaluator itself passed every probe. Suggested fix: require `rights` to be a non-empty object whose every decision is in `DECISIONS`, and deny otherwise. Probe: `docs/verification/s33/probe-744-distribution-gate.mjs`.
  - **Update 2026-12-22: fixed.** #940 merged with the defect. The gate now denies missing rights (`rights_missing`) and unrecognised decisions (`field_decision_unknown`), and all 14 probes pass.
- **F07, three high CodeQL alerts** in `prototype/744/permissions-step.html` (lines 124, 129 and 131). Fixture values are set through `innerHTML`. This is #940's red CodeQL check.
- API and MCP enforcement cannot be wired on main. Neither the MCP server nor the `ctx.rights` seam is there. No stand-in was built.

S33 did not push to #940.

## #746

The oracle (`test/history-selectors-oracle.mjs`) builds its receipts from scratch: a different subject, values and clock, with expectations taken from the issue text. It covers:
- criteria 1–3 transposed to 13:40–14:25;
- backdated availability and backdated identity mappings;
- non-permitted, other-state and chained corrections;
- duplicate delivery, independence and input-order invariance.

One mutation (as-operated ignoring the effective time) first survived. The oracle then gained the pre-announced-state case, which catches it.

## Engineering intelligence integration

The **Local AI Intelligence Master Register** is not in this repository; S18 and S28 recorded the same. No duplicate register was created. This session's output maps onto the existing records:

| Register section | Where it lives |
|---|---|
| Evidence log | this record and `s33/evidence-records.json` |
| Test inventory | `test/manifest.json`: `pro-revocation-restore` and `history-selectors-oracle` (deferred until S03 adds runner lines) |
| Regression library | the two suites; each guard is pinned by a mutation |
| Contracts | `docs/data-contracts/pro-revocation-restore.md` |

## Engineering tasks from the session brief

| # | Task | Status |
|---|---|---|
| 1 | Inventory evidence permission contracts | Done: #195 register on main; #744 evaluator on #940; #745 purpose policy on #979; Pro consent and grants on main (this record) |
| 2 | Field-level authorization where missing | Not built here: #940 holds it (S14) |
| 3 | Source-specific permitted-use restrictions | Verified on #940 (236/236). F06 is open |
| 4 | Permissions at preview and export | Verified on #940. Recipient export: #1030 |
| 5 | API and MCP distribution | **Blocked**: the code is not on main (#800, S15 branch) |
| 6 | Observation time vs availability time | Verified (#746 oracle) |
| 7 | Restatement and correction history | Verified (#746 oracle); restore of Pro corrections also verified (#1030) |
| 8 | Reproducible upstream lineage | On #930 (S11), verified 49/49; independence checked by the oracle |
| 9 | Revoked wallet links after replay | #941 (S14R), not repeated |
| 10 | Restricted report access after restore | Done (#1030) |
| 11 | Stale authorization caches | Done for etags and the read path (#1030). KV and edge cache: no Pro cache exists on main; responses are `no-store` |
| 12 | Tenant isolation | Done (#1030, F05) |
| 13 | Adversarial permission and replay fixtures | Done (#1030) |
| 14 | Retention and revocation semantics | Done (contract doc) |
| 15 | Reconstruction against independent results | Done for #746 (oracle). Pro restore runs against a real `VACUUM INTO` backup |
