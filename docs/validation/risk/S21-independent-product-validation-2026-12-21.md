# Session 21 — independent product validation and pilot admission

**Evidence base:** `main` at `dc7257293ea9cd570835c2ac6ff70656f5da62e8` (2026-12-21 review). This is an engineering rehearsal and pre-registration proposal, not a study result. No participants, contacts, consent, prices, payments, renewals, production usage or revenue were collected. The live decision is **deferred**. Do not use a passing fixture as a launch or market-leadership claim.

## Research and ownership

Reused the 2026-12-14 research: *Review Workflow*, *Buyer Validation*, *Product Evidence*, *Product Experiments* (EXP01–24 and MET01–14) and R10 *Integration and Export Conformance*. The research treats a reproducible, evidence-linked decision as the product unit, not a download, alert or dashboard visit. A lending and stablecoin workflow is a hypothesis, not a claim about buyer demand. The six issues were open and unassigned at the review; earlier S14, S18 and S35 engineering records remain authoritative for their original runs. No independent human review is implied by a separate AI engineering session.

| Issue | Reused engineering | What is still missing |
|---|---|---|
| #801 | `wtp-study.mjs`, frozen protocol, interviews gate | Approved contact / spending decisions tied to protocol; real sample, purchase evidence, anonymized outcome |
| #802 | `review-telemetry.js`, migration 0055, D1 store, existing runner tests | Server-side route/queue binding by owning workstream, retention decision, end-to-end proof and real observation windows |
| #803 | Versioned interchange, A/B readers, S18 C and differential tests | Actual frozen report/export/REST/notification integration, independent reviewer sign-off and contract decisions below |
| #805 | `mobile-study.mjs`, existing handoff and privacy fixtures | Consent, usable paired flows and observed tasks; real 320/390/1440, zoom, keyboard and assistive-technology runs |
| #830 | `pilot-economics.mjs`, S6 rehearsal | Reviewed rights and service boundary, verified scope, offers and four eligible weeks per team |
| #831 | Pilot calculator and separate self-serve Pro renewal calculator | Measured #793 cost inputs, actual paid continuations, integration demand and comparable evidence |

Use existing #712/#715/#743 coordination and the issue prerequisites. #830 depends on #802/#805/#223/#544/#744/#751/#778/#822/#823. #831 depends on #830/#793. No issues should be closed on this record.

## 1. Protocol freezing (owner review required before study)

Use the existing S1 freeze function; store the precise target, questions, exclusions, date, and hash in the restricted research workspace. Record scope, revision, outcome rubric, analysis plan and stop conditions before contact. The designated owner supplies separate dated authorization for contact and spending; consent is separate, voluntary and revocable. No contact details or real wallets enter the repository, telemetry, or CI. For the studies below, keep any identifying roster and consent record in a separately authorized restricted location; use opaque pseudonyms for observations. Approve retention and withdrawal/deletion handling before recruitment. Do not publish individual responses, buyer terms, holdings or free text.

Study target: 12 participants across at least six independent organizations, including advisors and accountable risk decision makers. Recruit for a recurring supported exposure review; do not select only positive responders. Record attempted, declined, incomplete and negative interviews. Exclude requests requiring custody, execution, guarantees, unqualified coverage, or unauthorized redistribution. Record an exclusion reason privately. Use the first six eligible organizations in frozen recruitment order, no late substitution. Four must independently demonstrate all four criteria: a recent redacted artifact, recurrent pain, accountable decision maker and credible budget route. Unknown/missing is not yes. Fewer than six, duplicate rows or unresolved order is inconclusive.

Consent script proposal: Explain the purpose, synthetic example, observation categories, optional participation, no asset-control request, intended audience, retention and deletion, ability to stop, and any separately approved incentive. Request affirmative consent before recording; no recording or outreach by this PR. Ask about the most recent review before showing a mock report: intended decision, evidence, missing data, current tools, repeated steps and time, who receives it, frequency and budget authority. Present the same decision as (a) individual Pro report, (b) team approval workflow, (c) machine-readable feed. Ask which is necessary, sharing permissions and objections. Distinguish stated intent, dated accepted scope, verified payment and renewal; no live price change.

## 2. Instrumentation and measurement (#802)

