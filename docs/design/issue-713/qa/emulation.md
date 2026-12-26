# #713 prototype · emulated browser audit

Written by `node test/prototype-713-a11y.cjs --write` (Chromium through Playwright 1.66.0). Raw results: [`emulation.json`](emulation.json).

**This is emulation.** It is evidence about the prototype pages in one desktop engine at emulated sizes. It is not a
physical iOS Safari or Android Chrome run, not a VoiceOver or TalkBack pass, and not a test with people. Every
coverage entry stays "Untested" in [`coverage.json`](../coverage.json) until the owner records those (#742, U093–U095).

## What ran

- Every page at 320, 360, 390, 430, 768, 1440, 1440 at 200%: no sideways document scroll, no script error, banner shown,
  every control named.
- At 390 and 1440: a Tab walk (order recorded per page), each stop visible with an indicator and not under the banner;
  every declared scenario state (`?scenario=…`) loads without an error or sideways scroll.
- At 390 with `prefers-reduced-motion: reduce`: no animation runs.
- Report only: controls under 44×44 CSS px (counted at 390) and text nodes under 16px on phone frames (frames 430 px
  wide or less), counted at 390. The prompt asks for 16px body and input text; captions and labels may be smaller, so
  these counts are leads for the designer, not failures.

Result: **4804 of 4804 checks pass.**

## Per design issue

Boards come from each issue's coverage entries. "Scenario states" counts the extra states opened (each at 390 and 1440).
"No phone / no desktop" and "tested" come from the designers' Coverage3 table.

| Issue | Prompt | Boards | Emulated checks | Scenario states | Targets < 44 px (390) | Phone text < 16 px | No phone frame | No desktop frame | Tested with people or devices |
|---|---|---|---|---|---|---|---|---|---|
| #716 | P00 | `pass1/Coverage`, `pass1/DeskOverview`, `pass1/Evidence`, `pass1/Overview`, `pass1/System` | all pass | 0 | 11 | 70 | 0 | 0 | 0 of 0 |
| #717 | P01 | `pass1/DeskOverview`, `pass1/Home320`, `pass1/HomeB`, `pass1/Main`, `pass3/T26Phone`, `pass3/T26Status`, `pass5/P01`, `pass5/P01_1440`, `pass5/P01_320` | all pass | 15 | 13 | 74 | 0 | 0 | 0 of 4 |
| #718 | P02 | `pass1/DeskOverview`, `pass1/More`, `pass1/PhoneNav`, `pass3/I20Desk`, `pass3/I20Phone`, `pass3/K4AWatchDesk`, `pass3/K4AWatchPhone`, `pass3/W14Desk`, `pass3/W14Phone`, `pass5/P02`, `pass5/P02_1440`, `pass5/P02_320` | all pass | 25 | 16 | 312 | 0 | 0 | 0 of 4 |
| #719 | P03 | `pass1/DeskOverview`, `pass1/Evidence`, `pass1/Main`, `pass1/Overview`, `pass3/K4AWatchDesk`, `pass3/K4AWatchPhone`, `pass5/P02`, `pass5/P02_1440`, `pass5/P03`, `pass5/P03_1440`, `pass5/P03_320` | all pass | 24 | 16 | 261 | 0 | 0 | 0 of 6 |
| #720 | P04 | `pass1/DeskOverview`, `pass1/Stress`, `pass3/F18Desk`, `pass3/F18Phone`, `pass3/K4AStressDesk`, `pass5/P04`, `pass5/P04_1440`, `pass5/P04_320` | all pass | 17 | 14 | 154 | 0 | 0 | 0 of 5 |
| #721 | P05 | `pass1/Alerts`, `pass1/Evidence`, `pass3/K4AWatchDesk`, `pass3/K4AWatchPhone`, `pass5/P05`, `pass5/P05_1440`, `pass5/P06_1440` | all pass | 11 | 4 | 108 | 0 | 0 | 0 of 7 |
| #722 | P06 | `pass1/DeskOverview`, `pass1/Evidence`, `pass1/System`, `pass3/K4AStressDesk`, `pass3/K4AWatchDesk`, `pass3/K4AWatchPhone`, `pass3/T26Methods`, `pass3/T26Status`, `pass5/P06`, `pass5/P06_1440` | all pass | 6 | 18 | 119 | 0 | 0 | 0 of 5 |
| #723 | P07 | `pass2/AdvisorDesk`, `pass2/Main`, `pass3/K4CReviewPhone`, `pass3/K4CSetupDesk`, `pass4/A07Desk`, `pass4/A07Phone` | all pass | 8 | 6 | 56 | 0 | 0 | 0 of 6 |
| #724 | P08 | `pass1/Report`, `pass3/K4BPrint`, `pass3/K4BReportPhone`, `pass3/K4BTemplates`, `pass3/Q12Report390`, `pass3/S17Dossier`, `pass3/S17Phone`, `pass5/P08`, `pass5/P08_1440`, `pass5/P08_320` | all pass | 45 | 1 | 253 | 0 | 0 | 0 of 10 |
| #725 | P09 | `pass2/PlansDesk`, `pass2/PlansPhone`, `pass3/K4CPlansDevPhone`, `pass5/P09`, `pass5/P09_1440` | all pass | 8 | 0 | 89 | 0 | 0 | 0 of 5 |
| #726 | P10 | `pass2/DevDesk`, `pass2/Embed`, `pass3/G22Embed`, `pass3/G22Phone`, `pass3/K4CPlansDevPhone`, `pass4/D10Phone` | all pass | 6 | 15 | 33 | 0 | 0 | 0 of 6 |
| #727 | P11 | `pass2/Connections`, `pass2/ConnectionsChat`, `pass3/K4CSetupDesk`, `pass4/M11Desk`, `pass4/M11Phone` | all pass | 16 | 1 | 58 | 0 | 0 | 0 of 6 |
| #728 | P13 | `pass3/K4DResearchDesk`, `pass3/R13Desk`, `pass3/R13Phone` | all pass | 5 | 5 | 170 | 0 | 0 | 0 of 7 |
| #729 | P14 | `pass3/W14Desk`, `pass3/W14Phone` | all pass | 16 | 1 | 60 | 0 | 0 | 0 of 9 |
| #730 | P15 | `pass3/P15Contract`, `pass3/P15Desk`, `pass3/P15Phone` | all pass | 0 | 1 | 50 | 0 | 0 | 0 of 9 |
| #731 | P16 | `pass3/C16Depeg`, `pass3/C16Desk`, `pass3/C16Phone` | all pass | 13 | 0 | 15 | 0 | 0 | 0 of 8 |
| #732 | P17 | `pass3/F18Desk`, `pass3/F18Phone`, `pass3/K4DResearchDesk`, `pass3/S17Dossier`, `pass3/S17Nft`, `pass3/S17Phone` | all pass | 23 | 1 | 72 | 0 | 0 | 0 of 15 |
| #733 | P18 | `pass3/F18Desk`, `pass3/F18Import`, `pass3/F18Phone`, `pass3/K4DPortfolioPhone`, `pass4/F18Csv` | all pass | 10 | 0 | 35 | 0 | 0 | 0 of 8 |
| #734 | P19 | `pass3/K4CReviewPhone`, `pass3/V19Desk`, `pass3/V19Library`, `pass3/V19Phone`, `pass4/V19Review` | all pass | 3 | 1 | 71 | 0 | 0 | 0 of 8 |
| #735 | P20 | `pass3/I20Desk`, `pass3/I20Phone`, `pass3/I20Settings`, `pass3/V19Desk` | all pass | 0 | 0 | 33 | 0 | 0 | 0 of 11 |
| #736 | P21 | `pass3/B21Desk`, `pass3/B21Phone`, `pass3/G22Desk` | all pass | 0 | 0 | 19 | 0 | 0 | 0 of 8 |
| #737 | P22 | `pass3/G22Desk`, `pass3/G22Embed`, `pass3/G22Phone`, `pass3/K4CPlansDevPhone`, `pass4/G22Life` | all pass | 6 | 0 | 33 | 0 | 0 | 0 of 8 |
| #738 | P23 | `pass3/A23Desk`, `pass3/A23Phone`, `pass3/A23RouteDesk`, `pass3/A23RoutePhone` | all pass | 0 | 0 | 26 | 0 | 0 | 0 of 8 |
| #739 | P24 | `pass3/K4DOpsPhone`, `pass3/O24Desk`, `pass3/O24Incident`, `pass3/O24Phone` | all pass | 4 | 0 | 35 | 0 | 0 | 0 of 11 |
| #740 | P25 | `pass3/M25Admin`, `pass3/M25Phone`, `pass3/M25Registry`, `pass3/M25Review`, `pass3/M25Usage` | all pass | 0 | 1 | 81 | 0 | 0 | 0 of 15 |
| #741 | P26 | `pass3/M25Admin`, `pass3/M25Phone`, `pass3/T26Help`, `pass3/T26Methods`, `pass3/T26Phone`, `pass3/T26Status` | all pass | 0 | 3 | 45 | 0 | 0 | 0 of 10 |
| #742 | P12 | `pass3/Q12Defects`, `pass3/Q12Handoff`, `pass3/Q12Oracle430`, `pass3/Q12Pricing320`, `pass3/Q12Report390` | all pass | 9 | 2 | 133 | 0 | 0 | 0 of 4 |

## Not run here (owner or participant)

- Physical iOS Safari and Android Chrome, safe areas on a notched device, VoiceOver and TalkBack reading order (#742).
- The counterbalanced 6 borrower / 6 advisor / 4 engineer study (#742), first-click and five-second tests (#717),
  the one-handed quiet-hours rehearsal (#721).
- Flaky connectivity on a real network; the boards' offline scenarios are simulated states.
