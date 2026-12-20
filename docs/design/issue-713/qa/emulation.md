# #713 prototype · emulated browser audit

Written by `node test/prototype-713-a11y.cjs --write` (Chromium through Playwright 1.65.2). Raw results: [`emulation.json`](emulation.json).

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

Result: **2382 of 2382 checks pass.**

## Per design issue

Boards come from each issue's coverage entries. "Scenario states" counts the extra states opened (each at 390 and 1440).
"No phone / no desktop" and "tested" come from the designers' Coverage3 table.

| Issue | Prompt | Boards | Emulated checks | Scenario states | Targets < 44 px (390) | Phone text < 16 px | No phone frame | No desktop frame | Tested with people or devices |
|---|---|---|---|---|---|---|---|---|---|
| #716 | P00 | `pass1/Coverage`, `pass1/DeskOverview`, `pass1/Evidence`, `pass1/Overview`, `pass1/System` | all pass | 0 | 11 | 70 | 0 | 0 | 0 of 0 |
| #717 | P01 | `pass1/DeskOverview`, `pass1/Home320`, `pass1/HomeB`, `pass1/Main`, `pass3/T26Status` | all pass | 0 | 12 | 44 | 1 | 2 | 0 of 4 |
| #718 | P02 | `pass1/DeskOverview`, `pass1/More`, `pass1/PhoneNav`, `pass3/I20Desk`, `pass3/I20Phone`, `pass3/W14Desk`, `pass3/W14Phone` | all pass | 16 | 12 | 137 | 0 | 1 | 0 of 4 |
| #719 | P03 | `pass1/DeskOverview`, `pass1/Evidence`, `pass1/Main`, `pass1/Overview` | all pass | 0 | 12 | 88 | 0 | 3 | 0 of 6 |
| #720 | P04 | `pass1/DeskOverview`, `pass1/Stress`, `pass3/F18Desk`, `pass3/F18Phone` | all pass | 8 | 11 | 60 | 0 | 1 | 0 of 5 |
| #721 | P05 | `pass1/Alerts`, `pass1/Evidence` | all pass | 0 | 0 | 69 | 0 | 7 | 0 of 7 |
| #722 | P06 | `pass1/DeskOverview`, `pass1/Evidence`, `pass1/System` | all pass | 0 | 11 | 40 | 0 | 3 | 0 of 5 |
| #723 | P07 | `pass2/AdvisorDesk`, `pass2/Main` | all pass | 0 | 6 | 22 | 1 | 0 | 0 of 6 |
| #724 | P08 | `pass1/Report` | all pass | 0 | 0 | 39 | 1 | 10 | 0 of 10 |
| #725 | P09 | `pass2/PlansDesk`, `pass2/PlansPhone` | all pass | 0 | 0 | 50 | 3 | 0 | 0 of 5 |
| #726 | P10 | `pass2/DevDesk`, `pass2/Embed` | all pass | 0 | 15 | 0 | 5 | 0 | 0 of 6 |
| #727 | P11 | `pass2/Connections`, `pass2/ConnectionsChat` | all pass | 0 | 1 | 58 | 0 | 6 | 0 of 6 |
| #728 | P13 | `pass3/R13Desk`, `pass3/R13Phone` | all pass | 0 | 5 | 170 | 0 | 0 | 0 of 7 |
| #729 | P14 | `pass3/W14Desk`, `pass3/W14Phone` | all pass | 16 | 1 | 60 | 0 | 0 | 0 of 9 |
| #730 | P15 | `pass3/P15Contract`, `pass3/P15Desk`, `pass3/P15Phone` | all pass | 0 | 1 | 50 | 0 | 0 | 0 of 9 |
| #731 | P16 | `pass3/C16Depeg`, `pass3/C16Desk`, `pass3/C16Phone` | all pass | 13 | 0 | 15 | 0 | 0 | 0 of 8 |
| #732 | P17 | `pass3/F18Desk`, `pass3/F18Phone`, `pass3/S17Dossier`, `pass3/S17Nft`, `pass3/S17Phone` | all pass | 18 | 1 | 72 | 0 | 0 | 0 of 15 |
| #733 | P18 | `pass3/F18Desk`, `pass3/F18Import`, `pass3/F18Phone` | all pass | 8 | 0 | 13 | 0 | 0 | 0 of 8 |
| #734 | P19 | `pass3/V19Desk`, `pass3/V19Library`, `pass3/V19Phone` | all pass | 3 | 1 | 37 | 5 | 0 | 0 of 8 |
| #735 | P20 | `pass3/I20Desk`, `pass3/I20Phone`, `pass3/V19Desk` | all pass | 0 | 0 | 14 | 7 | 0 | 0 of 11 |
| #736 | P21 | `pass3/B21Desk`, `pass3/B21Phone`, `pass3/G22Desk` | all pass | 0 | 0 | 19 | 0 | 0 | 0 of 8 |
| #737 | P22 | `pass3/G22Desk`, `pass3/G22Embed`, `pass3/G22Phone` | all pass | 6 | 0 | 16 | 4 | 0 | 0 of 8 |
| #738 | P23 | `pass3/A23Desk`, `pass3/A23Phone` | all pass | 0 | 0 | 7 | 0 | 0 | 0 of 8 |
| #739 | P24 | `pass3/O24Desk`, `pass3/O24Incident`, `pass3/O24Phone` | all pass | 4 | 0 | 21 | 2 | 0 | 0 of 11 |
| #740 | P25 | `pass3/M25Admin`, `pass3/M25Phone`, `pass3/M25Registry`, `pass3/M25Usage` | all pass | 0 | 1 | 25 | 4 | 0 | 0 of 15 |
| #741 | P26 | `pass3/M25Admin`, `pass3/M25Phone`, `pass3/T26Help`, `pass3/T26Phone`, `pass3/T26Status` | all pass | 0 | 3 | 44 | 0 | 0 | 0 of 10 |
| #742 | P12 | `pass3/Q12Defects`, `pass3/Q12Handoff`, `pass3/Q12Oracle430`, `pass3/Q12Pricing320`, `pass3/Q12Report390` | all pass | 9 | 2 | 133 | 0 | 0 | 0 of 4 |

## Not run here (owner or participant)

- Physical iOS Safari and Android Chrome, safe areas on a notched device, VoiceOver and TalkBack reading order (#742).
- The counterbalanced 6 borrower / 6 advisor / 4 engineer study (#742), first-click and five-second tests (#717),
  the one-handed quiet-hours rehearsal (#721).
- Flaky connectivity on a real network; the boards' offline scenarios are simulated states.