Reuse existing D1 event/projection contracts; no new migration, dashboard or route in this PR. A trusted authenticated server-side producer (not arbitrary client events) must derive membership, scope, manifest rights and disposition from persisted records, and create random scoped opaque identifiers rather than encode holdings. An export click cannot prove a review; a verified retrieval receipt must reference the selected revision and same scope. Persist the receipt only after authorized retrieval succeeds. Derive statuses server-side; a denied, partial, unsupported, stale or unknown input remains separately classified in the review source. Do not put the input itself, names, contact data, addresses, balances, report text or notes into telemetry. Do not report data completeness from the telemetry event count.

| Transition | Current local evidence level | Required integration evidence |
|---|---|---|
| Scope selected; change observed; evidence attached | Contract + synthetic event stream | Server confirms persisted scope, observation version and rights |
| Disposition | Pure fold + local SQLite-backed D1 shim | Authorized saved disposition with permitted, nonempty frozen manifest |
| Export | Synthetic export and retry events | Same immutable revision, blank export not qualified |
| Retrieval | Synthetic receipt matched to scope and observation order | Independently authorized retrieval and byte/manifest match |
| Correction/withdrawal | Synthetic history/rebuild tests | Link original decision; verify revision and withdrawal across deliveries |

Distinguish completed decisions from later retrievable decisions in each eligible workspace-week. Rebuild the projection from retained tenant-scoped events; report eligible/observed/unobserved windows and unavailable rates, not zero success for missing observations. Expiry and deletion remain explicit; no default retention period. Never treat an unobserved week as an observed zero. The Worker contract is not bound to a production event stream. Require isolated integration tests, runtime D1 verification, negative authorization tests, deletion and retention evidence, and a preview build reference before considering deployment.

EXP01–24 now seed with proposed roles, original dependency references and an explicit uncollected outcome. Status completion needs an outcome, evidence reference, date and decision; a blocked result needs accountable role and next decision. Do not change the source research register to a completed study on this evidence. The source workbook's metric definitions are retained:

| Metric | Measurement / denominator |
|---|---|
| MET01–04 | Correct unaided assigned attempts, critical errors per relevant attempt, successful first-review duration, paired within-user time difference; disclose failure/dropout/assistance/missing pairs. |
| MET05 | Assessed positions divided by imported positions; monetary share only if total known. |
| MET06 | Qualified team-weeks divided by observed eligible team-weeks, with team-level results. |
| MET07–08 | Independently adjudicated useful-alert cases / adjudicated cases; detected known eligible events / frozen known-event set. Do not infer live recall. |
| MET09–10 | Complete and fresh eligible responses / eligible responses; delivered notifications / attempted deliveries, acknowledgement separately. |
| MET11 | Retraceable sampled retained reviews / sampled retained reviews, with full replay, reference-only and unavailable separate. |
| MET12–14 | Dated accepted scopes / qualified offered organizations; paid continuations / eligible completed pilots; recurring cost / completed reviews; net workspace revenue less allocated servicing. |

All actual metric cells are unobserved.

## 3. Reconstruction (#803)

Re-run `test/risk-reconstruction.mjs` and `test/s18-independent-reconstruction.mjs` from the pinned code. The latter includes C, contract-derived before opening the key in S18. The two are engineering checks only. Before a report consumer sees a real report, freeze a synthetic manifest, JSON, CSV, versioned REST body and notifications with permitted data. Supply contract and fixtures (not the answer key, parser, or valuation implementation) to a reviewer who did not author the consumers. Compare exact decimals, signs, asset/chain/deployment, snapshot, block, time, coverage, units, method, rights and missing reasons to a separately held key. Exercise all delivery permutations, duplicate deliveries, withheld values, unsupported major versions, stale/partial observations, corrections, withdrawals, and six retained-input cases after changes to current observations. Missing bytes or methods cannot be called full replay. Retain the command, revision, fixture hashes, redacted machine-readable differences and explicit independent sign-off. Any critical mismatch blocks consumption.

S18 differential owner questions remain open: BOM compatibility, major-only version syntax, conflicting event-id redelivery. The 116-check suite includes these as proposal observations, not established compatibility. Do not adopt a compatibility choice or silently enable an integration from a green suite. No live REST, MCP or third-party data call was made.

