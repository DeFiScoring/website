# Launch decisions: portfolio, Pro report, news, paid agents, connectors (#873)

Prepared 2026-12-16; permission reconciliation 2026-12-21 against main `dc725729`. Machine-readable source: `launch-matrix.json`. Its integrity is checked by `test/launch-matrix.mjs` (including per-permission and no-release checks).

**No row is approved.** Each row is decided by the owner on its own evidence. The core portfolio does not wait for pricing, news licensing, hosted-model quality or third-party hosts.

| Row | Flag | Main blocker | Rollback |
|---|---|---|---|
| Core portfolio | `pi_core` (proposed) | Private routes #255 and #745, a migration slot, #833 evidence, and real device checks | Turn the flag off; data is kept |
| Pro report | `plan_rights_v2` (proposed) | #871 builder and exports. The public pricing table still lists PDF on Plus | Turning the flag off restores the public rights |
| News: internal display (metadata) | proposed | Explicit source licence (#853–#855) | Hide source cards |
| News: derived summary | proposed | Summary rights distinct from display | Hide summary; separately permitted metadata only |
| News: model ingestion | proposed | Model-input rights and paid-analysis gate | Exclude text and mark analyst unavailable |
| News: quote | proposed | Explicit quotation rights, attribution and audience | Hide quote |
| News: redistribution | proposed | Explicit external-output right and audience | Deny external delivery; keep permitted internal history |
| gpt-oss-20b / 120b routes | `qualified=false` | Licence read and an owner-approved pilot. The live evaluation arms have not been run | Deterministic output only |
| Billing settlement | collection disabled in code | Settlement terms, the DO binding (S03) and a backup drill | `collection_disabled` |
| Scheduled review | proposed | The paid-analysis gate | Pause every schedule |
| ChatGPT / Claude / local MCP | proposed per host | OAuth server, MCP deploy and real-account tests | Revoke grants |
| Offline file | proposed | #833 frames and the issuer-signing decision | Remove the option; files already exported cannot be recalled |

The five permissions match `USES` in `assets/js/pro/news-sources.js`. No right is inherited from another, including metadata display. The prior S18 draft remains a historical verification record; these launch decisions are separate from #834's class and product gate matrix. Every approved purpose is null and every release is false until the owner decides.

**Paid analysis stays disabled** until six conditions are met. Each one is false today, and the JSON records the evidence for each:
- authoritative receipts;
- rights;
- verified journal recovery;
- authorized settlement;
- explicit price acceptance;
- documented quality benefit.

The panel must show both a 5 pp task improvement and a 15% cut in review time. Neither has been measured.

**Studies.** Four studies are recorded with their targets (10/12 in 45 s, 5/6 in 3 min, 3/4 integrators, panel review time). None has been run, and recruiting needs approval.

**Release blockers.** Any of these blocks the affected release:
- a mistaken reading of cross-account collateral;
- a hidden cost;
- an unauthorized disclosure;
- false assurance.

A positive research result is not deployment approval.

**Synthetic core demo.** It finds the breached scope W2 (HF 0.8000, deficit 500.00) and a flow-adjusted P&L of 150.00. It runs with no external call, no inference and no assistant. When a wallet source is missing, the view stays incomplete, so no live-data claim is made and nothing falls back to external data.
