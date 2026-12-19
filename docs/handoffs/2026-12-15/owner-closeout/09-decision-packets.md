# 9. Go / narrow / stop decision packets: pilot and launch acceptance

**These packets do not decide.** Each lists the decision, the issue's own criteria, the evidence that exists at `main` `722ed63` (plus open PRs, marked), and the evidence still missing. Where an issue states a default for missing evidence, that default is quoted; applying it is the reviewer's call.

Legend: ✅ evidence exists · 🟡 fixture or draft only · ❌ none.

## 9.1 V1 · Ethereum pilot: go, narrow or stop (#832)

Parents: #712, #715. Inputs: C1–C12 (#785–#796).

| Criterion (from #832) | Evidence | State |
|---|---|---|
| Redacted result table for all 25 networks; reopen condition per unsupported network | PR #884 (draft): 25 decisions, Ethereum `candidate-only`, 24 `blocked` | 🟡 not reviewed, not merged |
| Complete test log and capacity assumptions | PR #884: C3/C4/C5/C7/C9 fixture suites (287 checks); C6 #790, C8 #792, C10 #794, C11 #795, C12 #796 not started; every C9 measurement `not_measured` | 🟡 / ❌ |
| Independent verification of position, scenarios, exceptions, correction chain | C6 single-block Aave V3 reconstruction (#790) not started; C7 math on fixtures only | ❌ |
| Unsupported claims identified (availability, finality, coverage) | not written | ❌ |
| Signed reviewer decision for scope, re-evaluation trigger, stop condition | needs #527 validator decision | ❌ |
| Demand thresholds documented even if studies pending | #801/#830 criteria exist in issue text; no study run | 🟡 |

Gateway permitted uses and cost (#786): no private worksheet, no quote → by the issue's rule "zero cost and approval cannot be inferred from silence".

**Rule in #832:** "A favorable technical decision never authorizes spending or launch."
**Options the reviewer can choose from:** go (requires every row ✅); narrow (e.g. fixture-only qualification continues, no live route); stop (record reopen conditions).
**Evidence-supported state today:** the criteria for a go are not met; a narrow or stop record can be written from the evidence above.

## 9.2 V2 · UI coverage gate for every role (#833)

| Criterion | Evidence | State |
|---|---|---|
| Fail on duplicate/missing IDs, unowned route, hidden action, uncovered state | #713 traceability page and design boards (`/prototype/713/`, merged in #839) | 🟡 static frames only |
| Widths 320–1440, real iOS Safari and Android Chrome, keyboard, zoom, motion, screen reader | browser suite runs Chromium at desktop and 390px; `docs/accessibility-manual-pass.md`; Firefox/WebKit not in CI (#140, #579); real devices not recorded | 🟡 |
| Mobile report preview, cancelled export, stale source, evidence correction | Pro reports not built (#743) | ❌ |
| Failures published with fixture, route, screenshot, severity, owner, retest | none | ❌ |

**Rule in #833:** "No static mockup counts as end-to-end evidence."

## 9.3 V3 · Each paid release and asset-class expansion (#834)

| Criterion | Evidence | State |
|---|---|---|
| Personal report permitted with restricted inputs excluded; client issue and partner redistribution stopped | licence register fail-closed in draft #874; Pro report not built | 🟡 |
| Missing mandatory evidence blocks the whole assessment | abstention behaviour on `main` (#119, #551 partly; PR #685 conflicted) | 🟡 |
| No external rating without class gates, model review, validation | all class gates `not_started` | ✅ (as a block) |
| Separate sign-off per product and cohort | no sign-offs | ❌ |
| Repeat use, willingness to continue, servicing cost reviewed before expansion | no pilot run (#830, #831) | ❌ |

**Rule in #834:** "Keep unqualified features disabled"; "No trial, live activation, price change or purchase from a planning-only ticket."

## 9.4 Q1 · Personal Pro reports across multiple wallets with optional AI (#871)

| Criterion | Evidence | State |
|---|---|---|
| Create/save/reopen/preview/export PDF, CSV, JSON for a two-wallet fixture, zero AI budget, external hosts off | deterministic cores only in draft #874 (#844 membership, #847 cutoff, #850 loan health); no routes, UI or export | 🟡 |
| Account B flagged; no pooled HF 1.16 or 399.50 volume published | `worker/lib/loan-health.js` (draft #874) | 🟡 |
| AI explanation removable without recompute; no second charge | usage ledger and price book cores (draft #874); no AI integration | 🟡 |
| Revision on membership change, withdrawn claim, reorg; no leaks in print | not built | ❌ |
| Frame references and denied/interrupted path to #833 | not done | ❌ |

## 9.5 Q2 · One financial decision across app, API, assistants, offline files (#872)

| Criterion | Evidence | State |
|---|---|---|
| Channel parity of values, signs, denominators, timestamps | no MCP Worker (#800), no portable snapshot (#870) | ❌ |
| Only a user-confirmed hosted run posts a debit | reservation/journal core in draft #874 | 🟡 |
| Grant withdrawal mid-session | not built | ❌ |
| Reviewer sign-off per enabled channel | none | ❌ |

**Rule in #872:** "Mock coverage does not establish live host compatibility."

## 9.6 Q3 · Independent launch decisions for portfolio, news, paid agents, connectors (#873)

| Criterion | Evidence | State |
|---|---|---|
| Synthetic core demo without external RPC, hosted inference or connected assistant | partial cores (draft #874) | 🟡 |
| Study: 10/12 find vulnerable loan in 45 s; 5/6 advisors export in 3 min; 3/4 integrators reproduce | no study; recruitment needs owner approval (#542) | ❌ |
| Paid analysis disabled without receipts, rights, journal recovery, settlement, price acceptance, quality benefit | no paid analysis exists | ✅ (as disabled) |
| Misinterpretation blocks release; unsupported channels off | — | rule |
| Frame references to #833 | none | ❌ |

**Rule in #873:** "Do not treat a positive research outcome as deployment authorization."

## 9.7 Validation pilots (#801, #830, #831)

| Issue | Gate stated in the issue | Evidence | State |
|---|---|---|---|
| #801 S1 willingness to pay | ≥ 4 of first 6 eligible organisations show artifact, recurring pain, decision maker, budget route | no interviews; requires owner authorisation for contact or spend | ❌ |
| #830 S6 three-team pilot | 2 independent buyers accept dated priced scopes; ≥ 2 teams complete reviews in ≥ 3 of 4 eligible weeks | not started; depends on #801, rights matrix, privacy gate | ❌ |
| #831 S7 renewal economics | 2 paid continuations; cost per completed review with low/central/high scenarios | C9 cost model in PR #884 has no measurements | ❌ |

**Rule in #801:** "If deferred, record the decision and leave evidence uncollected."

### 9.7b Evidence to collect before #830–#834 can be decided

| Issue | Evidence item | Producer | Exists? | Blocked by |
|---|---|---|---|---|
| #830 | Rights matrix for every promised input and output | #195, packet 04 | 🟡 register drafted (#874), terms unread | L1–L2 |
| #830 | Independently reviewed service boundary (privacy, tenant separation) | #822 X2 | ❌ | #527 validator, #127 |
| #830 | Comparable scoped offers (unit, currency, duration, use, support) | owner | ❌ | #801 outcome; pricing is the owner's call |
| #830 | Eligibility definition (material event or scheduled review) fixed **before** observation | product, reviewed | ❌ | — |
| #830 | Per-team week log: eligible weeks, reviews, reminders, dispositions, failed attempts | pilot operator | ❌ | onboarding authorisation |
| #831 | Cost ledger split into setup/R&D vs recurring (source, compute, storage, delivery, render, support, analyst) | ops; C9 model (#793, PR #884) | 🟡 model only, `not_measured` | metered run (Q5–Q6, packet 04) |
| #831 | Continuation outcomes per eligible pilot (paid / pending / refused / unknown) | owner | ❌ | #830 |
| #831 | 4 qualified integration interviews for an embedded API | discovery | ❌ | D1–D4 |
| #831 | Frozen 4-question comparison against two permitted alternatives | #253 protocol | ❌ | access to the alternatives' terms |
| #832 | 25-network table signed; C6 Aave V3 single-block reconstruction (#790) | C1–C12 | 🟡 / ❌ | N1, G1–G3 |
| #833 | Real-device results (iOS Safari, Android Chrome), screen reader, failure register | QA | ❌ | devices; Pro report UI (#743) |
| #834 | Per-product sign-off records; class gate events | owner, #527 validator | ❌ | all class gates `not_started` |

Safe options for every pilot issue today: **record "not yet decidable" with the missing rows above**, or **narrow** to fixture-only work. Neither needs spend, contact or activation. "Go" is not supported by current evidence for any of #830–#834.

## 9.8 What the owner signs

For each of #832, #833, #834, #871, #872, #873: decision (go / narrow / stop / not yet decidable), scope, reviewer role, re-evaluation trigger, stop condition, date. For #801: authorise discovery (with segment counts and spend ceiling) or record deferral.
