# Seven built screens on a phone and a desktop

Frames and one repeatable run for #757, #809, #810, #812, #814, #815 and #816. They show the built pages, with `pro_shell` and `pro_reports` switched on in a local build. Both stay off in production. All data is synthetic. [Run](../../../../scripts/validation/product-frames.cjs) · [Results](evidence/results.json)

| Screen | Working path | Incomplete or refused | 320×568 at 200% text |
|---|---|---|---|
| #757 alert deliveries, member | [390](evidence/757-member-390.png) · [1440](evidence/757-member-1440.png) | "Not confirmed" is neither sent nor failed (same frames). A history that cannot be read is not shown as empty. | [320](evidence/757-member-320-200pct.png) |
| #757 alert deliveries, staff | [390](evidence/757-staff-390.png) · [1440](evidence/757-staff-1440.png) · [settled](evidence/757-staff-settled-1440.png) | [Staff who may only read get no action](evidence/757-staff-read-only-1440.png) | not captured |
| #809 overview and Reports | [390](evidence/809-overview-390.png) · [1440](evidence/809-overview-1440.png) · [Reports](evidence/809-reports-390.png) | [Free plan](evidence/809-reports-free-390.png) | [320, ordinary text](evidence/809-overview-320.png) |
| #810 risk inbox | [390](evidence/810-inbox-390.png) · [1440](evidence/810-inbox-1440.png) · [loan 390](evidence/810-loan-390.png) · [loan 1440](evidence/810-loan-1440.png) · [report](evidence/810-report-390.png) | [Refused input](evidence/810-loan-refused-390.png) | [320](evidence/810-inbox-320-200pct.png) |
| #812 wallet coverage | [390](evidence/812-coverage-390.png) · [1440](evidence/812-coverage-1440.png) | 19 of 20 liquidity positions are unknown (same frames) | [320](evidence/812-coverage-320-200pct.png) |
| #814 asset classes | stablecoin [390](evidence/814-stablecoin-390.png) · [1440](evidence/814-stablecoin-1440.png), real-world asset [390](evidence/814-rwa-390.png) · [1440](evidence/814-rwa-1440.png), NFT [390](evidence/814-nft-390.png) · [1440](evidence/814-nft-1440.png), native [390](evidence/814-native-390.png) · [1440](evidence/814-native-1440.png), collateral [390](evidence/814-collateral-390.png) · [1440](evidence/814-collateral-1440.png) · [report](evidence/814-report-390.png) | Every class has a withheld field with its reason (same frames) | [320](evidence/814-class-320-200pct.png) |
| #815 look-through | [claims 390](evidence/815-claims-390.png) · [1440](evidence/815-claims-1440.png) · [report](evidence/815-report-390.png) | A cycle withholds the conclusion: [390](evidence/815-shared-390.png) · [1440](evidence/815-shared-1440.png) | [320](evidence/815-shared-320-200pct.png) |
| #816 account and privacy | [390](evidence/816-account-390.png) · [1440](evidence/816-account-1440.png) · [receipt](evidence/816-receipt-390.png) · [recovery](evidence/816-recovery-390.png) | No dated rate: [390](evidence/816-currency-390.png) · [1440](evidence/816-currency-1440.png). [Deletion that did not run](evidence/816-refused-390.png) | [320](evidence/816-account-320-200pct.png) |

The run also checks, for each issue:

- **Keyboard:** one main action is reached with the keyboard alone. Where it is reached with Tab, its focus mark is visible and nothing covers it.
- **Reflow:** the page does not scroll sideways at 320, 360, 375, 390, 430, 768 and 1440 px, or at 320 px with 200% text. The staff page is checked at 390 and 1440 px only.
- **Return:** Back, or loading the page again, restores the place. #757 checks instead that settling a delivery records who did it and why. #816 checks that nine interrupted states each name a way back.

The staff frames run the real Worker on a local database with one account for each role. Every other frame uses scripted answers.

## Not run

Everything above is Chromium with an emulated screen size. No physical phone, screen reader, Safari or Firefox was used, no one outside the project tried the screens, and no native print was made. The 200% case sets the page's text size. It is not the browser's own zoom.

## Repeat it

```sh
printf 'pro_shell: true\npro_reports: true\n' > /tmp/pro-flags.yml
node scripts/build-site.mjs --target worker --config _config.yml,/tmp/pro-flags.yml --out /tmp/site-pro
SITE_DIR=/tmp/site-pro node scripts/validation/product-frames.cjs --write
```
