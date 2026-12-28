# Issue #713 · pass 5 · gap closure for #716–#722, #724, #725, #728

Session DFS-20261218-S05 · branch `claude/great-pascal-72elqk`

Numbered pass 5 because `pass4/` belongs to session S06 (PR #991), which was opened first. The two
passes cover different issues and share no boards.

Research prototype · simulated data. These are design sources, not product code. Nothing here is
wired to a backend, connects a wallet or triggers a financial action. **Nothing has been tested with
people, devices or assistive technology.** Every outcome below is a design-review and scripted-browser
result only.

- **Canvas (editable):** [DeFi Scoring #713 pass 5 · DFS-20261218-S05](https://claude.ai/artifact/WwbTwofCwtJLwZpPW23py2).
  Jump to a board with `#artboard-<ID>`, for example `#artboard-P04_320`.
- **Prototype pages:** `prototype/713/pass5/<ID>.html` (built by `scripts/build-prototype-713.mjs`).
  Every page has a **State** select, and `?scenario=<state>` opens it in that state.
  The boards here were changed on 24 December 2026 (P00, P01, P02, P06) and 26 December 2026 (P09); the Claude Design canvas still holds the earlier version.
- **Screenshots:** `evidence/` (390 × 844, 320 × 568, 1440 × 900, plus key states).
- **Tests:** `node scripts/build-prototype-713.mjs && node test/prototype-713-pass5.cjs`.

Pass 5 does not replace passes 1–3. It adds boards only where the 2026-12-16 review
(`../review-2026-12-16.md`) and the coverage map found a gap, and it reuses their fixture
(Book North C-017; P-01, P-02, P-03; EX-103, EX-104; INC-7). It does not duplicate Session 04's
product implementation: no product route, Worker or site page was changed.

## Boards

Every brief has a phone board at 390 × 844 (`Pxx`), a reflow board at 320 × 568 (`Pxx_320`) and a
desktop board at 1440 × 900 (`Pxx_1440`). P00 also has 430 and 768. Canvas pages: phone, reflow,
desktop, system. `Main` is the hub.

| ID | Issue | Closes |
|---|---|---|
| P00 | [#716](https://github.com/DeFiScoring/website/issues/716) | One shell, state vocabulary and fixture for every board; fixture viewer with six variants; suppression of current results from 12:02:00 UTC; breakpoint check at 320/390/430/768/1440 |
| P01 | [#717](https://github.com/DeFiScoring/website/issues/717) | Landing + sample portfolio; variant B (`?scenario=variantB`) for the 5-second test; sample labelled as sample everywhere |
| P02 | [#718](https://github.com/DeFiScoring/website/issues/718) | Five-tab phone nav (Overview, Positions, Alerts, Reports, More), route map incl. 10 RWA modules, deep links that keep filter and sort, first-run scope (U038), dismiss/reopen, cancelled wallet link keeps filter and focus, watch-address validation (format, duplicate, unsupported chain). PhoneNav keeps `?scenario=` |
| P03 | [#719](https://github.com/DeFiScoring/website/issues/719) | Watchlist "what changed since you last looked" with a clock, unknown positions kept in the list (never zero), all-clear and returning states, summary vs exposure ordering |
| P04 | [#720](https://github.com/DeFiScoring/website/issues/720) | Health factor and liquidation sensitivity: 0 / −15 / −20 / −20.01 / −25 %, $ margin, pinned comparison card, multi-leg and missing-price variants, zero debt, accessible chart with table equivalent |
| P05 | [#721](https://github.com/DeFiScoring/website/issues/721) | Alert rules, duplicate merge, silent-feed interruption, escalation with **reassign** (missing in pass 1–3), acknowledgement timestamps, EX-103 retraction linked to EX-104 |
| P06 | [#722](https://github.com/DeFiScoring/website/issues/722) | Score scales (no "credit score"), missing inputs, "why did this change" evidence table with hash/digest, method version |
| P08 | [#724](https://github.com/DeFiScoring/website/issues/724) | Pro report journey: template → sections (reorder) → as-of → preview → CSV/JSON on device (+ print). **Template gallery (U068) closed.** Exceptions-only packet; client issue needs a reviewer; no AI tokens needed anywhere |
| P09 | [#725](https://github.com/DeFiScoring/website/issues/725) | Plan boundaries on mobile from the live pricing facts; what Pro gives vs Plus; denied state says only the account owner can change the plan and comparison stays available |
| P13 | [#728](https://github.com/DeFiScoring/website/issues/728) | Discovery index (synthetic 25-asset cohort), comparable peers with rejected peers and reasons, point-in-time ranking (Nov cutoff keeps delisted SA19), deep-linkable records (R13), focus returns to the row, filters kept, saved filters |

## Route map (from P02)

It lists every destination in the product's sidebar (`_data/nav.yml`); the test compares the two.

| Path | Proposed entry | Minimum role | Flag | Back |
|---|---|---|---|---|
| `/dashboard/` | Overview | Member | — | top level |
| `/dashboard/watchlist/` | Positions › Watched | Member | — | Positions |
| `/dashboard/portfolio/` | Positions › Heatmap | Member | — | Positions |
| `/dashboard/flows/` | Positions › Flows | Member | `pro_shell` | Positions |
| `/dashboard/alerts/` | Alerts | Member | — | top level |
| `/dashboard/inbox/` | Alerts › Risk inbox | Member | `pro_shell` | Alerts |
| `/dashboard/reports/` | Reports | Pro | `pro_reports` | top level |
| `/dashboard/workspace/` | Reports › Workspace | Member | `pro_shell` | Reports |
| `/dashboard/dossiers/` | Reports › Dossiers | Member | `pro_shell` | Reports |
| `/research/review/verify/` | Reports › Verify a report | Visitor | `research_entry` | Reports |
| `/research/` | More › Research › Asset index | Visitor | `research_entry` | More › Research |
| `/research/changelog/` | More › Research › Changelog | Visitor | `research_entry` | More › Research |
| `/research/watchlists/` | More › Research › Asset watchlists | Member | `research_entry` | More › Research |
| `/research/views/` | More › Research › Saved views | Member | `research_entry` | More › Research |
| `/dashboard/score/` | More › Research › Wallet scoring | Member | — | More › Research |
| `/dashboard/audits/` | More › Research › Audit directory | Member | — | More › Research |
| `/dashboard/risk-profiler/` | More › Research › Risk tools › Risk Profiler | Member | — | More › Research |
| `/dashboard/risk-chatbot/` | More › Research › Risk tools › AI Risk Advisor | Member | — | More › Research |
| `/dashboard/scanner/` | More › Research › Risk tools › Wallet Scanner | Member | — | More › Research |
| `/dashboard/approvals/` | More › Research › Risk tools › Token Approvals | Member | — | More › Research |
| `/dashboard/rwa-asset-score/` | More › Research › RWA › RWA Asset Risk Score | Member | — | More › Research |
| `/dashboard/rwa-chatbot/` | More › Research › RWA › AI RWA Advisor | Member | — | More › Research |
| `/dashboard/portfolio-rwa-exposure/` | More › Research › RWA › Portfolio RWA Exposure | Member | — | More › Research |
| `/dashboard/issuer-due-diligence/` | More › Research › RWA › Issuer Due Diligence | Member | — | More › Research |
| `/dashboard/custody-por/` | More › Research › RWA › Custody & PoR | Member | — | More › Research |
| `/dashboard/legal-compliance/` | More › Research › RWA › Legal & Regulatory | Member | — | More › Research |
| `/dashboard/liquidity-redemption/` | More › Research › RWA › Liquidity & Redemption | Member | — | More › Research |
| `/dashboard/oracle-integrity/` | More › Research › RWA › Oracle & Data Integrity | Member | — | More › Research |
| `/dashboard/yield-risk-adjusted/` | More › Research › RWA › Yield & Risk-Adjusted | Member | — | More › Research |
| `/dashboard/audit-toolkit/` | More › Research › RWA › Audit & Export Toolkit | Member | — | More › Research |
| `/methodology/` | More › Methodology | Visitor | — | More |
| `/pricing/` | More › Plans | Visitor | — | More |
| `/dashboard/settings/` | More › Settings and Connections | Member | — | More |
| `/account/` | More › Settings › Account | Member | — | More › Settings |
| `/account/privacy/` | More › Settings › Privacy | Member | — | More › Settings |
| `/dashboard/usage/` | More › Settings › Usage and AI costs | Member | `pro_shell` | More › Settings |
| `/dashboard/report-issue/` | More › Report an issue | Member | — | More |

Deep link shape: `/app/positions?book=C-017&view=<filter>&sort=<sort>[&state=<state>]`.
Back from any record returns to the list with filters and focus kept.

The P02 pages keep the same choices in their own address (`?view=`, `?sort=`, `?scenario=`, `?welcome=`,
`?start=dismissed`), so Back, reload and a copied link reopen the same screen. An unknown value opens the
default view. A typed address or search is never put in the address.

## State table (every board)

Label and symbol always appear together; colour is never the only signal.

| State | Symbol · label | What the screen says | What may still be relied on | Action |
|---|---|---|---|---|
| loading | ◌ Loading | Reading the fixture; no figure until it resolves | Nothing from an earlier reading stays on screen | — |
| empty | ∅ Nothing to show | Nothing exists here yet | Empty is observed, not zero | Open the sample book |
| partial | ◐ Partial | 1 of 3 assessed; P-02 price missing since 11:58:00; P-03 Base unsupported | P-02/P-03 stay listed, never zero | — |
| stale | ⏱ Stale | Nothing newer than 12:00:00 (block 24,000,000); current results hidden from 12:02:00 | Historical readings with their date | — |
| denied | ⊘ Not permitted | Role cannot open this view for this book | No other book/client/position details shown | Return to Overview |
| offline | ✕ Offline | No connection; nothing sent | Input kept on this device | Try again |
| error | ! Something went wrong | Render failed (simulated); not a risk event, not zero | Last good: P-01 HF 1.25 at 12:00:00 | Retry |
| retry | ↻ Recovered | Retried 12:03:40 and loaded | Fixture reading 12:00:00 | — |

Board-specific extras: P01 `variantB`; P03 `allclear`, `returning`; P08 `expired` (review link
expired); P13 `flag` (discovery flag off → the existing asset index at `/research/` is offered instead).
Interrupted journeys: P02 cancelled wallet link, P05 silent feed, P08 offline export (input kept).

## Component specifications

| Component | Spec |
|---|---|
| Shell header | h1, "Research prototype · simulated data", chain·market label, **State** select (labelled) |
| Tab bar (< 1024) | 5 tabs, 56 px tall, each ≥ 44 × 44, `aria-current="page"` + underline + colour |
| Rail (≥ 1024) | 236 px; primary 5 then "Inside More" group |
| State block | `role="status"`; symbol + label + what + rely + one action; focusable heading |
| Segmented buttons | `aria-pressed`; pressed = filled + weight, not colour alone |
| Evidence table | caption, `scope` headers, horizontal scroll container at 320 (no page overflow) |
| Pinned comparison card | pinned scenario stays when inputs reset; shows delta in HF and $ |
| Chart | SVG with `role="img"` + text summary + table equivalent; threshold line labelled in text |
| Units | Always `$`, `%` or HF with 2–4 decimals; "unknown, not zero" for missing |

Tokens: values from open PR [#912](https://github.com/DeFiScoring/website/pull/912) (#533) — bg
#0a0a0a / #0f0f14 / #14141c, text #e8e8f0, accent #00f5ff, warning #facc15, ok #2bd4a4;
comparison purple #C084FC (lightened from #a855f7 for contrast).

## Keyboard and focus

- Tab order follows reading order; every control has a visible 2 px focus ring.
- Opening a sheet/dialog moves focus to its heading; closing returns focus to the opener
  (P02 watch, P02 wallet link, P05 reassign, P13 record → row).
- Reorder (P08) keeps focus on the moved section's enabled button at list ends.
- No keyboard traps. Escape-to-close is not built in the boards; implementations should add it.

## Implementation acceptance criteria

1. Every route in the map renders the 8 states above with the same symbol+label vocabulary.
2. No page overflows horizontally at 320 × 568; tables scroll inside their own container.
3. Missing values render "unknown, not zero" and are excluded from totals with "N of M assessed".
4. P-01 at −15 % shows HF 1.0625 and $500.00 margin; at −20 % HF 1.00 labelled "at threshold";
   −20.01 % notes that 0.9999 rounds to 1.00 and is below threshold.
5. From 12:02:00 UTC with no new observation, current results are hidden and history is dated.
6. Deep links restore book, view, sort and state; back restores filters and focus.
7. Cancelling a wallet link signs nothing, keeps filter/sort and returns focus to "Link a wallet".
8. Alert duplicates merge; a retraction links to its replacement; reassign records who and when.
9. Report creation → preview → CSV/JSON works on device without any AI token; Preview is above
   the fold at 390 × 844; exceptions-only output states "Not a complete assessment".
10. Rankings use point-in-time membership; peers missing required inputs are not ranked and the
    reason is shown.
11. Copy passes `docs/claims-register.json` (no "real-time", "credit score", "SLA", "all chains").

## Verification (this session)

| Check | Result |
|---|---|
| `node test/prototype-713-pass5.cjs` (33 pages × every state: no unresolved `{{`, no overflow, every button clicked, no script errors; 31 behaviour checks) | 130 passed, 0 failed |
| `node test/prototype-713.mjs` | 10/10 passed |
| Claims scan of pass-4 sources and pages | 0 hits |
| Canvas render check (all 33 boards at their sizes) | renders; console shows SVG attribute warnings while placeholders stream (charts correct once loaded) |
| People, devices, screen readers, 5-second / first-click tests | **Untested** |

## P09 frames and results (#725)

Frame IDs: `P09` (390 px, also checked at 360), `P09_320` and `P09_1440`. Entry: **Plans** inside More. Back from a
refused change returns to the comparison. Loading, empty, partial, stale, offline, error and retry follow the state
table above.

| Check | Observed | Frames |
|---|---|---|
| Two plans | Pro beside Plus or Enterprise, with no sideways scroll at 320 and 360. Planned Enterprise items are marked. Renewal terms are under the disabled **Choose a plan**. Client review and signed issue are a separate permission. | [390](evidence/P09.png) · [320](evidence/P09_320.png) · [320 Enterprise](evidence/P09_320-enterprise.png) · [360 Enterprise](evidence/P09_360-enterprise.png) · [1440](evidence/P09_1440.png) |
| Downgrade | Opened with Tab and Enter. No wallet or history is deleted, and reports already made stay readable and exportable. | [390](evidence/P09_390-downgrade.png) · [1440](evidence/P09_1440-downgrade.png) |
| Allowance | Used up: no overage is charged. Not loaded: unknown, not 0, until the retry. | same frames, further down |
| Not the owner | The plan cannot be changed; comparing still works. | [320](evidence/P09_320-scenario_denied.png) |

`node test/prototype-713-pass5.cjs --shots <dir>` repeats the checks and the frames.

## Excluded

Real wallets, signatures, prices or trades; product implementation (Session 04); billing; the PDF
file itself; AI report drafting.

## Outstanding dependencies

- PR #912 tokens not merged; boards use its values literally.
- D2 is settled by the published plan table: Pro and above export personal reports as PDF, CSV and JSON on the device; the separate "PDF report export" is part of Plus and Enterprise. P09 says so (26 December 2026). `pro_reports` is the one switch for personal reports (owner decision R1).
- D1: book metadata a viewer role may see on denial.
- Research flag name for `/research/` not set; draft retention period and FX source are `[NOT SET]`.
- `test/claims-register.mjs` fails repo-wide on pre-existing pass 2/3 and site copy (not pass 5).
- Moderated research (`../moderated-test-protocol.md`) not run.
