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
- ~~PDF rendering is simulated; the shared report export renderer is not wired to this section in this branch.~~ Wired on 2026-12-18 (DFS-20261218-S11). See below.
- Claude Design frames (390, 320 and 1440 variants) are owner-run design work. The HTML prototypes above implement the same states and are linked from this record.
- Server route: added on 2026-12-24 as `POST /api/v1/report-sections`, off by default. Tests: `test/lib/report-section-route-checks.mjs`, run by `test/risk-pro-report-sections.mjs`.

## Shared export wiring (DFS-20261218-S11, 2026-12-18)

Branch `claude/gracious-fermi-onalfj`. Simulated data only. Contract: [`docs/data-contracts/risk-pro-report-export.md`](../../data-contracts/risk-pro-report-export.md).

Frozen R15/R16 sections now pass through the same revision, preview, print-to-PDF, CSV and JSON path as every other Pro report section (`assets/js/pro/risk-sections.js` → revision attachments → `export.js`). No second generator.

| Command | Result |
|---|---|
| `node test/pro-risk-exports.mjs` | 90/90 |
| `node test/pro-risk-print.cjs` (Chromium 158, headless) | 101/101 |
| `node scripts/build-pro-risk-samples.mjs --check` | 32 fixture files up to date |
| `pro-reports`, `pro-attachments`, `pro-flows`, `pro-product`, `pro-news`, `pro-review`, `pro-acceptance`, `risk-pro-report-sections`, `risk-pro-prototype` | unchanged, all pass |
| `SITE_DIR=dist node test/pro-ui.cjs` (after `npm run build`) | 36/36 |

Expected and observed values, read back from the exported CSV with the independent parser:

| Specimen | Expected | Observed |
|---|---|---|
| treasury-baseline | payroll covered 80000, settled; debt shortfall 30000 | 80000 `settled`; 30000 `short` |
| treasury-scenario | debt shortfall 0, labelled hypothetical; baseline still 30000 | 0; "Hypothetical scenario … The recorded schedule is unchanged."; 30000 |
| treasury-unknown-capacity | range 0–80000, never settled | lowest 0, highest 80000, no `settled` row |
| treasury-corrected | debt shortfall 25000, linked | 25000; `revises <original hash>` |
| performance-complete | 100 + 20 + 900 − 102 = 918; −82 money; 2/25 time-weighted; LP 47 | bridge sums to 918 in BigInt; −82 `money`; `2/25` `ratio`, "exactly +8%", not in the money column; 107 / 60 / 47 |
| performance-partial | closing withheld, not zero; ranking suspended | value empty, `withheld`, "never zero"; `Ranking suspended: portfolio rank` |
| performance-fx-corrected | new FX version, linked, old kept | `fx_sample_2`, `revises <original hash>`; original still `fx_sample_1` |

Failure cases exercised:
- tampering: shortfall 30000 → 3000, swapped amount due and covered, JSON closing 918 → 981, LP outstanding removed from print, section missing from every format;
- an adapter that drops a row;
- refusals: currency mismatch, unfrozen section, wrong kind, undated performance section, section after cutoff, another book's section;
- layout without Exposure;
- section order;
- EUR display at unit 1000.

Defect found and fixed in the shared export: attachment rows in CSV carried the display currency and unit although attachment values are never converted or scaled. A USD 80,000 row in a EUR, unit-1000 report read as 80 million EUR. All attachment kinds were affected. Rows now carry `attachments_basis` (the revision currency, unit 1), and print states it.

Print visual (Chromium, print media, A4 794 px and Letter 816 px):
- no clipped cell;
- no table wider than the page;
- the four disclosures visible;
- the PDF generated (`treasury-baseline` 3 A4 pages);
- no page-level scroll at 390 and 320 px;
- no network request;
- pixel baselines for three specimens: 0 differing pixels on the same Chromium.

Not run (labelled):
- Real screen readers.
- Paper print review.
- Claude Design frames.
- Done since: both suites are in `test/run.mjs` and the browser step is in `tests.yml`.
- Done since: the server route, see above.
- Narrow State columns can still split a short word in print. Numbers never split. Design follow-up.
