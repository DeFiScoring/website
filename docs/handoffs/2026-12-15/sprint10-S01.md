# Sprint 10 · S01: CI, testing and dependency reliability (handoff)

Date: 15 December 2026. Base: main `4f50091a`. Coordination: #200 (claim 7740005974, outcome 7740777482).

## Pull requests

| PR | Branch | Head tested | Issues | Local result | Hosted CI at handoff |
|---|---|---|---|---|---|
| [#682](https://github.com/DeFiScoring/website/pull/682) | `codex/ci-repairs-isolated` | `7a3f7dbd` (main merged in) | #575 #576 #577 #581 (#584 #586 verified) | 247/247 suites, 13,168/13,168 checks | green (14 success, 5 credentialed jobs skipped) |
| [#692](https://github.com/DeFiScoring/website/pull/692) | `claude/s01-changelog-notes` | `5d35c40d` + `5973ef6d` | #598 | 247/247, 13,255/13,255; changelog 108/108 | green at `5973ef6d` (13 success, 4 credentialed skipped); Source quality fixed by exempting 3 intentional fixtures |
| [#696](https://github.com/DeFiScoring/website/pull/696) | `claude/s01-test-inventory` | `dbc61782` | #593 #556 #568 #84 | 260/260, 13,851/13,851 | green (13 success, 4 credentialed skipped) |
| [#697](https://github.com/DeFiScoring/website/pull/697) | `claude/s01-actions-deps-security` | `6f5af795` | #574 #578 #469 | 249/249, 13,283/13,283 | green (13 success, 4 credentialed skipped) |
| [#698](https://github.com/DeFiScoring/website/pull/698) | `claude/s01-ci-verdict-evidence` | `5be7b491` | #572 #571 #131 #549 #596 | 250/250, 13,324/13,324 | green; "CI verdict" success (job 152673392970 on `bbf6de9b` was the red case) |

All local runs: Node 22.23.5, Linux, `CONTRACT_INDEX_BASE=origin/main npm test`, each branch based on main `4f50091a`.

## The 20 tasks

| # | Task | Status | Where |
|---|---|---|---|
| 1 | Reconcile #682 with main | **Done.** Main merged (`7a3f7dbd`), green locally and hosted. S03 (migration fixtures, #575) and S06 (D1 metering, #577) asked to accept on the PR. | #682 |
| 2 | Runner output capture (#593) | **Done except the trial.** Per-suite timeouts (SIGTERM then SIGKILL); timed-out and killed suites reported with PASS count and last check; static check that every suite goes through `runSuite`; research-detail late-reader trial 20/20 at 662/662. Open: 5 consecutive full runs with identical totals. | #696 |
| 3 | Test inventory (#556) | **Done.** 297 entries: 260 runner, 29 workflow-step, 4 helper, 4 deferred (each with a reason). The 3 unclassified files and 9 unregistered passing suites are fixed. | #696 |
| 4 | Test manifest fields (#556) | **Done.** Owner, `budget_s` and `timeout_s` on every entry; validator in `npm test`, with fixtures for bad owner, bad timeout, missing total line, duplicate run and registration drift. Open: `test/run.mjs` does not yet build SUITES from the manifest; the two are cross-validated instead. | #696 |
| 5 | Exact expected-failure entries (#568) | **Done, provisional.** 16 entries, each with an exact signature, reviewer role, issue and expiry (at most 120 days). Reviewer role and window await owner confirmation. | #696 |
| 6 | Remove resolved, fail expired/mismatched (#568) | **Done.** Expired, mismatched, unknown-case and stale entries fail their suite (mutation tests). Open: all 16 entries cite #119, so the owner needs to create child issues; a closed-issue check needs a scripted report. | #696 |
| 7 | Always-running CI verdict (#572) | **Implemented; live red and green runs observed on #698** (red: `bbf6de9b`, Source quality failed and Tests cancelled → verdict failed; green: `5be7b491`, all prerequisites passed → verdict success). `ci.yml` runs on `pull_request` and `merge_group`; the "CI verdict" job runs `always()`. Open: Pages build and parity are still `uncovered`; needs one green and one red PR. | #698 |
| 8 | `merge_group` and required-check prep (#549, #572) | **Prepared, owner-blocked.** `docs/branch-policy.json` and `scripts/branch-policy.mjs shape|compare`. No setting changed. Main is unprotected; `branches/main/protection` returns 403 to the integration token. | #698 |
| 9 | Immutable validation evidence (#571) | **Done.** Create-only record: full SHA, lockfile sha256, runtime, run and attempt, totals, prerequisites, browser scripts, self digest. | #698 |
| 10 | Reject stale or mismatched evidence (#571) | **Done (phase 1).** Deploy `build` and the Pages build verify before building, with named refusal reasons. Open: the deploy candidate runs 1 of 24 browser scripts; phase 2 dedupe; runner-seconds measurement. Watch the first deploy after merge. | #698 |
| 11 | Credential-free dry runs (#131) | **Done (repository side).** No secrets or `pull_request_target`; no fork or Dependabot conditions; Pages build and parity secret-free on every PR. Closes on merge plus one observed PR run. | #698 |
| 12 | All action references pinned (#574) | **Done.** 52 references verified with `git ls-remote`; strict `action-pins` check in `npm test` and Source quality. | #697 |
| 13 | One major action update at a time (#574) | **Mechanism done.** `action-compat` checks inputs, runtime and artifacts and allows one major change per PR. Pending majors: checkout v4→v7.0.1, upload-artifact v4→v7.0.2, dependency-review v4→v5.0.1, each to be its own PR with run evidence. Pin moves now need `action-compat --record`. | #697 |
| 14 | Financial-dependency known answers (#578) | **Done.** ERC-2098, SIWE end to end, EIP-55, Stripe signature and report-hash known answers; integrity flag. Confirmed to catch the `@noble/curves` 2.x break (#480). | #697 (Closes #578) |
| 15 | Security and source-quality coverage (#469) | **Done except** the dependency-review v5 major. Exclusions documented in `docs/security-quality.md`. | #697 |
| 16 | CI baseline accounting (#576) | **Done in #682.** Meets every acceptance criterion (reviewed against the diff). Closes when #682 merges. | #682 |
| 17 | Build-output isolation (#581) | **Done in #682.** Meets every acceptance criterion. Caveat: the dirty-checkout control exercises the archive fallback; the git-index path is covered by a small separate repository. | #682 |
| 18 | Revision-aware merge readiness (#596) | **Done.** `scripts/pr-readiness.mjs` gives each PR one state: ready, conflict, failing, missing evidence, or stale. It writes no Git objects. Open: authors update stale branches. | #698 |
| 19 | Changelog-note trial (#598) | **Offline part done.** `_changelog/` notes; deterministic assembler and checker for duplicate, missing, conflicting and malformed notes. Open: live two-PR trial; owner decision (A, B or C, order rule, gate or warning). | #692 |
| 20 | Obsolete CI claims and diagnostics (#84) | **Partly done.** Claims corrected; release steps report after a suite failure; Seconds column and allowance totals added. Open: per-deploy release summary, smoke/freshness counters, PR-secret guard (#86 decision). | #696 |

## Shared-file requests (on #200)

- **S03 registrations in `docs/contract-index.json`:**
  - `changelog` (#692)
  - `action-compat` (#697)
  - `validation-evidence`, `branch-policy`, `pr-readiness` (#698)
  - `ci-verdict` moved to the runner (#698)
- **S03 confirmation for #698's trigger change:** `tests.yml` and `security-quality.yml` become `workflow_call`.
- **Merge order:**
  - After #696 lands, every new `test/*.mjs` needs a manifest entry with `owner`, `budget_s` and `timeout_s`. That affects #681, #682, #692, #697 and #698.
  - #697 and #698 overlap on `security-quality.yml` and `test/action-pins.mjs`; the second to merge resolves it.

## Blockers

- **Designated owner:**
  - Ruleset and required check "CI verdict", approvals, and up-to-date branches versus a merge queue (#549, #572).
  - Changelog option and gate (#598).
  - Child issues to replace #119 in the expected-failure register, and confirmation of the reviewer role and the 120-day window (#568).
  - #86 decision for the PR-secret guard (#84).
- **Cloudflare dashboard:** the "Workers Builds" check logs are not readable from a session.
- **#480** (`@noble/curves` 2.x) needs a code change in `worker/lib/auth.js`. #697's known-answer tests now catch the break.

## Next actions, in order

1. All five PRs were green on GitHub at handoff. Keep them current with main as other PRs merge.
2. Get S03 and S06 acceptance on #682, then merge #682 (closes #576 and #581 once green on main).
3. Merge #696 first, then add manifest entries to the other open PRs as their merge order dictates.
4. Merge #697. After that, open one PR per pending action major with its install, cache and artifact run evidence.
5. Merge #698. Observe one green and one red PR on "CI verdict", watch the first deploy after merge, then hand the ruleset to the owner using `docs/branch-policy.json`.
6. Run `npm test` 5 times on main and compare totals (#593).
7. Run the live two-PR changelog trial and record the owner's decision on #598.
8. Close only after the PR is on main and every acceptance box is met:
   - **Can close:** #131, #576, #578, #581.
   - **Need the owner or a follow-up:** #84, #469, #549, #556, #568, #571, #572, #574, #593, #596, #598.
