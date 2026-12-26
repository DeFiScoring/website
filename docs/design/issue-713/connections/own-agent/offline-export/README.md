# Offline agent packet · #870 and #833

This follow-up uses the versioned format from Session 16 in #1255 and the desktop prototype at `857859f9`. The optional JSON path checks the current Pro owner, book, source and tenant permissions before generating a file. The fixture uses #744's actual JSON field evaluator with synthetic terms and the same browser download helper as Reports. A user can preview the fields, confirm or cancel, and verify the resulting JSON locally. [Field dictionary](../../../../../data-contracts/offline-packet.md)

Start the loopback preview with `node scripts/validation/connections-preview.mjs`. From **Connections**, choose **Connect my own agent** and **Review packet fields or verify a file**. The return link goes back to the desktop agent. The editable source is [HTML](index.html), [shared styles](../../connections.css), and [local export and reader UI](offline.js).

## #833 fixture evidence

| Flow | Role and entitlement | Expected and observed | Frames |
|---|---|---|---|
| Review personal export | Synthetic Pro owner with approved Book North sources | Preview shows North, revision `pr-north-2`, cutoff, excluded fields, and the warning before download. Enter advances to confirmation. Tab reaches cancel and cancellation restores focus. | [Desktop review](evidence/desktop-review-1440.png) · [Phone 390 × 844](evidence/phone-export-390.png) · [Phone 320 × 568](evidence/phone-reflow-320.png) |
| Verify downloaded JSON | Reader with a local file, no account or seat | Checksum passes. Issuer remains unverified. The browser and CLI reproduce USD 18,000.00 supported subtotal, W2 HF 0.8000 with USD 500.00 deficit, USD 150.00 flow-adjusted P&L, 1.4764% linked return, and unsupported holding H-04. The file is dated and historical. | [Desktop verification](evidence/desktop-verified-1440.png) |
| Changed or unrecognized file | Reader with a local file | Changing a synthetic holding makes the checksum fail and clears the previous values. A checksummed file with an unknown schema receives a separate status. | [Changed file](evidence/desktop-changed-file-1440.png) |
| Expired evidence | Reader with an older local file | Evidence older than 30 days from cutoff is labelled expired. Current status is unknown offline. Readers can return to an authorized export. | [Expired file](evidence/desktop-expired-1440.png) |
| Policy denied, source restricted, permission withdrawn | Synthetic Pro owner who loses export permission | A denied export produces no download, including when access changes after review. Reading an existing file remains a separate local operation. | [Access withdrawn after review](evidence/desktop-withdrawn-1440.png) |

Chromium checks used widths 320, 360, 375, 390, 430, 768 and 1440 with reduced motion. At 320px, the view also reflowed at 200% text size. Axe WCAG A/AA scans returned zero violations on the two tested screens. The protocol and browser tests performed no inference or external requests. Real phone devices, assistive technology, production authorization and issuer verification remain unrun. The #833 release gate remains pending. [Machine-readable results](evidence/results.json) · [#833](https://github.com/DeFiScoring/website/issues/833)

## Reproduce

```sh
DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs test/offline-packet.mjs
CHROMIUM_PATH=/usr/bin/chromium DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs scripts/validation/offline-export-browser.mjs --write
```
