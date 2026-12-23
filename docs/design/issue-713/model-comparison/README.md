# F3 · Model comparison workbench

Design evidence for #851 and the #833 UI gate. The [editable workbench](index.html) uses the existing [design tokens](../../../../assets/css/tokens.css), the Book North fixture from #716, and the landed [comparison](../../../../worker/lib/model-compare.js) and [loan health](../../../../worker/lib/loan-health.js) modules. Audited against `main` at `016a4a47`, including #917 and #1241.

## Frames

| Frame | Viewport | State |
| --- | --- | --- |
| [F3-Phone-390](evidence/F3-Phone-390.png) | 390 × 844 | Owner setup and as-of evidence |
| [F3-Results-390](evidence/F3-Results-390.png) | 390 × 844 | Owner results after running the selection |
| [F3-Reflow-320](evidence/F3-Reflow-320.png) | 320 × 568 | Setup and scope at the smallest width |
| [F3-Desktop-1440](evidence/F3-Desktop-1440.png) | 1440 × 900 | Side-by-side model results |
| [F3-Denied-390](evidence/F3-Denied-390.png) | 390 × 844 | Restricted viewer and safe return |
| [F3-Interrupted-390](evidence/F3-Interrupted-390.png) | 390 × 844 | Interrupted evaluation with selections kept |
| [F3-Incompatible-390](evidence/F3-Incompatible-390.png) | 390 × 844 | Named price-basis mismatch |
| [F3-Report-390](evidence/F3-Report-390.png) | 390 × 844 | Two report versions and their evidence digests |

The same HTML is editable at every width. From a local checkout with dependencies installed, serve the repository root on loopback, then open `/docs/design/issue-713/model-comparison/index.html`. Use `#portfolio` for the entry flow, `?role=viewer#report` for a denied deep link, and the fixture controls for mismatched or empty evidence.

## Role, entitlement and routing

| Surface | Fixture role and entitlement | Entry and return |
| --- | --- | --- |
| Portfolio and comparison | Pro owner of Book North C-017. Deterministic calculations are included. Paid interpretation is shown separately and disabled. | `#portfolio` → **Compare models** → `#workbench`. **Portfolio** returns to the entry control. |
| Pinned comparison report | Same Pro owner and book. Each saved comparison adds a version to the in-memory report. | **Add comparison to report** → **Open pinned report** → `#report`. **Back to comparison** returns focus to the report link. |
| Denied workbench or report | Restricted viewer. Client evidence and report versions are hidden. | A viewer opens the access notice and can return to the restricted portfolio entry. |

The existing product route references are `/dashboard/portfolio/` and `/dashboard/reports/`, with Pro reports behind `pro_reports`. The workbench is a local design fixture. Product routing, source admission, authenticated authorization and durable report writes remain untested.

## Redacted fixture and observed results

| Input | Expected | Observed |
| --- | --- | --- |
| Synthetic Book North C-017, membership revision 4, EX-104, 19 Dec 2026 12:00 UTC, block 24,000,000, USD oracle basis | Both models use one snapshot and input digest. A USD VWAP second run is incompatible. | Side-by-side results on matching inputs. The incompatible run names the price basis and shows no figures or pinnable result. |
| P-01, $12,500 gross collateral, $8,000 debt, 80% threshold. P-02 missing oracle. P-03 on Base. | $4,500 equity, 2.78× gross leverage and 64% LTV for P-01. One of three positions is computable. | Both exclusions remain visible with reasons in the evidence table. |
| Joint collateral −25%, debt +5%, depth $2,000 | $8,400 shocked debt, $2,000 depth used, $6,400 remaining shortfall. | Result includes driver, denominator, model version and baseline. The deterministic suite also verifies two positions consume one shared finite depth. |
| Separate illustrative loan pair. Example A LTV 64% and Example B LTV 40%. Example B loses 60% of collateral and has $500 of depth. | Example A ranks higher on baseline LTV. Example B has the larger stressed shortfall. | Table shows $6,400 versus $7,900 and explains the change in metric without combining ranks. |
| $1,040 start, $1,034 before a $500 external contribution, $1,534 next start, $1,557.40 close | +0.9397% time-linked return. The $1,034 valuation is a fixture assumption. | Same result and contribution label. The standalone suite refuses invalid bases and missing FX. |
| 32 synthetic closes yield 31 returns | Conditional tail needs 250 returns. | Unavailable result, reason displayed and report pin disabled. |
| Run, pin, change model, run and pin again | Zero inference. Version 2 leaves version 1 unchanged. | Inference counter stays at zero; version 1 retains its values and digest. |

## Interaction evidence

| State | Visible outcome | Tested path |
| --- | --- | --- |
| Loading and interrupted | Pending status replaces old numbers. Interruption keeps the model and scenario selections. | Keyboard starts and interrupts a run, returns focus to Run calculations, and retries. |
| Empty | No admitted positions. No calculated value or report pin. | Fixture controls switch back to matching evidence and retry. |
| Partial or unavailable | Missing oracle and unsupported chain are distinguished from insufficient return history. | Expand the position table, select conditional tail, and confirm saving is blocked. |
| Incompatible | The price basis mismatch is named. | Change the fixture to a matching basis and run again. |
| Access loss or denied deep link | Previous figures clear, and the restricted viewer gets a portfolio return link. | Switch role after a run and open the report as a restricted viewer. |
| Keyboard and responsive layout | Visible focus, logical reading order, native select controls and table alternatives. | Chromium at 320, 360, 375, 390, 430, 768 and 1440 CSS px. Checked 44 × 44 Run target, 200% CSS text-size simulation at 320, reduced-motion browser setting, and an automated axe scan of the main workbench and denied view. |

## Commands and remaining verification

```sh
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs docs/design/issue-713/model-comparison/test-workbench.cjs --capture
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/model-compare.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/flow-reconcile.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/loan-health.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/pro-acceptance.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/pro-reports.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/s18-pro-report-oracle.mjs
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs test/e2e-portfolios.mjs
```

The browser fixture uses installed Chromium or Playwright's Chromium, with `CHROMIUM_PATH` available to select a local executable. Its server allows only the prototype, shared assets and required local modules. Without `--capture`, it runs without rewriting frame images.

Deterministic model comparison passed 40/40, flow reconciliation 40/40, loan health 35/35, Pro acceptance 117/117, Pro reports 140/140 and the report oracle 79/79. The Worker-target build passed and excluded the docs workbench. The broader portfolio run passed 90/91 with seven gaps. Both #851 checks C15 and C16 passed. The unrelated known C05 membership failure is recorded in the [previous verification](../../../verification/2026-12-21-s17-model-comparison.md).

Physical devices, Safari, Android Chrome, screen readers, native browser zoom, print, a stale live feed, device offline recovery, production authentication and real report persistence were unrun. Chromium emulation is fixture evidence. Product release verification remains open in #833.
