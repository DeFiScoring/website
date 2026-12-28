# Analysis Studio · #865

The editable phone and desktop frames use the shared #716 palette, labelled status treatments and evidence vocabulary. This studio is a research prototype. A standalone preview and the Chromium evidence are built from the same HTML, CSS and controller. The prototype uses the #862 plan compiler, the #860 quote and confirmation functions, and #864 decisions generated from a typed ledger at build time. The hosted service and acceptance record stay inside the synthetic fixture.

```sh
node scripts/analysis-studio-preview.mjs /tmp/analysis-studio
```

Open `standalone.html` in the output folder. The built file is self-contained. For development, the matching `index.html`, script and styles can be served from that same folder on localhost. The product page `/dashboard/analysis/` uses the same controller, view and styles (`assets/js/pro/analysis-studio.js`, `analysis-studio-view.js`, `assets/css/analysis-studio.css`) behind the `analysis_studio` flag, which is off. It offers the included calculation only: it cannot quote, start or charge a hosted run.

## Frames and entry paths

| Frame | Size | Evidence |
| --- | --- | --- |
| `865-phone` | 390×844 | Included calculation and scope before scrolling. [Phone](frames/865-phone.png) |
| `865-keyboard-reflow` | 320×308 of the 320×568 frame | Hosted quote with reduced viewport height to emulate an open keyboard. [Reflow](frames/865-keyboard-reflow.png) |
| `865-phone-interrupted` | 390×844 | Return to the existing run after interruption. [Interrupted](frames/865-phone-interrupted.png) |
| `865-phone-review` | 390×844 | The same disputed values present in the desktop review. [Phone review](frames/865-phone-review.png) |
| `865-phone-zoom` | 320×568 at 200% root text size | Included position result after scaling text. [Zoom](frames/865-phone-zoom.png) |
| `865-desktop`, `865-desktop-review` | 1440×900 | Setup beside the deterministic result, with linked disagreement and receipt. [Desktop](frames/865-desktop.png) · [Desktop review](frames/865-desktop-review.png) |

Start from Book North, isolated position P-02, governance event E-04, reconciled flow group F-07, or report draft R-16. Choose **Analyze** and use the labelled back link to return to the same entry. The current run can be reopened by reference after leaving or reloading that entry. A supported claim pinned in the Studio also appears in the report-draft fixture with its evidence.

| Fixture role and entitlement | Available actions |
| --- | --- |
| Member with the fixture hosted allowance | Included calculation, hosted quote and confirmation, cancel and resume, view connected scope, pin verified evidence |
| Member without hosted allowance | Included calculation and view connected scope |
| Read-only viewer | Included calculation and read results for the fixture. Payer switching, hosted confirmation, cancellation and pinning are unavailable. |

## Fixture and recovery results

The evidence cutoff is 2026-12-15 12:00 UTC for Book North, View 07. The separate Aave V3 Core loans have health factors 1.2500 and 0.8000 before the shock and 1.0625 and 0.6800 after a −15% collateral shock. P-03 remains unknown because its price is missing. Reconciled flow F-07 reports $17.40 net P&L with a $200 internal transfer excluded. The review shows the ledger-supported 0.8 and the contested 0.95 together. The mock panel shows an estimate of $0.00176 and a hard maximum of $0.00576. One explicit confirmation settles at $0.00132 for the accepted tasks and releases $0.00444 of the simulated hold.

| State | Expected and observed result |
| --- | --- |
| Included | A keyboard user runs the −15% shock without entering a payment method or configuring an assistant. |
| Quote and progress | Scope, cutoff, payer, disclosed fields, estimate and maximum are visible before confirmation. The run then reports queued, running and terminal specialist states. |
| Connected | The independent read-only option lists the fields a client could receive. No connection is made. |
| Canceled | The fixture releases the full hold. The back link returns to the entry. |
| Left or interrupted | The existing reference reopens after navigation or reload. A status check advances the same run. |
| Expired quote | A new quote is available. The separate confirmation is still required. |
| Denied source | The member can explicitly request a new quote with the source task omitted. |
| Stale revision | A stale quote cannot start. Refreshing the plan shows View 08 with no new spend. |
| Rejected synthesis | The Studio keeps the deterministic result, waives the run and offers no pin action for the rejected output. |
| Hosted unavailable | The included calculation remains reachable. |

## Verification

The Chromium suite checks all seven gate widths, keyboard focus and target size at 320px with reduced height, contrast for labels, the primary action and focus ring, and 200% text at 320px. Every browser request is constrained to the loopback fixture server. The [supplemental release-gate row](ui-gate.json) records candidate evidence without changing the implementation, reviewer or release stages.

```sh
CHROMIUM_PATH=/usr/bin/chromium DEFI_NET_GUARD=enforce \
  node --import ./test/lib/net-guard.mjs test/analysis-studio.mjs
```

Set `ANALYSIS_STUDIO_FRAMES` to an output directory to regenerate the PNGs. Physical iOS Safari and Android Chrome, assistive technology, live entry routes and session authorization, live providers, payment settlement, and release sign-off remain unrun.
