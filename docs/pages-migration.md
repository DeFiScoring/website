# Moving the frontend to Cloudflare Pages

Internal runbook. `docs/` is no longer published (it was, under Jekyll).

Tracks: #79 (frontend build) · #80 (API boundary) · #81 (release pipeline) ·
#78 (protection).

## What exists now

| Piece | Where | Proven by |
|---|---|---|
| Node build, no Ruby: `npm ci && npm run build` → `dist/` | `scripts/build-site.mjs` | `test/site-build.mjs` |
| Old-vs-new parity, every file | `scripts/parity.mjs` | 2,191 files byte-identical; all 45 generated pages identical after documented normalisation; 0 unexplained |
| Router: static on Pages, dynamic to the API Worker | `functions-src/pages-router.js` → `dist/_worker.js` | `test/pages-router.mjs`: 76/81 requests identical to production end to end; the other 5 are the documented deviations |
| Preview isolation | same router | no binding → every dynamic route answers `503 api_not_bound` |
| Real runtime | `wrangler pages dev` (workerd) | `scripts/verify-pages.mjs` 8/8 against the bundle |
| Publish once, verify, keep bytes identical | `.github/workflows/pages.yml` | runs on the PR |

## Cloudflare Pages project — `defiscoring-web`

Created by the owner as a **Direct Upload** project (hostname
`defiscoring-web.pages.dev`). Set:

| Setting | Value | Why |
|---|---|---|
| Production branch | `main` | Actions uploads `--branch main` for pushes to main |
| Build command / output | **none** — Direct Upload | Actions builds `dist/` once, tests it, and uploads those exact bytes |
| Functions | advanced mode: `dist/_worker.js` | the router; uploaded with the site |
| Compatibility date | `2025-04-01` | matches the API Worker |
| Compatibility flags | none | the router uses no Node APIs |
| **Production** bindings | Service binding — variable `API` → service `defiscoring`, environment `production` | same-origin `/api/*`, `/health`, `/badge/<addr>.svg`, `/card/*`, `/share/*`, `/onchain/*`, legacy `POST /` and `/profile` |
| **Preview** bindings | **none** | isolation: a preview can never write production D1, send an alert or call Stripe |
| Environment variables | none | |
| Custom domains | none until cutover | the apex stays on the Worker |

Why the preview has **no** binding rather than a "staging" one: the only
other Worker is `defiscoring.guillaumelauzier.workers.dev`, which is the same
Worker with production D1, KV and secrets. Binding a preview to it would not be
isolation. A real staging API needs its own D1/KV and secrets (#80).

## GitHub settings

1. **Secret** `CLOUDFLARE_PAGES_API_TOKEN` — API token with *Account ›
   Cloudflare Pages › Edit*, limited to the defiscoring account. Keep it separate
   from `CLOUDFLARE_API_TOKEN` (Workers deploy).
2. **Environments** `pages-preview` and `pages-production` (the workflow
   references them; GitHub creates them on first use). Restrict
   `pages-production` to `main`. Put the secret in both, or at repository level.
3. **Variable** `PAGES_API_BOUND=true` — only after the production service
   binding above exists. It switches the post-deploy check from "must be
   isolated" to "must reach the API".

## Verifying

- **Preview:** each same-repo PR uploads to a branch preview and prints the URL
  in the *Preview (isolated)* job summary, then runs
  `verify-pages.mjs --api unbound`.
- **Pages production** (`defiscoring-web.pages.dev`): after a push to main,
  `verify-pages.mjs --api unbound|bound` per `PAGES_API_BOUND`.
- By hand, from anywhere:
  `node scripts/verify-pages.mjs --base https://defiscoring-web.pages.dev --sha <commit> --api bound`

## Intentional differences from today's production

| Request | Today (Worker) | Pages |
|---|---|---|
| `GET /badge/` | **400 SVG** — the badge handler claims all of `/badge/`, so the embed page was unreachable | the embed page |
| unknown page | home page, **200** (SPA fallback) | `404.html`, **404** |
| `HEAD /badge/<addr>.svg`, `/card/*`, `/share/*` | HTML fallback (why the old smoke test failed) | GET's status and headers, empty body |
| `/SECRETS.md`, `/threat_model.md`, `/AUDIT.md`, `/CHANGELOG.md`, `/docs/*`, `/package.json` | **published** | not published |
| dashboard pages | no `noindex` meta (fixed in the templates, so both builds now carry it) | `noindex, nofollow` |

Unknown `/api/` paths are *routed* to the API Worker on Pages but answered
identically today, because the Worker still has its own copy of the site. Once
that copy is removed (below) they become the API's 404.

## Cutover — owner, in this order

Do not start until a preview has passed and `defiscoring-web.pages.dev` passes
`--api bound`.

1. **Record the before state**: the Worker's routes (Workers & Pages ›
   defiscoring › Settings › Domains & Routes), the current Worker version id,
   and the current Pages deployment id. These are the rollback targets.
2. **Merge the route-removal PR first** (to be opened with #80): it deletes
   `routes` from `wrangler.jsonc`. If the Worker is redeployed while that file
   still lists `defiscoring.com/*`, the deploy re-creates the route and takes the
   apex back from Pages.
3. **Remove the Worker's `defiscoring.com/*` (and `www`) routes** in the
   dashboard. A zone route takes precedence over a Pages custom domain, so Pages
   cannot serve the apex while it exists. The Worker's crons keep running
   without a route; Pages reaches it through the service binding.
4. **Add custom domains** `defiscoring.com` and `www.defiscoring.com` to
   `defiscoring-web`; wait for the certificate to show *Active*.
5. **Verify the apex**:
   `verify-pages.mjs --base https://defiscoring.com --sha <main> --api bound`,
   then the Worker canary (`scripts/smoke.mjs`, PR #85).
6. **Stripe**: send a test event from the dashboard to
   `https://defiscoring.com/api/webhooks/stripe` and confirm a 200. The router
   forwards the raw body unchanged (`test/pages-router.mjs`), but this is the one
   path where a byte change breaks the signature.
7. **Retire** GitHub Pages publishing, the Worker's `assets` binding, Ruby and
   the `parity` job (#81).

## Rollback

- **Whole frontend, instantly:** remove the Pages custom domains and re-add the
  Worker route `defiscoring.com/*`. The Worker still carries the last Jekyll
  site in its assets binding until step 7, so it serves exactly what it served
  before the cutover.
- **A bad Pages deploy only:** Pages › defiscoring-web › Deployments › the last
  good one › *Rollback to this deployment*.
- **The API Worker only:** `wrangler rollback <version-id>` — independent of
  the frontend.

Not yet exercised anywhere: the service binding in the real runtime (locally
it needs the API Worker running under `wrangler dev` with its D1), and the
Stripe signature through the Pages origin. Steps 5–6 are where those are first
proven.
