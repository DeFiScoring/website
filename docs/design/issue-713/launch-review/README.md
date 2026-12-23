# #873 synthetic launch review · #833 evidence

A solo Pro owner with zero AI budget starts at `/fixture/launch-review/` on a loopback server. The entry uses the frozen #871/#872 specimen. The report action passes that view to the built `/dashboard/reports/?from=portfolio` with the ordinary session handoff. **Back to library** returns to Reports. Browser Back returns to the fixture entry. A simulated Free viewer can inspect the fixture but cannot create a report. Production discovery and release flags stay off. [Fixture](../../../../test/fixtures/pro-acceptance/two-wallet.json) · [Editable fixture and browser runner](../../../../scripts/validation/launch-matrix-browser.mjs) · [Browser results](evidence/browser-results.json)

| State | Expected and observed | Frames |
|---|---|---|
| Two-wallet core | Cold storage HF 0.8000 and buffer −400.00 USD appear beside Main wallet HF 1.2500 and buffer 2,000.00 USD. The dated disputed example leaves the unconfirmed issuer figure and separate observed low apart. | [Phone 390×844](evidence/phone-core-390.png) · [Desktop 1440×900](evidence/desktop-core-1440.png) |
| Keyboard and reflow | Tab reaches the report action with visible focus. Enter opens the real report route. The synthetic entry reflows at 320, 360, 375, 390, 430, 768 and 1440 CSS px. It reflows at 320 with 200% text. | [Phone 320×568 at 200%](evidence/phone-reflow-320.png) |
| Local export and return | The excluded holding stays visible in Reports and the local JSON carries the preview digest, the same sealed cutoff and the exclusion. The downloaded file verifies. No hosted explanation, charge or report-bearing network request occurs. | [#871 phone, desktop and PDF/CSV evidence](https://github.com/DeFiScoring/website/blob/5fc70faeff55621b1b01547dc070e50e301455a0/docs/design/issue-713/multi-wallet-reports/README.md) |
| Missing source and recovery | Both health factors are unavailable when the market receipt is absent. There is no live-risk claim. Restoring the fixture receipt restores the original loan observation. | [Desktop missing source](evidence/desktop-missing-1440.png) |
| Interrupted handoff | Denied session storage leaves the load on the portfolio view with a recovery message. No report draft is created. | [Desktop interruption](evidence/desktop-interrupted-1440.png) |
| Free plan | Reports disables the template and provides no preview or export of the handed-off data. | [Phone denied](evidence/phone-free-denied-390.png) |

The optional decisions use separately pinned rehearsals. The paid panel and the local reference are different paths. The analysis fixture shows quote review, depleted allowance, an interruption and an included alternative. The local transport follows a scoped, read-only MCP grant. The cross-channel fixture revokes one grant, retains other grants and refuses a stale hosted request without a debit. These are scripted fixture sessions with no connected host or live payment. [Paid panel and interruption](https://github.com/DeFiScoring/website/blob/17db4dedc7b2c53f9fd07f6d4ed7f5cdf5889450/docs/design/analysis-studio/README.md) · [Revoked grant and depleted budget phone evidence](https://github.com/DeFiScoring/website/blob/42002eef3b1c554c1b97c7935158b5865a2a0f13/docs/design/usage-856-861/README.md) · [Desktop reference and recovery](https://github.com/DeFiScoring/website/blob/857859f9da54554390d1d5c9577774ee8a9e122a/docs/design/issue-713/connections/own-agent/README.md) · [Cross-channel test evidence](https://github.com/DeFiScoring/website/blob/5e3423b054027de8b3ae7b6583d9944855a9166b/docs/rehearsals/2026-12-22-shared-cross-channel.md)

The browser tested a synthetic portfolio entry and the built Reports route. It did not exercise live wallet chooser, SIWE proof or portfolio data routes. Physical iOS Safari and Android Chrome, additional browsers, assistive technology, native printing, regulated pricing and collection, human task times, and owner release review are unrun. [Independent decisions](../../../decisions/launch-matrix.md)

Reproduce with Node 22, Chromium and the existing dependencies.

```sh
npm run build
SITE_DIR=dist CHROMIUM_PATH=/usr/bin/chromium DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs scripts/validation/launch-matrix-browser.mjs --write
DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs test/launch-matrix.mjs
```