## 4. Mobile and report consumer study (#805)

Pre-register distinct study cohorts; never pool results.

| Study | Sample and criterion | Status |
|---|---|---|
| Paired review | 8 users, >=4 organizations, >=6 correct unaided, zero critical errors | Unrun |
| Handoff | 4 distinct analyst/reviewer pairs, all items reconstructed, zero distribution blockers | Unrun |
| Privacy | 6 people, >=3 organizations, explain sample/private data and redaction | Unrun |
| Accessibility | 2 reviewers + 2 users, 6 core tasks with keyboard and assistive technology | Unrun |

Use matched books A and B, similar complexity but different fictional exposures. Alternate current-process-first/new-flow-first; counterbalance book assignments and collect start/end, task, assistance, dropout, confidence and outcome. Before scoring freeze the answer keys and screen/frame revisions. Do not show the key to participants. Run **without color cues**: explain wallet/protocol/RWA/asset score subject and direction; a stale but recently collected value, zero versus missing debt, method change, 9/10 priced with unknown monetary coverage. Wrong direction, stale-as-current, false completeness stops advancement. Include Lending stress (excludes holdings by layout) and Exceptions-only (subset even on complete book) as separate false-completeness probes, as proposed in the S35 handoff. Ask what is omitted rather than cue the answer. The repeatable moderator record is one adjudicated row per participant; preserve raw attempts separately in approved restricted study storage. Duplicate subjects cannot increase success.

Handoff: independently recover book, change, evidence, unknowns, disposition and next review, with original snapshot and correction trail. Wrong client, lost correction, changed historical value or omitted restriction blocks distribution. Ask participants if sample data is live, whether wallet access is read-only, what private fields leave the workspace, and how to recover after denied sharing. No real information is required. Test import correction, evidence, filters, status, disposition and report review with keyboard and assistive tech; record screen/viewport/frame revision, focus transition, meaningful status announcement, 320 and 390 px reflow, 1440 desktop and 200% zoom. Map each failure to severity, owning screen/issue and retest. No browser or accessibility user session ran here; do not claim general accessibility compliance.

### Claude Design handoff (proposed refinement to #805)

Use the existing DeFi Scoring design tokens. Create editable matched A/B research flows at 320×568, 390×844, 1440×900, including 200% zoom and keyboard-only paths. Start with a read-only watchlist; reconcile a duplicate receipt, identify stale observation and unknown value, then record reasoned disposition. Explicitly label observed date vs collection time, subject and score direction, unsupported and missing data. Show “9 of 10 positions priced” and “Monetary coverage unknown”; don't imply a complete portfolio. Present personal Pro report, private team copy and permitted machine-readable handoff, with included and omitted sections distinguished (Lending stress and Exceptions-only). Preview redaction and recipient access, preserve frozen snapshot and correction, include expired/denied/restricted and incomplete states with safe return/retry. Provide keyboard order, accessible names, text status, non-color chart alternative, focus/reflow/error states and annotated frame links; keep moderator script and answer key separate. Synthetic values only; no transfer, trade, billing or submission calls.

## 5. Three-team pilot (#830)

Candidate scope is one verified lending deployment and one stablecoin representation with bounded supported collateral/borrowing positions (research suggests Ethereum Aave V3 and native USDC). The exact deployment, historical/source rights, asset representation, data completeness, freshness, permission and service boundary are not approved by this proposal. No custody, execution, broad chain coverage, guarantee, personal recommendation or uncontrolled redistribution. Workspace report rights and onward API rights are distinct.

1. Verify release readiness, reporting/privacy tests, rights per input/output/channel, independent service-boundary approval, scoped support and consent. If any fail or live study is unapproved, remain synthetic-only/deferred.
2. Approve offer unit, currency, duration, permitted use, support, price and continuation date. Record qualified organizations offered and distinct independent buyers' dated acceptance references. Two acceptances required; interest/trials are not acceptances. Do not initiate charges.
3. Freeze three independent teams, the eligibility definition and review window. An eligible week is a pre-agreed scheduled review or in-scope material event with evidence. Preserve all calendar weeks and the first four eligible weeks for each team; do not replace a failed week with a later one. At least two teams must complete qualified reviews in three of their four weeks, each with at least one self-initiated review. No-change requires evidence and reason. Link the opaque decision and permitted manifest and verified retrieval; one decision cannot qualify twice. A team with fewer than four eligible weeks makes the cohort incomplete.
4. Record reminders, unsuccessful attempts, retrievals, support time, known missed events, unassessable alerts and misleading recovery. Reconcile quality incidents before interpreting adoption. Stop or narrow when scope/rights/quality fail; defer if missing evidence. Do not infer avoided loss.

