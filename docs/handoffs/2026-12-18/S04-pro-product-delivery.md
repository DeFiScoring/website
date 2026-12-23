# DFS-20261218-S04 delivery record: #752, #775, #816–#820, #825, #827, #829

**Base:** `main` @ `a0141620`. **Branch:** `claude/awesome-faraday-f5zoky`. **Claim:** #200 comment 7824351939.

**Inputs:** synthetic fixtures only:
- `assets/js/pro/screen-samples.js`
- `test/fixtures/challenge-journey/fixture.json`
- the existing `test/pro-*` and `test/risk-*` fixtures

**Flags:** `pro_reports` and `pro_shell` stay off in `_config.yml`. The browser checks use a separate flag-on build. Nothing was deployed. No billing, paid inference, network call or production setting was touched.

This record grants no production access, spending, outreach or release approval.

## What changed

| Issue | Gap found on `main` | Change |
|---|---|---|
| #752 | Built and verified on `claude/evidence-g9-challenge-1797520000` @ `ec2c1a89` (claim 7806539586), but no PR was ever opened | Both commits are carried unchanged. The prototype now lives at `prototype/challenge/journey.html`: as `index.html` it built an unlisted page, which failed `site-build` (97/99) and `build-isolation` (19/20) |
| #817 | `billingState(null)` threw a `TypeError`. An unrecognised status read as active while `planStateOf()` read it as unknown. No seats, renewal, restoration or expiring-trial state. No way to compare two plans on a phone. AI usage was not shown apart from the report entitlement | `plans.js` adds `seatState`, `aiUsage`, renewal, restoration and trial states. The null guard is fixed and the status reading now matches `planStateOf`. The pricing page and the workspace Plan tab add a two-plan comparison. There are 13 screen fixtures |
| #816 | No account-side FX rule on return. No data-rights receipts. No team roster, notification or company sign-in states | `scope.js` adds `currencyOnReturn`, `dataRightsReceipt` (which reads the existing `POST /api/account/delete` answer shapes), `teamRoster`, `notificationSettings` and `enterpriseSignInReadiness`. These are wired into the workspace Scope tab |
| #775, #818, #819, #820, #825, #827, #829 | None found against the acceptance criteria at contract level | Verified only |

No change to `capabilities.js` decisions, revision digests, `worker/index.js`, `test/run.mjs` or migrations.

## Expected versus observed

