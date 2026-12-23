# Session 09 (`claude/hopeful-hopper-ti9onj-s09-*`) handoff: browser engines and design tokens, 2026-12-23

Base: `main` @ `266da9dd`. Synthetic fixtures only. Nothing deployed, merged or switched on.

`S09-public-research-ux.md` in #1412 has the state of all 23 Session 09 issues. This file holds only what this session adds.

## Firefox and WebKit (#139, #140)

The browser matrix ran in Firefox 162.0 and WebKit 27.2, taken from the official Playwright 1.66.0 image (the version in our lockfile).

| Build | Views | Firefox | WebKit |
|---|---|---|---|
| `main` | default | 9 failures, fixed in #1420 | 0 failures |
| `main`, `research_entry` on in a local copy | research | 0 | 0 |
| #1387 @ `36345210`, same flag | research | 0 | 0 |
| #1412 @ `2632335b`, same flag | research | 0 | 0 |
| #1402 @ `5a37143d` (contains #1401), same flag | research | 0 | 0 |

In every research run, discover, inspect, compare and export were reached by keyboard at 390px and at desktop width.

These are desktop engines on Linux with emulated screen sizes. They are not Safari, a physical device or a screen reader, so the manual passes in `docs/accessibility-manual-pass.md` are still open.

### How to repeat it where the Playwright download hosts are blocked

1. Fetch the amd64 layers of `mcr.microsoft.com/playwright:v1.66.0-noble` and check each against its digest.
2. Unpack them into an empty folder. Do not install anything from it on the machine.
3. In a private mount namespace, bind the checkout and `node_modules` into that folder read-only, then `chroot` and run the matrix.

## Design tokens (#533)

- 22 unused template stylesheets removed and 16 values moved to tokens. The baseline is 1092 values in 58 files, from 1149 in 73.
- A value moves only when the token's role fits the property. Equal dark values can differ in the light theme.
- Left for later because open PRs edit them: `dashboard.css`, `research.css`, `community-votes.js`. `admin.css` is free.

## Next

| Step | Who |
|---|---|
| Merge #1362, which turns `main` green | Owner |
| Merge #1420, then add `firefox webkit` to the CI matrix and remove their rows from `test/acceptance/engine-skips.json` | Session 03 |
| Merge one of #1387 and #1405. #1387 is recommended; the comparison is on #200 | Owner |
| Take commit `82702592` into #1401. Both #1401 and #1402 fail the identity-hygiene check without it | Session 02 |
| Approve or change the palette in `docs/design/tokens.md` | Designated owner |
