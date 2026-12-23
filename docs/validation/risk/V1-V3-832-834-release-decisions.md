# V1–V3: #832, #833 and #834 release decision records

- Branch `claude/gallant-clarke-365o9k-v` from `main` `7d2f4888`. Synthetic fixtures only.
- Command: `node test/risk-release-gates.mjs` (66/66).
- Nothing here signs a decision, enables a flag, starts a trial or contacts anyone. Each signed decision is an owner action (#898, §9.1–9.3; register rows R29–R31).

| Issue | Generator | Committed record | State on this revision |
|---|---|---|---|
| #832 V1 | `scripts/validation/pilot-decision.mjs` | `docs/decisions/ethereum-pilot-decision.json` | `not_yet_decidable`; unsigned; 0 structural problems; 8 lines without an accountable reviewer |
| #833 V2 | `scripts/validation/ui-release-gate.mjs` | `docs/validation/ui-release-gate.json` | 203 rows; 199 design-complete, 0 implemented, 0 tested, 0 released; every check has an owning issue; every capability blocked |
| #834 V3 | `scripts/validation/release-matrix.mjs` | `docs/decisions/release-matrix.json` | every product and class `untested`; nothing can be enabled |

## #832: Ethereum pilot decision record

The record holds:
- the 25 networks in #712's order;
- the separate Sepolia and fixture-chain scopes;
- the eight #712 acceptance lines, each with reviewer, revision, evidence location, status (`measured`, `fixture`, `blocked` or `not_started`), blocker and reassess date (2027-01-15);
- independent verification of position, scenarios, exceptions and correction chain;
- the nine evaluation areas, unsupported claims, demand thresholds and the test log and capacity assumptions, each linked or marked `missing`.

Rules the suite checks:
- **Networks.**
  - A non-admitted network with a live route, or without a reopen condition, is refused.
  - A missing or duplicated network in a supplied admission table is reported, not filled in silently.
  - A bridge event never counts as destination-chain coverage.
  - An admission needs a reviewer and date.
- **Lines.**
  - A blocked line names its blocker.
  - A synthetic line cannot be reported as `measured`.
- **Decision.**
  - An unsigned record is `not_yet_decidable`.
  - A signed `go` with blocked or fixture-only lines, or with self-verification, is refused.
  - A blocker report supports a signed `stop` or `narrow`.
  - `authorizes` is always `{spending: false, launch: false}`, and a record that says otherwise is invalid.
- **Claims.** Uninterrupted availability, independent finality and complete asset coverage stay unsupported without evidence.

#884's admission table (`docs/decisions/cloudflare-network-admission.json`, open) was read with `--admission`: 25 networks, 2 test scopes, 0 structural problems. The committed record uses main, where that table is absent: every network is `not_assessed` with a reopen condition and no live route. After #884 merges, rerun `node scripts/validation/pilot-decision.mjs --write`.

Line status on `7d2f4888`:

| Line | Status | Blocker |
|---|---|---|
| A1 coverage matrix | blocked | #884 open; no admission reviewer (#785, #786) |
| A2 qualification cases | blocked | #884 open; live qualification needs approved test access (#787) |
| A3 Aave V3 trace | blocked | #955 draft; lineage waits on #175/#179 (#930) |
| A4 HF boundaries | fixture | `test/loan-health.mjs`, `test/pro-acceptance.mjs` |
| A5 alert lead time | blocked | #955 draft; no historical incident evidence (#792) |
| A6 36-month load | blocked | #884 open; unquoted fees unknown (#793) |
| A7 recovery parity | fixture | `S4-S5-I5-I6-S8-804-808.md` |
| A8 buyer criteria | blocked | no interviews or priced offers (owner-only, #801, #830) |

## #833: UI release gate

The map is seeded from `docs/design/issue-713/pass3/Coverage3.dc.html`. It complements the design register in #905 and does not replace it. Design status and frames come from that page. The owner of a check is the issue that delivers it, from `docs/design/issue-713/coverage.json`. Its capability and flag come from the route registry, `docs/validation/route-coverage/routes.json`; a check with no route takes the release wave of its issue. Plan, sample data, implementation PR, test and reviewer stay empty until a reviewer records them.

Rules the suite checks:
- **Map.** Fail on:
  - a duplicate or missing ID, including a registered supplementary ticket with no row;
  - a route with no owner;
  - a hidden primary action;
  - an uncovered implementation state;
  - an unreviewed or self-reviewed exclusion.
- **Stages.**
  - Stages are counted separately.
  - Tested-before-implemented and released-before-tested fail.
  - A static mockup never counts as end-to-end evidence, for a row or for a device result.
- **Devices.**
  - Widths 320/360/375/390/430/768/1440 and the seven device checks (iOS Safari, Android Chrome, keyboard only, text zoom, reduced motion, interruption, screen reader) must each be recorded as pass, fail or unrun.
  - The eight mobile report checks from #833 are recorded the same way.
  - An unrecorded cell fails; an unrun cell is listed with the release decision.
- **Release.** An unresolved row blocks its own capability only.
- **Failures.** A failure entry needs fixture, route, screenshot or recording, severity, owner and retest.

**Run on this revision:** the 7 widths, in emulated Chromium on a local build (`docs/validation/route-coverage/sweep.json`). 768 px fails: `/research/` scrolls sideways. A width that passes here says nothing about a real device.

**Unrun on this revision:** all 7 device checks and all 8 mobile report checks. There is no live candidate route, no real device and no manual screen-reader pass, and the Pro report route is not served (S03, `/api/v2/reports`).

## #834: release matrix

The capabilities are personal Pro report, advisor issue, institutional API, MCP and one class adapter (lending). Each needs every gate (claims, readiness, data rights, freshness, user evidence, capacity, recovery) approved by someone other than its author. It also needs an off switch, a rollback target, a correction procedure, a measurement window and a sign-off for its own cohort.

Rules the suite checks:
- **Exercise 1.** The same inputs, with one restricted licensed feed, give three results:
  - a personal report is permitted, with the feed excluded;
  - a client issue is stopped;
  - partner redistribution is stopped.
- **Exercise 2.** Missing mandatory evidence blocks the whole assessment; no partial report is produced.
- **Changes.**
  - No external rating without class gates, model review and validation.
  - A planning-only change cannot start a trial, live activation, price change or purchase.
  - One class or integration per change, with M0 and M1 preserved.
- **States.** Untested, failed, withdrawn and rejected (with its reason) stay distinct, and all of them stay disabled.
- **Expansion review.** It requires repeat use, willingness to continue, servicing costs, transferability and no open safety or methodology concern. It keeps negative evidence and needs a measured support burden.

## Mutation check

Each of these, applied by hand, is caught by the suite:
- dropping the mandatory-evidence block (#834);
- dropping the route-owner rule (#833);
- allowing a `go` with only fixture lines (#832).

## Owner-only (blocked for the owner)

- **#832:**
  - assign one accountable reviewer per line;
  - the independent verification of the four items;
  - approved test access;
  - the signed go, narrow or stop decision with scope, re-evaluation trigger and stop condition.

  Exact step: choose R29 (a) or (b) in `docs/handoffs/2026-12-15/owner-closeout/10-owner-decision-register.md` (#898), then fill `signature` and rerun the generator.
- **#833:**
  - Claude Design frames (#716);
  - people: each check is owned by an issue, and the owner names who is accountable for it;
  - real iOS Safari and Android Chrome runs;
  - a manual screen-reader pass;
  - a reviewer for each tested row.
- **#834:** per-product and per-cohort sign-off records, class gate events (#527), and any decision to enable a flag. R31 (a), keep unqualified features disabled, matches the committed matrix.
