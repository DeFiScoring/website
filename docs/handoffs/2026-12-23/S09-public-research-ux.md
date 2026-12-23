# Session 09 (`DFS-20261223-S09UX`) handoff: public research UX, 2026-12-23

Base: `main` @ `266da9dd`. Synthetic fixtures and emulated Chromium only. Nothing deployed or switched on.

Several sessions held the same Session 09 assignment on this day. This file covers one of them. The rows say who holds the rest.

## Delivered

- #1412: tablet and phone layout fixes, touch targets, 320px and 768px checks in the browser matrix.
- Checks of #1387 and #1405 (two versions of the #217 live adapter; only one should merge).
- Verification of the merged chart work and of the Pro shell.

## Issues

| Issue | State | What is missing, and who acts |
|---|---|---|
| #108 | Epic, open | Its children and the release gates |
| #136 | Largely implemented | Live rows and the `research_entry` flag. Owner decision: does heading focus apply to ordinary page loads? |
| #137, #534 | Implemented and verified | #137: a pass by a person with a screen reader |
| #139 | Partial | #1412 adds the widths. Physical devices need a person |
| #140 | Partial | Firefox and WebKit are not run (engine work claimed by `DFS-20261223-ENG-S09`). Manual passes need people and devices |
| #216 | Owner-dependent | Five-person walkthrough and sign-offs |
| #217, #218, #220 | Fixture-complete | Choose #1387 or #1405. Then the rankings rows need ratings, and the unserved routes need building |
| #219 | Fixture-complete | Peers and compare routes are not served |
| #222 | Endpoint and export merged | Licence register entries are all `under_review`: owner |
| #533 | Implemented | Palette approval by the designated owner. Literal cleanup claimed on `claude/hopeful-hopper-ti9onj-s09-tokens` |
| #535, #536 | In #1402 and #1401 | Merge. Both conflict with the live adapter PRs in `research-rating.js` |
| #716, #717, #718, #722, #728, #741 | Designs merged | Testing with people and owner review; remaining frames are tracked in #833 |
| #809 | Criteria covered, `pro-shell` 191/191 | Design frames (#833), real devices and a screen reader |
| #820 | In #1392 | Server-side health evidence, an incident record and dated corrections |

## Next

1. Merge #1362 first: the duplicate #156 changelog notes keep `main` and every PR red.
2. Merge one of #1387 and #1405 after the rollback fix described there. Then resolve #1401 and #1402 against it.
3. Rerun the browser matrix on the merged result.
