# S15 programme evidence and owner review — 2026-12-21

Baseline: [main dc725729](https://github.com/DeFiScoring/website/commit/dc7257293ea9cd570835c2ac6ff70656f5da62e8). Issue states were read separately on 2026-12-21; concurrent changes may occur. This is a decision/reconciliation addendum, not a change to the roadmap, production, pricing, legal scope or any release flag. Preserve prior decisions and artifacts; owner authorization and independent human review remain distinct.

## Source and evidence hierarchy

Read #105, #546, #713, #715 and the 22 assigned issues/claims; checked open PRs and actual files on the pinned main. Repository root AGENTS.md, CLAUDE.md and CONTRIBUTING.md were not found at the inspected revision. README and existing test/build contracts apply. Product inputs reviewed: December 11 Platform Research, Institutional Technical Blueprint and UI/UX & Marketing Strategy; December 14 Product Evidence, Product Decisions, Buyer Validation, 24 Product Experiments, Research Programme Guide and R13–R24 extensions; December 15 Institutional Product Wedge. These are hypotheses, not market or legal proof. See prior [decision cards](../decisions/cards-2026-12-14.md), [owner pack](../handoffs/2026-12-15/owner-closeout/README.md), and [study protocol](../design/issue-713/moderated-test-protocol.md). No private participant data is reproduced here.

## Parent reconciliation

[Checklist snapshot](s15-parent-checklists.csv) has 299 direct checkbox entries (issue status, not release evidence). No parent checklist is edited to avoid racing other sessions and equating a closed issue with an accepted milestone.

| Parent | Direct entries | Closed | Open | Checkbox discrepancies | Result |
|---|---:|---:|---:|---:|---|
| #105 roadmap | 136 | 20 | 116 | 20 closed but unchecked | Keep open |
| #546 addendum | 41 | 3 | 38 | 3 closed but unchecked | Keep open |
| #713 design | 27 | 10 | 17 | 0 | Keep open |
| #715 delivery | 95 | 10 | 85 | 10 closed but unchecked | Keep open |

- M0 integrity is not a blanket pass. #246 release gates remain open; source/runtime evidence and actual deployment stamps must be reviewed separately.
- M1: #169, #183, #222 and #246 are open. No first-25 snapshot, signed-out reconstruction or full release qualification is established by this review. M2 100-assets and paid release therefore cannot be assumed. M3 node/governance work does not block M0–M2; preserve Cloudflare-only runtime.
- #713: the published design coverage is not a live or usability result. #833's generated [UI gate](../validation/ui-release-gate.json) currently reports 203 rows (199 design-complete, 0 implemented, 0 tested, 0 released), 33 route-without-owner findings, 203 unassigned capabilities, 22 unrun device cells, no supplementary entries. #741's separate [route registry](../validation/route-coverage/routes.json) has 68 built routes and ticket references; its [matrix](../validation/route-coverage/matrix.md) records 414 emulated loads before and after with 54/68 after having no probe fired. The different denominators are not contradictory. The generated U-ID register cannot be promoted from the route registry alone: connect U-ID, route, flag, role, plan, fixture, implementation PR, test, human reviewer and supplementary IDs per capability. The S38 sweep is historical, not rerun on this revision.
- #717 and #718: P01/P02 boards and [pass 5 spec](../design/issue-713/pass5/README.md) exist on main (#993). #833 U034/U035/U036/U040 have empty frame arrays despite designed status; map P01/P02 320/390/1440 named variants, do not mark implemented. User study and production landing/navigation remain open. #738 A23RoutePhone/Desk already exist (including unavailable); missing-scope with no evidence and return remains a specific design/implementation check. #736 B21Phone/Desk and #820 T26Status/Phone already exist; supplement behaviour rather than replace original boards. #741 methodology T26Methods exists on main.
- #742: S38 provides Chromium emulation only. Physical iOS/Android, real screen readers, zoom, reduced motion, width 360/375/430/768 and counterbalanced study remain unrun on actual routes. No claim of accessibility conformance.
- #541: trust page exists at /trust/ in source, `sitemap: false`, not linked in _data/footer.yml. Page runtime checks /health for site only; every feed/export component without evidence remains unknown. No actual dated incident or correction list on the built page; trust.js helpers alone do not demonstrate suppression across cards, charts, badges and embeds. Preserve S17's #1059 and security review; no competing implementation.
- #821: the canonical evidence register is scripts/validation/evidence-register.mjs and validation/evidence-register/. S18 documented failures E01/E04–E08; current main source has explicit measured-claim classification on measured statuses, normalized author comparisons, authors-required independent checks, and clears claims on reopening/supersession with no revival. These are code observations, not a fresh run or independent human acceptance. Confirm negative probes and human signoff before using results in copy.
- #834: [release matrix](../decisions/release-matrix.json) exists; five seeded capabilities (personal Pro report, advisor issue, institutional API, MCP, lending adapter), all untested. #873 [launch matrix](../decisions/launch-matrix.json) additionally exists on main and supersedes the historical missing-row observation in S18's draft; no row approved, paid-analysis gate disabled. Keep #834 cross-class qualification and #873 independent portfolio/product rights decisions separate, cross-reference personal Pro and MCP rather than interpreting one as approval of the other.

## Owner decision agenda (all pending)

Sequence: #545 score name/allowed uses → #539 positioning → #540 claims approval; #542 outreach/studies and #544 perimeter run as separate decisions; #543 verification/security review and each #834/#873 release sign-off are separate. Complete the existing original cards, not a parallel approval ledger. Recommendations below are not owner choices.

| Issue | Options in existing card | Updated evidence and next decision |
|---|---|---|
| #545 | 1 keep, 2 qualify, 3 rename | Recommend evaluating 2/3: wallet 300–850 is a separate rule-based index; protocol 0–100 safety and future asset severity higher=worse must not be equated. #524, #248, #249 open. No independently reviewed outcome validation or search/referral data established. Owner determines permitted uses and legal review; preserve legacy fields/scale and quantities (#174/#180). |
| #539 | A wallet lead, B risk-intelligence lead, C staged after #183 | The research supports *testing* a bounded exposure review job; no study validates buyer demand. Main title still wallets, pricing and footer lead with wallet scoring. Recommend considering C only as a research proposal, with trigger #183 approval and #169/#222/#246 evidence. Audience, product names, proof order and CTA responder need owner's recorded selection. |
| #542 | A defer, B interviews, C interviews + moderated tasks | Prepared guide/task/consent/summary files already on main. Recommend C once a participant build is usable; do not recruit until approved. Artifact-based interviews, compare existing alternatives, record failures and price/retention hypotheses without quoting unverified competitors. |
| #543 | a internal review, b scoped external after M1, c penetration test before paid institutional pilot | [Existing checklist](../decisions/live-config-verification.md) remains outcome-only. Re-run at milestones/after billing or identity changes. All current outcomes not checked by S15; no secrets, account IDs, hostname, vendor/spend or live setting change. Owner posts outcome/date and links differences to #126/#223/#255/#148; private security findings to #127. |
| #544 | A control facts only, B internal research, C review then published mapping | [Existing perimeter card](../decisions/regulatory-perimeter.md) lists candidate regimes only. Target segments/jurisdictions and legal review are unresolved in this review. No compliance determination, certification, credit authorization, screening product or regime mapping published; legal analysis privately commissioned by owner only. |
| #540 | Review/approve existing policy and remove or decide exceptions | Two existing policies/registers: source `docs/claims-policy.md` + `docs/claims-register.json` (78 entries: 50 descriptive, 20 pending decision, 8 reword proposed) and built-output `docs/claims/policy.md` + `docs/claims/register.json`. Their expiry/scope differ (e.g. 2027-01-31 vs 2027-03-31); maintain both enforced gates until owners reconcile, no extensions or weakened regex. |

Claim triage: CR-034 dashboard real-time and CR-001/038/052 speed copy require #254 measured latency or reword; CR-030/035 coverage claims need declared inventory/denominator; CR-033 AI quality needs deterministic vs generated disclosure (#181); CR-014–016 issuer terms remain #128 scope; CR-051 SLA waits #223. Credit-related exceptions include config, homepage/structured metadata, API/migration, dashboard score, onboarding and score-breakdown scripts, methodology, audits, pricing. The source register is not proof those phrases remain in deployed output. Follow-up under #108 after owner review: inventory rendered output with both linters; retain all negative fixtures and validate changed copy. Do not expand claims to lending, underwriting, default probability or an investment recommendation. No public figure without source, as-of, denominator and caveat.

### Candidate product availability — not public copy

| Line | Evidence | Candidate status |
|---|---|---|
| Legacy wallet index/alerts | Existing routes, method, scheduled evaluation code; live operation not independently verified here | Preview pending owner-verifiable availability; retain current contract |
| Signed-out evidence ratings | #169/#183/#222 open | Planned, demo fixtures only |
| Personal Pro reports | #743/#778/#871, fixture-based outputs | Preview design/fixture only, no new entitlement promise |
| Advisor/client issue and institutional API | #755/#834 and rights/tenancy gates | Planned |
| Paid analysis and connectors | #873 independent decisions; no configured approvals | Planned; disabled |
| Additional asset classes | #527 class review, #834 independent gates | Planned until qualified |

## Discovery and launch measurements (proposed, not results)

Use #542 option C materials and #805 paired protocol if authorized. Product experiments register (Dec 14) has 24 unstarted, no outcomes recorded; do not treat research reports as validation. Preserve proposed gates: recent artifact, repeated pain, decision owner and budget route in ≥4/6 organizations; 6/8 unaided correct complete review with zero observed critical errors; two of three teams review in three of four eligible weeks, one self-initiated; evidence of continuation, servicing cost and negative findings before expansion. Owner sets cohort, protocol and counts before recruitment; no real holdings or participant identifiers in repo.

Separate #873 tasks: 10/12 non-engineers find vulnerable loan ≤45s; 5/6 advisors export right book ≤3 min; 3/4 integrators reproduce authorized result; paired panel both ≥5 percentage points task improvement and ≥15% review-time reduction. All unrun. Do not combine denominators or count scripted clicks as participant success. Log each attempt, failure, interruption, wrong client/cutoff, misunderstanding, denied rights and support time; stop on cross-account collateral confusion, hidden cost, unauthorized disclosure or false assurance. No spending, contact, price change or activation.

## Launch checklist (each capability independently)

- [ ] Exact source/commit, scoped fixture, relevant implementation PR on main, integration result and approved deployment/rollback evidence.
- [ ] Claim register and model card; as-of/coverage/abstention; source permission per output and audience; class gate if rating.
- [ ] UI map and supplementary tickets with role/plan/flag, phone/desktop, working + denied paths, keyboard/reflow, real devices and AT, owner-approved exclusions.
- [ ] Capacity and measurable freshness; missing evidence is unknown; failure and correction exercises; off switch, rollback and measurement window.
- [ ] Independent reviewer and owner signoff by capability/cohort, permitted purpose/date, rejection/reopen evidence. A research result or design approval never authorizes release.
- [ ] Paid analysis additionally requires authoritative receipt, rights, verified journal recovery, authorized commercial settlement, explicit price acceptance, measured quality benefit; collection remains disabled until all verified.
- [ ] Live billing/identity/provider checks recorded as outcomes only; security review for #541; separately approved legal scope and external review where required.

Next owners: #541 S17 trust wording/attestation and footer; #741/#742 S38/S16 route/physical/AT gaps; #821 S18 independent verification (do not seize); #833 map reconciler for supplementary coverage; #717/#718 actual landing/navigation and human studies; #736/#738/#820 fixture supplement plus product integration; #834/#873 designated owner per release. No issues closed.

## Verification of this change

- Parent snapshot: 299 direct entries; every issue was read. This is not assertion of individual merged acceptance.
- #873 canonical launch matrix: extended 13 → 15 rows, with the five distinct news-use permissions from source (internal display, model ingestion, derived summary, quote, redistribution). All 15 retain pending owner, null approved purpose, false released; no paid gate changed. Seven focused Node assertions passed against copied pinned files, including actual USES, uniqueness, cited files, pending decisions, disabled paid gate and unrun studies. Existing suite updated with two assertions; Node syntax check passed. Full `node test/launch-matrix.mjs` attempted but blocked locally by absent @noble/hashes dependency (no repo checkout); CI must run on the PR. No test/runtime result is claimed for unrun suites.
