# Moving the frontend to Cloudflare Pages

Internal runbook. `docs/` is no longer published (it was, under Jekyll).

Tracks: #79 (frontend build) · #80 (API boundary) · #81 (release pipeline) ·
#78 (protection). Workflow repair: #467 (stacked on #86).

> **Status: candidate, not cut over.** The apex is served by the
> `defiscoring` Worker from Jekyll's `_site`. No Pages preview or production
> upload has run with real credentials, and no live publisher is enabled by
> this branch. The target is Node `dist/` on Cloudflare Pages, with dynamic
> routes reaching the Worker through the `API` service binding.

## What exists now

| Piece | Where | Proven by |
|---|---|---|
| Node build, no Ruby: `npm ci && npm run build` → `dist/` | `scripts/build-site.mjs` | `test/site-build.mjs` |
| Old-vs-new parity, every file | `scripts/parity.mjs` | 2,320 files compared, builds made at different times: 2,261 byte-identical, 59 identical once the named build-time places are normalised; 0 differing, 0 unexplained. `test/site-build.mjs` proves the check is strict |
| Router: static on Pages, dynamic to the API Worker | `functions-src/pages-router.js` → `dist/_worker.js` | `test/pages-router.mjs`: 76/81 requests identical to production end to end; the other 5 are the documented deviations |
| Preview isolation | same router | no binding → every dynamic route answers `503 api_not_bound` |
| Real runtime | `wrangler pages dev` (workerd) | `scripts/verify-pages.mjs` 8/8 against the bundle |
| Publish once, verify, keep bytes identical | `.github/workflows/pages.yml` | `test/pages-workflow.mjs` (structure + the workflow's shell on fixtures) |
| One identity end to end: event SHA = release marker = upload commit; build digest = upload subject | same | `test/pages-pipeline.mjs`: the workflow's steps in order, fake Wrangler, uploaded `_worker.js` serving the uploaded bytes |
| Stop cases: fork, disabled, missing credential, wrong artifact, wrong commit, unexpected binding | same | `test/pages-pipeline.mjs`, `test/pages-workflow.mjs` |
| Nothing unlisted is published | `scripts/publish-manifest.json` | `test/site-build.mjs` |
| Read-only public smoke matrix | `docs/pages-smoke-matrix.json`, `scripts/pages-smoke-matrix.mjs` | `test/pages-pipeline.mjs` (unbound and bound stages) |

## Publishers and ownership today (main `727df06`)

Derived from `wrangler.jsonc`, the workflows and the check runs on `727df06`.

| Publisher | What it publishes | Trigger | Owner lane | State |
|---|---|---|---|---|
| Worker `defiscoring` via `.github/workflows/deploy.yml` | API **and** the Jekyll `_site` (assets binding, SPA fallback) on `defiscoring.com/*` and `www.defiscoring.com/*` routes | push to main | Worker deploy: #284, #285, #468 | live |
| Workers Builds (Cloudflare Git integration, check run "Workers Builds: defiscoring") | the same Worker, again, with no `RELEASE_SHA` | push to main (and PR previews) | owner decision in #468 (`docs/release-publisher.md`) | live; succeeded on `727df06` while Tests was red |
| GitHub Pages (`pages-build-deployment`) | Jekyll build of the repository | push to main | owner (repository Settings › Pages) | live |
| Cloudflare Pages `defiscoring-web` via `.github/workflows/pages.yml` | Node `dist/` + `_worker.js` router | PR (opt-in preview), push to main | this runbook: #86, #467 | **not on main**; never uploaded |

After the cutover, ownership by path is what `routeFor()` in
`functions-src/pages-router.js` decides, and what every row's `owner` in
`docs/pages-smoke-matrix.json` records: **Pages** answers static pages,
assets, `release.json` and 404s. The **Worker** answers `/health`, `/api/*`
(except the `/api/` docs page), `/onchain/*`, `/badge/*` (except the
`/badge/` page), `/card/*` and `/share/*`, every non-GET/HEAD request, and its
crons. Release identity: Pages stamps `release.json` with the build revision;
the Worker reports its own `RELEASE_SHA` on `/health`. They are separate
releases with separate rollbacks.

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

## Protected-environment configuration — outstanding (owner)

None of this exists yet. Do it **after** #467's guard is on the branch that
runs, never before. The workflow fails closed without it: with no token, the
upload jobs stop at the preflight and name the missing environment.

| Item | Setting | Checked by |
|---|---|---|
| Environment `pages-preview` | **required reviewers**; secret `CLOUDFLARE_PAGES_API_TOKEN` | preflight names `pages-preview` when the secret is missing |
| Environment `pages-production` | deployment branches: **main only**; secret `CLOUDFLARE_PAGES_API_TOKEN` | the job's `if` + current-main guard |
| Token | *Account › Cloudflare Pages › Edit*, defiscoring account only; **not** a repository secret; separate from the Worker's `CLOUDFLARE_API_TOKEN` | `test/pages-workflow.mjs` (only this secret, only in the upload jobs) |
| Variable `PAGES_PREVIEWS` | `true` to allow previews at all; with the `pages-preview` label on a same-repo PR | the `intent` job summary: `requested` / `disabled` / `fork` |
| Variable `PAGES_API_BOUND` | `true` only once the production service binding exists | production verification `bound` vs `unbound` |
| Pages project bindings | production: `API` → `defiscoring`; preview: **none** | `verify-pages.mjs --api unbound` fails a preview that reaches an API |
| Branch protection on main | require the `Pages` and `Tests` checks | #468 reports main unprotected today |

## Verifying

- **Preview** (opt-in): a same-repo PR labelled `pages-preview` while
  `PAGES_PREVIEWS=true`. After a reviewer approves `pages-preview`, the upload
  goes to branch `pr-<number>`. *Verify preview* then checks Wrangler's
  deployment record and runs `verify-pages.mjs --api unbound` against the
  immutable URL and the `pr-<n>` alias. Forks and unlabelled PRs build, test
  and run parity only.
- **Pages production** (`defiscoring-web.pages.dev`): after a push to main
  that is still main's tip, the immutable release URL is verified first, then
  the alias at the same revision, `--api unbound|bound` per `PAGES_API_BOUND`.
  Until the binding exists, production is a **static-only milestone**.
- By hand, read-only, from anywhere:
  `node scripts/verify-pages.mjs --base https://defiscoring-web.pages.dev --sha <40-hex revision> --api bound --project defiscoring-web [--worker-sha <40-hex Worker revision>]`
  and `node scripts/pages-smoke-matrix.mjs --stage pages_bound --base https://defiscoring-web.pages.dev --project defiscoring-web`.

What the two API modes assert (`test/verify-pages.mjs` holds a failing fixture
for each):

- `unbound`: each representative dynamic route answers `503` with
  `error: api_not_bound` on GET. The one HEAD probe must carry the router's
  `application/json` and `no-store` headers and is paired with a GET of the
  same path; any other 503 is treated as an edge error and re-polled until the
  deadline, then fails.
- `bound`: `/health` is `200` JSON with `ok: true` and a `release` equal to the
  expected Worker revision (re-polled until the deadline, like `release.json`),
  and `GET /api/auth/methods` is `200` JSON, `no-store`, with boolean `wallet`,
  `email` and `google`. A page, a redirect or an error in place of either fails.
- Both: `/pricing/` must be the pricing page (`200` HTML, its title) before its
  security headers count.

**Owner decision before `PAGES_API_BOUND=true`:** the workflow passes no
`--worker-sha`, so `bound` requires the Worker to report the same commit as
the site. Pages and the Worker are separate releases today (above), and a
Worker published by Workers Builds reports no `release` at all (#468), so that
requirement fails until one publisher deploys both from the same commit within
the verifier's deadline. If the two are to be released apart, the verify job
needs the expected Worker revision from somewhere and must pass it as
`--worker-sha`; which source that is has not been decided.

## Real-preview evidence — not yet produced

Attach these to #86 once the configuration above exists. Until then the only
evidence is local (`wrangler pages dev`) and offline (`test/pages-pipeline.mjs`).

- [ ] Run URL of a labelled same-repo PR: the `intent` summary says `requested`, and the `pages-preview` approval is recorded.
- [ ] *Preview upload* log: artifact digest re-check passed; Wrangler `--commit-hash` = the build revision (the merge SHA, not the PR head).
- [ ] *Verify preview*: the record check passed (`pr-<n>` alias, `environment: preview`), and `verify-pages` passed 8/8 on the immutable URL and the alias.
- [ ] `pages-smoke-matrix.mjs --stage pages_unbound` against the preview: all rows pass.
- [ ] A fork PR run: `intent` = `fork`, and no upload job started.
- [ ] A run with the secret removed from `pages-preview`: fails at *Pre-upload — credential present*, with nothing uploaded.

## Public smoke matrix (read-only)

`docs/pages-smoke-matrix.json` lists GET/HEAD requests with the expected answer
in three stages: `worker_today` (the apex now, documentation), `pages_unbound`
(previews, and production before the binding) and `pages_bound` (the cutover
target). Each row's `owner` must equal `routeFor()` (enforced by test).
A Worker-owned row states the exact status and content type the Worker
answers, in `worker_today` and in `pages_bound`; there is no "any answer"
form, so a page, a redirect or an error served in its place fails the row.
`test/pages-pipeline.mjs` runs those rows through the real `worker/index.js`,
and fails if a row (or a verifier probe) lands on the Worker's static fallback
instead of a route. The `onchain`, `card` and `share` rows ask for a name that
is not an address on purpose: the handler's validation answer proves the route
without a scan or a third-party call.
Mutating checks (the Stripe webhook, legacy `POST /`) are deliberately not in
the matrix; they are owner steps.

| When | Command |
|---|---|
| before the cutover (baseline) | `pages-smoke-matrix.mjs --stage worker_today --base https://defiscoring.com --apex` |
| preview | `… --stage pages_unbound --base <pr-n alias> --project defiscoring-web` |
| Pages production, bound | `… --stage pages_bound --base https://defiscoring-web.pages.dev --project defiscoring-web` |
| after the cutover | `… --stage pages_bound --base https://defiscoring.com --apex` (and `www`) |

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

Do not start until: the real-preview evidence above is attached; a
production upload has passed `--api bound` and `pages-smoke-matrix.mjs --stage
pages_bound` on `defiscoring-web.pages.dev`; and the owner has decided #468's
publisher question (`deploy.yml` vs Workers Builds). Otherwise a second
publisher can redeploy the Worker with its routes mid-cutover.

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
   `pages-smoke-matrix.mjs --stage pages_bound --base https://defiscoring.com --apex`
   (and `www`), `release.json` = the Pages build revision, then the Worker
   canary (`scripts/smoke.mjs`). `verify-pages.mjs` accepts only pages.dev
   hosts by design, so the apex is checked by the matrix.
6. **Stripe**: send a test event from the dashboard to
   `https://defiscoring.com/api/webhooks/stripe` and confirm a 200. The router
   forwards the raw body unchanged (`test/pages-router.mjs`), but this is the one
   path where a byte change breaks the signature.
7. **Retire** — only after the cutover has held (see the next section).

## Retirement plan — after the cutover only

Parity with Jekyll is **temporary evidence**: it proves the Node build matches
what production serves today. It stays until there is no Jekyll production left
to compare with. Until then it is strict (#563):

- Both trees must exist, hold files, share files, and each carry the routes in
  `REQUIRED_ROUTES` (not empty). Two missing or empty trees fail.
- Copied files are compared byte for byte, JSON and the web manifest included.
  A timestamp in published data (`as_of`, `observed_at`, a release or evidence
  time) is content: any change to one is reported.
- A rendered file is normalised only where a build writes its own time: the
  "Page rendered … UTC" footer and the `?v=` cache-buster in pages; `<updated>`
  in `feed.xml` and `<lastmod>` in `sitemap.xml` where the value equals that
  tree's own build time; and the fields named in `GENERATED_JSON_FIELDS`
  (today `generated_at` in `assets/data/protocols.json`). A new template that
  writes `site.time` somewhere else shows up as a difference and is added to
  that list by name, not by widening a pattern.

The report's first line is the count of files compared. Each step below is its
own PR, in this order, and each is gated:

| # | Retire | Gate | Rollback impact |
|---|---|---|---|
| R1 | GitHub Pages publishing (Settings › Pages: unpublish) | apex on Pages and the `pages_bound` matrix green for 7 days | none: it never served the apex |
| R2 | The Worker's `assets` binding and `build.command` (`bundle exec jekyll build`) in `wrangler.jsonc` | R1, plus the decision that whole-frontend rollback to the Worker is no longer needed | **removes** the instant whole-frontend rollback below; after R2, rollback is Pages deployment rollback only |
| R3 | The `parity` job, `scripts/parity.mjs`, Jekyll's `_config.yml` exclusions that only parity needs | R2 (nothing left to be at parity with) | none |
| R4 | Ruby: `Gemfile`, `Gemfile.lock`, `.ruby-version`, the Jekyll steps in `tests.yml` and `deploy.yml` | R3, plus no workflow still installing Ruby | none |

## Rollback

Record first (cutover step 1): the Worker's routes, the Worker version id, and
the last good Pages deployment id. Each path below ends with a read-only check.

**Whole frontend back to the Worker** (valid until retirement step R2):
1. Pause publishers that could interfere: hold merges to main, so neither
   `pages.yml` nor the Worker publishers run mid-rollback.
2. Remove the `defiscoring.com` and `www` custom domains from `defiscoring-web`.
3. Re-add the Worker routes `defiscoring.com/*` and `www.defiscoring.com/*`
   (or redeploy the recorded Worker version whose `wrangler.jsonc` still lists them).
4. Check: `pages-smoke-matrix.mjs --stage worker_today --base https://defiscoring.com --apex`.
   The Worker serves its last Jekyll `_site`, exactly as before the cutover.

**A bad Pages deploy only:** Pages › defiscoring-web › Deployments › the
recorded good deployment › *Rollback to this deployment*. Check:
`/release.json` shows that deployment's revision, and the `pages_bound`
matrix passes. Then fix forward on main. The current-main guard stops an
older re-run from republishing over it.

**The API Worker only:** `wrangler rollback <version-id>`, independent of the
frontend. Check: `/health` `release` = that version's `RELEASE_SHA`, and the
Worker rows of the `pages_bound` matrix pass.

Not yet exercised anywhere: the service binding in the real runtime (locally
it needs the API Worker running under `wrangler dev` with its D1), and the
Stripe signature through the Pages origin. Steps 5–6 are where those are first
proven.
