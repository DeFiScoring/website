# Product B0–B7 test record (#808–#815)

**Revision:** the commit after `b269ed09` on `claude/dreamy-sagan-udye7x` (PR #917).
**Inputs:** simulated fixtures only, from `assets/js/pro/screen-samples.js`, `test/pro-product.mjs` and `test/pro-attachments.mjs`. In the browser tests every `/api/` call is answered by a stub, so nothing reaches a network, account or billing system.
**Flags:** `pro_shell` and `pro_reports` stay off in `_config.yml`. The browser checks use a separate flag-on build. With the flags off, the legacy entry paths are checked as well.

This record grants no production access, spending, outreach or release approval.

## What changed

| Issue | Gap found | Change |
|---|---|---|
| #808 | — | Not changed here. The annex is in PR #966 (`claude/gallant-clarke-365o9k-risk`). I ran it, see below. |
| #809 | No check for return after an invalid watch, a dismissed onboarding, a failed sign-in, or Back from a report draft | Checks added for all four. A rejected watch now gives its reason in words, marks the address invalid and puts focus back on it. It used to show the raw error code. |
| #810 | — | Verified with the existing checks. |
| #811 | The exported incident section (criterion 3) was a stub | Alert cases can now be attached to a report revision and exported: `attachments.js` and the `attachments` revision field. The risk inbox has an "Add incident to report" action. |
| #812 | — | Verified with the existing checks. |
| #813–#815 | No screen and no add-to-report | New `/dashboard/dossiers/` with Protocol, Asset classes and Look-through tabs. Each tab can add its section to a report. |

## Expected versus observed

| Criterion | Expected | Observed | Check |
|---|---|---|---|
| #808 typed facts, inventory, parity, external use off, Pro usable without it | PR #966 tests pass. Reports work on a branch without the module | 26/26 at `e6ee47de`. pro-reports 133/133 here, without the module | `test/risk-diligence-annex.mjs` (PR #966), `test/pro-reports.mjs` |
| #809 first action at 320×568, Reports in one action at 390×844 | visible, one tap | pass | `test/pro-shell.cjs` |
| #809 return from report draft | Back gives `/dashboard/portfolio/?chain=base` | pass | `test/pro-shell.cjs` |
| #809 return from invalid watch | route and query kept, typed address and label kept, focus on the address with `aria-invalid`, reason in words in an alert | pass at 390px, 1280px and 200% zoom | `test/states-a11y.cjs` |
| #809 return from dismissed onboarding | `/dashboard/?chain=base#defi-home-grid` kept after Escape and after a reload | pass at 390px, 1280px and 200% zoom | `test/onboarding-a11y.cjs` |
| #809 return from failed sign-in | Google sign-in fails, email retry lands on `/dashboard/portfolio/?chain=base#row-3` | pass | `test/account-login-ui.cjs` |
| #809 widths 320–1440 at 200% text, legacy paths with flags off | no document overflow, legacy sidebar unchanged | pass | `test/pro-shell.cjs` |
| #810 1/1/1 states, −15% gives HF 1.0625 and $500, −20% at threshold, no infinity, saved comparison keeps its cutoff | as stated | pass | `test/pro-product.mjs`, `test/pro-shell.cjs` |
| #811 false recovery, stale source, reassignment, reorg in the exported incident | original time and `ev_10_00`, replacement `ev_12_40`, the gap, the false recovery, `analyst-2 (by you)`, the blocked webhook. Same in print, CSV and JSON. Seal breaks on tamper | pass | `test/pro-attachments.mjs`, `test/pro-shell.cjs` (case → report preview) |
| #812 protocol-only, cold and partial fixtures, 1 known + 19 unknown, ledger equals preview | as stated | pass | `test/pro-product.mjs` |
| #813 old and new implementation intervals, assessment withheld, proposed vs effective, four liquidity figures separate, audit not a guarantee | as stated on screen and in the report | pass | `test/pro-attachments.mjs`, `test/pro-shell.cjs` |
| #813 viewer without book access | "No book you can open is affected. Other books are not disclosed." No account data | pass | `test/pro-shell.cjs` |
| #814 per-class shown and withheld fields, four peers ranked, incompatible methods unranked, delisted kept, no aggregate | as stated | pass | `test/pro-product.mjs`, `test/pro-attachments.mjs`, `test/pro-shell.cjs` |
| #815 shared wrapper counted once, cycle unresolved, junior exhaustion, pending withdrawal not cash, inaccessible leg stops its conclusion | as stated, in the table and the print report | pass | `test/pro-attachments.mjs`, `test/pro-shell.cjs` |

## Failure cases tested

- Attachments refused for: a duplicate id, an unknown kind, no date, a date after the cutoff, another book, no title, no rows, a row with an unknown field, or a row time that is invalid or after the cutoff.
- A blocked `sessionStorage` on the dossier screen gives a plain message, and nothing is saved.
- A stale `?from=` link to Reports says the data is gone. It does not start on sample data.
- A rejected watch, a failed Google sign-in, and a sign-in `next=` that points off-site or at an API path. The last falls back to `/dashboard/`.

## Not run (labelled)

- **Design frames:** none exist yet. Phone and desktop frames are an owner and design task (#833), so no frame is linked.
- **Real devices:** not run. Widths were emulated in headless Chromium.
- **Screen readers:** not run. Only the roles, names, focus order and live regions were checked by script.
- **Printed paper:** not reviewed. The print HTML was checked in the browser preview only.
- **#808:** independent sign-off on the synthetic comparison, and the scope, source-rights and intended-use review, are owner decisions. The annex stays off for external use.
- **#814:** the RWA toolkit's local export was checked for presence only. No browser run of the toolkit was done in this round.
