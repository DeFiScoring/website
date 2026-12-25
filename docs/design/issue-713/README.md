# Issue #713 · Claude Design prototype boards

Research prototype · simulated data. These are design sources, not product code. Nothing here is
wired to a backend or tested with people or devices. This folder is outside the site build (`docs`
is in the `_config.yml` exclude list); the prototype pages built from it are described below.

## Prototype pages on the site

`scripts/build-prototype-713.mjs` builds every board into a static page under
`prototype/713/` (start at `/prototype/713/screens.html`, which lists every screen). The pages run the
boards' own logic through a small runtime, `prototype/713/dc-lite.js`, so buttons, tabs, inputs and
scenario switches work; `?scenario=…` opens a phone screen in another declared state. They use the
simulated fixture only and never call the network. Every page is `noindex`, carries a
"Research prototype · simulated data" banner, is disallowed in `robots.txt`, and is not linked from
the site navigation. After editing a board, run `node scripts/build-prototype-713.mjs`;
`test/prototype-713.mjs` fails while the pages are stale.

Each `.dc.html` file is one artboard in the Design canvas format (`<x-dc>` markup plus a small
`DCLogic` class). It needs the canvas runtime (`support.js`) to render, so open the canvases below to
view and click through them. `canvas.json` is each canvas's layout index.

