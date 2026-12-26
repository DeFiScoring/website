# Issue #713 · evidence still required

Research prototype · simulated data. This lists what #713 and the design issues #716–#742 ask
for that has **not** been collected. Nothing here was collected from a participant, a physical
device or assistive technology. Treat every item as `untested` until a dated record says
otherwise.

## What exists today (emulated, automated, no people)

| Evidence | Result | How |
|---|---|---|
| Every board in every declared state renders | 68 boards, 228 renders, 0 script errors | Chromium 158 headless, [review](review-2026-12-16.md) |
| No horizontal overflow at the board's own width | 0 of 228 | same |
| Every button responds or is deliberately disabled | 935 clicks; 16 not clickable, all `disabled` on purpose | same |
| Phone boards at 320, 390, 430 px | No overflow at 430. At 390, `Q12Oracle430` overflows by 40 px (it is drawn at 430). At 320, every 390-wide board overflows by 70 px, because boards are drawn at a fixed width. **Reflow at 320 is therefore not testable from these boards**; only `Home320` and `Q12Pricing320` are drawn at 320. | same, 32 phone boards |
| Tap targets under 44 px high on phone boards | Inside the boards: 8 section checkboxes on `pass1/Report` at 20 px (each has a `<label for>`, so the label is also a target) and the stress slider on `pass1/Main` at 32 px. The rest are the prototype's own "All prototype screens" and "Pass N hub" links (32 px), which are not product UI. | same |
| Accessible names | Report checkboxes and the Main slider have names (for example "Coverage exceptions P-02 missing price · P-03 unsupported", "Collateral price drop: 15%") | Playwright aria snapshot |
| Phone body text size | The handoff already notes some 15 px body text where the rule is 16 px. Not re-measured by role, so not counted here. | — |

None of this is evidence for any of the 203 checks being tested. It shows that the boards can be
used for the tests below.

## Checks and code

[`ui-evidence.md`](../../validation/ui-evidence.md) lists, for each of the 203 checks, what the product code does today, which
suites touch it and what is missing. It is a lead for a reviewer and sets no result.

Four checks stay partly designed, and a drawing cannot finish them:

| Check | What finishes it |
|---|---|
| U078 Feature entitlement | The owner's answer to [D2](../../decisions/design-owner-decisions-2026-12-22.md#d2-report-exports-by-plan) |
| U093 Keyboard and zoom run | A person runs it. The emulated run is in [`qa/emulation.md`](qa/emulation.md) |
| U094 Physical-device test | A run on an iPhone and an Android phone |
| U095 Accessibility audit | A run by people who use assistive technology |

## Participant evidence (needs owner authorization: #542 option C, #805)

| Required | Source | State |
|---|---|---|
| 6 mobile borrowers, 6 advisors or fund analysts, 4 platform engineers, counterbalanced, fictitious clients | #713, #742 | not run, not authorized |
| Per task: device, viewport, keyboard state, taps, time, decision, confidence, misunderstanding | #713 | not run |
| Triage, report, integration, consent and layout gates and their vetoes | #713 | not run |
| 8 users from at least 4 organizations; at least 6 correct unaided completions and 0 critical errors | #805 | not run |
| Stale-as-current, zero vs missing debt, a method change, 9 of 10 priced with unknown coverage | #805 | not run; the prototype and both 9-of-10 books are ready (`S805Study`, [moderator sheet](study-805-moderator.md)) |
| 4 analyst and reviewer pairs reconstruct a saved report | #805 | not run |
| 6 participants from at least 3 organizations explain sample vs private data and redaction | #805 | not run |
| Decision record with option, segments, sessions per segment and who does outreach | #542 | undecided ([decision card](../../decisions/customer-discovery.md)) |
| 5-second comprehension of landing variants A and B | #717 | not run |

The plan for all of these is the [moderated test protocol](moderated-test-protocol.md).

## Accessibility evidence

| Required | Source | State |
|---|---|---|
| 2 accessibility reviewers and 2 users of assistive technology complete import correction, evidence, filters, status, disposition and report review | #805 | not run |
| Keyboard order for every phone and desktop variant | #716–#741 (shared criterion) | partly run: a Tab walk of every page at 390 and 1440 is in [`qa/emulation.md`](qa/emulation.md). No person has checked that the order makes sense |
| Keyboard, zoom, safe-area, focus, motion and assistive-technology evidence per flow | #742 | not run |
| Reopen a filtered route with the on-screen keyboard shown; restore focus and filters after a cancelled link flow | #718 | **cannot be run on the boards**: the R13 filter chips do not change state, opening a record does not change the URL, and focus goes to the top of the page after "Back to index" |
| Keyboard sorting | #728 | not run |
| Accessible exposure list to evidence | #733 | not run |
| Accessible consent-withdrawal receipt | #735 | not run |
| 200% zoom and 320 px reflow | #805, #742 | not run; 320 needs boards drawn at 320 (see above) |
| Coverage3 U093 keyboard and zoom run, U095 accessibility audit | #742 | Partial, untested |

## Device evidence

| Required | Source | State |
|---|---|---|
| Physical iOS Safari results, recorded apart from emulation | #742 | not collected |
| Physical Android Chrome results, recorded apart from emulation | #742 | not collected |
| Safe-area and on-screen keyboard behaviour on a real phone | #742, #718 | not collected |
| Offline and reconnect on a device (O24Phone offline, V19Phone offline, I20 offline) | #721, #734, #735 | designed as states; not run on a device |
| Coverage3 U094 physical-device test | #742 | Partial, untested |

## Per-issue record still owed

Every issue from #716 to #741 has the same closing criterion: "Record frame IDs, tested outcomes
and explicit exclusions." The [coverage map](coverage-map.md) gives the frame IDs. The tested
outcomes are missing for all 203 checks, and the exclusions are the items in this file plus the
33 checks with no phone frame and the one gap (U068).
