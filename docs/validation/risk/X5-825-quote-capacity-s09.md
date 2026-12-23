# X5 #825 — duplicate quote capacity (S09)

Synthetic fixture evidence on main `dc7257293ea9cd570835c2ac6ff70656f5da62e8`. No venue connection, actual order, inference, or model admission.

Run `DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/risk-exit-depth.mjs`.

The existing 24/24 suite reproduces the artificial DS-18 depth 42, conditional 52 and unresolved 6; the original source/bucket definition remains owner-unconfirmed.

| Case | Independent arithmetic | Base with new checks | Version 2 |
|---|---|---|---|
| 150 units; same 52-unit quote ID twice | 42 + 52 + 56 = 150 | Double-counted quote | as expected |
| Two exits 80 and 100; same quote twice | First 42 depth + 38 quote; second 14 quote + 86 unresolved | Shared quote consumed twice | as expected |
| Same ID: 52 and 53, or quoted and disputed | No admitted quote amount; 100 − 42 = 58 unresolved, either input order | Order-dependent or duplicate capacity | refused, as expected |
| Two competing exits with conflicting quote ID | Zero conditional capacity for both | Second exit can show negative quote capacity | zero conditional |

Expanded suite on base 24/31; version 2 31/31. Module: `worker/lib/risk/exit-depth.js`. No change to the DS-18 synthetic assumptions or the operational deadline logic. ID uniqueness and comparable units matter; equal observations collapse, conflicting amounts/states fail closed. No proof of real executable depth, settlement, source independence or market data admission. Full npm test not run in the partial local checkout.
