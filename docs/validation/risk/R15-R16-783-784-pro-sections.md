# R15/R16 (#783, #784): Pro treasury calendar and performance attribution, validation record

- Branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Simulated data only.
- Pages: `prototype/risk-pro/treasury.html` and `prototype/risk-pro/performance.html` (with `mandate.html` for #827 and `fx-calendar.html` for #829). They are noindex, `/prototype/` is disallowed in robots.txt, and no site page links to them.

## Commands
- `node test/risk-pro-report-sections.mjs`: section logic, access, rows, corrections, export retry, report-record integration (25/25).
- `node test/risk-pro-prototype.mjs`: pages match the generator, are noindex, fetch nothing, have no payment controls, and show the figures (28/28 with the #827/#829 pages).
- `node scripts/build-prototype-risk-pro.mjs && PW_CHROMIUM=<chromium path> node scripts/validation/risk-pro-browser.mjs`: browser checks (56/56 on 2026-12-15, Chromium 1243 headless, all four pages).

## Browser results (run)
| Check | 390×844 | 320×568 | 1440×900 |
|---|---|---|---|
| No page-level horizontal scroll (reflow) | pass | pass | pass |
| Treasury: debt short 30,000 first, payroll covered, before expanding | pass | pass | pass |
| Performance: "-82 USD" and "+8.0% time-weighted" with separate labels | pass | pass | pass |

Keyboard (390): Tab reaches the scenario button. Enter applies the scenario and announces that the recorded schedule is unchanged; reset restores the 30,000 shortfall. A bill opens with Enter and shows its due zone, policy and sources. Focus is visible. Export failure is announced in the live region and a retry succeeds. All pass.
Roles: free (export locked, value stated, link to plans) and denied (no controls, link back). Pass on all four pages.
Mandate (#827): exact 80.00% clear, 80.04% and 80.06% breach, unknown denominator indeterminate at every size; keyboard regrouping is announced. FX (#829): payroll short 2,000 USD and the vendor obligation not valued at every size; an obligation opens with Enter and shows its rate and side.
At 390 px the FX print table scrolls inside its own container; the page itself does not scroll sideways.

## Not run (labelled)
- Real screen readers (VoiceOver, NVDA) were not run. Structure is checked instead: a live region, table captions and headers, `details` and `summary`, and text alongside status colours.
- PDF rendering is simulated; the shared report export renderer is not wired to this section in this branch.
- Claude Design frames (390, 320 and 1440 variants) are owner-run design work. The HTML prototypes above implement the same states and are linked from this record.
- Server routes (`/api/v1/reports/{id}/sections`) are not added: worker routes go through S03 (#200).