| Criterion | Expected | Observed | Check |
|---|---|---|---|
| #817 compare two plans at 320 and 360 px | Full "Enterprise" label, no document overflow, no word split across lines | pass. A per-word Range check fails on the earlier CSS ("Enterpri-se") | `test/pro-shell.cjs` |
| #817 any pair equals the full table | The cells for all 16 pairs equal `comparisonRows()` | pass | `test/pro-product.mjs` |
| #817 Free, solo Pro, Plus and restricted enterprise | The table, the button and `can()` agree | pass, for all 13 fixtures. Billing state never contradicts `planStateOf` | `test/pro-product.mjs` |
| #817 downgrade, restoration, suspension, exhausted allowance, duplicate request, unknown invoice | Distinct states. Local exports stay. A duplicate runs once | pass | both suites |
| #817 unreadable plan record | Unknown and no throw. New report disabled with a reason. Local exports kept | pass. Removing the guard is caught (`TypeError`) | both suites |
| #817 AI consumption is transparent | Its own line. Reports use no AI. Over-allowance cost is "unknown", never 0. AI exhaustion never disables New report | pass | both suites |
| #817 seats | ok, full, over and unknown. Nobody is removed automatically. Seats never gate personal reports | pass | `test/pro-product.mjs` |
| #816 withhold FX when the dated rate is missing | Missing, stale (>24 h), future-dated, undated or zero rate → withheld. The label is kept, with no USD fallback | pass. Removing the stale-rate rule is caught | both suites |
| #816 restricted deletion receipt | Receipt id, removed counts, kept-until date with reason, challenge link, focus on the receipt heading, announced | pass, by keyboard at 390 px | `test/pro-shell.cjs` |
| #816 partial (207), unavailable (503), signed out (401) | Names what failed and keeps sign-in for a retry. Nothing deleted. Nothing changed | pass | both suites |
| #816 no claim that a downloaded file was deleted | No receipt says so | pass | `test/pro-product.mjs` |
| #816 withdraw sharing and AI separately | Each has its own receipt. The AI digest turns off with the AI consent, and the other channels are unchanged | pass | both suites |
| #816 viewer opening staff notes, team roles | Viewer gets 0 of 2 notes. Emails are masked below owner/admin. Removed and invited states shown | pass | both suites |
| #816 enterprise sign-in | Never enabled. An email-code recovery owner is required | pass | `test/pro-product.mjs` |
| #816 and #817 reflow | `#scope` and `#plan` at 320, 390 and 1440 px have no horizontal overflow | pass | `test/pro-shell.cjs` |
| #752 all criteria | See 7806736940 | 55/55 and 81/81 at 320, 390, 768 and 1440 px after the rename | `test/challenge-journey.mjs`, `scripts/validation/challenge-browser.mjs` |
| #775 64% LTV and HF 1.25; 1 of 3; withheld states; digest stable under reorder; no reviewer signature | as stated | pass | `test/pro-reports.mjs` 133/133, `test/pro-acceptance.mjs` 117/117 |
| #818 25 candidates and 2 test modes; denied network; fork and stale incidents; denied role, expired elevation, duplicate | as stated | 10/10 pass | `test/pro-product.mjs` |
| #819 self-promotion refused; finance has no book detail; support masked; U027–U033 and U186–U194 | as stated | 7/7 pass | `test/pro-product.mjs` |
| #820 stopped feed; scores suppressed; unknown health; correction links | as stated | 6/6 pass, plus 6 browser checks on `/trust/` | `test/pro-product.mjs`, `test/pro-shell.cjs` |
| #825, #827, #829 | as recorded in `docs/validation/risk/X5`, `X7`, `X9` | 24/24, 19/19, 18/18; prototype pages 64/64 | `test/risk-*` |
| Whole tree | No regressions | `npm test` passes 354/354 suites (18,593 checks). `pro-shell` passes 156/156 (26 new) | — |

## Screenshots (Chromium, emulated widths, sample data)

- `docs/validation/plans-817/`:
  - `pricing-320-two-plan.png`
  - `pricing-360-two-plan.png`
  - `plan-320-unreadable.png`
  - `plan-390-team.png`
  - `plan-1440-restored.png`
- `docs/validation/account-816/`:
  - `fx-320-withheld.png`
  - `receipt-390-restricted.png`
  - `team-1440.png`
- `docs/validation/challenge/` (#752, from the original branch)

## Security verification

- **No server path changed.** Every new state is a pure function over synthetic records. Role masking in `teamRoster` is a display rule only. Server-side enforcement stays with `capabilities.js` and the Worker handlers, which are unchanged.
- **Escaping.** All new screen output goes through `esc()`. The pricing script inserts only constants from `PLAN_CATALOG` and `ACTION_LABELS`, the same as before.
- **Off-site links.** The challenge links point at the existing `/dashboard/report-issue/`. There is no off-site link and no new request.
- **Feature flags.** With the flags off, the legacy pricing rows and sidebar are unchanged. `pro-shell` checks this.

## Not run (labelled)

- **Design frames** (corrected 2026-12-22: the frames for #816, #817 and #819 exist, see `docs/handoffs/2026-12-22/pro-816-817-819.md`): none exist. #816, #817, #818, #819, #820, #827, #829 and #752 each ask for 390×844, 320×568 and 1440×900 frames from #716. That is design work for S05/S06 and the owner, using each issue's Claude Design prompt. No frame is linked.
- **Real devices and screen readers:** not run. Widths were emulated in headless Chromium. Roles, names, focus and live regions were checked by script only.
- **#820 site-wide suppression:** checked at contract level (`trust.js`). The existing score cards, badges and embeds are not yet wired to `publicStatus`.
- **#825:** the DS-18 bucket definitions (42 / 52 / 6) still need owner confirmation.

## Blocked on other sessions

- **S03:**
  - Route `/api/v2/reports*` in `worker/index.js` (requested by #907; still unwired). Until then, Pro report generation runs locally only.
  - Add SUITES lines for `challenge-journey` and the four suites 7806736940 lists.
  - Classify `challenge-journey` as `runner` in `test/manifest.json`.
- **#751:** #752's revocation-during-review and restricted-restore states still use synthetic grant inputs.
