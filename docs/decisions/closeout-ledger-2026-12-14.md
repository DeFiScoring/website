# Decision, evidence and closeout ledger: #105, #546, #547 and S15's issues

Prepared by S15 on 2026-12-14 against `main` at `df2de95` (after PR #639). Issue states are read from the GitHub API on the same day (255 open, 40 closed issues; 335 merged PRs). This is a ledger, **not** a statement that open issues are complete.

## 1. Decisions and facts by kind (task 1)

| Kind | Item | Source | Carried forward as |
|---|---|---|---|
| Accepted owner choice | Unlisted sources make no backfill calls; job-lag `failing` after 2 consecutive failures; the health baseline stays synthetic | PR #635, 2026-12-14 | Not reopened. The gate and ledger reflect them |
| Accepted owner choice | Jekyll is retired; the Node build (#79) is the frontend | #546 | The claims lint runs over the Node build output |
| Accepted owner choice | M0–M2 stay on Cloudflare-hosted infrastructure | #546, #202 | #528 option (a) is the baseline |
| Accepted rule | No M0/M1 issue is blocked by a register item; owner nodes never block M0–M2 | `docs/architecture/prerequisites.json` | Proposed rows go to S10 as `undecided` |
| Provisional default | Waiver roles: release_manager, designated_owner | `scripts/release-gates.mjs` | Pending the product waiver rule (#246) |
| Provisional default | Licence classes (`synthetic` … `unknown`); unknown = restricted | `docs/data-contracts/licence-classes.md` | Kept. The #195 register reconciles them when decided |
| Provisional default | Job-lag thresholds other than consecutive failures | PR #635 | Provisional |
| Missing fact | Any provider's current terms (prices, TVL, NFT, explorers) | — | Not read: hosts blocked by this session's network (2026-12-14) |
| Missing fact | Live billing, identity-provider and provider-account state | — | #543 checklist, all `not checked` |
| Missing fact | A circulating-supply source | `worker/` has none | Field withheld in the #195 M1 map |
| Missing fact | Search/referral data for "credit score"; discovery interviews | — | #539/#545/#542 cards |
| Work already merged | Release ledger (#599), served-site verification (#601), unavailable inputs never score (#603), test-script repairs (#604), release-evidence enforcement (#605), pinned reads (#602), score boundary pins (#600), suite registration (#639) | merged PRs | Mapped to CI issues in §3 |

## 2. S15 issues: accepted evidence, remaining acceptance, next step (task 20)

| Issue | Accepted evidence at this commit | Remaining acceptance | Owner action | Next executable step | Close? |
|---|---|---|---|---|---|
| #195 | `source-licences.md` (requirements sheet, current-use rows for 10 upstreams), `source-licences.json` register, `worker/lib/licence-register.js` check, `test/licence-register.mjs` 45/45 including the four fixture cases; no private value in the register | Terms read and dated for every candidate and upstream; owner decision; check wired; suite line in `test/run.mjs` (S03) | Decide sources, or "defer; publish only fields permitted today" | Read the terms pages from an allowed network | **No** |
| #246 | Six gates with evaluators and failing fixtures (`release-contract` 95/95); candidate artifact with applicability, freshness, stage, cost and waiver handling; gate 2 pass; gate 5 pass in chromium; gate 6 fixture replay | Gates 1, 3, 4 evidence producers; firefox and webkit; costs for gates 1, 3, 4, 6; report attached per release (#84); waiver rule set by product | Waiver roles; whether exceptions count as waivers | S12 control-plane evidence; S07/S08 producers; S03 pre-deploy wiring | **No** |
| #540 | `docs/claims/policy.md`; `docs/claims/register.json` (24 rows); the lint walks 207 built files including meta, JSON-LD, feed and scripts; fixtures per class, expired row, JSON-LD and script (`claims` 166/166) | Owner approval of policy and register; removal or rewording of the 16 exception hits via S11 and #128/#129; "real-time" only beside a #254 measurement | Approve the policy | S11 copy patch (FICO, AI-powered, real-time, instantly, footer) | **No** |
| #541 | `docs/trust/draft.md` with confirmation rows; `docs/trust/processors.json` (13 rows from code); mismatch list against privacy.md; status-page resolution | Page published via S11; tests for the #541 fixtures; owner attestation; security review of the text; privacy.md correction (legal review) | Attest processors; choose a vulnerability contact and incident communication | S11 removes the "System Status" footer entry | **No** |
| #510 | Card + proposed row `code-analysis-runs` | Dated owner decision; methodology/copy match | Choose option 1 or 2 (recommended) | Owner records the decision | **No** |
| #527 | Card; draft "validated" paragraph; second-session ≠ human-review rule | Owner decision per tier; fallback; accepted-risk lines | Choose per tier | Owner records the decision once #526 tiers exist | **No** |
| #528 | Card; three proposed rows plus the questions sheet with measuring issues; baseline (a) preserved | S10 adds rows; `prerequisites` suite; candidate terms read; owner dated "stay on (a)" | Record "stay on (a)" | S10 adds the rows | **No** |
| #539 | Card with evidence list; surface inventory | Owner decision after #545 | Decide after #545 | — | **No** |
| #545 | Card; surface inventory; claims suite rejects new lending, underwriting and consumer-score copy (acceptance item met) | Owner decision; legal-review line; follow-up issue | Decide 1/2/3 | Owner records the decision | **No** |
| #542 | `discovery-protocol.md` (guide, tasks, consent note, summary template, 7 hypotheses all `untested`) | Owner decision; sessions (human work) | Choose A/B/C, segments, outreach | — | **No** |
| #543 | Outcome-only checklist (10 items, all `not checked`); external-review options and revisit trigger | Owner runs the checklist; review decision; #202 row if b or c | Run the checklist | Owner posts the dated outcome table | **No** |
| #544 | Card; live violations identified and registered; every-option rules enforced by the lint | Owner decision; regime list copied from the reports; no legal conclusion published | Choose A/B/C and customer types | Owner records the decision | **No** |

## 3. #547 CI and release-integrity epic (51 findings)

All 51 child issues (#548–#598) are **open**. Repository fixes have merged for these findings, according to the PR titles. Each still needs its acceptance verified and the issue closed by its owning session:

| Merged PR | Findings it addresses |
|---|---|
| #599 | CI06 #553, CI26 #573, CI37 #584, CI38 #585, CI39 #586 |
| #600 | CI45 #592 |
| #601 | CI05 #552, CI16 #563, CI23 #570 |
| #602 | CI40 #587, CI41 #588, CI42 #589 |
| #603 | CI04 #551, CI43 #590, CI44 #591 |
| #604 | CI10 #557, CI11 #558, CI12 #559, CI13 #560, CI15 #562, CI18 #565, CI28 #575 |
| #605 | CI07 #554, CI17 #564 |

Owner action first: CI01 #548 (single production publisher), CI02 #549 (branch protection), CI03 #550 (D1 evidence before promotion), CI33 #580, CI36 #583. The other findings have no fix linked by title. They need a session, or a search of PR bodies by S02/S03.

**Recommendation:** do not close #547. Each child with a merged fix gets a verification comment from its owning session against `df2de95`, then closes. S15 has not verified those fixes and does not recommend closing them on title evidence alone.

## 4. #546 research addendum (41 new issues)

All 41 are **open**. S15 owns 12 of them (§2). The remaining 29 belong to their domain sessions. **Recommendation:** do not close #546. It closes when each child is closed or explicitly deferred by the owner.

## 5. #105 roadmap

| Epic | State | Children | Open | Closed |
|---|---|---|---|---|
| #106 Integrity corrections | open | 11 | 10 | #125 |
| #107 Release integrity | open | 5 | 5 | — |
| #108 Public navigation, comprehension and accessibility | open | 6 | 6 | — |
| #109 Ingestion operations and scalability | open | 8 | 7 | #141 |
| #110 Public asset directory and identity | open | 11 | 10 | #155 |
| #111 Capitalization and ranking | open | 13 | 13 | — |
| #112 Evidence and risk model registry | open | 13 | 13 | — |
| #113 Class-specific research tracks | open | 7 | 7 | — |
| #114 Cloudflare-first data plane | open | 11 | 11 | — |
| #115 Bring-your-own nodes | open | 12 | 11 | #205 |
| #116 Risk management workflows | open | 20 | 20 | — |
| #117 Super Admin and governance | open | 9 | 9 | — |
| #118 Validation, comparisons and operating | open | 10 | 9 | #247 |

By milestone: M0 16 children (15 open), M1 74 (70 open), M2 37 (37 open), M3 9 (9 open).

Release gates in #105:
- **M0** (#106, #107): not met. 10 of 11 integrity children and all 5 release-integrity children are open; CI01–CI03 need owner action.
- **M1** (#169, #183, #222, #246): not met. #246 gates 1, 3 and 4 have no evidence; no published first-25 snapshot; no licensed supply source (#195).
- **M2 and M3**: not started as gates.

**Recommendation:** do not close #105. Close it only when all four gates hold with linked evidence.

## 6. Owner action queue (in dependency order)

1. #545 wallet name and use claims → then #539 positioning.
2. #195 source decision (after the terms are read).
3. #543 checklist run (outcomes only).
4. #540 approve the claims policy; #541 attest processors and choose the security contact.
5. #510, #528 record the baseline decisions; S10 adds the proposed rows (#527 and #543 rows when chosen).
6. #246 waiver roles, and whether `exceptions.json` entries count as waivers.
7. #544 option and customer types; #542 option and segments; #527 per tier (after #526).
8. CI01–CI03, CI33 and CI36 owner actions (#547).
