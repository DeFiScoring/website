# N3 Portfolio events evidence

[Issue #855](https://github.com/DeFiScoring/website/issues/855) · [Review matrix #833](https://github.com/DeFiScoring/website/issues/833) · Source-admission base [#1293](https://github.com/DeFiScoring/website/pull/1293)

The local Cloudflare Worker build uses simulated Book North data and a mocked solo Pro owner. The browser runs with `pro_shell` and `pro_reports` enabled for the working journey and uses the default flags for the disabled state. The entry is Portfolio Heatmap → Portfolio events at `/dashboard/dossiers/#news`. The incident links back to Portfolio. The local report returns to the same incident and selected sample through browser Back.

The editable frames are the [Dossiers markup and styles](../../../../dashboard/dossiers.html), [incident interactions](../../../../assets/js/pro/dossiers-app.js), [incident calculations](../../../../assets/js/pro/news-impact.js) and [dated source and book fixtures](../../../../assets/js/pro/news-samples.js). The [browser runner](test-events.cjs) captures those frames from the built route.

## Frames and states

| Frame | State and observed behavior |
| --- | --- |
| [N3 Entry · 390×844](evidence/N3-Entry-390.png) | Book North, wallet aliases, observation cutoff and source selection. The Back to Portfolio link returns to the heatmap. |
| [N3 Phone · 390×844](evidence/N3-Phone-390.png) and [N3 Desktop · 1440×900](evidence/N3-Desktop-1440.png) | The issuer and independent observation appear in stacked cards on phones and adjacent cards on desktop. Unconfirmed figures, withheld text and different measurement windows have text labels. |
| [N3 Reflow · 320×568](evidence/N3-Reflow-320.png) | The same comparison at the narrowest viewport. The runner also opens the evidence details and doubles the panel text at all seven widths. |
| [N3 Impact · 1440×900](evidence/N3-Impact-1440.png) | Effective changes and proposed impacts remain separate. The lending position shows both routes and counts once. |
| [N3 Challenge · 390×844](evidence/N3-Challenge-390.png) | The dated claim and revision are bound to one local case. Escape returns focus to the challenge button. Reopening the dialog shows the same case. |
| [N3 Correction · 390×844](evidence/N3-Correction-390.png) | One dated correction links the draft, approved version and permitted result. Restricted replay is revoked. The governance disclosure contains proposed, voted and executed dates. |
| [N3 Missing source · 390×844](evidence/N3-Missing-390.png) | Removing the issuer replaces its comparison figure with “No source” and withdraws its impact and correction details. The selector remains focused and lets the tester choose another sample. |
| [N3 Empty · 390×844](evidence/N3-Empty-390.png) | No admitted news. The news attachment action is disabled and deterministic Reports remains reachable. |
| [N3 Report · 390×844](evidence/N3-Report-390.png) | The local preview contains the dated, redistributable chain record. Browser Back restores `/dashboard/dossiers/?news=onchain#news`. |
| [N3 Interrupted · 390×844](evidence/N3-Interrupted-390.png) | Blocked session storage produces a status message, creates no draft and leaves Portfolio events open. |
| [N3 Denied · 390×844](evidence/N3-Denied-390.png) | The disabled build omits the incident view and app script. The direct URL links back to Portfolio, where the preview entry is absent. |

## Redacted fixture results

| Inputs | Expected | Observed |
| --- | --- | --- |
| SYNUSD, Wallet A USD 1,000, Wallet B USD 500 lending through direct and vault paths | Count the lending position once and exclude the expired dependency. Apply the admitted 0.95 factor only at the effective time. | Exposure USD 1,500. Values move to 950 and 475 in the admitted fixture. Protocol HF moves 1.4000 → 1.3300 when the fixture specifies SYNUSD as its HF basis. Missing values remain unpriced. |
| Issuer notice, one syndicated copy, chain receipt and wire rumor | The notice and copy share a root. A rumor or editorial change leaves valuation and HF unchanged. | Two independent observations support the issuer fixture after collapsing the copy. The rumor shows unchanged values and the editorial unit case applies no change. |
| Issuer USD 1.00 and a venue instantaneous low of USD 0.87 | Distinguish the issuer’s unconfirmed figure from the independent observation and retain separate first-observation and publication times. Withhold the issuer quote. | The phone and desktop show both dated figures and price definitions with a different-window notice. The quote is absent from the rendered page. |
| Correction `corr_1` at `2026-12-10T09:00:00Z`, two assistant uses, draft and approved records | Flag the draft, link the approved history and permitted result, revoke restricted replay and keep links idempotent. | The dated timeline shows all four dispositions. The approved body is unchanged. A retry adds no duplicate. The erasure-required unit case retains a minimal receipt and revokes replay. |
| Retired source, empty state and interrupted handoff | Withhold restricted material and keep the paths to monitoring and deterministic reports. | The removed source contributes no effective impact. The fixture exposes its no-news monitoring state. The opened report retains approved chain evidence and omits the restricted issuer impact. |

## Verification and limits

- Chromium 156 passed at 320, 360, 375, 390, 430, 768 and 1440 CSS pixels. The runner tested 200% panel text, a separately scrollable source table and reduced-motion emulation.
- Keyboard checks covered the Portfolio link, Home and Left on the tab list, visible evidence focus, Enter on disclosures and the challenge, and Escape focus return. The report test verified that the selected sample survives Browser Back and that interrupted storage leaves no handoff.
- The Pro shell browser suite passed 159/159, the news suite passed 89/89, the sealed-cutoff suite passed 51/51, the challenge journey passed 66/66, correction cases passed 45/45, and Pro reports and acceptance passed 140/140 and 117/117. A combined rehearsal with [#1294](https://github.com/DeFiScoring/website/pull/1294) passed 100/100 news checks, all 15 replay cases and the incident browser journey.
- The cutoff integration test feeds the real sealed browser projection into the incident and report models and confirms that a later observation stays out. The browser route uses a fixed sample cutoff through the same model. The incident builds on the [#847 cutoff contract](https://github.com/DeFiScoring/website/issues/847), [#854 lineage grouping](https://github.com/DeFiScoring/website/issues/854) and [#752 challenge and correction vocabulary](https://github.com/DeFiScoring/website/issues/752).
- Real portfolio entitlements and authenticated #847 calls, durable challenge submission, actual monitoring, physical iOS and Android devices, screen readers, native browser zoom, network loading and offline recovery, and PDF printing are untested. The browser challenge is local to the page. The existing report preview wraps its evidence ID and column labels at 390px. Production flags remain disabled.

Run from the repository root with the local build dependencies and Chromium installed.

```sh
DEFI_NET_GUARD=enforce node --no-warnings --import ./test/lib/net-guard.mjs docs/design/issue-713/portfolio-events/test-events.cjs --capture
```
