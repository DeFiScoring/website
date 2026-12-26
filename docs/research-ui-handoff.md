# Research UI handoff map (Session 06)

Each research page maps to its pull request, issue, design frame, data source and status. Owners use this map to see what has to be true before a page can go live. It covers S06-091 and S06-092.

Snapshot: main `727df06`, 2026-12-10. **Nothing below is on main yet.**

## Status words

| Word | Meaning |
|---|---|
| **main** | Merged and built from `main`. |
| **candidate** | In an open PR with tests passing at the head SHA listed. It needs review, and possibly a route decision, before merge. |
| **fixture** | The page draws from an offline fixture in the repo: dated synthetic data, or responses recorded from another session's branch. There are no live calls. |
| **unavailable** | The live route does not exist yet. The page shows its "service not available yet" state. It never shows an empty result or a false "not found". |

A 404 counts as "not found" only when the body is `{"error":"not_found"}`. Any other 404 means the service is not available yet.

## Pages

| Page | PR (head) | Issue | Design frame | Data source today | Live route (owner) | Status |
|---|---|---|---|---|---|---|
| `/research/` index | #267 (2c148dc), #339, #403, #435, #445 | #217 | #216 signed-out frames | `assets/fixtures/research/` dated snapshots via `research-source.js` | `GET /api/v1/rankings/{cohort}` (#217, read API #397), switched by `DEFI_RESEARCH_LIVE` | candidate · fixture |
| `/research/asset/` | #267, #387, #403, #435 | #218 | #216 signed-out frames | fixture via `research-source.js` | `GET /api/v1/assets/{id}` (#397) | candidate · fixture |
| asset registry panel | #451 (c096b34) | #218 / #397 | none | `test/fixtures/read-api/recorded.json`, 8 responses recorded from #397 f7bd14a | read API #397, switched by `DEFI_REGISTRY_LIVE`, off by default (the panel is then hidden and prints nothing) | candidate · fixture |
| state vocabulary | #372 (a597c1a) | #265 | none | none (copy only) | none | candidate |
| `/research/compare/` + tray | #323 (219e159), #339 (38cf6b6) | #219 | none | fixture | `GET /api/v1/compare?ids=` (no owner yet) | candidate · fixture |
| export | #387 (89a59d9) | #222 | none | client-side, from the drawn data | `GET /api/v1/licences` (licence and withholding); cohort export blocked on #157 | candidate · fixture |
| `/research/rating/`, `/research/changelog/`, citations | #403 (d21064b) | #220 | none | fixture | `GET /api/v1/ratings/…`, `GET /api/v1/methodology/changes` | candidate · fixture |
| access and account return | #418 (2393597) | #223 | none | `assets/fixtures/access/refusals.json` | session and quota from #256 auth (not built here) | candidate · fixture; #223 needs product approval |
| `/research/watchlists/` | #435 (ad2c29b) | #226 | none | none | `/api/v1/watchlists/assets` proposed; needs session 11 agreement (#406/#422) | candidate · unavailable |
| `/research/alerts/rule/` | #439 (b4d8ec5) | #227 | none | none | `/api/v1/alerts` proposed; needs session 11 agreement | candidate · unavailable |
| `/research/views/` + menu | #445 (fe9ba79) | #233 | none | none | `/api/v1/views` proposed | candidate · unavailable |
| `/research/portfolio/` | #450 (8abdb15) | #224 | none | `test/fixtures/portfolio-analysis/peg-loss.golden.json` (#426 frozen payload) | `GET /api/v1/portfolios/{id}/analysis` proposed | candidate · fixture (tests) / unavailable (site) |
| `/research/portfolio/import/` | #454 (c6e19d2) | #224 | none | `test/fixtures/portfolio-import/recorded.json`, recorded from #426 601e682 | `POST …/imports/preview`, `…/imports/confirm` proposed | candidate · fixture (tests) / unavailable (site) |
| `/research/review/incident/` | #452 (935b39e) | #225 | none | `test/fixtures/reviewer-api/payloads.golden.json` | `/api/v1/review…`; #422 has no single-incident GET yet | candidate · fixture (tests) / unavailable (site) |
| `/research/review/report/`, `/research/review/verify/` | #453 (d41669a) | #225 | none | reviewer fixture | `/api/v1/reports/{id}`, `/api/v1/reports/verify?id=` proposed | candidate · fixture (tests) / unavailable (site) |

"fixture (tests) / unavailable (site)" means the browser tests draw the page from the fixture. The built site calls the proposed route and shows the unavailable state until that route exists.

## Merge order

The stack is linear. Each PR's base is the one above it:

1. #267 (main)
2. #372
3. #323
4. #339
5. #387
6. #403
7. #418
8. #435
9. #439
10. #445
11. #450, then #452, then #453; #454 also stacks on #450
12. #451 stacks on #445

None of these PRs edits `test/run.mjs` or `worker/index.js`. The SUITES lines are requested on #200 for session 03 to add.

## Gates owned elsewhere

- Route and navigation decisions: #216, #157 (session 03/04 for nav/footer).
- Route agreement for watchlists, alerts, views, portfolios, review and reports: session 11 (#406, #422, #426).
- Roles, including read-only reviewers (S06-089): #239, #292.
- Product approval for access copy: #223.
- `coverage-inventory` failing on main: fixed by #328.
