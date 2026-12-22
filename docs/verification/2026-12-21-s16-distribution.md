# Session 16 distribution verification

Base revision `dc725729`. #994, #898 and #995 are merged. The three Session 16 draft branches combine in a scratch checkout with zero conflicts. The REST schema is `docs/api/v2/openapi.json` and the MCP schema is `docs/api/v2/mcp-tools.schema.json`. The MCP tests compare the three shared operations against both documents.

| Check | Observed |
| --- | --- |
| Ratings v2 and developer keys | 64 and 43 checks passed |
| MCP server, portfolio, host and desktop client fixtures | 60, 42, 33 and 17 checks passed |
| Batch, event and embed fixtures | 63 checks passed, including 280 px and 390 px Chromium retraction checks |
| Offline packet and cross-channel fixture | 27 and 30 checks passed |
| End-to-end usage and connector fixture | 67 checks passed, 14 qualification gaps |
| Usage billing and ledger | 94 and 65 checks passed |
| S36 integration seam | 39 checks passed, nine documented gaps, zero failures in default mode |
| Local developer sandbox | Keyboard lifecycle and reflow checks passed at 320, 390 and 1,440 CSS pixels |

The usage fixture confirms a specific quote and records the price-book revision at settlement. Replays of a confirmed callback and reversal do not create extra captures or credits. The reference MCP client confirms consent for the selected book, reads the fixture, and receives a refusal on its next read after revocation. A separate grant keeps its access.

The initial full runner passed 427 of 428 suites. The changelog suite identified an incorrect issue reference in the draft note. The corrected note and the combined drafts passed the standalone changelog checks. The separate legacy `security-authz-sharing` fixture terminates on the same outdated plan expectation on the base revision.

The owner record in #200 still controls file ownership and durable binding registration. OAuth activation, external host compatibility, user-facing export wiring and channel reviewer sign-offs remain pending.
