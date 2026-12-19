# Closeout report and owner action pack: 2026-12-15

**Snapshot:** 2026-12-15 23:46Z, `main` = `722ed63`. Read-only: no repository setting, deployment, credential, issue state or production data was changed. **No epic or tracker was closed**: every one still has acceptance criteria that are not met (§3).

Others were merging while this was prepared (six PRs merged between 23:43Z and 23:45Z). Re-read time-sensitive facts before acting.

> **Update 2026-12-16 00:20Z (Cloudflare API, read-only).** Since 00:14:25Z, production has served a Workers Builds deployment of `9efbc17` (version `1ac8afdb…`, no release stamp). GitHub Actions refused to release that commit because its `test` job failed: the `claims` lint flags disclaimer text added by #887. The Workers Builds configuration is now recorded (checklist step A1), and the owner decision on what production should serve (A0) is in packet 02 §2.0b and §2.A. A read-only query of the production D1 migration ledger was attempted but **not run**: auto mode blocked it pending explicit approval.

> **Update 2026-12-16 00:45Z.** On the owner's explicit approval, the Workers Builds `main` trigger was switched to upload-only at 00:36:53Z (packet 02 §2.0c; the undo path is there). A build already running under the old command activated once more, at 00:37:21Z. On the owner's later instruction, the session makes **no further change to any external system**. Everything below is evidence and decision preparation.

**Where each request item is answered (request of 2026-12-16):**

| Item | Issues | Packet |
|---|---|---|
| 1 Publishing and branch protection | #78, #548, #549 | 02 (§2.0–2.D), register R01–R07 |
| 2 Revision, D1, smoke | #126, #550, #552 | 03 (§3.1–3.7, 3.6b), R08–R11 |
| 3 Licensed sources and redistribution | #195, #785–#788 | 04 (§4.1–4.3b), R12–R16 |
| 4 Billing, identity, provider verification | #543 | 06, R17 |
| 5 Private security handoff | #127, #543 | 05, R18–R20 |
| 6 Independent model review | #527 | 07 §7.1–7.1b, R21 |
| 7 Positioning and wallet-score naming | #539, #545 | 08 §8.1, 8.3, R26–R27 |
| 8 Discovery, perimeter, permitted use | #542, #544 | 08 §8.2, 8.3b; 07 §7.3–7.4; R24–R25, R28 |
| 9 Pilot and expansion | #830–#834 | 09 (§9.1–9.3, 9.7–9.7b), R29–R34 |
| 10 Every owner-only item | all | 10 |

