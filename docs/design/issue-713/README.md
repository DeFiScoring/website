# Issue #713 · Claude Design prototype boards

Research prototype · simulated data. These are design sources, not product code. Nothing here is
wired to a backend or tested with people or devices. This folder is outside the site build (`docs`
is in the `_config.yml` exclude list); the prototype pages built from it are described below.

## Prototype pages on the site

`scripts/build-prototype-713.mjs` builds every board into a static page under
`prototype/713/` (start at `/prototype/713/screens.html`, which lists every screen). The pages run the
boards' own logic through a small runtime, `prototype/713/dc-lite.js`, so buttons, tabs, inputs and
scenario switches work; `?scenario=…` opens a phone screen in another declared state. They use the
simulated fixture only and never call the network. Every page is `noindex`, carries a
"Research prototype · simulated data" banner, is disallowed in `robots.txt`, and is not linked from
the site navigation. After editing a board, run `node scripts/build-prototype-713.mjs`;
`test/prototype-713.mjs` fails while the pages are stale.

Each `.dc.html` file is one artboard in the Design canvas format (`<x-dc>` markup plus a small
`DCLogic` class). It needs the canvas runtime (`support.js`) to render, so open the canvases below to
view and click through them. `canvas.json` is each canvas's layout index.

| Folder | Canvas | Prompts | Status |
|---|---|---|---|
| `pass1/` | [DeFi Scoring risk workflows prototype](https://claude.ai/artifact/51GYGgS6yphZkZp9eHcY5d) | 00–06, 08 (some in part) | Complete for this pass |
| `pass2/` | [Claude Design and UI · #713](https://claude.ai/artifact/Pf2TDCdGSNkda7Y4UmWFnP) | 07, 09, 10, 11, overview at 768 | Complete for this pass |
| `pass3/` | [DeFi Scoring prompts 12–26 · #713 pass 3](https://claude.ai/artifact/KjGZjDsSMXfovPv2PaD3bc) | 12–26, traceability | Complete for this pass |

## Pass 3 boards

46 boards: the hub (`Main`) and, for each prompt, a phone screen at 390 plus one to three desktop
pages. Prompt 12 (`Q12*`) is the audit and engineering handoff: a pricing page at 320, the report
export at 390, an oracle failure at 430, a ranked defect list with before and after frames, and the
handoff (components, tokens, breakpoints, states, copy rules, report ↔ API ↔ MCP field mapping,
acceptance tests).

`Coverage3` maps all 203 checklist entries across the three canvases: 122 are designed on phone and
desktop, 42 on one of the two, 38 in part, and 1 is a gap (U068, template gallery). It lists
31 entries that still have no phone frame, and a link walk shows every phone screen can be reached
from its hub and back.

Every board went through a designer and an adversarial reviewer, then a visual check in its
default state. Known limits:

- Only the default state of each board was looked at; other scenario buttons were not.
- Device, screen-reader, zoom and connectivity tests were not run. The prompt 12 boards mark them
  as untested, and the audit is a static review of the source.
- Some phone body text is 15 px where the rule is 16 px.

## Shared fixture

Book North, client C-017. P-01: collateral USD 12,500, debt 8,000, liquidation threshold 80%,
LTV 64%, health factor 1.25. Illustrative drops: −15% → 1.0625, −20% → 1.00, −25% → 0.9375.
P-02 has a missing oracle price; P-03 on Base is excluded. Evidence EX-104, block 24,000,000,
12:00:00 UTC, model hf-demo.1. Values the owner has to decide appear as placeholders such as
`[NOT SET]`, `[TEST PRICE]` and `[RETENTION RULE]`.
