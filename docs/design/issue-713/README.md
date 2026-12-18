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

48 boards: the hub (`Main`) and, for each prompt, a phone screen at 390 plus one to three desktop
pages. Prompts 20 and 25 have a second phone board (`I20Settings`, `M25Review`, added 17 Dec 2026). Prompt 26 has a responsive methodology board (`T26Methods`, added 18 Dec 2026) that is a phone screen below 900 px and a list-and-detail page at 1440. Prompt 12 (`Q12*`) is the audit and engineering handoff: a pricing page at 320, the report
export at 390, an oracle failure at 430, a ranked defect list with before and after frames, and the
handoff (components, tokens, breakpoints, states, copy rules, report ↔ API ↔ MCP field mapping,
acceptance tests).

`Coverage3` maps all 203 checklist entries across the three canvases: 132 are designed on phone and
desktop, 36 on one of the two, 34 in part, and 1 is a gap (U068, template gallery). A link walk shows
every phone screen can be reached from its own pass's hub and back.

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
  checks. Designed in part: 34.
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

## Unresolved product decisions

| # | Decision | Where it shows | Issue |
|---|---|---|---|
| D1 | Should a client viewer see other books at all? `AdvisorDesk?role=viewer` lists Book Harbor C-021 and Book Ridge C-034 ("Consent expired"); #723 says denials reveal no other book metadata. | `pass2/AdvisorDesk` | #723 |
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
| D12 | The 9-of-10 priced book that #805 needs is not in the fixture. | fixture | #805, #716 |
| D13 | `/research/` stays behind the `research_entry` flag (off). | `pass1/More`, `R13*?scenario=flag` | #728 |
| D14 | #542: option A, B or C, segments, sessions per segment and who does outreach. Nothing in the protocol runs until this is recorded. | — | #542, #805 |

## Shared fixture

Book North, client C-017. P-01: collateral USD 12,500, debt 8,000, liquidation threshold 80%,
LTV 64%, health factor 1.25. Illustrative drops: −15% → 1.0625, −20% → 1.00, −25% → 0.9375.
P-02 has a missing oracle price; P-03 on Base is excluded. Evidence EX-104, block 24,000,000,
12:00:00 UTC, model hf-demo.1. Values the owner has to decide appear as placeholders such as
`[NOT SET]`, `[TEST PRICE]` and `[RETENTION RULE]`.