| # | Packet | For |
|---|---|---|
| 1 | [Reconciliation: issues, epics, PRs, blockers, uncovered acceptance](01-reconciliation.md) | everyone |
| 2 | [Owner checklist: one production publisher and `main` protection](02-publisher-and-branch-protection.md) | owner |
| 3 | [Production-readiness evidence: revision, schema, deployment, smoke](03-production-readiness-evidence.md) | owner, release |
| 4 | [Source licences, provider permissions, network admission](04-sources-licences-admission.md) | owner, data |
| 5 | [Private security-review handoff (public-safe)](05-security-review-handoff.md) | owner, security |
| 6 | [Account, identity, billing, provider verification](06-owner-verification.md) | owner |
| 7 | [Independent model review, permitted use, regulatory](07-model-review-permitted-use-regulatory.md) | owner, risk |
| 8 | [Positioning, customer discovery, score naming](08-positioning-discovery-naming.md) | owner, product |
| 9 | [Go / narrow / stop decision packets](09-decision-packets.md) | owner, reviewers |
| 13 | [Protocol evidence, chain sources and dependency graph (#204–#215, #505–#521)](13-protocol-evidence-chain-sources-verification.md) | owner, maintainers |
| 12 | [Public claims, trust page and permitted use (#539–#545, #820, #823)](12-claims-trust-verification.md) · [lint findings](12-claims-lint-2026-12-16.json) | owner, maintainers |
| 11 | [Capacity, cost and paid-usage verification (#193, #203, #254, #528, #786, #793, #856–#861)](11-capacity-cost-usage-verification.md) | owner, maintainers |
| 10 | [Owner decision register: every owner-only item, with evidence, safe options and next action](10-owner-decision-register.md) | owner |

## 1. Verified PRs and checks

"Verified" here means a completed GitHub Actions check run with conclusion `success` on the **merge commit on `main`**, for "Worker integration suite" and "Site build, deploy dry-run and browser checks" (`tests.yml`). 45 PRs merged on 2026-12-15.

### 1.1 Merge commits with their own green checks on `main`

| PR | Merge commit | Checks | Deploy |
|---|---|---|---|
| #679 non-EVM adapter decision record | `647b42d` | success, success | — |
| #671 S02 release evidence, Pages cutover (#107) | `e3f4c7f` | success, success | — |
| #674 portfolio readers, no zero total on failed reads | `2558138` | success, success | served at 14:12Z (attest run 49559975428) |
| #680 typed JSON for unmatched API requests | `0a76230` | success, success | — |
| #683 scheduled scoring budgets | `4f50091` | success, success | `published-verified` (run 49561999353) |
| #689 #523 browser scorer inventory | `cabd152` | success, success | `published-verified`, run 49660245281, version `f99a8a89…` (packet 03) |

### 1.2 Covered only by the cumulative result at `cabd152`

These 31 merged into `main` between 11:56Z and 22:11Z. Their own merge-commit runs were **cancelled** (superseded by the next merge) or never produced a check run. The code they added is in `cabd152`, whose checks and deploy passed, but no run tested each merge on its own:

#665 #666 #677 #645 #678 #681 #684 #686 #688 #690 #695 #694 #693 #692 #697 #699 #842 #838 #837 #836 #835 #839 #711 #710 #706 #708 #709 #714 #703 #702 #701

**Finding from this closeout (repository, not owner):** `test/claims-register.mjs` (added by #842 as a proposal) is not in `test/run.mjs`, so CI does not run it. Run by hand at `cabd152` it fails 38/40: the design boards #839 serves publicly under `/prototype/713/` contain claim phrases the register does not cover ("credit score" ×1, "SLA" ×13, "live price"/"instant" ×6; 146 matches against 96 registered). Owning issues: #540 (claims policy) and #713. Fix by registering the prototype paths as dated exceptions, rewording the boards, or excluding `/prototype/` from publication, and then adding the suite to `test/run.mjs`.

### 1.3 Merged after `cabd152`: not yet verified

| PR | Merge commit | State at 23:46Z |
|---|---|---|
| #682 CI reporting, build isolation (closed #575 #576 #577 #581) | `e35f4f0` | cancelled (superseded) |
| #705 registry acceptance | `b3a268a` | cancelled (superseded) |
| #876 alert digests | `a9868fc` | cancelled (superseded) |
| #877 saved-view schemas | `be82946` | cancelled (superseded) |
| #879 one RWA grade table (#523) | `7c35f38` | cancelled (superseded) |
| #880 missing TVL is unknown (#580) | `722ed63` | **queued / in progress**; the deploy for this head had not started |

### 1.4 Merged, but not into `main`

#840 (into `…s12-255-matrix`) and #841 (into `…s10-next`). PR #875 exists to recover #840 onto `main`; it has 2 failing checks.

## 2. Owner actions outstanding

Ordered so that each step is safe on its own. Details and evidence are in the packets.

| # | Action | Issue | Packet |
|---|---|---|---|
| O1 | Record Workers Builds settings, then remove it as a production publisher; verify 0/5/30 min | #548 | 02 §2.A |
| O2 | Rotate the deploy token into the `production` environment only | #548, #134 | 02 A8 |
| O3 | Decide GitHub Pages legacy: unused (source None) or fallback with an owner | #583 | 02 §2.B |
| O4 | Decide approvals, bypass list, up-to-date vs merge queue; rehearse; apply the `main` ruleset | #549 | 02 §2.C |
| O5 | Back up D1, run `migrate:remote`, produce the evidence manifest, set `D1_SCHEMA_READY_THROUGH`; decide the #550 evidence source and maximum age | #550, #126 | 03 §3.4 |
| O6 | Confirm the private security item exists; disposition all alerts privately; post counts only | #127 | 05 |
| O7 | Run the live configuration checklist; record outcomes only | #543 | 06 |
| O8 | Read provider terms; select or defer sources; decide supply source | #195 | 04 §4.1 |
| O9 | Sign the 25 network decisions and the Gateway use gates | #785, #786 | 04 §4.2–4.3 |
| O10 | Decide independent validator per tier; regulatory perimeter; permitted uses | #527, #544, #823 | 07 |
| O11 | Decide positioning, discovery (and authorise contact or not), wallet-score naming | #539, #542, #545 | 08 |
| O12 | Sign go / narrow / stop (or "not yet decidable") for each pilot and launch issue | #832–#834, #871–#873, #801 | 09 |

## 3. External evidence still outstanding (not obtainable from this session)

| Evidence | Why it is missing | Needed for |
|---|---|---|
| Independent read of production `/health` and `/release.json` after 22:25:54Z | production host blocked by this session's network policy; only deploy-job reads exist | #126, #548 A5–A7 |
| Cloudflare dashboard state (Builds settings, active version and traffic split) | owner console | #548 |
| Production D1 schema since 13 Dec, including `0039`–`0042` | owner read-only export | #550, #126 |
| Repository secrets, variables, environments, Pages settings, branch-protection details | API paths refused to this session | #549, #583, #134 |
| Security advisories and alert dispositions | not visible to this session | #127 |
| Provider terms pages | network-blocked; must be read by a person | #195, #786, #853 |
| Live billing and identity configuration | owner consoles | #543 |
| Any customer or participant evidence | no study has run; contact needs owner authorisation | #542, #801, #830, #873 |
| Real-device and assistive-technology results | not run | #833, #140 |

## 4. Epics and trackers: why each stays open

| Tracker | Unmet acceptance (abridged) |
|---|---|
| #105 roadmap | 136 unticked lines; 18 closed children are still unticked (packet 01 §1.2), the rest are open |
| #106 M0 integrity | All seven listed children closed, but the three acceptance lines (reproductions as tests, suites unchanged, every child closed or deferred) have no record, and #119 #124 #126 #127 name #106 as parent and are open |
| #107 release integrity | #548 (second publisher) and #549 (protection) open; #131–#134 open |
| #547 CI plan | 35 of 51 findings open, including P0 #548 #549 #550 #551 #552 #554 #584 #594 |
| #108–#118 | each has open children (packet 01 §1.2) |
| #546 addendum | 40 of 41 issues open |
| #712 pilot | C1–C12 open; fixture work in draft #884; no live qualification |
| #713 design R&D | static boards only; no task runs or test results |
| #715 delivery plan | depends on #712, #713, #743, #843 |
| #743 Pro reports | no end-to-end workflow |
| #843 portfolio intelligence | deterministic cores in draft #874 only |

Suggested tracker edits (owner or delegate; not done here): tick the closed children in packet 01 §1.2; add #119 #124 #126 #127 to #106's list; give #469 a parent (#107 or #547); refresh #547's status table.
