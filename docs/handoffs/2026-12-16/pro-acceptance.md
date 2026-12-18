# Pro report and portfolio acceptance (#743–#782, #809–#820, #844–#852, #871)

Date: 2026-12-16 · Branch `claude/inspiring-carson-zplqv9` (PR #907) · Flags
`pro_reports` and `pro_shell` stay **off**; nothing is deployed or enabled.

All evidence uses one frozen synthetic fixture,
`test/fixtures/pro-acceptance/two-wallet.json`. Its `fixture_digest` is the
`hashOf` of every other field, and the suite checks it first, so a changed
fixture fails loudly instead of quietly moving the expected values. Wallets
are synthetic (`0x…a1`, `0x…b2`, `0x…c3`), and no host other than the local
test server is contacted. The suite stubs `fetch` and counts calls: there are
zero.

| Suite | Result | What it covers |
|---|---|---|
| `node test/pro-acceptance.mjs` | 100/100 | tasks 1–5, 7, 9, 10 against the fixture |
| `node test/pro-reports.mjs` | 113/113 | #743, #774–#778 modules |
| `node test/pro-review.mjs` | 69/69 | #779–#782 Worker modules on the D1 shim, plus the PR review regressions |
| `node test/pro-product.mjs` | 107/107 | #809–#820 contracts |
| `node test/pro-ui.cjs` | 34/34 | reports page in Chromium, flag-on and flag-off, including reopening after a lapse |
| `PRO_SHELL_SITE=… node test/pro-shell.cjs` | 63/63 | shell, inbox, workspace screens; 320/390/1440 reflow |

## The bridge from portfolio to report

`worker/lib/pro/portfolio-report.js` → `reportInputFromPortfolio()` turns one
sealed `portfolio-view/1` (from `worker/lib/portfolio-cutoff.js`, #847) into a
report input. It refuses, and does not repair, any of the following:

| Problem | Refusal |
|---|---|
| no view or no book | `missing_basis` |
| mixed-branch reads (the view is rejected) | `mixed_branch_inputs` |
| a view for another book | `book_mismatch` |
| a snapshot that doesn't match | `snapshot_mismatch` |
| a membership version different from the book's | `membership_changed` |
| holdings, wrapped claims, loans or flows read under a different `view_hash` | `basis_mismatch` |
| an account not in the membership snapshot | `not_in_membership` |
| an observation after the cutoff | `after_cutoff` |

The revision then carries `content.sources` with these fields:

- `membership_version`
- `snapshot_hash`
- `view_hash`
- `job_id`
- `cutoff`
- `policy_revision`
- `view_status`
- `missing_partitions`

These are bound into the digest, so every report states exactly one membership
revision and one observation cutoff.

## Task results

1. **Create, save, preview, export (#743–#778): met.**
   - A draft is created from the bridge, saved to the library and reopened with the same digest.
   - The preview's exceptions list names B's breach, the unpriced asset, the excluded asset and the unread partition.
   - JSON, CSV and print HTML are each written through `deliver()`, and the file names carry the digest.
2. **Subtotals and source revision (#775): met.**
   - Every section subtotal equals the sum of its rows.
   - The per-account subtotals sum to the book totals.
   - Coverage counts add up across section and account subtotals, and the coverage label is the same in every format.
   - All seven `sources` fields are present, and dropping any one of them gives `source_basis_incomplete`.
3. **Draft state and privacy before export (#776–#777): met.**
   - Moving a section, the notes, the template and the commentary toggle all survive a save and reopen.
   - The privacy review blocks export until the exceptions are seen.
   - Owner notes, recipient notes, `ai_spend_usd` and `grant_id` never reach any format.
4. **Format parity (#778): met.**
   - JSON, CSV and print agree on revision digest, coverage, units, assumptions, scenarios, flows and missing observations.
   - The CSV re-imports outside the app (`python3 -I` csv module) with the same values.
5. **Consent, expiry, corrections, period comparison (#779–#782): met.**
   - Issuing a copy runs the real review path: submit, approval by an independent mandate, issue job, signed copy (ed25519 test key) and an in-memory object store.
   - The copy is charged exactly once.
   - Recipient grants expire on time, and revocation is immediate.
   - Each correction keeps the original as history.
   - `comparePeriods` pins both digests. A membership change between the periods is attributed to `membership_revision`, and the trend is suppressed with `membership_changed`.
6. **Shell, risk inbox, alert correction, coverage history (#809–#812): met behind `pro_shell`, on labelled sample data.**
   - Bottom bar: Alerts now opens `/dashboard/inbox/`.
   - The inbox has tabs for loans and holdings, alert cases and coverage.
   - Loans and holdings:
     - −15% stress gives HF 1.0625 with a 500 USD buffer;
     - −20% reaches the threshold;
     - the no-debt position shows "No debt", never infinity;
     - a bad custom input is explained and not applied;
     - "Add this comparison to a report" lands as a Reports draft.
   - Alert cases show delivery outcomes (including a blocked webhook), monitoring gaps, the corrected evidence with its original time kept, and acknowledge, assign and close actions.
   - Coverage shows unknown rows with their reasons, "1 known active, 19 unknown" LP positions, and a comparability check across an account-type change.
7. **Multi-asset, vault, staking, LP, synthetic (#813–#815): met.**
   - Look-through NAV is 30085 with no double counting.
   - Collateral that is also a holding is counted once.
   - Shared capacity is split, not duplicated.
   - Pending 3000, receivable 45 and restricted 20 stay outside the available amount.
   - A wrapper cycle is shown as missing (`unresolved_cycle`), never counted.
8. **Scope, entitlements, admin, recovery (#816–#820): met behind `pro_shell`, at `/dashboard/workspace/`.**
   - A return path is restored only after the access check runs again.
   - Each consent can be withdrawn on its own, with a receipt and its retention text.
   - The plan table, the New report button and the capability check agree for all eight plan fixtures, and a double click starts one request.
   - Admin destinations show permitted, denied or re-auth for each role.
   - Production controls are off (`CONTROLS_LIVE = false`). Self-promotion and expired elevation are refused, and support sees masked scope.
   - There are nine recovery states, each with a safe way back, and a link to `/trust/`.
9. **One membership revision and cutoff (#844–#852): met.**
   - Every input shares the same basis; the eight refusals above are each tested.
   - Account C joining later produces a new, visibly distinct revision.
   - Absent and unread partitions are told apart.
   - Health factors are per account (A 1.25, B 0.80), with a 400 deficit on B. The pooled 1.16 is never published.
   - The routed swap reports 200 given and 199.50 received. The 399.50 of pool-leg inputs is shown only as venue detail.
   - `incompatibilities()` reports "membership_version differs" between runs on different memberships.
10. **#871 acceptance:**

| #871 criterion | Status | Evidence |
|---|---|---|
| AC1 two-wallet, one excluded asset, create → export; zero AI budget, no external host, no token/seat requirement | **Met** | pro-acceptance §1, §10; fetch count 0 |
| AC2 B below threshold; no 1.16 portfolio HF; no 399.50 volume; formats agree | **Met** | §9, §4, §10 |
| AC3 accepted explanation with evidence and method; removable without recomputing; no second charge | **Met** | §10: digest and computed facts unchanged with the explanation removed; issue job charges once |
| AC4 new membership / withdrawn claim / reorg → distinct revision; no private notes, AI spend, grants or other client wallets in print | **Met** | §9, §3, §10 |
| AC5 phone/desktop frames, role and entitlement screens, entry/return, keyboard/reflow, denied path attached to #833 | **Blocked: owner/design** | Keyboard, reflow and denied paths are tested in `pro-shell.cjs`. The frames and #833 attachments need the design system (#716) and the owner. |

## Owner-only and blocked items

These are not done, by design.

- **Turning on `pro_reports` or `pro_shell`** in `_config.yml` is the owner's decision.
- **Wiring `/api/v2/reports`** waits on S03: the routes go in `worker/index.js` and the pro suites go in `test/run.mjs`. That also needs the proposed `pro_reports` migration applied (`test/fixtures/pro-reports/proposed-pro-reports.sql`) and the migration slot agreed on #200.
- **Issuance grant list** `PRO_ISSUANCE_ACCOUNTS` (Worker variable): nobody holds the issuance grant until the owner sets it.
- **Issued-copy signing key and archive bucket:** production secret and R2 binding. The test signer and the in-memory store are fixtures only.
- **Design frames and #833 evidence** for AC5 and for the screens; upstream design issues #719–#721, #728–#732, #735, #739, #740 and #744 are still open.
- **Claims register:** main currently fails `claims-lint` on two "probability of default" negations (`dashboard-score.js:297`, `risk-badge.js:39`). Open PR #898 adds the register row. This branch adds no duplicate.

## Reproduce

```bash
node test/pro-acceptance.mjs
```

```bash
bundle exec jekyll build --config _config.yml,<flags.yml with pro_shell and pro_reports true> -d /tmp/site-pro
```

```bash
PRO_SHELL_SITE=/tmp/site-pro node test/pro-shell.cjs
```
