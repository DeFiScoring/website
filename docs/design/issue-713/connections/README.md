# Connections qualification · #868 and #833

This editable Connections route reuses the #727 phone and desktop designs. It exercises the #867 revision-pinned MCP contract at dependency commit `d9c82499` through an in-memory Worker and simulated OAuth authorization-code exchange with PKCE. The prototype is available through the loopback preview. There are no live accounts, customer records or external calls. [Phone design](../pass4/M11Phone.dc.html) · [Desktop design](../pass4/M11Desk.dc.html)

Start the preview from the repository root with Node 22. Open the printed `/connections/` address. The prototype home at `/` is both the entry and return path.

```sh
node scripts/validation/connections-preview.mjs
```

The UI source is [index.html](index.html), [connections.css](connections.css) and [connections.js](connections.js). The preview bundles those files with the [synthetic fixture](../../../../test/fixtures/portfolio/host-connections.mjs). Switching fixture state reloads and resets the session.

## #833 evidence

| Coverage | Role and entitlement | Expected and observed | Frames |
|---|---|---|---|
| U087 · ChatGPT, U088 · Claude | Synthetic Pro owner | Public ratings are the default. The owner can review Book North, revision `pr-north-2`, expiry, recipient and exact outgoing fields before approving the mock grant. | [Desktop consent, 1440 × 900](evidence/desktop-consent-1440.png) |
| U087 and U088 · mobile | Synthetic Pro owner | Both hosts show an unverified setup state and hand off to an eligible device. No setup button or grant is available at phone widths. | [Phone, 390 × 844](evidence/phone-handoff-390.png) · [Phone, 320 × 568](evidence/phone-reflow-320.png) |
| U090 · grant preview | Synthetic Pro owner | Enter opens review, focus moves to approval and Tab reaches cancellation. Cancellation restores focus and creates no grant or receipt. Expired authorization returns to review and fresh consent recovers. | [Interrupted, 1440 × 900](evidence/desktop-interrupted-1440.png) |
| U091 · revocation and history | Synthetic Pro owner | The different-book check and later revoked read each disclose zero fields. ChatGPT retains its independently approved grant while Claude reconnects on a new grant and counter. | [Denied, 1440 × 900](evidence/desktop-denied-1440.png) |
| U092 · tenant restriction | Strict organization or restricted client | Strict leaves no approval paths. The restricted client can preview public ratings only. Blocking Claude's workspace leaves the independent ChatGPT review path available. | [Strict, 1440 × 900](evidence/desktop-strict-1440.png) |
| Portfolio freshness | Synthetic Pro owner | A stale pinned revision returns `stale_evidence` and an instruction to refresh. Health-factor and claim values stay hidden. | [Stale, 1440 × 900](evidence/desktop-stale-1440.png) |

The −15% ETHX fixture moved W1 from 1.2500 to 1.0625 and W2 from 0.8000 to 0.6800 with debt and liquidation thresholds held fixed. The independent sources for ETHX returned USD 2,500.00 and USD 2,440.00 side by side. Both hosts matched the web fixture and consumed three data units per combined read with zero DeFi Scoring hosted tokens. Receipts identify the recipient, grant, approved scope, revision, time, tool and number of top-level fields disclosed. Details such as claim values or tokens do not appear in receipts. [Protocol checks](../../../../test/mcp-hosts.mjs)

The browser run covered 320, 360, 375, 390, 430, 768 and 1440 CSS pixels with reduced motion. The 320px frame also reflowed with 200% text size. Axe reported zero WCAG A/AA violations on the 390px handoff and 1440px connected screens. The results file records routes, observed checks and exclusions. [Machine-readable results](evidence/results.json)

The fixture demonstrates protocol and UI behavior. Real iOS Safari, Android Chrome, assistive technology, real host plans and workspace policies, reviewer sign-off and the live Connections account route remain unverified. The #833 release gate remains pending. [#833](https://github.com/DeFiScoring/website/issues/833) · [U089 desktop reference](own-agent/README.md)

## Reproduction

```sh
DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs test/mcp-hosts.mjs
CHROMIUM_PATH=/usr/bin/chromium DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs scripts/validation/connections-browser.mjs --write
```
