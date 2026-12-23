# #713 pass 4 · Session 06 named variants

Research prototype · simulated data. Session **DFS-20261218-S06**, claim on
[#200](https://github.com/DeFiScoring/website/issues/200#issuecomment-7824342596).
These boards are design sources, not product code. Nothing here is wired to a backend. No board was
tested with people, physical devices or assistive technology.

Pass 4 adds **named variants** only. No pass 1–3 board was edited; each variant links back to the
board it extends. The same fixture is used throughout:

- Book North, client C-017.
- P-01: collateral 12,500 USD, debt 8,000 USD, threshold 80%, LTV 64%, HF 1.25.
- Illustrative collateral drops: −15% gives HF 1.0625, −20% gives 1.00, −25% gives 0.9375.
- P-02's debt, 600 sUSD-E, has no oracle price; its collateral is 0.8500 sSTK-A. P-03 on Base is unsupported.
- Evidence EX-104: block 24,000,000, 12:00:00 UTC, observed 12:00:18. Model hf-demo.1.

Values the owner has not decided appear as placeholders: `[NOT SET]`, `[RESET DATE]`. On 18 Dec 2026 the owner chose to keep
the quota and budget placeholders until pricing is set (S06-1).

## How to open and check

- **Pages:** `node scripts/build-prototype-713.mjs` writes `prototype/713/pass4/`. Start at
  `prototype/713/pass4/Main.html`. Each board has an in-board "Prototype state" row of review controls
  (not product UI). `?scenario=<state>` opens a state directly.
- **Editing:** edit a `.dc.html` board here, then rebuild. `test/prototype-713.mjs` (in `npm test`)
  fails while the pages are stale.
- **Phone layout:** phone boards declare `reflow: true` in `canvas.json`, so they size to the viewport
  (max 430 px) instead of a fixed 390 px. 320 px reflow can be judged from them. That limit applied
  to passes 1–3.
- **Sweep:** run `node test/prototype-713-pass4.cjs --write`. It needs Chromium and is not in
  `npm test`. It writes `qa/sweep.json`.
- **No canvas:** no Claude Design canvas was published for this pass. The repository boards are the
  editable source.

### Sweep result (emulation)

The sweep covered 10 boards × every declared state × 6 widths (320, 390, 430, 768, 1440, and 720 = 1440
at 200% zoom), for **558 renders**:

- 0 script errors
- 0 network requests (fonts stubbed)
- 0 horizontal overflow, before or after clicking every enabled button
- 0 unnamed controls
- 0 targets under 44 px
- 0 Tab stops without a 2 px focus ring
- **166/166 acceptance invariants** pass (listed in the sweep source). Two of them drive the #733 flows by clicking, end to end.
- 480 warnings, all the same deliberate exception: 14 px status badges ("Finalized", "Unverified")
  and embed captions. Every badge repeats a meaning already stated in 16 px text.

The sweep found one design defect, which is fixed. On the #727 phone, only the selected AI host was
labelled unverified. All three host choices now say "· unverified".

**This is emulation in headless Chromium.** It is not a participant session, a physical-device run,
a screen-reader pass or a contrast measurement with tools.

## Boards and frame IDs

Frame ID = `pass4/<Board>?scenario=<state>`.

| Board | Issue · checks | Width | Declared states | Extends |
|---|---|---|---|---|
| `Main` | hub | 390 reflow | hub | — |
| `A07Phone` | #723 · U062–U067 | 390 reflow | reviewer, analyst, viewer, switch, expired, denied, empty, offline, loading | `pass2/Main` |
| `A07Desk` | #723 · U062–U067 | 1440 fluid | same | `pass2/AdvisorDesk` |
| `D10Phone` | #726 · U081–U085 (U086 in `pass2/Embed`) | 390 reflow | ok, unsupported, quota, stale, superseded, nullzero, revoked, nokey, offline, loading | `pass2/DevDesk` |
| `M11Phone` | #727 · U087–U092 | 390 reflow | setup, preview, granted, strict, expired, revoked, quota, tokens, denied, stale, prohibited, offline, loading | `pass2/Connections`, `ConnectionsChat` |
| `M11Desk` | #727 · U087–U092 | 1440 fluid | same | first desktop frame for U087–U092 |
| `V19Review` | #734 · U138–U141, U143 (+U142, U145) | 390 reflow | review, sameauthor, approved, intact, nokey, altered, superseded, incomplete, viewer, offline, loading | `pass3/V19Desk`, `V19Library` |
| `G22Life` | #737 · U162–U169 | 390 reflow | overview, batch, rotating, revoked, hardstop, failed, duplicate, strict, retracted, offline, loading | `pass3/G22Desk`, `G22Embed` |
| `F18Csv` | #733 · U131–U133 (+U137) | 390 reflow | start, map, review, confirm, done, undone, manual, empty, bad, cols, offline, loading | `pass3/F18Import` (desktop) |
| `R00States` | #729–#733 shared | 390 reflow | loading, offline, error, retried × 5 surfaces | `pass3/W14*`, `P15*`, `C16*`, `S17*`, `F18*` |

The desktop boards use a fluid three-column grid, so they also reflow down to one column.

## State vocabulary used on every board

| State | Rule shown on the boards |
|---|---|
| Loading | Frame and headings only. No current value, live badge, grade or zero placeholder. |
| Empty | Says why it is empty and the next step. Never a zero total. |
| Partial | Counts stated as positions ("1 of 3 computable"), never as a share of value. Excluded items are listed, not dropped. |
| Stale | At 12:02:00 with no newer observation, the current result is suppressed. The dated 12:00 value stays as history. |
| Denied | Generic message, identical whether or not the object exists. 0 fields disclosed. |
| Offline | Last data shown with its time. Actions that change state (approve, revoke, switch, replay) are disabled and say they need a connection. Nothing is queued silently, and "Revoked" is never shown before the server confirms it. |
| Error | No guessed or neutral value. Retry keeps focus. The dated reading is unchanged. |
| Retry | A first retry may fail again. Success replaces the history label with a new observation time. |

## #723 · Client books, mandates and reviewer permissions

**Acceptance status:**

| Box | Status | Frames |
|---|---|---|
| Create a synthetic alias and assignment, switch books mid-draft; drawer, subjects, recipients and AI context reset | **Designed, emulated.** The alias field rejects names, emails and addresses. "Switch and clear" lists each item it clears, then shows them empty. | `A07Phone?scenario=switch`, `A07Desk?scenario=switch` |
| Expired mandate or viewer cannot see restricted notes or issue a client copy; denials reveal no other book metadata | **Designed, emulated.** Invariants check that viewer and denied frames contain no other book, client, author or revision. | `?scenario=expired`, `viewer`, `denied` |
| Phone triage vs bulk desktop review; book and revision visible at approval | **Designed, emulated.** The approve button text names revision, book and client. Desktop bulk select is limited to one book. | `A07Phone?scenario=reviewer`, `A07Desk?scenario=reviewer` |
| Clickable phone and desktop variants, paths, keyboard order, state table | **Done** (this file). Comprehension is **not tested**. | all |

**Role matrix:**

| Action | Analyst | Reviewer | Viewer |
|---|---|---|---|
| See other books | Yes, as a list | Yes, as a list | **No.** Not listed at all (D1, decided) |
| Create alias / assign watch | Yes | Yes | No |
| Read positions, drafts and notes | Yes | Yes | No. Issued copies only |
| Approve a frozen revision | Only one they did not prepare | Yes, except their own | No |
| Issue a client copy | After another person approves | After approval | No |
| Open another client's report without a grant | Generic denial | Generic denial | Generic denial |

**D1 (decided 18 Dec 2026):** a viewer sees only the book they were granted. Other books are not
listed, named or counted. `pass2/AdvisorDesk?role=viewer` was changed to match: it now lists Book North only.

**Paths:**

- Entry: hub → `A07Phone` or `A07Desk`.
- Back: the Hub link in each header.
- Denied: "Back to the hub".

**Keyboard order (product part, after the review chips):**

- Phone: approval inbox → draft drawer → assignment queue → positions → books (switch) → mandate →
  alias input → Create alias → reports.
- Desktop: books and switch → alias → mandate | drawer → positions (bulk toggles) → queue | inbox →
  reports.

**Exclusions:**

- Recipient management UI.
- Real consent capture from the client.
- U068 template gallery (still a gap, D10).
- Personal-name detection is a pattern heuristic, not a guarantee.

## #726 · Developer journeys for verified ratings and embeds

**Acceptance status:**

| Box | Status | Frames |
|---|---|---|
| Scoped mock key retrieves one rating and its evidence; no credential in diagnostic or shareable output | **Designed, emulated.** Every frame shows the key masked, and the full value is never shown. The request reads `$DFS_SANDBOX_KEY`, and diagnostics say `authorization: [REDACTED]`. An invariant checks every state for key-shaped strings. | `D10Phone?scenario=ok`, `superseded` |
| Render 200, 422, 429, 503 and supersession; never turn null into a number | **Designed, emulated.** `nullzero` shows a client bug ("HF 0") next to the correct "Not computed · missing_oracle_price". | `ok`, `unsupported`, `quota`, `stale`, `superseded`, `nullzero` |
| 280 px embed keeps scale, direction, time and status; distinguish legacy, sandbox and proposed v2 | **Designed, emulated.** Legacy/sandbox/proposed rows appear on every state. The 280 px embeds are in `pass2/Embed` and `G22Life?scenario=retracted`. | `D10Phone` "Which API is this?" |
| Clickable phone and desktop variants, state table | **Done.** Desktop is `pass2/DevDesk` (unchanged). | |

**Display contract (follows S15's proposed `/v2`, see below):** every result shows these beside it:

- status (finalized / provisional / superseded / unavailable)
- observed block
- scale and direction
- methodology
- missing reasons
- refresh time with its stale-after time

`null` is always shown as "Not computed · <reason>". The 429 response waits `Retry-After`, then
retries the same request. A 503 `stale` response serves no value.

**Exclusions:**

- Key creation shows no value at all; the product would show it once.
- Production access.
- Real quota numbers (`[NOT SET]`).
- Redistribution rights (contractual, `[NOT SET]`).

## #727 · Read-only MCP connections, data egress and revocation

**Acceptance status:**

| Box | Status | Frames |
|---|---|---|
| Public-only and strict-disabled states before any connection; selected data, client, book, expiry and cancellation explicit | **Designed, emulated.** The default scope is "Public ratings only". Strict leaves no enabled approve or preview action. "Cancel · issue nothing" is offered during preview. | `M11Phone?scenario=setup`, `strict`, `preview` |
| Inspect a −15% answer and EX-104, then simulate stale input, a prohibited recommendation and a revoked grant | **Designed, emulated.** The answer shows the arithmetic `12,500 × 0.85 = 10,625; 10,625 × 0.80 / 8,000 = 1.0625`, labelled illustrative and deterministic. | `M11Desk?scenario=granted`, `stale`, `prohibited`, `revoked` |
| Identify what left the platform and revoke on a phone; activity history has no raw private notes | **Designed, emulated.** Activity logs time, tool, field count and an opaque reference. Revoke asks for confirmation and states that already-sent data cannot be recalled. | `M11Phone?scenario=granted`, `revoked` |
| Clickable phone and desktop variants, state table | **Done.** `M11Desk` is the first desktop frame for U087–U092. | |

**Client journeys and compatibility:**

| Client | Journey designed | Compatibility claim |
|---|---|---|
| ChatGPT (remote MCP connector) | Choose, scope, expiry, preview, approve, revoke | **Unverified.** No session recorded against a real host. Mobile hands off to web or desktop. |
| Claude (custom connector) | Same | **Unverified.** Same. |
| Local agent the user operates | Same; the user pastes the endpoint into their own client | **Unverified.** DeFi Scoring cannot see, run or verify it. |

The endpoint `https://mcp.defiscoring.com/mcp` is marked "Proposed · illustrative · not deployed".

**Costs are separate, on every non-loading state:**

1. **DeFi Scoring plan entitlement.**
   - MCP reads count against a monthly data quota (`[NOT SET]`).
   - Reaching it returns `data_quota_exhausted`: no overage, no automatic purchase, no fallback provider.
2. **DeFi Scoring hosted AI tokens.**
   - This connection uses **0**, because MCP tools return computed figures and run no model.
   - Exhausting the hosted-assistant budget (`tokens` state) pauses only the hosted assistant. MCP
     reads and deterministic analysis continue.
3. **External provider costs.**
   - Billed by ChatGPT, Claude or the user's model provider under their own terms.
   - DeFi Scoring cannot see or estimate them.

**Zero-hosted-inference path:** a "No-AI path" section on every state links to the deterministic
stress view (`pass1/Stress`). It gives the same inputs and the same result with no hosted inference.
No frame shows a model executing an order or making a credit decision.

**Grant contract (design side).** This aligns with S15's `docs/api/v2/mcp.md` on branch
`claude/eloquent-lamport-b2r2wt`, which is **not on main**:

| Field / rule | Design | S15 contract |
|---|---|---|
| Default scope | Public ratings only, no book | "A new grant has no book" ✓ |
| Book scope | One book per grant: aggregate or positions by alias | "One book at a time" ✓ |
| Expiry | 24 h / 7 d / 30 d choices, max 90 d stated | "expiry of at most 90 days" ✓ |
| Preview | Exact outgoing fields per scope plus a "Never sent" line | `OUTGOING_FIELDS` preview ✓ |
| Cancel | Issues nothing | ✓ |
| Revoke | Effective on next request; `access_withdrawn`; no recall | ✓ (typed result name from portfolio tools) |
| Strict tenant | No enable path; existing external grants blocked at once | ✓ |
| Activity log | Time, grant, host, tool, outcome, field count, opaque ref | ✓ Field count added for S06-2 under #800: `fields` on every entry in `worker/mcp/server.js`, 0 on refusals. |
| Typed refusals | `denied_book`, `stale_evidence`, `data_quota_exhausted`, `access_withdrawn` | ✓ |

**Exclusions:**

- OAuth authorization screens of the hosts.
- Real host UIs (the conversation is a mock transcript).
- Mobile host setup.
- Retention of data at the provider.

## #729 · #730 · #731 · Wallet, protocol and collateral boards

The pass 3 boards were rendered in every declared state with every button clicked, then screened for
each acceptance box's required content:

- **#729:** all present (`W14*`).
- **#730:** all present (`P15*`).
- **#731:** all present (`C16*`). The joint shock states "Shocks multiply; they do not add".

The one gap common to the three issues (and to #732/#733) was that **loading, offline and error →
retry** were not declared states. `R00States` now covers them for all five surfaces, following the
state vocabulary above.

**Screening is a text check.** It shows the content exists, not that people understand it. No pass 3
board was changed.

## #732 · RWA dossiers

`S17*` already declares current, stale, expired, disputed, recovered, denied and empty. That covers:

- the ten destinations with client and period kept in deep links;
- issuer claim vs onchain fact;
- the weekend cash deadline;
- NFT thin-market abstention.

Pass 4 adds only `R00States`, for loading, offline and retry.

## #733 · Portfolio imports, concentration and policy limits

`F18Csv` is the phone flow for manual entry, CSV mapping, import errors and undo (U131–U133 were
partial on phone). It uses the same fixture and rules as the desktop `pass3/F18Import`, which is
unchanged, with one step per screen:

1. **Start:** choose manual entry or a CSV file. The page says up front that the file is read on this
   phone only and that only confirmed rows are stored.
2. **Choose a file:** a simulated picker with four fixtures: the 6-row file, header only, not text,
   and wrong columns.
3. **Map columns:** one labelled dropdown per field. Required fields that are unmapped are flagged.
   One source column cannot map to two fields. A missing Unit or As-of column blocks the next step
   ("units and dates are never assumed").
4. **Review rows:** one card per row with the raw line, how it reads, and why.
   - Row 1: "k" converted to 2,000 units.
   - Row 3: wrapper overlap with P-01, skipped so USD 12,500 is not counted twice.
   - Row 4: unmatched asset, imported as an unknown value, never 0.
   - Rows 5 and 6: invalid (negative amount; ambiguous "5,0000" and a non-ISO date), isolated and
     not imported.
5. **Confirm:** lists exactly what will change and what leaves the phone (the confirmed rows only,
   never the file). Offline, rows can be read and checked, but importing is disabled and nothing is
   queued.
6. **Imported → Undo:** "Undo IMP-1" returns Book North to exactly its prior state.

**Manual entry:**

- Amount and as-of date are inputs that mark themselves invalid, with the reason, when they are wrong.
  Errors covered: an ambiguous decimal, a future date, and a duplicate of the P-01 collateral.
- After **Add**, an **Undo H-1** removes the entry.

**Book North** stays visible under every step:

- Every valued row keeps its amount, its percent of known value and its date. A sweep invariant checks
  each row.
- After rows 1, 2 and 4 are imported, the book matches `pass3/F18Phone`: gross known USD 17,024.46;
  P-01 73.4%, P-02 6.0%, RWA-TB1 11.7%, sUSD-B 8.8%; ZZZ-9 "Value unknown".

**Acceptance box 1:** "Map a local CSV, inspect duplicates and invalid units, confirm then undo. No
upload or irreversible write" is now designed on phone and desktop and emulated. The sweep invariant
clicks file → map → review → skip row 2 → confirm → import (USD 15,524.46) → undo (USD 13,524.46).

**S06-3 (decided 18 Dec 2026):** saving confirmed rows that can be undone satisfies "no irreversible
write". Confirmed rows go to a proposed `POST /v2/books/{id}/imports`, reversible with `DELETE`.

**Not on this phone board:** address watch (desktop `F18Import` only) and duplicate checks against a
watched address. Watch duplicates are shown on desktop.

**Keyboard order (product part):**

- Start: method buttons, then the More links.
- Map: one dropdown per field, Choose another file, the book, then the sticky primary action.
- Review: the per-row choice buttons in row order, Back to column mapping, then the primary action.

## #734 · Client report reconstruction, approval and correction

**Acceptance status:**

| Box | Status | Frames |
|---|---|---|
| Review a changed version, request edits, approve only a frozen revision prepared by another user; show recipient scope | **Designed, emulated.** "Request changes" and "Reject" require a reason. The same author gets a disabled "Approve (blocked · same author)". | `V19Review?scenario=review`, `sameauthor`, `approved` |
| Search by digest and reconstruct; distinguish altered, unverifiable, superseded and incomplete | **Designed, emulated.** Five distinct outcomes: intact, key unavailable, altered, valid but superseded, incomplete. | `intact`, `nokey`, `altered`, `superseded`, `incomplete` |
| Expiry, delivery receipt and corrected replacement on mobile and in print; notes private | **Mobile designed here; print is in `pass3/V19Phone?scenario=print`.** Private notes are tagged and never exported. | `V19Review` export history |

**Exclusions:**

- Real signature verification. Shown as "simulated" with key id `rk-2026-11`.
- The reviewer escalation target.

## #737 · Integration lifecycle, quota exhaustion and event delivery

**Acceptance status:**

| Box | Status | Frames |
|---|---|---|
| API versions, batch completion, overlapping rotation, immediate revocation, hard quota stop | **Designed, emulated.** Batch charges once per row; cancelling stops further charges. Rotation has a 30-minute overlap. Revocation has no grace period. The hard stop allows no overage or automatic upgrade. | `G22Life?scenario=batch`, `rotating`, `revoked`, `hardstop` |
| Replay a failed and duplicate event once; strict mode allows no external destination | **Designed, emulated.** "Replay once" disables itself after use. The duplicate is deduplicated by event id. In strict mode no replay or send control is enabled. | `failed`, `duplicate`, `strict` |
| Light and dark embeds show a retraction after prior success, keeping evidence path and method label | **Designed, emulated.** Both themes show "Retracted · no current value", the earlier 1.25, method hf-demo.1 and EX-104 → EX-105. | `retracted` |

The sandbox/production toggle is on every state, and so is the band naming the environment.

**Exclusions:**

- Signature algorithm details.
- The retry policy (`[RETRY POLICY]` in pass 3).
- Production webhook contract (PC-04 excludes webhooks).

## Unexecuted tests and unsupported claims (explicit)

- **No participant sessions.** The moderated protocol is in `../moderated-test-protocol.md`, and
  #542's decision on segments is still open.
- **No real devices, screen readers (VoiceOver, TalkBack, NVDA), OS text size at 200%, or Firefox and
  WebKit.**
- **Contrast was computed from the declared colours, not measured on screen.** Every text and
  background pair in the pass 4 template was computed with the WCAG 2 relative-luminance formula,
  and every pair is at least 6.0:1. Examples:
  - lowest pair: #A3A3A3 on #262626, 6.0:1;
  - cyan action: #0A0A0A on #00F5FF, 14.6:1;
  - warning text: #FDE68A on #1C1A0C, 14.0:1;
  - purple text: #E9D5FF on #170F21, 13.7:1 (#A855F7 is used only for borders);
  - light-embed link: #0B5FA5 on #FFFFFF, 6.6:1.

  Rendered contrast was not checked: on a device, with antialiasing or under forced colours.
- **No AI host compatibility.** ChatGPT, Claude and local-agent connections are all unverified. Nothing
  here was connected to a real MCP host.
- **No backend.** `/v2`, `/mcp`, events and grants are proposals. S15's implementation is on an unmerged
  branch; none of it is deployed.

## Owner decisions (decided 18 Dec 2026)

| # | Question | Decision | Where |
|---|---|---|---|
| D1 | Viewer sees only the granted book (pass 4), or the pass 2 viewer list | **Only the granted book.** `pass2/AdvisorDesk` changed to match. | `A07*`, `pass2/AdvisorDesk` |
| S06-1 | Monthly MCP data quota, hosted AI token budget and reset date | **Keep `[NOT SET]` and `[RESET DATE]`** until pricing is set. | `M11*`, `G22Life`, `D10Phone` |
| S06-2 | Add a field count to the MCP activity log | **Add it.** Implemented under #800 in `worker/mcp/server.js` and `docs/api/v2/mcp.md`. | `M11*` |
| S06-3 | Do stored import rows that can be undone satisfy "no irreversible write" | **Yes.** No redesign. | `F18Import`, `F18Csv` |
| S06-4 | Retention of grant activity history | **90 days**, matching the longest grant. Shown in the M11 activity section; enforced under #800 (`ACTIVITY_RETENTION_MS` in `worker/lib/mcp-grants.js`). | `M11*` |
