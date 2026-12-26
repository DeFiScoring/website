## Unreleased — Reviewer, saved-view and export workflow gaps (#232, #225, #231, #233, #234, #235, #224)

- **Incidents (#232, #225):** an `assign` action (set or clear, audited, compare-and-set, reviewer only) under an `assign_policy` parameter; the default `self_only` is the least-privilege option until the owner decides who may assign others. A stored report can be attached to an incident: the report must name the incident in its hashed inputs, it is re-hashed before attaching, both sides are recorded, and every read re-verifies the attachment (`verified`, `hash_mismatch`, `deleted`, `missing`). `readIncident` serves the detail page.
- **Review queue (#235):** each listed item says, per action, whether the caller can act and why not (`role_not_permitted`, `subject_unknown`, `final_state`, `claimed_by_other`, `already_holder`, `not_claimed`), by the same rules the transition applies.
- **Saved views (#233):** parameter schemas for the watchlist, portfolio, incident queue and review queue. A pinned portfolio view is pinned to a stored look-through run (`lkt_…`); work queues are live only.
- **Reports (#234):** `worker/lib/report-render.js` renders JSON, CSV, HTML and PDF from one stored record, refuses a record that fails its content hash, carries the same identity block in every format, and regenerates each format byte for byte. `test/report-render.mjs` (runner line requested on #200).
- **Curated stress figures (#231):** the yield module's "95% VaR" drawdown figures and "Stress-test scenarios" chart are captioned as illustrative curated values with their date and source; `test/claims.mjs` fails an uncaptioned VaR, projected-drawdown or stress-test figure.
- **Journeys (#224, #225):** `docs/portfolio-journey.md` and `docs/reviewer-journey.md` map each step to its module and suite. The owner walkthroughs and sign-offs are outstanding.
- `docs/data-contracts/reviewer-api.md`: the store contract runs 11 checks (the text said 9).
- Reviewers get incidents. A daily scan opens one when a published rating
  changes band, when a rating is lost to missing data, or when an override
  expires. Each shows what the model, the coverage and the inputs contributed,
  or says that this cannot be determined.
- Two pages: a list with filters and bulk acknowledge at
  `/admin/review-incidents/`, and one incident at `/research/review/incident/`,
  now with its events, its evidence before and after, and assignment.
- An incident says when its figure changed because we restated it, with the published reason, or put an earlier one back.
- A reviewer can make a report from an incident. It records how the incident stood at that time, is attached to it, and can be rebuilt byte for byte later. Off until `REPORT_RECORDS_ENABLED` and `REPORT_RETENTION_DAYS` are set too.
- Off until `REVIEW_INCIDENTS_ENABLED` is `"true"`, migration
  `0073_review_incidents.sql` is applied and roles are in force.
- Work held by someone who was suspended or lost their role no longer stays locked: another reviewer with the right role can take it over, and the record says why.
