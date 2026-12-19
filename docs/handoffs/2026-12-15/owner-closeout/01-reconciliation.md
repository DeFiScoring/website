# 1. Open issues, parent epics, PRs and blockers: reconciliation

**Snapshot:** 2026-12-15 23:46Z. `main` = `722ed63` (merge of #880). Read-only: GitHub REST (`issues`, `pulls`, `check-runs`) and the repository tree. Nothing was closed, relabelled or edited.

The repository was being merged while this was prepared: #682, #705, #876, #877, #879 and #880 merged between 23:43Z and 23:45Z, and #682 closed #575, #576, #577 and #581. Re-read anything time-sensitive before acting on it.

## 1.1 Counts

| Item | Count |
|---|---|
| Open issues | 376 |
| Open pull requests | 20 (table 1.4) |
| Trackers (epic, roadmap or coordination issue) | 21: #105–#118, #546, #547, #712, #713, #715, #743, #843 |
| Open issues with no tracker reference and no parent line | 1: **#469** (security and quality workflow, "owner: Session 06") |
| Decision issues still waiting for the owner | 12 (see 1.5) |

## 1.2 Trackers whose child list is stale

Each tracker below has an **unticked** box for a child that is already **closed**. Ticking the box is a tracker edit; it does not close the tracker. None of these trackers has met its own acceptance (1.3), so **none should be closed**.

| Tracker | Closed children still unticked |
|---|---|
| #105 roadmap | #120 #121 #122 #123 #125 #128 #129 #130 #135 #141 #143 #155 #173 #181 #205 #221 #229 #247 |
| #106 M0 integrity | #120 #121 #122 #123 #125 #128 #129 (all seven listed children are closed) |
| #107 release integrity | #130, and PR #86 (merged) |
| #108 public navigation | #135 |
| #109 ingestion | #141 #143 |
| #110 directory | #155 |
| #112 model registry | #173 #181 |
| #115 own nodes | #205 |
| #116 workflows | #221 #229 |
| #118 validation | #247 |
| #546 addendum | #517 |
| #547 CI plan | its status table predates the closure of #575 #576 #577 #581 (closed 23:43Z by #682) |

## 1.3 Acceptance items with no owning issue ("uncovered")

These are acceptance lines on a tracker that name no child issue. The "candidate owner" column is a suggestion from the scope text, **not** an assignment.

| Tracker | Acceptance line (abridged) | Candidate owner | State |
|---|---|---|---|
| #106 | Every child closed or deferred with a reason recorded on #106 | #106 itself | Children closed, but #119 #124 #126 #127 (which name #106 as parent and are open) are not in its list. **Uncovered.** |
| #106 | Reproductions committed as tests that fail on `bc3abb18` and pass on the release commit | none | **Uncovered**: no record links each reproduction to a test |
| #106 | Landed suites still pass unchanged in intent (24 suites / 1,306 checks at `bc3abb18`) | none | **Uncovered**: suite count has since grown to 251; no comparison recorded |
| #712 | Qualification cases: identity, history, finality, log boundaries, proofs, duplicates, branch | #787 (C3) | Fixture work in open PR #884; mainnet columns `unverified` |
| #712 | Synthetic HF 1.25 → 1.0625 / 1.00 / 0.9375 table | #791 (C7) | Fixture work in open PR #884 |
| #712 | Four 36-month load profiles, measured | #793 (C9) | PR #884 builds the model; every measurement `not_measured` |
| #712 | Interviews with risk teams, advisors, integrators; decision record | #801 (S1), #830 (S6) | Not started; needs owner authorisation (#542) |
| #713 | Shared design system and clickable prototype | #716 (P00) | Boards merged (#839, `/prototype/713/`); not clickable end to end |
| #713 | Preserve navigation and role boundaries; annotate proposed vs available | #718, #741 | No record |
| #713 | Map U001–U203 to frames, error cases and a test result | #742 (P12), #833 (V2) | Traceability page exists; test results absent |
| #713 | Run borrower, advisor, reviewer and integration tasks | #742, #805 | Not run |
| #713 | Return handoff, gaps, release recommendation | #742 | Not done |
| #715 | Repeatable Pro report with lawful reuse per channel | #743, #871 | Not done |
| #715 | Release recommendation per milestone with reviewer and rollback criteria | none | **Uncovered** |
| #715 | Attach redacted results only | rule, not a deliverable | n/a |
| #743 | Five end-to-end demonstrations (first run, export, revise, advisor flow, regressions) | #871 (Q1), #833 | Not started; deterministic cores only (draft #874) |
| #843 | Five end-to-end demonstrations (isolated breach, AI-free report, paid trace, channel parity, separate releases) | #871–#873 | Not started; deterministic cores only (draft #874) |

## 1.4 Open pull requests (at 23:46Z)

"Dirty" means GitHub reports a merge conflict with `main`; its green checks were run on an older base (#596). Checks are the head commit's check runs.

| PR | Draft | Merge state | Checks on head | Linked issues | Blocker |
|---|---|---|---|---|---|
| #359 source enrollment | no | dirty | **3 failing** (Worker integration suite; Site build…; Source quality) | #214 | conflicts + red |
| #670 S08 risk subjects | yes | unstable | running | #195 #527 … | draft |
| #685 abstention caching, Pages verification | no | dirty | green (stale base) | fixes #551 #552 (both P0) | conflicts |
| #687 S03 integration candidate | no | dirty | green (stale base) | #550 #555 #200 #532 | conflicts; carries the #550 deploy patch |
| #691 v1 closed payload schemas | no | dirty | green (stale base) | #166 | conflicts |
| #696 test inventory | no | dirty | green (stale base) | #556 #593 #568 #84 | conflicts |
| #698 CI verdict, merge_group | no | dirty | green (stale base) | closes #131; #549 #571 #572 | conflicts; **prerequisite for a merge queue (CI02)** |
| #700 dependency explorer | no | unstable | **CodeQL failing** | #518 | CodeQL finding |
| #704 S08 robustness | no | dirty | green (stale base) | #527 … | conflicts |
| #707 scenario labels | no | clean | green | #168 | none seen |
| #874 S15 gates, claims, licence register | yes | clean | green | #195 #246 #540 #541 #543 #545 #843 | draft; owner decisions |
| #875 S09 account unlink recovery | no | unstable | **2 failing** (Build site; Worker integration suite) | #255 | red |
| #878 recover #497 | no | clean | green | #164 #167 #171 | none seen |
| #881 registry query plans | no | unstable | running | #150 #152 #166 | running |
| #882 #73 FX label | yes | — | — | #73 | draft |
| #883 v1 rating status export | no | — | — | #554 | new |
| #884 Cloudflare qualification fixtures | yes | — | — | #712 #785–#789 #791 #793 | draft |
| #885 look-through graph | no | — | — | #749 | new |
| #886 reliability reconciliation | no | — | — | #753–#759 #214 | new |
| #887 validation-status line | no | — | — | #524 | new |

## 1.5 Blockers that only the owner can clear

| Blocker | Issues held | Evidence | Packet |
|---|---|---|---|
| Second production publisher (Workers Builds) still active | #548, #107, #126, #133 | Workers Builds production build on `cabd152` at 22:17:02Z | [02](02-publisher-and-branch-protection.md) |
| `main` unprotected | #549, #78, #572 | `GET /branches/main` → `protected: false`; `GET /rulesets` → `[]` | [02](02-publisher-and-branch-protection.md) |
| D1 schema never attested; migrations since the 13 Dec export unconfirmed | #550, #82, #126, #595 | release record `schema: unattested` | [03](03-production-readiness-evidence.md) |
| Legacy GitHub Pages still deploys | #583 | `github-pages` deployment for `cabd152` at 22:12:29Z | [02](02-publisher-and-branch-protection.md) |
| Licence terms unread; no licensed supply source | #195, #111, #169, #183 | draft #874 `source-licences.md` | [04](04-sources-licences-admission.md) |
| Private security triage not verifiable from here | #127, #469 | no advisory visible to this session | [05](05-security-review-handoff.md) |
| Live billing, identity, provider configuration unchecked | #543, #223, #255 | `docs/decisions/live-config-verification.md` outcome blank | [06](06-owner-verification.md) |
| Independent validator, permitted uses, regulatory perimeter | #527, #544, #545, #823, #786, #853 | cards blank | [07](07-model-review-permitted-use-regulatory.md) |
| Positioning, discovery, score naming | #539, #542, #545 | cards blank | [08](08-positioning-discovery-naming.md) |
| Pilot and launch decisions | #832–#834, #871–#873, #801, #830, #831 | no evidence yet | [09](09-decision-packets.md) |
| Other owner decisions with no card in this pack | #193, #202, #223, #510, #528, #530 | issue bodies | — |
