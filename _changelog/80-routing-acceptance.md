## Unreleased — Routing, forwarding and security acceptance (#80, #134)

- New `test/routing-acceptance.mjs` (31/31, offline). It runs the real Worker and the Pages router source and covers:
  - the CSRF guard on five mutating routes (three refusal reasons, plus the same-origin, GET and Stripe pass cases);
  - the documented rate-limit groups (wallet-score 30/IP and 10/address; `POST /`, `/profile` and `/api/profile` at 20/IP), and that buckets are per client and per group;
  - `/health` is liveness only, with a fixed shape and no store reads;
  - legacy `POST /` and `POST /profile` answer byte for byte as `/api/profile`;
  - HSTS and CSP on Worker JSON, SVG and refusal answers and on the router's 503;
  - forwarding of PUT, PATCH and DELETE, auth and admin headers, binary and empty bodies, and GET and HEAD query strings;
  - a docs lint so the workers.dev alias is never called staging.
- Three expected failures are owned by S03 in `worker/index.js`:
  - a non-GET on `/onchain`, `/badge/*.svg`, `/card`, `/share` and `/profile/` returns the site HTML;
  - `/health` accepts every method;
  - authenticated `/api` responses have no Cache-Control.
- New `docs/routing-acceptance.md` records evidence for all 50 API, routing and export items.
- `docs/smoke-checklist.md` no longer calls the workers.dev alias "staging". `docs/DEPLOYMENT.md` now says who answers the www redirect before and after the cutover (#570).
