# Claude Design prompts · interfaces with no frame and no owner

DFS-20261218-S38. Each prompt below covers an interface that the route walk found missing **both** as a frame in `docs/design/issue-713` **and** as an implemented state, and that no design session (S05, S06, S09, S16, S17, S23) owns.

Every prompt reuses the shared system from #716 (P00): status vocabulary, fixtures, the `DefiState` badges (#138), `defi-btn`, `defi-empty`, the wallet bar and the chart-table disclosure (#137). Do not draw a competing button, badge, empty state or wallet bar. Use simulated data only. Label every frame "Research prototype · simulated data".

Shared preamble for every prompt (paste it first):

```text
DeFi Scoring is a DeFi risk management platform. Reuse the existing DeFi Scoring design system from #716 exactly: dark canvas #0a0a0a, cyan accent #00f5ff for links and focus, the shared primary/ghost buttons, the shared empty and state components and their status words (Loading, Empty, Observed zero, Stale, Partial, Unavailable, Sample). Do not invent new variants of approved components. Simulated in-memory data only: no network, wallet signatures, transfers or real customer data. Label every frame "Research prototype · simulated data". Do not claim prevention of loss, complete coverage, an audit, advisory authorization or compliance. Deliver editable 390×844, 320×568 and 1440×900 frames, a state table, keyboard order and focus styles. Every status is text, never colour alone. Every figure shows its as-of time and coverage.
```

---

## 1 · Session ended mid-task (dashboard-wide), extending U147

