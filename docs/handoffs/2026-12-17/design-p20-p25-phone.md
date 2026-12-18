# Design P20 and P25 phone boards: record (#735, #740)

**Session:** DFS-20261218-S16, branch `claude/nifty-feynman-6c7jb9`.
**Inputs:** the shared #713 fixture only (Book North, C-017, P-01/P-02/P-03, EX-104, hf-demo.1). No network, account, billing or personal data.
**What this is:** two design boards and a browser check of them. It is not product code, it does not show that a backend works, and it grants no release approval.

## Why these two issues

| Issue | State before this session | Taken? |
|---|---|---|
| #809–#815 | Claimed and delivered in DeFiScoring/website#917 (merged) | No |
| #735 P20 | 7 of 11 checks had only a desktop frame (U022, U025, U148, U149, U151, U152, U153) | Yes |
| #740 P25 | U187, U188, U189 and U191 had no phone frame. Self-promotion refusal and rollback comparison were desktop-only | Yes |
| #739 P24 | U177 and U183 are desktop-only. Coverage3 records the reason, and the prompt asks for higher-risk operations on desktop only. D8 (one test mode) is still open | No |
| #741 P26 | Needs the outputs of #740 and the coverage register in DeFiScoring/website#905 (open) | No, see dependencies |

## Frames added

| Frame | Size | Checks | Entry | Back path |
|---|---|---|---|---|
| `pass3/I20Settings` | 390×844 | U022 U025 U148 U149 U151 U152 U153 | pass 3 hub, "Settings, team and consent" | "← Settings" in each section; Hub link; links to `I20Phone` and `I20Desk` |
| `pass3/M25Review` | 390×844 | U186 U187 U188 U189 U190 U191 | pass 3 hub, "Model review" | Hub link; links to `M25Registry` (desktop) and `M25Phone` (other admin views) |

The built pages are `prototype/713/pass3/I20Settings.html` and `prototype/713/pass3/M25Review.html`. Each state opens directly with `?scenario=<name>`, so every state can be deep-linked.

## State table · I20Settings (#735)

| State (`?scenario=`) | What shows | Recovery |
|---|---|---|
| `list` (default) | Seven sections, each with a one-line status. Sync bar: "Synced at 12:33:05 UTC" | — |
| `loading` | "Loading your settings…" and placeholders. No values, so nothing reads as a default or zero | "Normal" |
| `error` | "Settings did not load". Nothing changed; device changes kept | Try again → list, "Loaded at 12:33:20 UTC" |
| `offline` | Sync bar shows offline. Changes are labelled "Queued offline · not sent" or "This device only · by design", never merged | Back online → Sync queued changes |
| `fx` | GBP rate from 08:00:00 UTC is stale: not converted, amounts stay **USD**, labelled USD. EUR at 0.9500 (12:00:00 UTC) gives EUR 11,875.00 / 7,600.00. CHF has no rate: USD. HF is never converted | Keep USD; choose EUR |
| `seats` | Owner at 5 of 5. "Send a new invitation" for expired INV-31 is disabled with the reason | Revoke pending INV-33 (with confirmation) → 4 of 5 → INV-34 sent → 5 of 5 |
| `invite-expired` | Invitee after sign-in: "This invitation expired on 10 Dec 2026". Nothing from the book is shown | Ask the Owner for a new invitation |
| `invite-seats` | Invitee: "No seat is free". Not added, nothing shown | "Seat freed": role checked again, then "Continue to Review queue · RV-21" |
| `consent` | Four receipts CR-201 to CR-204. Withdrawing one adds dated receipt CR-211 at the top. Offline, the withdrawal says "Not in effect yet" | Save the receipt to the device; sync |
| `export` | Included and excluded data. EXP-9 is built and saved to this device only. Offline: disabled with the reason | Reconnect |
| `delete` | Correction CQ-12 (queued offline). Deletion lists what is deleted and what is kept until [RETENTION END]. Disabled until acknowledged. DR-07 is "not immediate". It is never queued offline | Cancel within [CANCEL WINDOW] (placeholder) |
| `viewer` | Client viewer. Wallets and Team say "Not available to client viewers" and show no addresses, chains or people | Open reports shared with you (`V19Phone`) |

## State table · M25Review (#740)

