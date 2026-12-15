# Sprint 10, S10 handoff: risk-management workflows, product governance and acceptance (2026-12-15)

**Lane:** portfolio, stress, dependency, watchlist, alert, reviewer, reporting and product-acceptance backlog.
**Issues:** #105 #116 #222 #223 #224 #225 #226 #227 #228 #230 #231 #232 #233 #234 #235 #246 #515 #518–#522 #539–#546.
**Repository:** https://github.com/DeFiScoring/website only.
**Branches:** `claude/wizardly-albattani-44tkze-s10-*`.
**Base for every PR below:** main `4f50091a`.

The same session also closed out S09 that day (#695, #701, #702). Those PRs are listed in `docs/handoffs/2026-12-14/S09.md`.

**Evidence words:**
- **fixture-only:** proven by a test on synthetic data, with no route or table.
- **on main:** merged code with a passing suite on `4f50091a`.
- **open PR:** proven at the PR head; not merged.
- **owner:** needs an owner decision, a person, legal review or a live console.
- **blocked:** waits on another session or on S03's shared files (`worker/index.js`, `test/run.mjs`, migrations, `wrangler.jsonc`, nav).

**Boundaries kept:**
- No alert was sent: every sender is a test fake, and `alert-pipeline` and `alert-delivery` are imported by no Worker code.
- No transaction was processed and no billing was changed.
- No customer evidence was invented.
- Nothing was merged or deployed.

## PRs opened by S10

| PR | Head | Issues | Tests at head |
|---|---|---|---|
| https://github.com/DeFiScoring/website/pull/703 | bb504856 | Refs #539 #542 #543 #544 #545 | docs only; claims 141/141 |
| https://github.com/DeFiScoring/website/pull/706 | 75d47ba9 | Refs #228 | alert-store-d1 40/40: the 10 new checks cover a 150-row batch, and 8 of them fail on the old adapter. alert-pipeline 66/66, alert-delivery 44/44, alerts 73/73. `npm test` 246/246. |
| https://github.com/DeFiScoring/website/pull/708 | 2095e878 | Refs #222 #119 #554 | research-export 23/23 (2 of the new checks fail without the fix); release-candidates 92/92; research-export-a11y 45/45 (Chromium); `npm test` 246/246 |
| https://github.com/DeFiScoring/website/pull/709 | 3b1a4213 | Refs #227 #293 | alerts 75/75; claims 141/141; facts 95/95; `npm test` 246/246 |
| https://github.com/DeFiScoring/website/pull/710 | dcad0ca2 | Refs #522 | portfolio-measures 20/20 (new suite; SUITES line requested) |
| https://github.com/DeFiScoring/website/pull/835 | 3c1f68a5 | Refs #515 #231 #189 | reserve-ladder 33/33 (new suite; SUITES line requested); scenarios 73, class-gate 43, class-acceptance 79, class-stablecoin 89, claims 141 |
| https://github.com/DeFiScoring/website/pull/836 | 080159da | Refs #232 #235 #116 | reviewer-api 103/103 (was 55; the race checks fail without the store's duplicate-cause guard); `npm test` 246/246 |
| https://github.com/DeFiScoring/website/pull/837 | f5693401 | Refs #234 #116 | report-history 34/34 (new suite; SUITES line requested); reviewer-api 55, reviewer-incident 30; `npm test` 246/246. Merges cleanly with #836 (reviewer-api 105/105 on the merge). |
| https://github.com/DeFiScoring/website/pull/842 | 7b00fee3 | Refs #540 #545 #539 #128 #181 #543 #223 | claims-register 40/40 (new suite; SUITES line deliberately **not** requested until the owner approves the policy); `npm test` 246/246 |
| https://github.com/DeFiScoring/website/pull/838 | 2d186f6b | Refs #541 | facts 98/98 (all 3 new checks fail on main's footer); claims 141/141; `npm test` 246/246 |

Requests and comments:
- **#200:** SUITES lines requested:
  - `portfolio-measures`: https://github.com/DeFiScoring/website/issues/200#issuecomment-7741717248
  - `reserve-ladder`: https://github.com/DeFiScoring/website/issues/200#issuecomment-7747783920
  - `report-history`: https://github.com/DeFiScoring/website/issues/200#issuecomment-7748251264

## Suites run on main `4f50091a` (lane audit, all passing)
- **Portfolio and stress:** lookthrough 41, scenarios 73, portfolio-adapter 60, portfolio-analysis 58, portfolio-import 23, portfolio-sources 35 (not in SUITES), portfolio-store-d1 40, portfolio-rwa-exposure 29, cap-scenarios 65, dependency-graph 53 (not in SUITES).
- **Alerts and watchlists:** alert-store-d1 30, alert-pipeline 66, alert-delivery 44, alert-state 48, alerts 73, alert-missing-data 15, asset-watchlist 26, threshold-rule 25, watchlist 19.
- **Reviewer and reports:** incidents 37, review-queue 29, report-record 33, reviewer-api 53, reviewer-incident 30, reviewer-report 29, view-state 22.
- **Exports, access and gates:** research-export 19, access-classes 39, quota-state 23, quota-api 26, access-refusals-worker 46 (not in SUITES), release-contract 86, release-candidates 96, release-evidence 425, claims 141.

## The 20 tasks

| # | Task | Status | Evidence | What remains (and who) |
|---|---|---|---|---|
| 1 | #224 #230 #522: portfolio import, look-through, conservation, issuer and bridge concentration, journey | **#230: met on main, fixture-only. #522: research slice in #710. #224: partial.** | lookthrough 41/41 covers wrapper once, exact conservation, shared issuer, bridged under both, cycles and depth, and the denominator. #710 adds exact scenario contributions, non-additive marginal HHI and exit capacity. | Look-through tables and routes (S03). `metric_id` on concentration rows for #227. Gross/net is a look-through contract change. The #224 journey doc and five-person walkthrough are owner work. |
| 2 | #231 #515: stress scenarios | **#231: engine on main** (three templates with horizon, assumptions, ranges and `not_modelled`; identical reruns). **#515: pure core in #835.** | scenarios 73/73; #835 reserve-ladder 33/33 (ladder states assessed, partial, stale, insufficient, conflicting and withheld; per-period redemption run with sourced haircuts; no market discount inferred) | Stress-lab page, handler and quota (S03 routes). Caption or remove the curated "95% VaR" figures in `assets/js/yield-risk-adjusted.js` and add a claims check (#540). #515: haircut defaults stay `template:provisional` until a reviewer signs them off. There is no issuer ladder data; real disclosures are owner and S07 work. |
| 3 | #518: dependency view | **S13's open PR #700** (fixture-only; dependency-view 72/72 per S13) | dependency-graph 53/53 on main | Nothing left for a non-owner. Routes, migration and CI lines are S03's; the read-api entry is S07's. |
| 4 | #519 #520 #521: composite stress, propagation, oracle and bridge profiles | **Not started** (S13 handoff tasks 16, 17, 19) | — | Unblocked pure work: four templates, a composite with shared legs counted once, breach search, a propagation spec and prototype, bridge and oracle cards with reference functions. Replay is blocked on #507 and #245. Coordinate with S13 before starting. |
| 5 | #226: asset watchlists | **Client on main; server not built** | asset-watchlist 26/26 and its a11y suite | Handler, tables, the `asset_watchlist.size` quota key and legacy retirement (`index.js:3044`): S03 and the owner. A pure store contract is unblocked. |
| 6 | #227: threshold rules | **Engine and client on main. #709 removes an option that could never fire.** | alert-state 48, alert-missing-data 15, threshold-rule 25; #709 alerts 75/75 | Server metric catalogue, `/api/v1` rules and dry run, and the `alert_rules` rebuild (S03). `protocol_event` returns when the S07 scan loop feeds it (#293). |
| 7 | #228: alert-store D1 compatibility | **Fixed in #706** | The 100-parameter limit is gone: one JSON parameter through `json_each`, and claim and finish stay atomic | Not wired (S07 #293). A workerd-runtime case for `json_each` is not added. |
| 8 | #228: dedupe, quiet hours, DST, grouping, retries, digest, replay | **Met in the library, fixture-only** | alert-delivery 44/44 covers New York spring and fall, UTC fallback, days, per-channel override, five-item grouping and replay; alert-pipeline 66/66 | More DST edges (quiet start in the skipped hour, end in the repeated hour, Europe/London) and an optional digest size cap. `alert_preferences` table and routes (S03). The user status view in `dashboard-alerts.js`. |
| 9 | #225 #232: reviewer journey | **Library and pages on main** | incidents 37 (attribution sums, "cannot attribute", append-only history, sessions denied); reviewer-api 53; reviewer-incident 30; reviewer-report 29 | **#836:** queue list with the #232 filters, keyset cursor and bulk acknowledge (per target, `207` when some are refused). Still not met: who assigns (#232 has an `assignee` filter but no assign action; decision for #232/#225), and attaching a report to an incident. Owner: the disposition vocabulary, the three-reviewer walkthrough and sign-off. Durable store (S03 migration). |
| 10 | #235: research-review queue | **Mostly met in the library** | review-queue 29/29: one contract, due and expiry producers, compare-and-set claim, resolve with link, dismiss with reason, metrics | **#836:** list with filter, sort by age or due date, and cursor. Non-actionable items are shown with the reason. A single `submitItem` producer path, safe against duplicate causes and insert races. Remaining: the `correction_request` producer itself (#158), queue pages, and the cron wiring (S03). Assignment is out of scope per #235. |
| 11 | #233: saved views | **index and compare on main** | view-state 22/22; saved-views-a11y | Schemas for watchlist, portfolio, incident queue and review queue. What "pinned" means for portfolio. Persistence (S03 migration; #686 for account export). |
| 12 | #234: export history | **Record, hash and regeneration on main** | report-record 33/33 | **#837:** owner list with status banners and cursor, and deletion that leaves a content-free tombstone (read returns 410 to the owner, regeneration and public verification stop). Remaining: cross-format renderers, the `/dashboard/exports/` page, persistence (S03). **Owner/#114:** retention period, whether a deleted hash stays verifiable, and deletion of incident-attached reports. |
| 13 | #222: signed-out evidence export | **Fixture export on main. #708 fixes rule 2 and clears 2 dated exceptions.** | research-export 23/23 in #708 | **Five dated exceptions expire 2027-01-12** (rule 3, `rating.status`): the owner must decide the mapping. Evidence route (S07 v1 dispatcher and S03). Cohort export not started. |
| 14 | #223: access classes and quotas | **Proposed, not approved** | access-classes 39, quota-state 23, quota-api 26 | Owner approval of the map. Quota values (none approved; all proposed). Four pricing discrepancies. `billing_unavailable` fail-closed in `tiers.js` (worker owner). |
| 15 | #246: release gates | **Six gates evaluated, fixture-proven** | release-contract 86, release-candidates 96, release-evidence 425 | Cost per gate (measured CI duration) and a calibration record for gates 5 and 6 are not recorded. CI and deploy wiring and the release-candidate report (S03, #107, #84). The M1 exit cannot pass while the features are unshipped. |
| 16 | #539 #545: positioning and naming | **Decision cards in #703** | The #545 card records a repository search: 46 lines in 11 files | **Owner** decision. Legal review is not obtained; if none is obtained, the owner must record the risk as accepted. |
| 17 | #540 #541: claims register, lint, trust page | **#540 proposal in #842 (owner approval needed). #541 footer fixed in #838; the trust page not started** | Audit counts in source: real-time 10, probability 3, credit/FICO 43, AI 91, compliance 105, coverage 10 | **#842:** the policy, a register of all 96 matches in 209 published files (23 descriptive, 20 pending a named decision, 9 reword proposals with replacement text), and a derived-file lint (new suite; `test/claims.mjs` unchanged because #682 edits it). **Owner:** approve the policy and the rewordings. Then request the SUITES line. #541: #838 removes "System Status *soon*" and adds three checks that keep the footer and `api.md` in agreement. The trust page needs owner attestations and a vulnerability contact. |
| 18 | #542: customer discovery | **Materials in #703** | Guide, task list (#253 task-time protocol), consent note, summary template with invented, labelled participants | **Owner:** option, segments, sessions and outreach. **No interview has been run.** |
| 19 | #543 #544: owner decision cards | **In #703** | Outcomes-only live-config checklist; external-review options; regulatory options with regimes listed only as candidates | **Owner:** run the checklist in the live consoles (this session has no access and needs none); review decision; jurisdictions; legal review. |
| 20 | #105 #116 #546: closeout ledger | **Register below** | — | Issues close only when their acceptance is met on main. None of the addendum issues is closeable today, except #517, which is already closed. |

## Browser handoffs prepared (for the owner; nothing was done in a browser)
1. **#543 checklist.** Open the billing, identity-provider and data-provider consoles. Fill in the outcome column of `docs/decisions/live-config-verification.md` with matches, differs, not configured or not checked, and the date. Never record values. Post the table on #543.
2. **#222 rule 3.** Decide whether `rating.status` carries the #119 `data_status` word beside the lifecycle word, before 2027-01-12.
3. **#545 and #539.** Choose an option in each card and fill in its outcome table.

## Unresolved blockers
- **S03 (#200):** routes for portfolios, scenarios, alerts v1, watchlists, saved views, reports and the review queue; migrations for look-through runs, `alert_preferences`, saved views, reports and the review queue; SUITES lines for `portfolio-measures`, `portfolio-sources`, `dependency-graph` and `access-refusals-worker`; release-gate CI wiring.
- **S07:** the cron scan loop (#293) for the alert pipeline and protocol events; the v1 evidence route.
- **S13:** #518 (#700), and the #519, #520 and #521 tasks.
- **Owner:** the decisions on #223, #539, #542, #543, #544 and #545, and the #222 rule-3 mapping. Every walkthrough and sign-off.

## Closeout register: roadmap addendum #546 (41 new issues)
States were checked 2026-12-15. "Open PRs" means PR bodies that reference the issue.

| Issue | State | Title | Open PRs referencing it | Closeout position |
| :--- | :--- | :--- | :--- | :--- |
| #505 | open | Protocols as rated subjects: gated protocol-risk track with a lending  | #670 | S08 draft #670 |
| #506 | open | Data contract: deployment-level control and audit evidence for protoco | #670 | S08 draft #670 |
| #507 | open | Data contract: external loss-event record and versioned exploit taxono | #670 | S08 draft #670 |
| #508 | open | Protocol control-event collector: upgrade, role-change, pause and orac | #693 | #693 |
| #509 | open | Research: lending liquidation and bad-debt simulation with DEX depth a | #704 | #704 |
| #510 | open | Decision (owner action): whether deployment-level code analysis (stati | #704 | #704 (decision) |
| #511 | open | Research: market tail-risk measures — conditional volatility candidate | #704 #710 | Spec and reference cases merged (#658); comparison on recorded data blocked (#245/#248/#249) |
| #512 | open | Data contract: quality flags for price and volume observations and a r | — | No PR; S06/S08 lane |
| #513 | open | Data contract: operator and entity attribution with method, confidence | #695 #704 | #704; attribution needed by #514 producer concentration |
| #514 | open | Research: network risk profile — network as a subject, one reporting f | #695 #702 #704 | #695 (S09) open; subject type proposed on #156 |
| #515 | open | Stablecoin redemption-run scenario: reserve liquidity ladder as eviden | — | Not started; redemption-ladder pure core unblocked (see S10 task 2) |
| #516 | open | Research: entry preconditions for regime, tail-dependence, survival, t | #704 | Entry-gate table merged (#653); no gate met |
| #517 | closed | Data contract: typed dependency edges (priced by, collateralised by, g | #700 | Closed |
| #518 | open | Dependency view for any subject: direct and indirect dependencies, dep | #700 | S13 #700 open (fixture-only); routes/migration S03 |
| #519 | open | Stress lab: dependency-failure and price-shock templates (bridge failu | — | Not started; pure templates unblocked (S10 task 4) |
| #520 | open | Research: rule-based stress propagation across dependency edges with a | — | Not started; spec + prototype unblocked, replay blocked on #507/#245 |
| #521 | open | Research: oracle and bridge dependency profiles (dated facts, aggregat | — | Not started; cards + reference functions unblocked |
| #522 | open | Research: portfolio measures beyond concentration (exit capacity and t | #710 | Research slice #710 (S10) open |
| #523 | open | Browser-side RWA and dashboard scorers emit grades outside the quantit | #689 | #689 open |
| #524 | open | Model cards and a plain validation-status statement for the live legac | — | No PR |
| #525 | open | Critical conditions are never averaged away: typed condition codes on  | #670 | S08 draft #670 |
| #526 | open | Model materiality tier, review-by date, retirement conditions and post | #670 | S08 draft #670 |
| #527 | open | Decision (owner action): who validates a model independently, per tier | #704 | #704 (decision) |
| #528 | open | Decision (owner action): compute and analytical storage outside Cloudf | #704 | #704 (decision) |
| #529 | open | Data contract: offline computation run manifest and result envelope, w | — | Manifest/envelope merged (#663); D1 store needs #200 migration slot |
| #530 | open | Decision: toolchain for offline model research (in-repository JavaScri | — | Decision record merged (#664), status proposed: owner decision |
| #531 | open | Recovery objectives by data class and a rehearsed restore of operation | — | No PR |
| #532 | open | Extract the remaining domain logic from worker/index.js into handler a | #687 | #687 open |
| #533 | open | Design tokens: one source for colour and type, separate palettes for r | — | No PR (S11 lane) |
| #534 | open | Chart standards: chart-to-question catalogue, required labels, restric | — | No PR (S11 lane) |
| #535 | open | Shared data table module for research and workflow screens: one format | #678 | #678 open (S11) |
| #536 | open | Design: one application navigation map and drill-down contract across  | — | No PR |
| #537 | open | Browser performance baseline: lab Core Web Vitals, page weight and int | #678 #694 | #678/#694 open |
| #538 | open | One browser API client: shared status mapping, accessors checked again | — | Client merged earlier (S11 api-client); no open PR |
| #539 | open | Decision (owner action): public positioning and product-line naming —  | #703 | Decision card #703 (S10); owner decision |
| #540 | open | Marketing claims policy and site-wide claims lint: no real-time, proba | — | No PR; policy+register+lint unblocked as proposal (owner approval) |
| #541 | open | Security and trust page stating only verified practices (data flow, re | — | No PR; footer "System Status soon" still on main |
| #542 | open | Decision (owner action): customer discovery, moderated task testing an | #703 | Decision card + discovery materials #703; no evidence |
| #543 | open | Decision (owner action): verify live billing, identity-provider and da | #703 | Decision card #703; owner checklist not run |
| #544 | open | Decision (owner action): regulatory perimeter — target jurisdictions a | #703 | Decision card #703; legal review not commissioned |
| #545 | open | Decision (owner action): keep, qualify or rename the wallet 'on-chain  | #703 | Decision card #703 with surface inventory; owner decision |
| #546 | open | Roadmap addendum: research synthesis (December 2026) — outcome, path f | — | This register |

## Closeout register: #116 epic and #105 roadmap
- **#116 (risk-management workflows):** none of its child issues meets full acceptance on main. Pure libraries are on main for #224, #225, #226, #227, #228, #230, #231, #232, #233, #234 and #235. What is missing is mostly S03 wiring (routes, tables, cron) and owner walkthroughs. **Keep #116 open.** It can close when the M1 workflow gates of #246 pass on a served build.
- **#105 (roadmap):** this file, the S09 handoff (`docs/handoffs/2026-12-14/S09.md`, updated in #702) and the 2026-12-14 handoffs of S02, S03, S04, S05, S07, S10 (previous lane), S11, S12 and S13 are the current evidence set. There is no handoff file for S01, S06, S08 or S14 under `docs/handoffs/`.
- **Rule for closing an issue:** its acceptance is met on main, with a passing suite named in `test/run.mjs`. "Fixture-only" or "open PR" never closes an issue.

## Exact resume action
1. Check the ten S10 PRs:

   ```bash
   for n in 703 706 708 709 710 835 836 837 838 842; do gh api repos/DeFiScoring/website/pulls/$n --jq '"\(.number) \(.state) merged=\(.merged) \(.head.sha[0:8])"'; done
   ```

   #836 and #837 edit the same three reviewer files and merge cleanly together. Whichever lands second should change "runs 9 checks" in `docs/data-contracts/reviewer-api.md` to 11.
2. Next unblocked work, in order:
   - after the owner approves #842: apply the nine rewordings (#128 ones with the RWA owner) and request the `claims-register` SUITES line. Any copy PR merged before then can change the pinned counts; re-run `node test/claims-register.mjs` on #842 before it merges;
   - #233 schemas for the other screens;
   - #226 pure watchlist store contract.
3. Coordinate with S13 before #519, #520 and #521.
