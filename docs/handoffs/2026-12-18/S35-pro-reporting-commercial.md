# DFS-20261218-S35: Pro reporting delivery check and commercial decision package (#743, #801, #831)

**Base:** `main` @ `6aa93c70`. **Branch:** `claude/serene-einstein-wbvnzo`. **Claim:** #200 comment 7838540740.

Synthetic fixtures only. No route, flag, binding, migration slot, price, billing, outreach, purchase or deploy. `pro_reports` and `pro_shell` stay off.

This record grants no production access, spending, outreach or release approval. Every commercial item below is for the owner to decide.

## 1. Delivered

| Item | Files | Evidence |
|---|---|---|
| Cross-format defect fix: CSV and JSON now carry only what the preview shows, and name what was left out | `assets/js/pro/export.js`, `docs/data-contracts/report-revision.md`, `_changelog/778-export-section-scope.md` | `test/pro-export-parity.mjs` 26/26 (80 cases); disabling the fix fails 5 checks |
| PDF/CSV/JSON parity matrix and reproducible acceptance fixtures | `test/pro-export-parity.mjs`, `scripts/validation/pro-report-matrix.mjs` | `docs/validation/pro-reports-s35/README.md` |
| Synthetic report examples, one per template plus each book state and a recipient copy | `scripts/validation/pro-report-examples.mjs`, `docs/validation/pro-reports-s35/examples/` (28 files, sha256 manifest) | `--check` and the parity suite |
| Self-serve Pro renewal economics, extending #831 | `scripts/validation/pro-renewal-economics.mjs`, `test/fixtures/pro-renewal/synthetic.json` | `test/pro-renewal-economics.mjs` 30/30 |
| Updated browser assertion that encoded the defect | `test/pro-ui.cjs` | 37/37 on a local `_site/` build (36/36 before, plus one new check) |

No change to `capabilities.js`, `revision.js`, `composer.js`, `library.js`, `worker/`, `test/run.mjs`, migrations or flags.

## 2. Pro reporting feature inventory (#743)

| Capability | Child | State on `main` | Open work and owner |
|---|---|---|---|
| Solo Pro authorization, no seat, no AI | #774 | `capabilities.js`; seats and AI are not evaluated (pinned) | Route served by #1014 (S04, open); UI = server parity #971 (open) |
| Frozen typed revision, reconciled subtotals | #775 | done, verified by S04 | — |
| Library, drafts, 5 templates | #776 | done; drafts are local (`localStorage`) | Sync is restricted and flagged off |
| Composer, privacy review, exceptions preview | #777 | done | Template `output_mode` is never read (§4) |
| Local PDF, CSV and JSON | #778 | done; **section scope fixed here** | — |
| Multi-wallet personal report | #871 | `pro-acceptance` 117/117 | — |
| Client books, consent, approval | #779 | Worker modules plus proposed SQL | No migration slot. Flag off |
| Issued and signed copies | #780 | `processIssueJob` | No queue consumer. Signing key and R2 are owner items |
| Recipient access, corrections | #781 | done at module level | Needs persistence |
| Period comparison, recurring drafts | #782 | module; permission is checked on every tick | Tick not wired to cron or a route |
| Treasury and performance sections | #783, #784 | PR #985 (S11) | Merge and SUITES line with S03 |
| Mandate, FX treasury, diligence annex | #827, #829, #808 | libraries and prototypes | Not in the template library (§3) |
| Field permissions, revocation, contention, rehearsal | #744, #751, #758, #807 | PRs #940, #941, #997, #922 | Their owners |
| Mobile comprehension study | #805 | `mobile-study.mjs` | Not run: needs owner authorization |
| UI coverage gate | #833 | PR #972 | — |

