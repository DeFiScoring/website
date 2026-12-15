# Issue #713 · Claude Design prototype boards

Research prototype · simulated data. These are design sources, not product code. Nothing here is
implemented, wired to a backend, or tested with people or devices. The folder is outside the site
build (`docs` is in the `_config.yml` exclude list), so none of it is published.

Each `.dc.html` file is one artboard in the Design canvas format (`<x-dc>` markup plus a small
`DCLogic` class). It needs the canvas runtime (`support.js`) to render, so open the canvases below to
view and click through them. `canvas.json` is each canvas's layout index.

| Folder | Canvas | Prompts | Status |
|---|---|---|---|
| `pass1/` | [DeFi Scoring risk workflows prototype](https://claude.ai/artifact/51GYGgS6yphZkZp9eHcY5d) | 00–06, 08 (some in part) | Complete for this pass |
| `pass2/` | [Claude Design and UI · #713](https://claude.ai/artifact/Pf2TDCdGSNkda7Y4UmWFnP) | 07, 09, 10, 11, overview at 768 | Complete for this pass |
| `pass3/` | [DeFi Scoring prompts 12–26 · #713 pass 3](https://claude.ai/artifact/KjGZjDsSMXfovPv2PaD3bc) | 12–26 | In progress: only reviewed boards are here |

## Pass 3 boards in this folder

- `Main.dc.html`: the hub, linking to every pass 3 phone screen. Some links point at boards that
  are not in this folder yet.
- `B21Phone`, `B21Desk`: prompt 21, subscription operations and institutional onboarding.
- `G22Phone`, `G22Desk`, `G22Embed`: prompt 22, integration lifecycle and partner embeds.

`pass3/canvas.json` already lists all 45 planned boards. The rest (prompts 12–20 and 23–26, and the
203-entry traceability page) will be added in a follow-up once they have been reviewed.

## Shared fixture

Book North, client C-017. P-01: collateral USD 12,500, debt 8,000, liquidation threshold 80%,
LTV 64%, health factor 1.25. Illustrative drops: −15% → 1.0625, −20% → 1.00, −25% → 0.9375.
P-02 has a missing oracle price; P-03 on Base is excluded. Evidence EX-104, block 24,000,000,
12:00:00 UTC, model hf-demo.1. Values the owner has to decide appear as placeholders such as
`[NOT SET]`, `[TEST PRICE]` and `[RETENTION RULE]`.
