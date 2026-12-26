# Reports page: phone and desktop screens

The real page (`/dashboard/reports/`) in Chromium, built with `pro_shell` and `pro_reports` on, a stand-in account and
the synthetic sample book. Both flags are off on the live site. Taken 25 December 2026 (#774, #776, #777).

| State | Phone 390×844 | Desktop 1440×900 |
|---|---|---|
| Composer, new "Lending stress" report | [phone](phone-composer.png) | [desktop](desktop-composer.png) |
| Preview, exceptions-only | [phone](phone-preview.png) | [desktop](desktop-preview.png) |
| Library after saving and reloading | [phone](phone-library.png) | [desktop](desktop-library.png) |
| Free plan: creation refused, with the reason | [phone](phone-free-denied.png) | [desktop](desktop-free-denied.png) |

Design frames: `docs/design/issue-713/pass3/K4BReportPhone.dc.html` and `docs/design/issue-713/pass1/Report.dc.html`.

Keyboard, 320 px, 200% text, Back and Forward, storage refused, lapsed plan and account change are checked by
`test/pro-ui.cjs` (63/63) and `test/pro-shell.cjs` (219/219).

**Not run:** a physical phone, a screen reader, Safari and Firefox.
