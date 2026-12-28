# Portfolio journey: read-only import to threshold alert (#224)

This is the build record for the #224 journey: a portfolio user brings in
exposure without granting any signing or spending permission, sees which
issuers and bridges it rests on, runs a labelled what-if, and sets a
threshold alert from the result. The frames are on the #216 Claude Design
canvas (page 4, "Portfolio", desktop and 390px). Wherever this document and
those frames disagree, the frames win and this document is wrong.

**Status:** every step has a pure module and a passing suite on main. Every
step is **fixture-only**: no portfolio, scenario or rule route is wired, and
no live source is read (routes and tables are S03's, #200). The pages show an
"unavailable" state on the served site.

**Outstanding (owner):**
- [ ] **Prototype walkthrough with at least five people not on the project**,
  completion and time recorded (tasks T3–T5 in `docs/discovery/task-list.md`;
  discovery decision #542). **Not run.**
- [ ] Sign-off by the product, risk research, frontend and security owners.

## Journey map

Each step names the module that does the work, the page that shows it, and
the suite that proves it. "In SUITES" means the suite runs in `npm test`.

| # | Step | Module (pure unless stated) | Page | Proof |
|---|---|---|---|---|
| 1 | Create a portfolio | `worker/lib/portfolio-store-d1.js` (D1 adapter, no route) | — | `test/portfolio-store-d1.mjs` (in SUITES) |
| 2a | Add a read-only file source (CSV or JSON paste/upload), preview before any holding is added | `worker/lib/portfolio-import.js` `parseImportFile`, `validateImport` | `/research/portfolio/import/` (`assets/js/portfolio-import.js`) | `test/portfolio-adapter.mjs`, `test/portfolio-import.mjs` (in SUITES); `portfolio-import-a11y.cjs` (workflow step) |
| 2b | Add a public address or one of the user's own linked or watched wallets | `worker/lib/portfolio-sources.js` | — | `test/portfolio-sources.mjs` (**not in SUITES**; line requested on #200) |
| 3 | Reconcile and review unpriced, unknown and failed rows | `worker/lib/lookthrough.js` statuses; `portfolio-import.js` row errors | import preview; `/research/portfolio/` | `test/lookthrough.mjs`, `test/portfolio-analysis.mjs` (in SUITES) |
| 4 | Look-through tree (wrapped counted once, bridged under both, cycles and depth limit) | `worker/lib/lookthrough.js` | `/research/portfolio/` | `test/lookthrough.mjs` (in SUITES) |
| 5 | Issuer and bridge concentration with denominator and excluded share | `worker/lib/lookthrough.js`, `worker/lib/portfolio-analysis.js` | `/research/portfolio/` | `test/lookthrough.mjs`, `test/portfolio-adapter.mjs` (in SUITES) |
| 6 | Open the stress lab with the portfolio preselected; choose peg loss, liquidity withdrawal or oracle interruption | `worker/lib/scenarios.js` (three templates, provisional parameters) | portfolio page runs one scenario from `?scenario=`; `/dashboard/stress-lab/` **not built** (needs route and quota, S03) | `test/scenarios.mjs` (in SUITES) |
| 7 | Read the result with horizon, assumptions, range or "range not available", and the not-a-forecast sentence | `scenarios.js` result envelope | `/research/portfolio/` | `test/scenarios.mjs`, `test/portfolio-analysis.mjs` (in SUITES) |
| 8 | "Alert me if" from a metric: subject, metric, threshold, clear level, quiet hours, coverage-loss behaviour | `assets/js/threshold-rule.js` (client); `worker/lib/alert-state.js` (engine) | `/research/alerts/rule/?subject_type=portfolio&subject_id=` | `test/threshold-rule.mjs`, `test/alert-state.mjs`, `test/alert-missing-data.mjs` (in SUITES) |
| 9 | Confirmation and delivery (dedupe, quiet hours, digest) | `worker/lib/alert-pipeline.js`, `worker/lib/alert-delivery.js` (the scan of asset and watchlist rules, off by default) | — | `test/alert-pipeline.mjs`, `test/alert-delivery.mjs` (in SUITES) |
| 10 | Save the view (live or pinned to a look-through run) | `assets/js/view-state.js` `portfolio` schema | views menu not yet on the portfolio page | `test/view-state.mjs` (in SUITES) |
| 11 | Export a reproducible report | `worker/lib/report-record.js`, `worker/lib/report-render.js` | — | `test/report-record.mjs` (in SUITES), `test/report-render.mjs` (line requested) |

## Read-only rule, per import method

"Read-only" means the product reads what the user already owns or can see
publicly, and asks for nothing that could move funds or act for the user.

| Method | What is read | What the product never requests |
|---|---|---|
| File (CSV or JSON) | The rows the user pastes or uploads; a preview is shown and no holding is added until the user confirms. The service stores the checked rows with that preview. Assets resolve by chain and contract, never by ticker. | Any wallet connection, signature, approval or credential. |
| Public address | Public chain balances for that address through the server's own providers. | A signature proving ownership, an approval, a connection, or any transaction. |
| Linked or watched wallet | The address of a wallet already linked or watched by this account; another user's reference reads as not found. | A new connection, a signature, an approval or spending permission. |
| Custodial or exchange account | **Out of scope** (#224): these need credentials and are a later decision. | — |

The server reader is wrapped by `readOnly()` in `worker/lib/portfolio-analysis.js`:
any method outside the read list throws `ReadOnlyViolation` (tested in
`test/portfolio-adapter.mjs`). No page in this journey shows a signature,
approval or credential prompt beyond the existing sign-in.

## Wording rules

- Scenario output is called a "scenario", with "assumption" and "estimate
  range". The fixed sentence is "This is a what-if under the listed
  assumptions, not a forecast or a probability." (`scenarios.js`).
- "Forecast", "prediction" and "expected loss" are not used for scenario
  output (`test/scenarios.mjs`, `test/portfolio-analysis.mjs`).
- The curated RWA drawdown figures are captioned as illustrative curated
  values with their date and source, never as a VaR or a stress test
  (`test/claims.mjs`, #231).
- A priced figure is a "priced subtotal, not a portfolio total" when any row
  is excluded; a failed read is "Read failed: no value, not zero".
- Reason codes from the engine, the import and the alert checks are shown as
  sentences ("Withheld by a reviewer", "The price feed is stale"). A code the
  page has no words for gets a general sentence, and only the browser console
  names it (`test/threshold-rule.mjs`, `test/portfolio-import.mjs` and
  `test/portfolio-analysis.mjs` read the codes from the Worker modules, so a
  new one fails there first).
- The concentration index says what 1 and near 0 mean. An assumption whose
  source is `template:provisional` reads "Provisional default".

## Screen × state matrix

Desktop and 390px wireframes for every state are in the #216 frames. The
table says which states a built page renders today and where that is
checked; "frames only" means no page renders it yet. Browser suites
(`*-a11y.cjs`) are workflow steps, not part of `npm test`.

| Screen | State | Built? | Evidence |
|---|---|---|---|
| Exposure | signed out / not on plan (401, 402, 403) | built | `portfolio-analysis.js` access block; `portfolio-analysis-a11y.cjs` |
| Exposure | loading; not available yet, or no such portfolio on this account (a link that leads on); no answer ("Try again"); empty portfolio (no rows, no sample). The link to import is shown once the service has answered for the portfolio | built | `portfolio-analysis-a11y.cjs`; `portfolio-analysis.mjs` "empty portfolio is detected" |
| Exposure | partial: failed read, unpriced, unknown rows | built | `portfolio-analysis.mjs` ("failed read: no value, says not zero", "unpriced and unknown: no $ figure") |
| Exposure | nothing read at all | built | `portfolio-analysis.mjs` ("no subtotal and no $0, with the reason") |
| Look-through | wrapped and bridged legs counted once, route named | built | `portfolio-analysis.mjs`; `lookthrough.mjs` |
| Look-through | depth limit, loop | built (a note from the payload's guards) | `lookthrough.mjs` (guards); `portfolio-analysis.js` guard notes |
| Concentration | denominator line, opaque row, index or "no index" | built | `portfolio-analysis.mjs` (underlying, issuer, bridge, chain) |
| Stress result | range with basis; range not available with reason; partial; not modelled; none run | built | `portfolio-analysis.mjs` scenario checks |
| Stress result | insufficient inputs (lists what is missing, no number) | built | `portfolio-analysis.mjs` "missing: …" |
| Stress result | scenario not applicable | engine only | `scenarios.mjs` |
| Stress lab | every state at 1280 and 390 | frames only | page not built (route and quota, S03) |
| Import | preview: clean, mixed, invalid row, unsupported chain, invalid format, file too large | built | `portfolio-import.mjs`; `portfolio-import-a11y.cjs` |
| Import | the service refuses the file or the confirm, or does not answer: the reason in words, beside the button that was pressed | built | `portfolio-import.mjs`; `portfolio-import-a11y.cjs` |
| Import | import in progress | frames only | — |
| Alert rule | opened at the list of every rule (`#tr-list-h`, the portfolio's "All your threshold alerts"): the list has the focus | built | `threshold-rule-a11y.cjs`; `portfolio-analysis-a11y.cjs` |
| Alert rule | loading, empty, unavailable; armed, breached; coverage lost ("No data since …" with the reason in words beside it, never the breached style) | built | `threshold-rule-a11y.cjs`; `threshold-rule.mjs` |
| Alert rule | delivery: every confirmed channel starts chosen (at most 3, the service's limit); with none chosen a warning beside the buttons, and a second press ("Save without delivery") before it is saved | built | `threshold-rule-a11y.cjs`; `threshold-rule.mjs` |
| Alert rule | save, pause or delete refused, or no answer: the list of rules is read again, so "not saved", "not paused" and "not deleted" are only said when the list shows it; an unreadable list is "we cannot tell" | built | `threshold-rule-a11y.cjs` |
| Alert rule | signed out (says that a paid plan is needed: the Free plan has no alert rules), not on the plan, list full before or while saving | built | `threshold-rule-a11y.cjs` |
| Alert rule | replay: how often the rule would have fired and when, on how many snapshots it could not be checked; not enough history; not run | built | `threshold-rule-a11y.cjs`; `threshold-rule.mjs` |
| Alert rule | wallet alerts, which count toward the same limit: named in words, with a link to the page that can pause and delete them | built | `threshold-rule-a11y.cjs`; `threshold-rule.mjs` |
| Alert rule | quota used and limit | built (quota line) | `threshold-rule.js` `quotaLine` (#462) |

## API contract table (proposed paths)

| Issue | Route | Status |
|---|---|---|
| #229 | `POST /api/v1/portfolios`, `POST /api/v1/portfolios/{id}/imports/preview`, `…/imports/confirm`, `POST /api/v1/portfolios/{id}/sources` | handlers pure; routes S03 |
| #230 | `GET /api/v1/portfolios/{id}/analysis[?scenario=&asset_id=&discount=&as_of=&depth=]`, `…/lookthrough`, `…/lookthrough/runs`, `…/concentration` | served from stored runs ([contract](data-contracts/portfolio-risk-v1.md)), off by default. A pinned view reads `…/concentration?run=` (#233). No collector writes runs yet |
| #231 | `GET /api/v1/scenarios/templates`, `POST /api/v1/scenarios/run`, `GET /api/v1/scenarios/runs/{id}` | served with the `simulator.runs.day` quota, off by default; the Stress lab page uses them |
| #227 | `GET/POST /api/v1/rules`, dry run | engine and client on main; server metric catalogue S03 |
| #234 | `POST /api/v1/reports`, `GET /api/v1/reports/{id}/download?format=` | record and renderers pure; routes and table S03 |

## Synthetic fixture

`test/fixtures/portfolio-analysis/peg-loss.golden.json` (frozen #426 payload)
and the `test/lookthrough.mjs` fixtures: two sources; a wrapped asset and its
underlying; two tokens sharing an issuer; one bridged representation; one
unpriced holding; one asset absent from the directory; one failed source.
Every address and value is invented and marked demo.
