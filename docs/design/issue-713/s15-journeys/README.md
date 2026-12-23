# S15 · supplemental integrated fixture journeys (#736, #738, #820)

Prepared 2026-12-21 against main dc725729. Not part of the published site; this supplement lives under docs, which is excluded by the current build configuration. Open journeys.html locally in a browser. All content is invented, in-memory and reset on refresh. No external scripts, data, wallet connection, real accounts, payment details, request, settlement, transaction or AI inference. These are editable HTML/CSS/JS research frames, not a replacement for existing Claude Design sources or a release candidate.

## Existing design reused

- #717 P01, #718 P02: pass5/P01 and P02 named variants, original source and spec retained. Tests and implementation follow-up remain in those issues.
- #736 P21: pass3/B21Phone and B21Desk; supplement exercises duplicate/uncertain request and cancellation/suspension in one flow. Do not change plan contracts, price, actual entitlement or historical release status.
- #738 P23: pass3/A23Phone, A23Desk, A23RoutePhone/Desk; supplement makes missing-scope and unavailable inference explicit on both legacy entry surfaces, separates external host, consent, evidence and human review.
- #820 B12: pass3/T26Phone/Status/Methods; supplement shows public interruption, component unknown, corrected record and return path. Existing trust.js helpers and trust/index.html are not edited. #541 security attestation remains separate.

## Frame / route mapping

Each hash is a named, responsive frame. Render the SAME fixture at 320, 360, 375, 390, 430, 768 and 1440 CSS px; no separate device approval. Desktop uses two linked columns; mobile uses a single column with the first action preceding the scope detail. Expected entry/back paths are simulation only.

| Checks | Frame | Entry / route contract (not changed) | Role / entitlement | Safe return |
|---|---|---|---|---|
| U154–161 | journeys.html#subscription | Account/subscription; planned organization/quote routes | Buyer fixture; no real plan | Previous step, next or navigation; preserve request receipt in memory |
| U007, U008 | journeys.html#assistant | /dashboard/risk-profiler/ or /dashboard/risk-chatbot/ selector | Member fixture; missing scope or unauthorized never inferred | Return to question focuses scope; no data submitted |
| U170–175 | journeys.html#assistant | Research assistant / advisor | Advisor fixture; explicit per-question consent, internal vs external destination | Skip, edit choice, withdraw, human log; nothing is rated or approved |
| U195, U196, U197–203 | journeys.html#trust | /trust/, recovery and replacement; help/policy buttons are simulated paths | Visitor; no private book details | Public status, retry, replacement or help |

## State contract

| State | Subscription | Assistant | Public trust |
|---|---|---|---|
| Ready | Request one fixture receipt per step; duplicate or retry returns same receipt | Consent + admitted scope + internal fixture → dated evidence, AI draft label | Historical EX-104 only; never a live score |
| Loading | Submit disabled, no duplicate | No result | Runtime loading is outside this prototype; unknown evidence until verified |
| Empty | No record; don't infer plan | No evidence; no result | Unknown |
| Partial | Missing contract fields | Missing oracle; no new result | Degraded/unknown component, not green |
| Stale | Dated contract, submit blocked | 12:02 UTC with no newer evidence → suppress current result | Stale and stopped feed distinct from website uptime |
| Denied | No permission; retry disabled | Missing permission, external host disabled, unsupported scope explicit | 403/404 no scope disclosure; return to public status |
| Offline | Nothing sent | No submission | Unknown health; retry simulation |
| Error / retry | Failed request; same key reused when retry | Inference unavailable; deterministic fallback only | Rate limit or unavailable → recheck without inventing evidence |
| Superseded / corrected | No implied contract renewal | Contradictory text withheld; human log pending | EX-103 → EX-104; old copies remain dated, cannot be recalled |
| Suspended / ended | History and permitted personal local export retained, new client issue and monitoring paused | No access assumptions | Public status independent of private subscription |

Keyboard: skip link → journey nav → frame controls → evidence / scope actions; focus is explicitly requested on new step, question return and public-status return. Buttons and labels have CSS minimum hit area, visible focus and no drag-only actions. Responsive layout and reduced-motion rule are specified, not verified in browser. No charts are used to avoid implying score validity. This supplement does not implement actual invoice download, org verification, quote/proration, plan comparison or retention contracts; those are existing-design/runtime follow-ups under #736. It does not implement actual consent retention, AI processing, source challenge routing, legal pages, site-wide score suppression or finality feeds. Trust health and evidence record are synthetic, not a production status report.

## Verification

- Run `node test-logic.cjs` from this folder: **57 passed**, minimal DOM adapter only; exercises the script including all eight request receipt actions, repeated retry, access changes, missing scope, consent, denied host, human review, corrections and recovery. This is not browser interaction, reflow, actual focus order or user evidence.
- Parsed HTML using lxml: unique IDs, three frames, every input/select named, no script/link/image/iframe external resource references. All four assertions passed. Inline script and browser test syntax passed.
- Run `node test-journeys.cjs` with Playwright and Chromium installed (optional CHROMIUM_PATH). Tests 7 widths, state transitions and absence of outbound HTTP. Run on 2026-12-22 against main 016a4a47 with headless Chromium 1243: as merged, it failed every run at "AI visible" or "trust visible". A nav click changes `location.hash`, and the frame switches on the asynchronous `hashchange` event, so the check ran before the switch. The test now waits up to 2 s for the frame title to become visible and then asserts as before. With that wait, **639 passed** in 3 of 3 runs, with no script errors and no outbound HTTP request. This is headless Chromium only, not design sign-off.
- Unrun: actual layout screenshots, 200% text, physical iOS/Android, screen reader, full keyboard path, human trials, product routes and live environment. Record expected vs observed and any defects when run. Parent #713, #715, #833 and individual issues stay open. No owner decision, production resource or flag changed.