| State (`?scenario=`) | What shows | Recovery |
|---|---|---|
| `review` (default) | hf-demo.1 approved vs hf-demo.2 proposed, side by side. The one changed outcome is flagged: live view stale 30 s sooner. Publisher 2 can give the second approval | — |
| `self` | Publisher 1 proposed PR-14. Pressing approve gives "Refused … the proposer cannot approve their own release", logged AUD-5532. Nothing changes | Another publisher approves |
| `blocked` | hf-demo.2b: P-02 would get a number from a stale price, 0 of 240 abstentions, fails ME-1. No approve button | — |
| `backtests` | BT-7/8/9. Calibration bands: 40/120/68 positions, 9/6/0 fell below 1.00, total 228/15 = 6.6%. The 12 abstentions are in no band. Marked illustrative, not a forecast | — |
| `cohorts` | VC-1 240 = 228 + 12, VC-2 60 = 57 + 3. P-03 on Base (31 positions) listed as excluded, never dropped | — |
| `exceptions` | ME-1 to ME-4 enforced. OV-4 expired 11 Dec 2026 and still listed | — |
| `rollback` | What changes if hf-demo.2 goes back to hf-demo.1. Past evidence is not rewritten. Propose RB-3 | Other publisher approves RB-3 |
| `rollback-self` | RB-3 proposed by Publisher 1. Publisher 1 pressing approve is refused, logged AUD-5534 | Switch to Publisher 2 |
| `empty` | No candidate waiting since PR-14 was promoted | Rollback tab |
| `loading` | "Loading the model registry…". No state shown; hf-demo.1 keeps serving | "Live" |
| `stale` | Copy from 11:58:00 UTC. Approval and rollback off, with the reason | Refresh now |
| `offline` | Same saved copy. Approval and rollback need a connection and are never queued | Reconnect |
| `error` | "The registry did not load". No approval or rollback possible | Try again |
| `denied` | Support: refusal logged AUD-5540, nothing loaded, no grant for this view | Back to the views Support can open (`M25Phone`) |

Role behaviour on both approve and rollback: Publisher 1 and 2 can propose and approve, never their own. Risk research can read but not approve. Auditor is read-only. Support is denied. The masked support case, the 30-minute grant and unquoted cost stay on `M25Phone` and `M25Usage` and are not duplicated here.

## Checks run

`test/prototype-713-p20-p25.cjs`: 54/54 passed, in about 20 s. It runs as a browser step in `.github/workflows/tests.yml` and is listed in `test/manifest.json`. Like the other browser checks it is not part of `npm test`. `test/prototype-713.mjs`: 10/10. Full `npm test`: 354/354 suites.

| Check | Result |
|---|---|
| All 26 scenarios × 390×844, 320×568 (Inter, and a forced wide fallback font), 1440×900 and 1440 at 200% (720 CSS px): render, no script errors, no document overflow, nothing outside the board, every control named, research-prototype label present | pass (10/10 groups) |
| Tab walk: every stop has a 2 px cyan outline (I20Settings 66 stops, M25Review 69) | pass |
| Focusable buttons and links at least 44 px high | pass |
| #735 journeys: expired invite, no seat then seat freed with role recheck, owner revoke-then-invite, GBP/EUR/CHF currency, offline local vs queued vs synced, consent receipt online and offline, export, deletion with retention, offline correction, viewer denial, loading, error then retry | 25/25 pass |
| #740 journeys: self-promotion refused, other publisher approves, research cannot approve, blocked candidate, calibration totals, cohorts, exceptions, rollback with refused self-approval then approval, stale and offline, support denied, error then retry | 13/13 pass |

The 320 check injects the phone-frame rule from DeFiScoring/website#905 (`.p713-fixed>*{max-width:100%}`). Until #905 merges, the built page draws these boards 390 px wide, and a 320 viewport scrolls sideways, like every other phone board. The check shows that the boards' own content reflows to 320.

CI has no Inter and draws the boards in a wider fallback font. On the first CI run of DeFiScoring/website#990, M25Review's tables grew past the board at 320 px (20 elements outside it), which the local run with Inter did not show. The tables now use fixed layout with wrapping cells, and the check has a second 320 view that forces a wide fallback font, so a local run sees what CI sees.

Screenshots are in `docs/design/issue-713/qa/s16/`: 390 at 2×, plus 320 and 1440.

## Not done (explicit exclusions)

- No participant, physical device, screen reader, real zoom, reduced-motion or connectivity test. Everything above is emulation in headless Chromium.
- No focus management after navigation. The dc-lite runtime has no refs. When a section opens, focus stays on the pressed control, which is removed. Engineering should move focus to the section heading, and back to the opening row on "← Settings".
- I20Settings shows status messages at the top of the scroll area. After an action low on the screen, the inline change (new row, new receipt, button state) is what the person sees. The message is announced through a live region.
- Owner placeholders are kept: [SEAT LIMIT], [INVITE WINDOW], [FX MAX AGE], [RETENTION RULE], [RETENTION END], [DELETION WINDOW], [CANCEL WINDOW], [LINK EXPIRY], [RELEASE WINDOW], [REPLAY WINDOW].
- `I20Phone` and `M25Phone` still have no `?scenario=` prop. Their states open only by clicking.
- Not re-exported to the Claude Design canvas (`KjGZjDsSMXfovPv2PaD3bc`). The boards are in the same `.dc.html` format and `canvas.json` places them on pages p20 and p25, so they can be imported. This session had no write access to that canvas.

## Missing dependencies

| Needed for | Dependency |
|---|---|
| Real 320 px reflow on the built pages, and `coverage.json` and `issue-map.json` | DeFiScoring/website#905. After merging, rerun `node scripts/build-prototype-713.mjs` and `node scripts/prototype-713-coverage.mjs`. Both branches touch `prototype/713/` and the README totals, so a rebuild resolves the generated files |
| #741 route register | #905 merged, plus #739 and #740 accepted |
| Closing #735 and #740 | Owner review, the #742 participant study, device and assistive-technology passes (see `evidence-required.md`) |
| Any working feature | Backend for invitations, consent receipts, export, deletion and the model registry. None of it is implemented by these boards |
