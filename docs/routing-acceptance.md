# API, routing and export acceptance: evidence (#80, #134, #538, #166, #222, #124)

Audited on main `580e24bb`, 2026-12-16. Every item names the test that proves it, or the gap and who owns it. Test results are from `node test/<name>.mjs` offline.

Status words:
- **verified**: a passing test asserts the behaviour.
- **partial**: some of the behaviour is asserted.
- **gap**: nothing asserts it, or the behaviour is wrong. Each gap names its owner.

`test/routing-acceptance.mjs` is new in this change. It holds three strict expected failures, `KNOWN_GAPS`, each owned by S03 because the fix is in `worker/index.js`. An expected failure that starts passing fails the suite until its entry is removed.

## Routes

| # | Item | Status | Evidence |
|---|---|---|---|
| 1 | Every documented route has one handler | partial | `/api/v1`: `v1-dispatch` "owned by exactly one handler" (47/47), `contract-index` (112/112), `v1-router` (20/20). `api.md` routes: `api-contract` (99/99). The other Worker routes are checked only for status and type (smoke matrix, `pages-pipeline` 65/65). Gap: no declared table of legacy routes (S03 / #200). |
| 2 | Every registered route has an owner and contract entry | verified for `/api/v1`; gap for legacy | `docs/contract-index.json` lists the 21 `/api/v1` routes, and `contract-index` enforces them. The roughly 90 legacy Worker routes have no entries (#200, #236 gate 4). |
| 3 | Unsupported methods return the documented response | partial | v1: 405 `method_not_allowed` (`read-api-v1`, `read-api-v1-caps`, `v1-dispatch`, `corrections`). Legacy `/api`: JSON 404 (`v1-router` "POST /api/ does not serve the documentation page"). **Gap:** a non-GET on `/onchain`, `/badge/*.svg`, `/card`, `/share` and `/profile/` answers the site HTML. This is an expected failure in `routing-acceptance` (S03). |
| 4 | `GET /api/` stays documentation | verified | `v1-router` "GET /api/ still serves the documentation page"; `pages-router` static parity (54/54). |
| 5 | `GET /` serves the home page | verified | `pages-router`, `workerd-runtime` "GET / → 200, the static index" (72/72), `site-build` (99/99), `smoke` (114/114). |
| 6 | Legacy `POST /` preserved | verified | `routing-acceptance` "legacy POST / and POST /profile answer byte for byte as POST /api/profile" and "POST / is refused at 20 per IP per minute"; `pages-router` "routeFor(POST /) is api". |
| 7 | Legacy `/profile` preserved | verified | The same two `routing-acceptance` checks. `GET /profile` follows the documented unknown-page deviation in `pages-router` DEVIATIONS. |
| 8 | `/badge/` index follows its decision | verified against the documented deviation | `pages-router` "documented deviation actually occurs: GET /badge/" (Pages serves the embed page). The owner's sign-off is not yet recorded on #80. |
| 9 | `/badge/<address>.svg` stays dynamic | verified | `pages-router` "routeFor(GET /badge/0x….svg) is api"; `verify-pages` badge checks (82/82); `badge-score-cases` (67/67). |
| 10 | `/health` is distinct from readiness | verified (shape); gap (methods) | `routing-acceptance` "/health: 200 JSON with exactly {ok, release, version, bindings}, and it reads no database or KV". Readiness is `scripts/schema-readiness.mjs` (`schema-readiness` 31/31). Expected failure: `/health` answers every method (S03). |
| 11–13 | `/onchain`, `/card` and `/share` are Worker-owned | verified for GET and HEAD | `pages-router` "routeFor(GET /onchain/x / /card/x / /share/x) is api"; `routing-acceptance` "GET /onchain/{bad} is the Worker's JSON 400"; `share-card` (89/89); `onchain` (20/20). Non-GET: see item 3. |
| 14 | API errors never fall through to site HTML | verified for `/api/*`; gap for item 3's paths | `v1-router` "/api/no-such-legacy-route is a JSON 404 even with the assets binding"; `pages-pipeline`. |
| 15 | 404 bodies consistent across Worker and Pages | partial | API 404s reach the same Worker, so they match by construction. `pages-router` compares status and type only. Unknown pages differ on purpose: the Worker returns 200 home, Pages returns 404.html (DEVIATIONS). There are three API 404 body forms: legacy `{"success":false,"error":"not_found"}`, the v1 typed envelope, and plain-text `Not found`. |
| 16 | Query strings survive forwarding | verified | `routing-acceptance` "a GET keeps its query string byte for byte" and "a HEAD answered from GET (/share/*) keeps its query string"; `pages-router` echo test (POST). |
| 22 | www redirects reach a serving host | verified (repository) | `pages-router` "www: following the Location once lands on the apex and is never another redirect"; `smoke` www-redirect checks. The live rehearsals are owner actions (#570). |
| 23 | CSP and HSTS on the required routes | verified | `routing-acceptance` "HSTS and CSP are present on Worker JSON, liveness, SVG and refusal answers, and on the router's own 503"; `pages-router` static-page header checks. |

## Forwarding and security

| # | Item | Status | Evidence |
|---|---|---|---|
| 17 | Bodies survive forwarding unchanged | verified | `pages-router` "webhook body reaches the API byte-for-byte"; `routing-acceptance` "forwarding PUT/PATCH/DELETE … a binary body (BOM, NUL, invalid UTF-8, CRLF) reach the API unchanged" and "an empty POST body stays empty". |
| 18 | Methods and headers survive forwarding | verified | `routing-acceptance` forwarding checks: method, query, Authorization, X-Admin-Token, content-type, cookie, origin and a custom header. HEAD becomes GET only on `/badge/`, `/card/` and `/share/` (documented). |
| 19 | Cookies and origin checks preserved | verified | `pages-router` "several Set-Cookie headers from the API reach the client separately"; `flow2` SameSite checks (22/22); `routing-acceptance` CSRF checks. |
| 20 | CSRF enforced on state-changing routes | verified | `routing-acceptance`, five mutating routes × three refusals: `origin_not_allowed`, `cross_site_request_blocked` and `invalid_origin`. Same origin passes. GET is never refused. A server-to-server POST (Stripe) passes. Legacy `POST /` is out of scope by design. |
| 21 | Rate limits apply to the intended groups | verified for the documented groups | `routing-acceptance`: anonymous wallet-score at 30/IP and 10/address (api.md); buckets are per client; groups are separate; `POST /`, `/profile` and `/api/profile` at 20/IP. Also `workerd-runtime` (portfolio diag 6/60 s in real KV) and `api-keys` (daily budget). Open question for the owner: `/api/auth/nonce` has no limit. |
| 24 | Cache headers separate public snapshots from private answers | partial | Public: `snapshot` "latest … short cache" (85/85), `share-card` "card is edge-cacheable", `read-api-v1`. Private: only the account export is `no-store` (`account-export` 21/21). |
| 25 | Private answers never served from shared cache | gap | Expected failure in `routing-acceptance`: authenticated `/api/auth/me`, `/api/keys` and `/api/quota` carry no Cache-Control. The proposed fix is `private, no-store` in `finalizeResponse` (S03). Today the CDN does not store Worker responses, but nothing enforces that. |
| 26 | Stripe webhook raw bytes preserved | verified | `pages-router` byte-for-byte echo; the handler reads `request.text()` (`worker/handlers/billing.js`). |
| 27 | Stripe signature uses the exact raw body | verified | `pages-router` "a correctly signed body is accepted (200)" and "the same signature over a body one byte different is 400 invalid_signature", on both paths; `billing-webhook` (52/52). |
| 28 | SIWE host binding rejects the wrong host | partial | `flow2` "off-allowlist domain rejected". Gap: the domain is checked against the allowlist, not against the requesting host. Open PR #918 fixes this. |
| 29 | Preview bindings cannot reach production data | verified for Pages; gap for Worker previews | `pages-router` "unbound preview … → 503 api_not_bound"; `verify-pages`. Worker preview versions run with production bindings (`docs/release-publisher.md`). #918 and an owner decision (staging resources or `preview_urls: false`). |
| 30 | Previews cannot run production crons | verified (Pages) | `pages-router` "the bundled router exports only fetch". |
| 31 | Previews cannot send real alerts or payments | verified for Pages; gap for Worker previews | `pages-router` "unbound preview: POST … → 503", for the Stripe webhook and for the two routes that send the code of an alert channel: `POST /api/alerts/channels` and `POST /api/alerts/channels/{id}/code`. Alerts themselves are sent by the cron job (item 30) and by an operator's replay. Gap: a Worker preview version runs with production bindings (item 29), so these routes send real messages there. |
| 32 | Pages and Worker configuration stay distinct | verified | `pages-workflow` "upload runs outside the checkout (no wrangler.jsonc bindings)" and "only the Pages token is referenced" (78/78). |
| 33 | workers.dev is not described as staging | verified | `routing-acceptance` docs lint over `docs/*.md`, `README.md` and `SECURITY.md`. `docs/smoke-checklist.md` is reworded in this change. |

## Browser client

| # | Item | Status | Evidence |
|---|---|---|---|
| 34 | Schema rejects unknown or malformed fields | partial | `read-api-v1` validates the closed `envelope` and `subject`. Rankings, capitalization, history and corrections definitions arrive with PR #691, which includes refusal tests. |
| 35 | Status mapping is consistent across clients | partial | `api-client` (54/54) maps every state. The live research screens (`research-source.js`, `registry-record.js`) use their own wrappers. Migrating them is #538's scope, and the direct-fetch ratchet marks them `migrate`. |
| 36 | 404 is not-found only for the API's own body | partial | `api-client` "404 HTML page → http, not not_found"; `registry-record` (27/27). Gap: the v1 unknown-route and disabled-API 404s share `not_found` with a missing subject. Telling them apart is a contract change (#200). |
| 37 | Timeouts and aborts cancel requests | verified in the client | `api-client` "no answer within timeout → timeout" and "caller abort → aborted". The screen wrappers have none (item 35). |
| 38 | Cancel-previous never surfaces stale answers | verified (PR #946) | `api-client` "latest() in fixture mode: the older answer arrives last and reads aborted" and "… live mode: a fetch that ignores the signal still yields aborted". |
| 39 | Direct-fetch exceptions documented and ratcheted | verified (PR #946) | `direct-fetch-baseline` (4/4): a reason category for every file, `/api/v1` reads filed as `migrate`, inline HTML scanned. |
| 40 | Browser accessors match the published schema | partial | `api-client` "client ROUTES equal the served GET routes of V1_ROUTES". Per-accessor schema validation waits for #691's definitions. |

## Read API and exports

| # | Item | Status | Evidence |
|---|---|---|---|
| 41 | Ranking, capitalization and history agree | partial | `read-api-v1-caps` (156/156). Systematic cross-route agreement is in PRs #928 and #932. |
| 42–43 | The evidence endpoint and JSON/CSV exports name the same snapshot | gap on main | No evidence route yet. PR #934 adds the route and `test/v1-evidence.mjs` (endpoint, JSON and CSV parity). |
| 44 | CSV escaping of commas, quotes and line breaks | verified | `research-export` "non-ASCII names, quotes and commas round-trip" and "a name with LF, CRLF, a comma and quotes round-trips as one cell" (PR #946). |
| 45 | Numeric precision in JSON and CSV | verified for decimal strings | `research-export` "JSON and CSV keep 42-digit and 18-decimal values exactly" (PR #946). A JSON-number input would be rounded, so inputs stay decimal strings. |
| 46 | Exports carry snapshot identity and as-of | verified (PR #946) | `research-export` "export_version, licence register, snapshot id, as-of and model version are all in the CSV". |
| 47 | Content hashes change with content | verified for report records and snapshots | `report-record` (33/33), `rank-snapshot` (134/134), `reviewer-api` (105/105). The browser evidence export has no hash; #234 report records do. |
| 48 | Withheld data labelled the same way in both formats | verified (PR #946) | `research-export` licence and withheld checks, plus "a demo export says so in the CSV too". |
| 49 | API and badge agree on score and unscored state | verified | `score` "parity: API, history, badge and share card show the same score, band, model and coverage" (172/172); `unavailable-inputs` (97/97); `badge-score-cases` (67/67). |

## Requests to S03

- **`worker/index.js`:**
  - JSON 405 with `Allow: GET, HEAD` for a non-GET on `/onchain`, `/badge/*.svg`, `/card`, `/share` and `/profile/`, before the assets fallback;
  - `/health` limited to GET and HEAD;
  - `private, no-store` on authenticated `/api` responses.
- **`test/run.mjs`:** add `routing-acceptance` to SUITES.
- **Legacy route table:** declare one, with contract-index entries (items 1 and 2).