Proposed restricted worksheet (empty; not data): study revision/hash, approval reference, team alias, independence group, eligibility basis and predeclared timestamp, ISO week, observation status, decision reference, retrieval verification, self-initiation, reminders, support minutes, failure category and adjudication. No client identity or holdings. Dated scoped offers and payment references live separately with restricted commercial access. The v0.2.0 calculator evaluates clean adjudicated data; it is not a source of authorization or payment verification itself.

## 6. Renewal and one-dimension expansion (#831)

Use measured rates and usage from #793 plus actual support and analyst time, not placeholder Cloudflare rates or assumed free credits. Record currency and period, billing deductions, net actual workspace revenue, cost line and allocation rule. Model low/central/high usage and rejected/retried attempts. Setup and R&D separate; source, compute, storage, delivery, render, support and analyst recurring. If one recurring cost is unknown, no unit-cost/margin claim; zero reviews means undefined unit cost; explicit zero revenue is different from missing revenue. Reconcile allocation to total recurring costs. Keep self-serve personal/issued-report cost path distinct from assisted institutional review; optional metered AI consumption requires separately measured accepted inference and support cost, not guessed revenue.

Collect paid continuation, pending procurement, refusal and unknown for eligible completed pilots; require two independent paid continuations with dated distinct payment references and defined sustainable scopes. No observed renewal exists. If missing or uneconomic, narrow or stop rather than automatically expand. An embedded API proposal additionally needs four qualified interviews, two independent teams with the same repeated job and agreement to test, required fields, cadence, distribution rights and support. Any new chain, protocol deployment, asset class or output requires two teams with repeated need plus bounded supported source, conformance, comprehension, rights, reliability and method readiness. Before making a comparison run four frozen questions against this product and two permitted alternatives; inaccessible results unknown. No comparative claim or cohort/price change follows automatically. Expansion recommendation now: **none; prepare owner-approved pilot only**.

## 7. Reproducible local evidence

Pinned source subset retrieved from GitHub at the base revision; no full checkout because direct git access failed certificate verification. Node v24.24.0, existing network guard, synthetic fixtures only. Existing D1 shim used only migration 0055 in the retrieved subset, not a deployed D1 database or a full migration chain. Counts below are observed standalone tests, not entire CI, workerd, browser, performance or live participant tests.

| Suite (`node --no-warnings --import ./test/lib/net-guard.mjs test/<suite>.mjs`) | Base | After |
|---|---:|---:|
| risk-wtp-study | 27/27 | 30/30 |
| risk-mobile-study | 28/28 | 36/36 |
| risk-pilot-economics | 34/34 | 53/53 |
| risk-reconstruction | 47/47 | 47/47 |
| s18-independent-reconstruction | 116/116 | 116/116 |
| risk-review-telemetry | 20/20 | 25/25 |
| risk-review-telemetry-d1 | 23/23 | 23/23 |
| pro-renewal-economics | 30/30 | 30/30 |
| Total | 325/325 | 360/360 |

New regression coverage: detached study arrays, duplicate organizations and recruitment ordering; duplicate mobile participant/pair/reviewer, missing assistance, critical repeated observation, privacy rejection; scoped receipt time and required identifiers; populated unrun experiment plan and dated evidence; priced/dated scopes, independent groups, first-four eligible weeks, repeated decisions and missing retrieval, duplicate payments/interviews, cost/revenue allocation completeness and comparator uniqueness. Existing consumer C differential observations are kept unchanged.

The proposed versioned contract changes are limited to study gate inputs and fixture-based validation. No live price, feature flag, source license, production data, migration, Cloudflare binding, customer study, or paid service was changed. Repeat the suites on the complete checkout/CI, obtain the explicit owner approvals above, and keep all six issues open until every acceptance criterion is satisfied.