| Folder | Canvas | Prompts | Status |
|---|---|---|---|
| `pass1/` | [DeFi Scoring risk workflows prototype](https://claude.ai/artifact/51GYGgS6yphZkZp9eHcY5d) | 00–06, 08 (some in part) | Complete for this pass |
| `pass2/` | [Claude Design and UI · #713](https://claude.ai/artifact/Pf2TDCdGSNkda7Y4UmWFnP) | 07, 09, 10, 11, overview at 768 | Complete for this pass |
| `pass3/` | [DeFi Scoring prompts 12–26 · #713 pass 3](https://claude.ai/artifact/KjGZjDsSMXfovPv2PaD3bc) | 12–26, traceability | Complete for this pass |
| `pass5/` | [DeFi Scoring #713 pass 5 · DFS-20261218-S05](https://claude.ai/artifact/WwbTwofCwtJLwZpPW23py2) | Gap closure for #716–#722, #724, #725, #728 (see `pass5/README.md`; `pass4/` is session S06, PR #991) | Complete for this pass; untested with people |

## Pass 3 boards

61 boards (48, the seven K4 gap boards and the six K4 alternatives below): the hub (`Main`) and, for each prompt, a phone screen at 390 plus one to three desktop
pages. Prompts 20 and 25 have a second phone board (`I20Settings`, `M25Review`, added 17 Dec 2026). Prompt 26 has a responsive methodology board (`T26Methods`, added 18 Dec 2026) that is a phone screen below 900 px and a list-and-detail page at 1440. Prompt 12 (`Q12*`) is the audit and engineering handoff: a pricing page at 320, the report
export at 390, an oracle failure at 430, a ranked defect list with before and after frames, and the
handoff (components, tokens, breakpoints, states, copy rules, report ↔ API ↔ MCP field mapping,
acceptance tests).

`Coverage3` maps all 203 checklist entries across the canvases: 199 are designed on phone and
desktop, none on one viewport only, 4 in part, and none is a gap. The register counts 0 entries with
no phone frame and 0 entries with no desktop frame. The 4 in part cannot be
closed by a frame: U078
waits for owner decisions on plan entitlements, and U093, U094 and U095 need keyboard, device and
screen reader runs by people. A link walk shows every phone screen can be reached from its own pass's
hub and back. Frame cells marked `P4 · Board` and `P5 · Board` cite boards in `pass4/` and `pass5/`;
the register resolves them against those folders.

For each entry the register also holds the way back and the empty, failure and recovery states that
`Coverage3` records. Where the board records none, the field is `null` and the entry lists it under
`open`: 0 entries have no way back, 0 no empty state, 0 no failure state and 0 no recovery state.
The board has no column for the feature flag, so the register has none; `pass5/README.md` lists the
flags by path.

### Way back, empty, failure and recovery for prompts 01 to 11 (24 Dec 2026)

57 entries (prompts 01 to 11) had no recorded way back, empty, failure or recovery state. Each of the
228 cells was checked against the rendered boards: 176 were already drawn, 8 cannot occur (the cell
says why) and 44 were missing. The 44 are now drawn, and `Coverage3` records all 228. The new states
open from a board's own state control, from `?scenario=…` or by pressing the button named in
`test/fixtures/prototype-713-states.json`; `test/prototype-713-states.cjs` checks them in CI.
After an edit to `Coverage3`, also run `node scripts/validation/ui-release-gate.mjs --write`, which
builds the release gate map from it.
`pass4/A07` also stops showing Book North's report and figures under Book Ridge after a switch.

### Closing the remaining frames (19 Dec 2026)

An audit of the 57 open entries against every board on main found 48 already covered by `pass4/` or
`pass5/` boards (or by pass 3 boards the register did not cite), so the register now cites them
instead of redrawing them. The rest were drawn, each by a designer and an adversarial reviewer:

| Board | Size | Entries | What it adds |
| --- | --- | --- | --- |
| `A23RoutePhone` | 390 (reflows to 320) | U007, U008 | Landing on `/dashboard/risk-profiler/` and `/dashboard/risk-chatbot/`: moved banner, redirect with a no-script link, Retired panel for the email step, 5 to 7 questions and PDF report, assistant unavailable |
| `A23RouteDesk` | 1440 | U007, U008 | The same landing states at desktop width |
| `M25Phone` (edited) | 390 | U032 | Health tab with application checks, last check time, empty and stale states |
| `M25Admin` (edited) | 1440 | U032 | Health tab no longer shows source freshness, following the O24 rule |
| `I20Settings`, `I20Desk` (edited) | 390, 1440 | U022 | Plan status, renewal and the API key list inline, with empty and revoked states; masked key aligned to `dsk_sbx_••••3f2a` |
| `T26Phone` (edited) | 390 | U037 | Network support list: Ethereum / Aave V3 Core supported in research mode, 24 unsupported networks |

Open owner placeholders in these boards: `[RETIREMENT DATE]`, `[ASSISTANT ROUTE]`, `[OWNER DECISION: retention]`,
`[OWNER DECISION: redirect status]`, `[GRACE PERIOD]`. All boards are untested with people or devices.

### Gap boards in pass 3 (K4, 19 Dec 2026)

Seven boards close 13 entries that no board on main covered. They were checked entry by entry
against `pass3/`, `pass4/` and `pass5/` first, and six other boards from the same work were dropped
because `pass5/` (P03–P08) or `pass4/` already covers them. Each board went through a designer and an
adversarial reviewer. All are untested with people or devices.

| Board | Size | Entries | What it adds |
|---|---|---|---|
| `K4AStressDesk` | 1440 | U049 | Before and after columns side by side for P-01, with unavailable, invalid and stale states |
| `K4AWatchDesk` | 1440 | U052 | Delivery preferences editor: channel per severity, UTC quiet hours, urgent bypass, start = end error, save failure, Discard |
| `K4AWatchPhone` | 390 | U052 | The same editor on phone (`?scenario=Delivery`) |
| `K4CPlansDevPhone` | 390 | U023, U083, U168 | Plan change, read-only key scopes with a desktop hand-off, and the embed at 390 and 280 px |
| `K4CSetupDesk` | 1440 | U063, U088, U089 | Mandate editing (narrowing applies at once, widening waits for consent) and Claude / other MCP client setup |
| `K4DOpsPhone` | 390 | U177, U183 | Read-only source policy and recovery rehearsals for operators, with desktop hand-offs |
| `K4DResearchDesk` | 1440 | U012, U101, U126 | Saved comparisons with notes and sync, issuer review with two-person sign-off, and the RWA assistant with refusals |

`S805Study` (22 Dec 2026) is the paired-study flow for #805: matched Books A and B, from watchlist to a
read-only handoff, at 390, 320 and 1440. It serves no U-ID, so the coverage totals do not change. The
moderator script and answer key are in [`study-805-moderator.md`](study-805-moderator.md); keep them
away from participants.

The watch boards also draw watchlist and escalation states that `pass5/P03` and `P05` cover; treat
`pass5/` as the reference for those.

**Alternatives (K4, added 19 Dec 2026).** Six more boards from the same work are included for
comparison. Each one redraws screens that a board on main already covers, so none of them changes
the coverage counts, and `Coverage3` does not list them. The boards named in the right-hand column
remain the reference.

| Board | Size | Redraws | Reference board on main |
|---|---|---|---|
| `K4BReportPhone` | 390 | Report builder: template, sections, as-of, preview, export (U068, U070, U072, U075, U076) | `pass5/P08` |
| `K4BTemplates` | 1440 | Template gallery and privacy redaction (U068, U070, U075) | `pass5/P08`, `pass4/` |
| `K4BPrint` | 1440 | A4 and Letter print layout, failed render and retry (U072, U076) | `pass5/P08` |
| `K4CSettingsPhone` | 390 | Settings, wallets, team and consent receipts (U022, U025, U148, U149, U151–U153) | `pass3/I20Settings` |
| `K4CReviewPhone` | 390 | Review queue, assignment, export library, partner history (U065, U138–U141, U143, U162, U163, U166) | `pass4/V19Review`, `pass4/A07Phone`, `pass4/G22Life` |
| `K4DPortfolioPhone` | 390 | Portfolio import and limits on phone (U131–U133) | `pass4/F18Csv` |

The hub lists the four phone alternatives under "Alternatives (K4)"; the canvas has them on the
`q4b`–`q4d` pages, titled "Alternative". Main's hub (`Main`) links the three phone boards under "Gap
boards (K4)". Values the owner has not set stay placeholders (`[NOT SET]`, `[ESCALATION WINDOW]`,
`[RECOVERY TIME TARGET]`, `[CONSENT WINDOW]`).

Every board went through a designer and an adversarial reviewer, then a visual check in its
default state.

## Check-to-screen coverage (16 Dec 2026)

[`coverage-map.md`](coverage-map.md) maps each of the 203 checks to its role, its route (33 sit on a
page that exists today, U001–U033) or product area (170 have no route yet), and its phone and
desktop boards, and lists every board with the checks it serves and the states it can open in.

- **All 203 checks are untested.** No participant, physical device or assistive technology has
  been used.
- No screen at all: U068 template gallery.
- No phone frame: 21 checks (Coverage3 lists 22 blockers: these plus U068). No desktop frame: 32
  checks. Designed in part: 33.
- Screens with no check: `pass2/Tablet` (overview at 768 px). The other unlinked boards are hubs
  and coverage tables.

[`review-2026-12-16.md`](review-2026-12-16.md) traces the borrower, advisor, risk-team, developer
and assistant journeys and checks nine design properties (unknown vs zero, deep links, first-run
scope, acknowledgement and retraction, role permissions, exceptions-only reports, pricing,
network admission, public status claims). Each journey works inside one pass and breaks where it
crosses to another: only `Coverage3` links the passes.
[`moderated-test-protocol.md`](moderated-test-protocol.md) is the session plan (not run, needs
owner authorization), and [`evidence-required.md`](evidence-required.md) lists the participant,
accessibility and device evidence still owed.

Known limits:

- Every declared state was rendered and every button clicked in headless Chromium. That is a
  design review, not a test with people or devices.
- Boards are drawn at a fixed width. At 320 px the 390-wide phone boards overflow by 70 px, so
  320 px reflow cannot be judged from them; only `Home320` and `Q12Pricing320` are drawn at 320.
- Device, screen-reader, zoom and connectivity tests were not run. The prompt 12 boards mark them
  as untested, and the audit is a static review of the source.
- Some phone body text is 15 px where the rule is 16 px.

Review of the prompt 12 to 26 boards, 24 Dec 2026 (prompt 15 was reviewed earlier): 79 distinct
problems, 21 high, 55 medium and 3 low. The high and medium ones are fixed and have cases in
`test/prototype-713-states.cjs` or `test/prototype-713-focus.cjs`. The 3 low ones are open.

- Decided by the owner, 24 Dec 2026: Member 3 does not see reserve and custody figures. Document IDs
  and dates stay listed (`K4DResearchDesk`, `S17Dossier`, `S17Phone`).
- Decided by the owner, 24 Dec 2026: P-01 reads as live at block 24,000,012 although the price of its debt asset,
  sUSD-B, is still dated 12:00:00 UTC. Every board that shows it live states that date (`C16Depeg`, `C16Desk`,
  `C16Phone`, `W14Desk`, `W14Phone`).

Choices made while fixing the medium findings, not yet confirmed by the owner:

- W-1's score counts only what W-1 holds: USD 14,200, of which 88.0% is P-01. The scoring rule takes 50 points off
  above 80% in one position, so the score is 565, 551 or 562 (Poor) instead of 629, 615 or 626 (Fair).
- A model release or rollback can be approved on the phone (`M25Review`) by a second, permitted publisher.
- hf-demo.1 has been active since 14 Nov 2026 and hf-demo.0 is retired. hf-demo.2 changes the freshness limit only.
- EX-103 was retracted at 12:00:40 UTC. EX-104 is observed and provisional. Some pass 4 boards (`A07*`, `D10Phone`,
  `G22Life`, `V19Review`) still label it finalized.
- Rules nobody has decided stay as placeholders, such as viewer seat use, `[REPORT ACCESS TERM]`,
  `[PERSONAL REPORT TERM]` and `[CONSENT TERM]`.

## Unresolved product decisions

Options and recommendations for the open items: [owner decisions, 22 Dec 2026](../../decisions/design-owner-decisions-2026-12-22.md).

| # | Decision | Where it shows | Issue |
|---|---|---|---|
| D1 | Resolved 18 Dec 2026: a client viewer sees only the book they were granted. Other books are not listed, named or counted. `pass2/AdvisorDesk?role=viewer` now matches `pass4/A07*`. | `pass2/AdvisorDesk`, `pass4/A07*` | #723 |
| D2 | Which exports each plan includes. The boards say CSV, JSON and print exports stay on every plan; live `/pricing/` lists PDF report export for Plus and Enterprise only. | `pass2/PlansDesk`, `Q12Pricing320` | #725, #223 |
| D3 | Advisor plan price `[TEST PRICE]`, Enterprise `[NOT SET]`, and whether the Advisor plan exists at all ("proposal under test, not approved"). | `pass2/PlansDesk`, `B21Desk`, `Q12Pricing320` | #725, #736, #542 |
| D4 | Availability targets `[SLA HOURS]`, retention `[RETENTION RULE]`, and the other placeholders (`[TERM]`, `[RESET DATE]`), plus many `[NOT SET]` values across pass 3. | `T26*`, `B21*`, `A23*`, `V19*`, `O24Desk`, `pass2/PlansDesk` | #741, #735, #736 |
| D5 | Should first-run recovery keep the chosen book and scope? No board shows it; the "Start with" sheet carries no scope. | `pass1/More` | #718 |
| D6 | Deep links to a detail: opening a record does not change the URL, and focus and filters are not restored after "Back to index". | `R13*` | #718, #728 |
| D7 | Add a reassign action to alerts, or drop it from #721. | `pass1/Alerts`, `O24*` | #721 |
| D8 | Resolved 18 Dec 2026: network admission lists two test modes (Sepolia and fixture mode) apart from the 25 mainnet decisions, never published and with no live switch. Blocked rows say "Not admitted · bridge records only", so they don't read as coverage. | `O24Desk`, `O24Phone` | #739 |
| D9 | Link the passes so journeys can be run without a facilitator, or accept facilitator navigation in the study. | all hubs | #713, #741 |
| D10 | Template gallery (U068): design it or remove the check. | — | #724 |
| D11 | Overview at 768 px (`pass2/Tablet`): add a check for it or fold it into U042–U047. It says "Data gap" with no sentence saying it is not zero. | `pass2/Tablet` | #719 |
| D12 | Resolved 22 Dec 2026: matched study Books A and B each have 9 of 10 positions priced and unknown monetary coverage. The study itself has not been run. | `S805Study` | #805, #716 |
| D13 | `/research/` stays behind the `research_entry` flag (off). | `pass1/More`, `R13*?scenario=flag` | #728 |
| D14 | #542: option A, B or C, segments, sessions per segment and who does outreach. Nothing in the protocol runs until this is recorded. | — | #542, #805 |

## Shared fixture

Book North, client C-017. P-01: collateral USD 12,500, debt 8,000, liquidation threshold 80%,
LTV 64%, health factor 1.25. The collateral is 10.3713 sSTK-A (rounded) at USD 1,205.25 from
reference feed RF-1; LS-1 issues it and each redeems for 1.0042 STK-1. Illustrative drops: −15% → 1.0625, −20% → 1.00, −25% → 0.9375.
P-02 holds 0.8500 sSTK-A (USD 1,024.46) and owes 600 sUSD-E. Feed OF-1 has given no sUSD-E price since
11:58:00 UTC, so P-02 has no health factor; its collateral still counts in gross exposure. P-03 on Base is excluded. The coin that
loses its peg on the prompt 16 boards is sUSD-G; sUSD-A holds its peg (USD 1.0002). Evidence EX-104, block 24,000,000,
12:00:00 UTC, model hf-demo.1. Values the owner has to decide appear as placeholders such as
`[NOT SET]`, `[TEST PRICE]` and `[RETENTION RULE]`.