**Personal Pro without a second seat** (task 6): pinned in `pro-reports` (#774 checks) and `pro-product` (#817 seats never gate personal reports). The parity matrix adds that no export carries a seat, grant or billing field.

**Deterministic without paid AI** (task 7): every one of the 80 cases rebuilds byte-identically, with `fetch` replaced by a thrower and zero calls. AI commentary is optional, and turning it off changes no figure (`pro-acceptance` AC3).

## 3. Missing templates and sections (task 2)

The library has five templates (`library.js`), all for a personal user. The advisor and institutional work has sections but no template entry:

| Proposed template | Sections it would bundle | Depends on |
|---|---|---|
| Recurring review (period over period) | summary, exposure, loans, coverage, period comparison | #782 cutoff comparability; tick wiring |
| Treasury cash coverage | summary, treasury schedule, coverage | #783 in #985 |
| Performance attribution | summary, return bridge, coverage | #784 in #985 |
| Mandate limit review | summary, mandate limits, breaches, coverage | #827 |
| Institutional diligence annex | reviewed exposure report plus annex | #808, and the issuance branch #779/#780 |

I did not add these: each needs its owner's section to be on `main` first. Once it is, each one is a single `TEMPLATES` entry, and the parity matrix covers it automatically because it iterates `TEMPLATES`.

## 4. Findings

| # | Finding | Status |
|---|---|---|
| F1 | CSV and JSON exported holdings, scenarios and notes that the layout and the preview did not show, recipient copy included (Blank, Lending stress, Exceptions only: 5 rows, 3 valued) | **fixed** and tested |
| F2 | `TEMPLATES[].output_mode` is stored but never read. On a complete book, the Exceptions-only template prints "Complete report" with all figures left out | recorded. The left-out line now says so. Decision for #777 |
| F3 | Withheld revisions: print lists no rows, while JSON and CSV list row ids and states with null values | recorded as intentional (no figures), pinned |
| F4 | Source identity is in every JSON and CSV but in the print Appendix only | recorded as intentional (identity, not holdings) |
| F5 | Entitlement gaps: route unserved until #1014; plan rights vs legacy AI allowances (#856); no billing provider; seats display-only | listed for owners. No change here |

## 5. Commercial decision package (#801, #831)

### 5.1 What one more subscriber-month costs

`scripts/validation/pro-renewal-economics.mjs` uses integer nano-units. A missing material cost blocks every total. Zero subscribers leaves the unit cost undefined. No price is assumed.

The rates in `test/fixtures/pro-renewal/synthetic.json` are **placeholders**, not quotes or measurements. They must be replaced by #793's measured figures (S12, PR #981) before any decision.

Synthetic month (units are an unnamed currency):

| Path | Scenario | Cost per paid subscriber-month | Variable part | Per local report | Per issued copy | Break-even price (variable) | Break-even price (with fixed) |
|---|---|---|---|---|---|---|---|
| Personal (200 subscriber-months, 450 local reports) | low | 0.1950 | 0.1700 | 0.0000 | — | 0.4840 | 0.5098 |
| | central | 0.5150 | 0.3900 | 0.0000 (1,333 nanos) | — | 0.7106 | 0.8393 |
| | high | 1.3800 | 0.9800 | 0.0000 | — | 1.3182 | 1.7302 |
| Advisor, issuing (40 subscriber-months, 120 issued copies) | low | 0.6827 | 0.5577 | 0.0000 | 0.0025 | 0.8834 | 1.0121 |
| | central | 1.7935 | 1.1685 | 0.0000 | 0.0060 | 1.5123 | 2.1560 |
| | high | 4.5765 | 2.5765 | 0.0000 | 0.0250 | 2.9625 | 5.0222 |

Break-even includes placeholder card fees (2.9% plus 0.30). Payment deductions are unknown until billing is chosen, and then break-even is `null`.

**What the structure shows, whatever the final rates:**

1. **A personal report has almost no infrastructure cost.** It renders in the browser, so the only server cost is the capability check. The cost of Pro is support, the fixed platform share and payment fees. Compute does not drive it.
2. **Support is the largest line** in every scenario: 47% of the central personal month. Support contacts per subscriber-month is the number to measure first.
3. **Issued copies add little compute** (render plus signing ≈ 0.006 per copy, central). The cost of the advisor path is the support and analyst time that #831's pilot calculator already prices.
4. **The fixed platform share falls with scale.** Below a few dozen subscribers it dominates. Above that, the variable cost per subscriber-month leads.

### 5.2 Renewal

- `renewalTransitions` counts a renewal only when the next period is paid and the payment is dated. Pending, unknown and refunded are counted apart from it and never imputed. Bounds show what the unresolved transitions could do.
- `renewalGate`, with **proposed** thresholds, requires 30 resolved transitions, an unresolved share of 10% or less, and 2 consecutive renewal periods. Until those are met, it reports `insufficient_evidence` and no lifetime figure.
- **Observed:** none. There are no subscribers, no payment and no renewal record. The synthetic cohort is `insufficient_evidence` (16.7% unresolved).

### 5.3 #801 willingness to pay

- The protocol, consent script, gate and capability comparison exist and pass on synthetic data (`risk-wtp-study` 27/27). The status is **`deferred`**: no contact or spending authorization, no interview, no figure.
- **Proposed addition for #805 and #801:** one comprehension task for each recorded finding. Show a participant the Lending stress file, and ask: "Does this file contain all your holdings?" The correct answer is "No: holdings left out by layout". Also show the Exceptions-only file built on a complete book (F2). Both are critical-error candidates under `mobile-study.mjs`'s `false_completeness`.

### 5.4 Expansion (#831)

Every #831 gate input is missing: continuation outcomes, integration interviews, teams with repeated need, and comparison runs.

**Recommendation: no expansion now.** Sequence instead:

1. Personal release: merge #1014, run the #834 release decision, then the owner flips `pro_reports`.
2. With authorization, the #801 study. It decides between the recurring advisor review and a machine-readable feed.
3. #831's gates on observed data.

If the owner wants one scope prepared in parallel, the **recurring review template** (§3) is the cheapest to test. It reuses #782 and needs no new source, chain or rights.

## 6. Owner decisions (none taken here)

1. **#801 authorizations:** contact and spending, as separate dated decisions bound to the protocol hash. Or keep the study `deferred`.
2. **Section scope (F1):** confirm that files follow the layout. Alternative: files are always complete and the print adds every section. The fix implements the first option, behind the flag.
3. **Template label (F2):** should the Exceptions-only template force the "Exceptions-only" label on a complete book?
4. **Renewal gate thresholds** (30 / 10% / 2 periods), or other values.
5. **Price and payment provider:** not set. Only break-even is reported, and no price is proposed.
6. **Cost rates:** adopt #793's measured figures (S12, #981) in place of the placeholders.
7. **Release:** `pro_reports` on, after #1014 and #834.
8. **Advisor templates (§3):** which to add once their sections land.
9. **#736** (subscriptions and renewal-exception design) has no PR. It belongs to the S05/S06 design lane.

## 7. Coordination

| Session | Item |
|---|---|
| S03 | SUITES lines for `pro-export-parity` and `pro-renewal-economics` (manifest entries are `deferred` with the reason) |
| S04 | #1014 serves the route these exports sit behind. No overlap in files |
| S11 | #985 also edits `export.js`. This change adds one helper and one `layoutScope` line at the top of `toJSON`, `toCSV` and `toPrintHTML`, plus one JSON key, one CSV meta row and one print line. Whichever lands second rebases. R15/R16 attachments are already section-filtered, so `layoutScope` passes them through |
| S09 | #984/#996: AI usage stays pass-through. The renewal calculator never nets it into report cost |
| S12 | #981 cost categories: the meters here map to #831's `RECURRING` categories and should take #793's figures |
| S18 | `s18-pro-report-oracle` still passes 79/79 |
| S27 | #1009: no shared files |

## 8. Test results (this branch)

| Suite | Result |
|---|---|
| `pro-export-parity` (new) | 26/26 |
| `pro-renewal-economics` (new) | 30/30 |
| `pro-reports` | 133/133 |
| `pro-acceptance` | 117/117 |
| `pro-review` | 100/100 |
| `pro-product` | 148/148 |
| `pro-attachments` | 46/46 |
| `pro-flows` | 33/33 |
| `pro-news` | 64/64 |
| `s18-pro-report-oracle` | 79/79 |
| `risk-pilot-economics` | 34/34 |
| `risk-wtp-study` | 27/27 |
| `pro-ui` (browser, local `_site/`) | 37/37 |
| `pro-shell` (browser, flag-on build) | 156/156 |
| `test-manifest`, `changelog` | 25/25, 123/123 |
| Whole tree, `npm test` | 363/363 suites, 19,281 checks |

**Not run:** no real device or screen reader was used. The new suites are not yet in `test/run.mjs`, so `npm test` does not include them.
