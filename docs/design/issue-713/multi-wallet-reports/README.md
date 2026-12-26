# Personal multi-wallet reports · #871 and #833

This follows the merged S18 oracle in #986 and uses the same frozen two-wallet acceptance fixture. It exercises the normal Reports page and print renderer on base `1baa42c4`. The portfolio bridge carries wallet scope and transaction attribution into the report revision. This uses the #851 scenario basis, #856 personal plan rights, and the #775 and #778 report and delivery contracts. [Synthetic fixture](../../../../test/fixtures/pro-acceptance/two-wallet.json) · [S18 oracle](../../../verification/2026-12-18-s18-independent-verification.md)

## #833 evidence

The fixture portfolio entry opens `/dashboard/reports/?from=portfolio` through the standard one-time report handoff. **Back to library** returns to Reports. The roles are a synthetic solo Pro owner with zero inference budget and disabled external hosts, and a Free user with no create or export entitlement.

| Surface | Expected and observed | Frame |
|---|---|---|
| Wallet scope and first mobile view | Preview and the frozen wallet summary fit in the first 390px view. Main wallet and Cold storage are included. One holding is excluded and remains in coverage. An unread wallet has its own status. | [Phone 390 × 844](evidence/phone-preview-390.png) · [Phone 320 × 568](evidence/phone-reflow-320.png) |
| Frozen revision and local formats | Save and reopen preserve the exact digest. JSON, CSV and a Chromium-generated PDF agree on the scope, coverage and risk facts. Cold storage has HF 0.8000 and a USD 400 deficit. Consolidated assessed holdings are USD 45,885 and known debt is USD 10,000, with no pooled health factor. The member gave 200 USDC. The 399.50 pool-leg figure is labelled venue activity. | [Desktop preview](evidence/desktop-preview-1440.png) |
| Prior AI commentary | A current acceptance for the exact revision includes its method and evidence, under a label that names it as AI text. Text that contains a wallet address is refused, and the page and the report say why. The owner can remove it from the existing frozen revision. A withdrawn authorization removes it before export and there is no inference or payment call. Owner-only notes stay out of print. | [Desktop commentary](evidence/desktop-commentary-1440.png) |
| Denial, interruption and correction | A Free account cannot create or export the handed-off report. A blocked download shows a recovery state and can be retried offline. A retracted observation creates a separate withheld revision that names the previous digest. | [Free plan denial](evidence/desktop-denied-1440.png) · [Interrupted download](evidence/desktop-download-interrupted-1440.png) · [Withheld revision](evidence/desktop-withheld-1440.png) |

Chromium exercises keyboard preview focus, a visible checkbox focus indicator, save and reopen, an offline retry, and reflow at 320, 360, 375, 390, 430, 768 and 1440 CSS pixels. At 320px the wallet report also reflows at 200% text size. The generated PDF was checked by extracting its text with Poppler. The automated Reports panel scan reports its WCAG findings in the results record. [Machine-readable results](evidence/results.json)

The reference PDF and browser tests use synthetic permissions and accepted text. Live commentary retrieval stays behind the provider release gate. Real mobile devices, assistive technology, the native print dialog, physical printing and human review remain unverified. The loan page and the report round a health factor the same way, also at a four-decimal tie (S18-F05, fixed 2026-12-26). The report formats agree. [#833](https://github.com/DeFiScoring/website/issues/833)

## Reproduce

The editable implementation is the [Reports route](../../../../dashboard/reports.html), [composer](../../../../assets/js/pro/reports-app.js), and [export renderer](../../../../assets/js/pro/export.js). Run with Node 22, Chromium and Poppler.

```sh
npm run build
SITE_DIR=dist CHROMIUM_PATH=/usr/bin/chromium DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs scripts/validation/multi-wallet-reports-browser.mjs --write
DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs test/pro-acceptance.mjs
```
