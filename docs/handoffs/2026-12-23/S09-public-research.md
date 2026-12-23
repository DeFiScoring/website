# S09 handoff: public research platform and frontend

Session `DFS-20261223-S09`. Audited `main` at `266da9dd`. Every issue has a note dated 2026-12-23 with its evidence; this page is the index.

## Pull requests and branches

| Branch | What it does | Issues |
|---|---|---|
| `claude/focused-rubin-fpskyo-s09` (PR 1405) | Live mode reads the served API; the index fits tablet widths | #217, #218, #220, #222 |
| `claude/focused-rubin-fpskyo-s09-audits` (PR 1424) | Public audit pages open without the wallet dialog | #108 |
| `claude/focused-rubin-fpskyo-s09-trust` (PR 1425) | Trust page lists corrections and drops an unproved claim | #820, #741 |
| `claude/focused-rubin-fpskyo-s09-palette` (PR 1453) | Palette B, approved by the owner on 2026-12-23 | #533 |

None is merged. Merging needs the owner.

## Where each issue stands

| Issue | State | Waiting for |
|---|---|---|
| #534 | Every criterion verified on `main`; closed | Nothing |
| #137 | Met in emulated Chromium | A screen-reader run (#140) |
| #136 | Built, off for visitors | Owner: `research_entry` |
| #139 | Met in Chromium | PR 1405; live 404 check (#80) by an operator |
| #140 | Blocked | Firefox and WebKit in CI (S01, S03); five manual runs |
| #216 | Document done | Five-person walkthrough; three sign-offs |
| #217, #218, #219, #220 | Demo pages work; live is partial | Ratings in ranking rows; timeline, compare, peers and changelog routes (S04, S15) |
| #222 | Served | S15: a licence-withheld zero still says `observed_zero` |
| #533 | Palette B approved | PR 1453 |
| #535, #536 | S02's PRs 1402 and 1401 merged | For #536, the owner names the ten report areas |
| #716, #717, #718, #722, #728 | Boards done | Tests with people; product work |
| #741, #820 | Partly met | Trust branch; page text and footer link (#541); health evidence |
| #809 | Built | Design frames (#833); device runs |
| #108 | Epic | Its children |

## Tests run on `main` at `266da9dd`

Emulated Chromium only. No physical device, assistive technology, Firefox or WebKit was used.

| Check | Result |
|---|---|
| Research journey, entry flag on | 63/63 |
| Browser matrix, default and research views | 0 failures |
| Chart tables; canvas inventory | 599/599; 53/53 |
| Onboarding; navigation; claims | 88/88; 110/110; 188/188 |
| Pro shell; pass 5 boards; T26 boards | 191/191; 130/130; 38/38 |
| Design tokens, node and browser | 57/57; 88/88 |
| Sweep of 78 pages at 320, 390, 640, 768 and 1280 px | One overflow, `/research/` at 768 px (fixed in PR 1405) |

`npm test` on the PR 1405 branch: five suites failed. `access-classes` was caused by the change and is fixed. `changelog` (three notes for #156) and `risk-pro-prototype` (`mandate.html`) also fail on `main` in the same container. Two failed because this container has other versions of Playwright and `@noble/hashes` than the lockfile.

## Requests to Session 03 (on #200)

1. Add `research-live` to `test/run.mjs`.
2. Add `test/research-live-a11y.cjs` and `test/trust-center-a11y.cjs` to the browser job.
3. In `_layouts/audit.html`, make the article title a level-two heading. The page has two identical main headings.

## Next tasks

1. Get the four branches reviewed and merged.
2. Check #535 and #536 against `main` now that S02's work is merged.
3. When rating fields reach the ranking rows, show them in `assets/js/research-live.js` (`rowOut`).
4. When a health source exists, call `scoreDisplay()` from the score cards, charts, badge and embed (#820).
