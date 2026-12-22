# U1 Plan rights and usage evidence

[Issue #856](https://github.com/DeFiScoring/website/issues/856) · [Review matrix #833](https://github.com/DeFiScoring/website/issues/833) · Base `a1f015af`

The rehearsal uses synthetic Book North data and a mocked solo Pro owner. Dashboard → Usage and AI costs opens `/dashboard/usage/`. The enabled build uses `pro_shell` and `pro_reports`. A second build exercises usage with reports disabled. The default build keeps the current Plus and Enterprise PDF row, and the usage route links back to Dashboard. Account types in the preview are sample rights comparisons. They do not change the signed-in account or billing fixture.

Edit the [usage markup](../../../../dashboard/usage.html), [interactions](../../../../assets/js/pro/usage-app.js), [Worker plan decisions](../../../../worker/lib/plan-rights.js), [capacity transition](../../../../assets/js/pro/wallet-capacity.js), [pricing comparison](../../../../pricing/index.html) or [fixture generator](../../../../scripts/usage-sample.mjs). The [browser runner](test-plans.cjs) captures the live local route.

## Frames and states

| Frame | State and observed behavior |
| --- | --- |
| [U1 Phone · 390×844](evidence/U1-Phone-390.png) · [U1 Desktop · 1440×900](evidence/U1-Desktop-1440.png) | Pro membership, linked and watched limits, legacy daily explanations, personal reports and the disabled checkout boundary. The account selector compares six entitlement samples. |
| [U1 Reflow · 320×568](evidence/U1-Reflow-320.png) · [U1 Two plans · 320×568](evidence/U1-Two-Plans-320.png) | The usage panel fits at the narrowest viewport. Pro and Plus fit side by side in the existing two-plan picker. |
| [U1 Selection required · 390×844](evidence/U1-Selection-390.png) · [U1 Downgrade · 390×844](evidence/U1-Downgrade-390.png) | An empty selection blocks the preview and focuses the first wallet. Selecting exactly three exposes both active links and links retained in history. Schedules above the linked or watched limit pause. |
| [U1 Zero balance · 390×844](evidence/U1-Zero-390.png) | Hosted AI is unavailable. The included calculation is selectable with no charge or run receipt. |
| [U1 Report · 390×844](evidence/U1-Report-390.png) | A Pro owner with zero hosted balance and no reviewer seat saves and reopens a local report, requests PDF printing and downloads CSV and JSON. Browser Back returns to `/dashboard/usage/?scenario=none`. |
| [U1 Report viewer · 390×844](evidence/U1-Restricted-390.png) | Payer statement, ceiling and hosted purchase actions remain unavailable. The viewer sees an explanation. |
| [U1 Flag off · 390×844](evidence/U1-Denied-390.png) | The direct route has a return link. The disabled build omits the usage script and sidebar entry. |

## Redacted inputs and results

| Fixture | Expected | Observed |
| --- | --- | --- |
| Free, Pro, Plus, Organization, expired and restricted | Plan preview agrees with the Worker capability resolver for new personal report actions. Anonymous public exports retain access. | All six cases matched. Free, expired and restricted cannot create new Pro reports. Expired accounts keep already authorized local work. |
| USD 0 hosted balance, no reviewer seat | Solo Pro can create and save a personal report, reopen its draft and export the three formats. | The mocked Pro browser journey saved and reopened the report. PDF invoked the print stub, and report CSV and JSON downloaded. |
| Pro 20 explanations per day, exhausted and unavailable counters, separate hosted quote | Daily usage stays in the legacy counter. Hosted AI needs an explicit opt-in and accepted price. A calculated scenario, cached result, alert, read-only MCP request or local file uses zero paid inference tokens. | Legacy denial stayed in the legacy category. Browser opt-in left price acceptance disabled until the separate confirmation. The zero-balance state selected the included calculation without an AI receipt. |
| 10 linked wallets, 60 watched wallets, and three active schedules | Plus renewal keeps all ten links. Pro downgrade requires a retain list of three, pauses excess work and keeps history. Cancellation retains one selected link and up to five watches. | Renewal retained 10 links and 60 watches. Downgrade kept 3 links and 50 watches, retained 7 inactive links and paused work for Wallet 08 and Watch 56. Cancellation kept 1 link and 5 watches. The overlapping-wallet regression also paused the excess linked schedule when a watched membership remained active. |
| Flag off, enabled report preview, and checkout unresolved | Maintain the public Plus PDF row. Use the enabled Pro report hints only in the report preview. Separate the monthly plan, API quota, legacy explanations, metered runs and MCP host fees, with payments disabled. | Both build states matched. The unavailable invoice amount stayed unknown. The guarded browser observed no checkout, billing or hosted-inference calls. |

## Verification and limits

- The complete journey passed in Chromium at 320, 360, 375, 390, 430, 768 and 1440 CSS pixels, including 200% plan text. The runner verified the sidebar entry, keyboard focus, checkbox selection and report return with reduced-motion emulation.
- Plan rights 44/44, usage fixtures 46/46, usage browser 44/44, report API 26/26, Pro reports 140/140, Pro acceptance 117/117, product 148/148, usage ledger 65/65 and usage billing 94/94 passed.
- [#223](https://github.com/DeFiScoring/website/issues/223) and [#774](https://github.com/DeFiScoring/website/issues/774) provide the public-access and report capability contracts. The rehearsal reuses the [#743](https://github.com/DeFiScoring/website/issues/743) personal-report flow and [#817](https://github.com/DeFiScoring/website/issues/817) pricing comparison. The [#1024](https://github.com/DeFiScoring/website/issues/1024) count authority and [#543](https://github.com/DeFiScoring/website/issues/543) provider configuration decisions remain open.
- Real accounts, live membership changes, provider checkout and inference, PDF file output, physical iOS and Android devices, screen readers, native zoom, loading and offline recovery are untested. The build flags and production tiers retain their current values.

```sh
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs docs/design/issue-713/plan-rights/test-plans.cjs --capture
```