- **Role and entitlement:** a signed-in Member or Pro owner whose session expires while a dashboard page is open. This applies to every plan.
- **Entry point and task:** any dashboard route. The user was editing alert rules, a watchlist or a report, or reading the overview. A data call answers 401, and the user must understand that their data is intact and get back in without losing work.
- **Existing components:** wallet bar (`_includes/dashboard/wallet-bar.html`), plan badge, `defi-empty`, toast, and the U147 "Session return" frames I20Phone and I20Desk (#735, S16). This prompt **extends** U147 to the in-page state and does not replace it.
- **Financial data and evidence:** keep the figures already on screen, marked Stale with the time of the last successful read. Never replace them with Empty or zero. Never present a 401 as a source outage. "Sources did not answer" is reserved for data-provider failures.
- **Mobile 390 and 320:** one dismissible but persistent banner under the wallet bar: "Your session ended at 14:02. Nothing was deleted. Sign in again". The wallet bar changes to the signed-out treatment immediately, and the plan badge is hidden. Lists show "Couldn't load: session ended" in place of the empty state. At 320 the banner wraps to two lines and the action stays visible without scrolling.
- **Desktop 1440:** the same banner, spanning the content column. The sidebar stays usable, and Sign in returns the user to the same route and scroll position.
- **Error and recovery:** sign-in returns to the deep link. If sign-in fails or is cancelled, the banner stays. A second 401 after sign-in shows "We couldn't restore your session" with a support link. Unsaved local drafts (reports) are kept and named. A network failure is a different state: "Couldn't reach DeFi Scoring", with Retry.
- **Accessibility:** the banner uses `role="status"` and is announced once. Focus stays where it was, and the banner action is reachable by keyboard as the next Tab stop after the skip link. The banner does not rely on colour and is readable at 200% text.
- **Acceptance criteria:** no list renders "No … yet" after a 401. The wallet bar never shows a wallet or PRO while the session is invalid. Sign-in returns to the same route. Overview wording separates "session ended" from "sources did not answer". All of this is in 3 frames × 4 states (live, expired, re-auth failed, offline).
- **Implementation dependencies:** a shared `DefiAuth` expiry signal (an `api()` 401 hook) consumed by the wallet bar and page scripts. This is #1043 (open part). Alerts is already fixed. Coordinate with #735 (S16) for U147 copy.

## 2 · AI risk profiler and advisor: missing scope and unavailable data (U007, U008)

- **Role and entitlement:** Member (Free or Pro). The advisor asks for no consent and no email address. `/api/chatbot/consent` only stores an address for product updates, when the visitor ticks that box.
- **Entry point and task:** `/dashboard/risk-profiler/` and `/dashboard/risk-chatbot/`, from the sidebar or the overview "Open Profiler" card. The user wants a risk profile or an answer about their own positions.
- **Existing components:** the A23Phone and A23Desk boards (pass 3), the consent card (`_includes/dashboard/intel-consent.html`), `DefiState` badges and the chart-table disclosure for the allocation charts (#137).
- **Financial data and evidence:** every statement links to dated evidence (rating, snapshot, source and as-of time). A missing input is shown as Unavailable, never inferred. The profiler shows which inputs it lacked: no wallet connected, unsupported chain, unpriced asset, or stale oracle.
- **Mobile 390 and 320:** a state card above the input that names the missing scope ("No wallet in scope", "2 of 5 positions unsupported: not scored") with one action each (Connect, See coverage). When inference is unavailable, a deterministic fallback answer: a templated summary of published ratings with "AI unavailable" stated in text.
- **Desktop 1440:** two columns, with the conversation or profile on the left and an evidence and coverage panel on the right. Missing inputs are listed in the panel with their reasons.
- **Error and recovery:** consent declined leads to the deterministic view only, with a way to change it in settings. Inference timeout leads to the fallback plus Retry. A contradiction between the AI text and the evidence shows the evidence with "Answer withheld: contradicted evidence". Personalized advice requests get the suitability boundary copy and a route to a human. Draft AI text can never become a rating.
- **Accessibility:** new messages are announced through a polite live region. Allocation charts have a table equivalent. All controls are labelled, and keyboard send and stop are supported.
- **Acceptance criteria:** each of the missing-scope reasons (no wallet, unsupported, unpriced, stale, consent off, inference unavailable, contradiction) has a phone and a desktop frame. No frame shows a score for an unscored position. The fallback renders with AI disabled.
- **Implementation dependencies:** #738 (P23, unclaimed) for design ownership, plus #806, #181 and #544. Use the existing `/api/chatbot/*` contracts and add no new endpoint.

## 3 · Operator source health on phone: Health, source policy and recovery rehearsal (U032, U177, U183)

- **Role and entitlement:** Super Admin or scoped operator (`is_admin === true`), on call and away from a desk.
- **Entry point and task:** `/admin/` Health tab, and a deep link from an incident alert. The operator needs to acknowledge an incident, check which networks are admitted and whether publication is frozen, and confirm a recovery rehearsal result. They do not need to run destructive actions from a phone.
- **Existing components:** admin tabs, gate, toast and the `.ds-admin__table`, plus the O24Phone, O24Desk and O24Incident boards (pass 3). The desktop frames exist. Only the phone frames for U177 and U183 are missing, and U032 is Partial.
- **Financial data and evidence:** per network, show admission state, head lag and finality in blocks and time, missing ranges, and the last checksum comparison, each with an as-of time. Mask all operational identifiers (node URLs, keys and account IDs).
- **Mobile 390 and 320:** a card per network, sorted so that blocked and degraded networks come first. Source policy is read-only on phone: admitted or denied with its reason, and **no enable path for a denied network**. Recovery rehearsal shows the last run, its result and a diff summary. Acknowledging an incident is the only write action, and it requires a reason.
- **Desktop 1440:** the existing O24Desk layout, unchanged. Add a "Reviewed on desktop" marker to controls that the phone frames deliberately omit.
- **Error and recovery:** session expiry mid-view clears every row (as #1032 now does) and shows the gate. Health endpoint unavailable leads to "Health unknown", never "Operational". A stale reading older than its budget shows Stale. A 403 shows "no sensitive detail".
- **Accessibility:** the table reflows to cards at 320 without horizontal scroll. State is shown in text. The acknowledgement dialog traps focus and returns it to the card it came from.
- **Acceptance criteria:** phone frames for U032, U177 and U183 in the operational, degraded, blocked, unknown, stale and denied states. No frame offers an enable action for a denied network. Identifiers are masked in every frame.
- **Implementation dependencies:** #739 (P24, unclaimed), plus #209, #214, #244 and #258. Use the existing `/api/admin/health` shape (see `test/admin-health-ui.mjs`).

## 4 · Methodology hub frame (U197)

- **Role and entitlement:** a signed-out visitor, analyst or integrator.
- **Entry point and task:** `/methodology/` from the footer, the trust center, rating pages, or the "methodology" links in the API docs. The reader wants to know how a rating was produced, what was excluded and which model version applied on a given date.
- **Existing components:** the `T26Status` and `T26Help` boards, the research page typography, and the model-card pages generated by open PR #1016 (one page per model card, #220). Reuse its layout and do not draw a parallel card design.
- **Financial data and evidence:** for each model, show its version, effective date, inputs, exclusions, abstention rules and a link to the change log (#252). Unsupported classes are listed as not scored.
- **Mobile 390 and 320:** a model index list with version and effective-date chips, and a "What changed" link per model. Long formula blocks scroll inside a labelled, focusable container.
- **Desktop 1440:** the index on the left and the selected card on the right, with deep-linkable anchors.
- **Error and recovery:** a model card that is missing or retired says so, with its replacement link. If the registry is unavailable at build time, the build fails rather than publishing a stale hub.
- **Accessibility:** heading hierarchy follows h1, h2 and h3. Formulas have a text equivalent. Every anchor is keyboard reachable.
- **Acceptance criteria:** frames at 3 widths for the index, a model card, a retired card and a "not scored" class. Every card names its version and date.
- **Implementation dependencies:** #1016 (open PR), #220 and #252. Coordinate before building, so that the hub and the per-card pages share one template.
