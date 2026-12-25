# Handoff: public research and frontend, 2026-12-23

Session `DFS-20261223-ENG-S09`. Base `main` @ `266da9dd`. Nothing was merged,
deployed or switched on. `research_entry` and live mode stay off.

Several sessions took the same assignment. An earlier claim holds the live
adapter (#1387) and the trust page (#1392), so this session released both and
verified them instead of opening duplicates.

## Delivered

| Branch | Issue | State |
|---|---|---|
| `claude/wizardly-albattani-44tkze-140-webdriver` | #140, #139 | Firefox and WebKitGTK journey, first record, this handoff |
| `claude/wizardly-albattani-44tkze-136-csv-demo` | #136, #222 | `demo` column in the ranking CSV |
| `claude/wizardly-albattani-44tkze-217-live-adapter` | #217 | Superseded by #1387. No PR. Kept for the findings below |
| `claude/wizardly-albattani-44tkze-820-trust` | #820 | Superseded by #1392 except the dated corrections list. No PR |

## Verified, by running

| What | Result |
|---|---|
| #1387 @ `36345210` | Its suite 61/61. Journey 37/37 in Firefox and WebKitGTK |
| #1405 @ `46dfd2fd` | Its suite 56/56. Journey 37/37 in both |
| #1412 @ `e18410d5` | Journey 37/37 in both |
| #1401 @ `513b935b` (#536) | Navigation 158/158, nav map 122/122, search suite passes. Search probed in live mode with an outage, a cut answer, markup and an address: each is reported correctly |
| #1402 @ `5a37143d` (#535) | Tables 96/96, dependencies 136/136, index 157/157, compare 138/138 |
| #1401 and #1402 in Firefox and WebKitGTK | 36/37: they still have `main`'s sideways scroll at 768 px, which #1387, #1405 and #1412 fix |
| `main`: charts (#137, #534) | `chart-tables-a11y` 599/599, `canvas-inventory` passes |
| `main`: tokens (#533) | `design-tokens` passes, browser suite 88/88 in both themes |
| `main`: journey (#136) | 63/63 |

All browser results are desktop engines and emulated sizes. No physical
device, Safari or assistive technology was used.

## Findings on the live adapter

Reproduced against the real handlers over synthetic data. Live mode is off,
so none is visible today.

1. #1387 and #1405: a rating record or dated asset page from before the
   current rating shows no sign that a newer one exists. The API sets
   `superseded_by` only for a revision of the same snapshot, so the page also
   has to read the current rating.
2. #1387: `?band=` and `?status=` in a shared link are ignored without a word.
   #1405: the same link shows no matches, as if no asset qualified.
3. Both accept `?sort=severity`, though the list carries no ratings.
4. Both omit accepted corrections, which `/assets/{id}/corrections` serves.
5. Both read directory names without `known_at`, so a dated list can show a
   name that was corrected later.

## Issues

| Issue | State | What is left |
|---|---|---|
| #108 | Epic, open | Its children and release gates |
| #136 | Partial | The five-person walkthrough and `research_entry` (owner) |
| #137, #534 | Built and verified by running | Manual assistive-technology pass (person) |
| #139 | Partial | 320 and 768 px in the CI matrix (#1412); soft 404 (#80) |
| #140 | Partial | Playwright suites in three engines in CI, manual device and screen-reader pass, support statement |
| #216 | Partial | Final route decision and sign-off (owner) |
| #217 | Partial | #1387 or #1405; ratings in the ranking rows (API) |
| #218 | Partial | Timeline route (API) |
| #219 | Blocked | Compare and peers routes (API) |
| #220 | Partial | Methodology change records (#112); section text (owner) |
| #222 | Blocked | Every licence register row is `under_review` (owner) |
| #533 | Built and verified by running | Light palette approval (owner) |
| #535 | PR #1402 | Merge after #1401 |
| #536 | PR #1401 | Walkthrough; names of the ten report areas (owner) |
| #716, #717, #718, #722, #728, #741 | Design boards merged | Checks with people, devices and assistive technology |
| #809 | Automated criteria met | Design frames and physical devices |
| #820 | PR #1392 | Health evidence for feeds and scoring; incident record; corrections list (on the 820 branch) |

## Next

1. Owner: choose #1387 or #1405. They cannot both merge.
2. After #1392 merges: rebase the corrections list from the 820 branch.
3. CI: install Firefox in the browser job, then require it in
   `webdriver-journey.mjs` (S01, S03).
