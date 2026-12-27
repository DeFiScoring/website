# Reports page: phone and desktop screens

The real page (`/dashboard/reports/`) in Chromium, built with `pro_shell` and `pro_reports` on, a stand-in account,
the synthetic sample book and made-up wallets. Both flags are off on the live site. Taken 26 December 2026 on `main` at
`b3789ab93` plus the change that adds this record (#774, #776, #777, #778).

```bash
SITE_OUT=_site node scripts/build-site.mjs
SHOTS=<dir> node test/pro-ui.cjs
```

| State | Phone 390×844 | Desktop 1440×900 |
|---|---|---|
| Composer, new "Lending stress" report | [phone](phone-composer.png) | [desktop](desktop-composer.png) |
| Preview, exceptions-only | [phone](phone-preview.png) | [desktop](desktop-preview.png) |
| Title, period, Letter paper and logo space changed while the preview is open | [phone](phone-settings-letter.png) | [desktop](desktop-settings-letter.png) |
| Written notes, one private and one for recipients | [phone](phone-notes.png) | [desktop](desktop-notes.png) |
| Old data: not shown as current, two ways on | [phone](phone-old-data.png) | [desktop](desktop-old-data.png) |
| Refreshed into a new report, linked to the earlier one | [phone](phone-refreshed.png) | [desktop](desktop-refreshed.png) |
| A personal template after a reload | [phone](phone-templates.png) | [desktop](desktop-templates.png) |
| Library after saving and reloading | [phone](phone-library.png) | [desktop](desktop-library.png) |
| Free plan: creation refused, with the reason | [phone](phone-free-denied.png) | [desktop](desktop-free-denied.png) |

Design frames: `docs/design/issue-713/pass3/K4BReportPhone.dc.html` and `docs/design/issue-713/pass1/Report.dc.html`.

## Results

`test/pro-ui.cjs`: 177/177. Every row marked "both sizes" ran at 390 and at 1440 px.

| Input | Expected | Seen |
|---|---|---|
| EX-104 sample, −15% shock | Health factor 1.0625, buffer 500.00 USD, "3 of 5 assessed" | The same, in the preview |
| Title, period and Letter chosen after a preview, both sizes | Preview, printed page, CSV and JSON all follow | They do; the printed page measures 612 × 792 points |
| A private note and a note that starts with `=1+1` and holds markup, both sizes | No figure changes; the private one never reaches a recipient; nothing runs | Figures identical before and after; private note only in the owner's file; the other is plain text and safe in a spreadsheet |
| A made-up book three days old, both sizes | Not shown as current | No figures until the dated view or a refresh is chosen; the dated view says "Historical report" |
| Refresh with newer data for the same wallet, both sizes | A new report that names the earlier one | New figures, "Previous revision" on screen and in the file; the earlier report is unchanged |
| Refresh with another wallet's data, both sizes | Not linked | Not linked, and the page says so |
| Personal template: save, reload, use, rename, apply, delete, both sizes | Layout only, no figure | The same |
| Print dialog opened, then a browser without printing, both sizes | Never "saved"; a readable way on; draft kept | "Print dialog opened"; then "Printing is not available here", with CSV and JSON named; draft unchanged |

| Area | Result |
|---|---|
| Keyboard | Alt+arrow moves a section and keeps focus; Enter saves and renames a template; deleting asks first, with focus on "Keep it" |
| Reflow | No sideways scrolling at 320, 390 and 1440 px, or with 200% text (`test/pro-ui.cjs`, `test/pro-shell.cjs`) |
| Recovery | Drafts, templates and settings come back after a reload; with storage refused nothing is called saved and the export is offered; a report left unsaved asks first |
| Denied | Free plan, plan that cannot be read, lapsed plan, changed account |

Amounts under one cent are shown as `<0.01`, never as zero: `test/pro-reports.mjs` (163/163). Whether the files, the print
document and the preview agree: `test/pro-export-parity.mjs` (49/49) and [the readback record](../readback.md).

**Not run:** a physical phone, a paper print, a screen reader, Safari and Firefox. The newer data in the refresh was made up;
no live wallet was read.
