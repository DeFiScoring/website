# Moving the frontend to Cloudflare Pages

Internal runbook. `docs/` is no longer published (it was, under Jekyll).

Tracks: #79 (frontend build) · #80 (API boundary) · #81 (release pipeline) ·
#78 (protection). Workflow repair: #467 (stacked on #86). The `www` host
after the cutover: #570.

> **Status (2026-12-14): candidate, not cut over.** The apex is served by the
> `defiscoring` Worker from Jekyll's `_site` (until the retirement patch
> below is applied; owner decision: Jekyll is not kept). `pages.yml` is on `main` and
> publishes every push to the `defiscoring-web` project with real credentials:
> production upload and verify succeeded for `2bef7707` (run 49277670514) and
> for `df2de95d` (run 49398245492). That project has no custom domain, so it
> serves `defiscoring-web.pages.dev` only. One `pages-preview` deployment
> succeeded on 2026-12-12 (run 49009745658); the *Real-preview evidence*
> checklist below has not been filled in from it. The
> target is Node `dist/` on Cloudflare Pages, with dynamic routes reaching the
> Worker through the `API` service binding. Every publisher, with its role,
> gate and dated evidence: [`docs/publishers.json`](publishers.json).

Release promotion (build once, verify on `rc-<sha12>`, then promote the
same artifact): [`docs/release-promote.md`](release-promote.md).

## What exists now

| Piece | Where | Proven by |
|---|---|---|
| Node build, no Ruby: `npm ci && npm run build` → `dist/` | `scripts/build-site.mjs` | `test/site-build.mjs` |
| Old-vs-new parity, every file | `scripts/parity.mjs` | Last run against Jekyll (main `cabd152a`, 2026-12-15): 2,399 files compared, builds made at different times: 2,338 byte-identical, 61 identical once the named build-time places are normalised; 0 differing, 0 unexplained (added on purpose: `_worker.js`, `release.json`). `test/site-build.mjs` proves the check is strict. This is the final parity report: the retirement patch removes the CI job |
| One build, two targets: `--target pages` → `dist/` with `_worker.js`; `--target worker` → the Worker's `_site/` without it | `scripts/build-site.mjs` (`SITE_TARGET`, `--target`) | `test/site-build.mjs`: the worker tree equals the pages tree minus `_worker.js` byte for byte and passes `release-assets.mjs check-publish` |
| Config overlay (Jekyll's `--config a,b`, later files win, deep merge), so the research flag-on rehearsal needs no Ruby | `scripts/build-site.mjs` (`SITE_CONFIG`, `--config`) | `test/site-build.mjs` (a flag-on build links `/research/`; nothing leaks into the next build); `test/research-entry.mjs` accepts the Node form of the rehearsal step |
| Output-dir delete guard: the build refuses to empty `/`, the home directory, the repository or any in-repo directory but `dist`, `_site` and `test-dist-*`, and (without `--force-out` / `SITE_OUT_FORCE=1`) anything outside the repo and the temp dir | `outputProblem()` in `scripts/build-site.mjs`; overlaps #682, which adds the same `path.resolve(ROOT, out)` line and `test-dist-` ignore | `test/site-build.mjs` (pure cases, plus the CLI against a throwaway copy with a canary file) |
| Facts, claims and RWA provenance also checked on the generated HTML, not only the sources | `test/lib/built-site.mjs` | `test/facts.mjs`, `test/claims.mjs`, `test/rwa-provenance.mjs` |
| Router: static on Pages, dynamic to the API Worker | `functions-src/pages-router.js` → `dist/_worker.js` | `test/pages-router.mjs`: 128/133 requests identical to production end to end; the other 5 are the documented deviations |
| Preview isolation | same router | no binding → every dynamic route answers `503 api_not_bound`. `test/preview-isolation.mjs`: the router reads only `ASSETS` and `API`; every Worker binding type has a preview counterpart or is a recorded owner gap (today: KV, D1, crons and AI have no preview/staging counterpart, and there is no preview environment), and a new binding type fails the suite until it is classified |
| Sign-in is bound to the page's host: a SIWE message signed for one allowlisted host is refused when presented from another (`401 domain_mismatch`) | `siweDomainsFor()` in `worker/lib/auth.js`, used by SIWE verify and wallet link | `test/pages-router.mjs` (apex, `www` 301, pages.dev and a foreign origin, through the router to the Worker); `test/flow2.mjs` |
| Canonical host: a request on `www` is one 301 to the same path and query on the apex, from the router as from the Worker | `canonicalRedirect()` in `worker/lib/edge-headers.js`, called by both | `test/pages-router.mjs`: every matrix row as GET, HEAD and POST on `www`, router compared with the Worker, each `Location` followed once; pages.dev hosts are not redirected. `test/smoke.mjs`: the Worker canary through router + Worker |
| Real runtime | `wrangler pages dev` (workerd) | `scripts/verify-pages.mjs` 8/8 against the bundle |
| Publish once, verify, keep bytes identical | `.github/workflows/pages.yml` | `test/pages-workflow.mjs` (structure + the workflow's shell on fixtures) |
| One identity end to end: event SHA = release marker = upload commit; build digest = upload subject | same | `test/pages-pipeline.mjs`: the workflow's steps in order, fake Wrangler, uploaded `_worker.js` serving the uploaded bytes |
| Stop cases: fork, disabled, missing credential, wrong artifact, wrong commit, unexpected binding | same | `test/pages-pipeline.mjs`, `test/pages-workflow.mjs` |
| Nothing unlisted is published, by either build: one allowlist for `dist/` (Pages) and `_site/` (the Worker's assets), whose only reviewed difference is `_worker.js` (`only_pages`); each build records every published file's name and sha256 | `scripts/publish-manifest.json`, `scripts/publish-manifest.mjs`; `_site` via `scripts/release-assets.mjs check-publish` and its manifest's `files` list | `test/site-build.mjs`, `test/release-assets.mjs`; `scripts/parity.mjs` fails on any other file-list difference |
| The Worker answers internal paths (`/SECRETS.md`, `/docs/*`, `/package.json`, source-type extensions, dot-files) with a real 404, not the home page | `worker/lib/internal-paths.js` | `test/internal-paths.mjs` |
| Read-only public smoke matrix | `docs/pages-smoke-matrix.json`, `scripts/pages-smoke-matrix.mjs` | `test/pages-pipeline.mjs` (unbound and bound stages) |

## Publishers and ownership today (main `df2de95d`, 2026-12-14)

Summary of [`docs/publishers.json`](publishers.json), which is the source
(`test/publishers.mjs` fails when a publishing workflow job is missing from
it; the suite is not yet in `test/run.mjs` or any workflow, so CI does not run it; its runner line is pending on #200). Evidence and owner steps: `docs/release-evidence-record-2026-12-14.md`.

| Publisher | What it publishes | Trigger | Role | State (2026-12-14) |
|---|---|---|---|---|
| Worker `defiscoring` via `.github/workflows/deploy.yml` | API **and** the Jekyll `_site` (assets binding, SPA fallback) on `defiscoring.com/*` and `www.defiscoring.com/*`, stamped | push to main | primary | live: `2bef7707` published-verified (run 49277670545), attestation `match` at 17:43:57Z; `df2de95d` verified at 21:40:55Z (run 49398245653) |
| Workers Builds (Cloudflare Git integration, check run "Workers Builds: defiscoring") | the same Worker, again, with no `RELEASE_SHA` and no `release.json`; preview builds of other branches with production bindings | push to main, every branch head | second publisher, to be removed (#548) | live: production build on `df2de95d` finished at 21:41:30Z, about 49 s after the Actions deploy |
| Cloudflare Pages `defiscoring-web` via `.github/workflows/pages.yml` | Node `dist/` + `_worker.js` router | push to main; labelled same-repo PR (preview) | candidate | live on `pages.dev` only: production upload and verify green on `2bef7707` and `df2de95d` |
| GitHub Pages (`pages-build-deployment`) | Jekyll build of the repository to the `github.io` project address | push to main | legacy; unused, to be unpublished (#583, owner decision 2026-12-16) | building: deployment for `df2de95d` at 21:33:46Z; not seen answering the apex |

After the cutover, ownership by path is what `routeFor()` in
`functions-src/pages-router.js` decides, and what every row's `owner` in
`docs/pages-smoke-matrix.json` records: **Pages** answers static pages,
assets, `release.json` and 404s. The **Worker** answers `/health`, `/api/*`
(except the pages `/api/` and `/api/migration/`), `/onchain/*`, `/badge/*` (except the
`/badge/` page), `/card/*` and `/share/*`, every non-GET/HEAD request, and its
crons. Release identity: Pages stamps `release.json` with the build revision;
the Worker reports its own `RELEASE_SHA` on `/health`. They are separate
releases with separate rollbacks. On the `www` host that split does not
apply: every request is redirected to the apex before it is routed (see
*Canonical host* below).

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
other Worker is the `defiscoring` Worker's own `workers.dev` alias, which is the
same Worker with production D1, KV and secrets. Binding a preview to it would
not be isolation. A real staging API needs its own D1/KV and secrets (#80).

**Worker Git-integration previews are not Pages previews (#134).** Workers
Builds comments a "Commit Preview URL" and "Branch Preview URL" on every PR.
Those are versions of the API Worker with **production bindings**, built from
unreviewed branch code. Never use them for acceptance, review or demos. The
only isolated preview is the Pages `pr-<n>` deployment that *Verify preview*
checked (`--api unbound`, the build revision, a `defiscoring-web.pages.dev`
host).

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

**Worker revision policy (#552, owner confirmed 15 December 2026):** bound
verification defaults the expected Worker revision to the site build SHA.
Use `--worker-sha` only when intentionally verifying different releases;
the operator must obtain that expected revision from the intended Worker
release record. A revision learned from the response being verified is not
an independent expectation. The workflow retains its shared-SHA default.
This policy does not enable the production API binding or change deployment
settings. The verifier still requires the exact expected revision on
`/health`, and checks the immutable URL and alias separately.

## Real-preview evidence — not yet produced

Attach these to #86 once the configuration above exists. Until then the only
evidence is local (`wrangler pages dev`) and offline (`test/pages-pipeline.mjs`).

- [ ] Run URL of a labelled same-repo PR: the `intent` summary says `requested`, and the `pages-preview` approval is recorded.
- [ ] *Preview upload* log: artifact digest re-check passed; Wrangler `--commit-hash` = the build revision (the merge SHA, not the PR head).
- [ ] *Verify preview*: the record check passed (`pr-<n>` alias, `environment: preview`), and `verify-pages` passed 8/8 on the immutable URL and the alias.
- [ ] `pages-smoke-matrix.mjs --stage pages_unbound` against the preview: all rows pass.
- [ ] A fork PR run: `intent` = `fork`, and no upload job started.
- [ ] A run with the secret removed from `pages-preview`: fails at *Pre-upload — credential present*, with nothing uploaded.

## Canonical host: `www` after the cutover (#570)

The apex is the one origin: sign-in, cookies and badge URLs live there. Today
the Worker's `www.defiscoring.com/*` route answers every `www` request with a
301 to the same path and query on the apex. The cutover removes that route and
attaches `www` to Pages (steps 3 and 4), so the request then lands on the
router. Until #570 the router had no host check: a static path on `www` was
served as a second copy of the site (200, or 404 for an unknown page), and
only the paths the router forwards were still redirected, by the Worker.

Both now call `canonicalRedirect()` (`worker/lib/edge-headers.js`). The router
calls it before routing, with or without the `API` binding:

| Request | Answer, from the Worker's route today and from the Pages router after |
|---|---|
| any path and query on `www.defiscoring.com`, any method | `301`, `Location` = the same path and query on `https://defiscoring.com` |
| the apex, any pages.dev host, localhost | not redirected |

Only the exact host `www.defiscoring.com` is redirected, so a preview is never
sent to production. For the same reason the redirect cannot be rehearsed on a
pages.dev host. What stands behind it:

- Offline: `test/pages-router.mjs` (router and Worker give the same status and
  `Location` for every matrix row as GET, HEAD and POST; following the
  `Location` once is never another redirect), `test/pages-pipeline.mjs` (the
  matrix's `www` rule on the uploaded bundle) and `test/smoke.mjs` (the Worker
  canary with apex and `www` both on router + Worker).
- Local workerd: `wrangler pages dev` on the built `dist/`, asked with a
  `Host: www.defiscoring.com` header, answered `301` with the path and query
  kept for GET, HEAD and POST, and served other hosts as before.
- Not yet seen on the Cloudflare edge. The first live check is cutover step 5.
  The `http://` to `https://` upgrade is zone configuration, not this code,
  and was not checked: a plain-http `www` request may take two hops.

**Owner decision — where the `www` redirect lives: (a), the Pages router
(recorded 2026-12-16 on #570).** The code and the checks hold under either;
the cutover below is written for (a), so it needs no change.

- **(a) In the Pages router.** `www` becomes a Pages custom domain, as the
  cutover below is written. Nothing more to configure.
- **(b) On the Worker's route.** Keep `www.defiscoring.com/*` on the Worker:
  in step 2 the route-removal PR keeps that route in `wrangler.jsonc`, in step
  3 only the apex route is removed, and in step 4 only the apex is added to
  `defiscoring-web`. The router's check is then never reached.

The choice is recorded above (a); option (b) is kept for reference. Step 5 checks `www` the same
way under both.

- [ ] (a) the Pages router
- [ ] (b) the Worker's route

## Public smoke matrix (read-only)

`docs/pages-smoke-matrix.json` lists GET/HEAD requests with the expected answer
in three stages: `worker_today` (the apex now, documentation), `pages_unbound`
(previews, and production before the binding) and `pages_bound` (the cutover
target). Each row's `owner` must equal `routeFor()` (enforced by test).
A Worker-owned row states the exact status and content type the Worker
answers, in `worker_today` and in `pages_bound`; there is no "any answer"
form, so a page, a redirect or an error served in its place fails the row.
`test/pages-pipeline.mjs` runs those rows through the real `worker/index.js`.
Through the Pages router it fails if a row (or a verifier probe) lands on the
Worker's static fallback instead of a route. Asked of the Worker directly
(`worker_today`) there is one stated exception: `badge-svg-head` expects that
fallback, the home page with a 200, because production routes only GET for
`/badge/<addr>.svg` (see *Intentional differences*); the test requires it to be
the only row answered there.

No row's expected answer is what the Worker gives a path it does not route:
the home page (200) while it has its `assets` binding, `404 text/plain`
"Not found" once retirement step R2b removes it. The test asks the Worker for
an unrouted path in both configurations and fails if a row would pass on the
answer. The `onchain` and `card` rows ask for a name that is not an address on
purpose: the handler's validation answer (a 400) proves the route without a
scan or a third-party call. The `share` handler's validation answer is that
same `404 text/plain`, so the `share` row asks for the zero address, as the
badge rows do (one read of a stored score, no scan), and requires the page to
name `/card/<zero address>.svg`, the image only the share page links (the
`contains` form). The new `share` row has run offline only, not against the
live apex.
Mutating checks (the Stripe webhook, legacy `POST /`) are deliberately not in
the matrix; they are owner steps.

The stages describe the apex and the pages.dev hosts. On the `www` host no
stage applies: with `--base https://www.defiscoring.com --apex` every row is
judged by the matrix's `www` rule, whatever `--stage` says. Each request
carries `?canary=www&x=1` and must answer `301` with `Location` equal to the
apex URL with the same path and that query. A `200` (a second copy of the
site), a redirect that drops the query and a redirect to anywhere else each
fail the row.

| When | Command |
|---|---|
| before the cutover (baseline) | `pages-smoke-matrix.mjs --stage worker_today --base https://defiscoring.com --apex`, then the same with `--base https://www.defiscoring.com` (`www` rule) |
| preview | `… --stage pages_unbound --base <pr-n alias> --project defiscoring-web` |
| Pages production, bound | `… --stage pages_bound --base https://defiscoring-web.pages.dev --project defiscoring-web` |
| after the cutover | `… --stage pages_bound --base https://defiscoring.com --apex`, then the same with `--base https://www.defiscoring.com` (`www` rule) |

## Intentional differences from today's production

| Request | Today (Worker) | Pages |
|---|---|---|
| `GET /badge/` | **400 SVG** — the badge handler claims all of `/badge/`, so the embed page was unreachable | the embed page |
| unknown page | home page, **200** (SPA fallback) | `404.html`, **404** |
| `HEAD /badge/<addr>.svg`, `/card/*`, `/share/*` | HTML fallback (why the old smoke test failed) | GET's status and headers, empty body |
| `/SECRETS.md`, `/threat_model.md`, `/AUDIT.md`, `/CHANGELOG.md`, `/docs/*`, `/package.json` | not published (`_config.yml` excludes them and `release-assets.mjs check-publish` refuses a `_site` holding them); the Worker answers **404** `text/plain`, not the home page, once its `isInternalPath()` guard is deployed (#555) | not published, `404.html` |
| dashboard pages | no `noindex` meta (fixed in the templates, so both builds now carry it) | `noindex, nofollow` |

Unknown `/api/*` paths return JSON 404s through the Worker and through
Pages with its API binding. Unbound Pages returns 503 `api_not_bound`.
For example, `HEAD /api/auth/methods` reaches the Worker's fallback on both
paths and returns the JSON 404 headers with an empty response body.

## Staging rehearsal — owner, before the cutover (not yet done)

The bound path (router → service binding → Worker) has run offline, and in
local workerd only without a binding. It is rehearsed on a host that cannot
touch production before cutover step 1. Nothing in this section exists yet and
none of it has been run.

Needs (owner; #80):

- A staging API Worker: its own name, its own D1 database (migrations applied)
  and KV namespace, its own secrets (Stripe in test mode), no zone routes,
  deployed with `RELEASE_SHA` set to its commit. Never the production Worker
  `defiscoring` or its workers.dev host: that is production data.
- A separate Direct Upload Pages project (`defiscoring-web-staging` below) whose
  production binding `API` points at the staging Worker. Not a preview of
  `defiscoring-web`: previews there stay unbound.
- An upload of the candidate `dist/` to that project, at a known revision.

Commands (read-only):

```
node scripts/verify-pages.mjs --base https://defiscoring-web-staging.pages.dev \
  --sha <40-hex site revision> --api bound --project defiscoring-web-staging \
  --worker-sha <40-hex staging Worker revision>
node scripts/pages-smoke-matrix.mjs --stage pages_bound \
  --base https://defiscoring-web-staging.pages.dev --project defiscoring-web-staging
```

Expected, as the offline fixture in `test/pages-pipeline.mjs` prints them:
both exit 0. The verifier prints eight `PASS` lines (`release`, `home`,
`headers`, `dashboard-noindex`, `badge-page`, `not-found`, `internal-files`,
`api`), the last being
`PASS  api: API Worker <12 hex> answers /health and /api/auth/methods`.
The matrix prints twenty `PASS` lines, thirteen `pages` rows and then the seven
`worker` rows `health`, `auth-methods`, `onchain`, `badge-svg`,
`badge-svg-head`, `card`, `share`. Any `FAIL` line stops the rehearsal.

Then one Stripe test-mode event sent to
`https://defiscoring-web-staging.pages.dev/api/webhooks/stripe`: a 200 shows the
signed raw body survives the binding.

Not covered by this rehearsal: the `www` redirect (only the exact production
host is redirected, see *Canonical host*) and zone-route precedence. Both are
first seen at cutover step 5.

Record (the cutover does not start while a box is open):

- [ ] Date, staging deployment URL, site revision, staging Worker revision.
- [ ] `verify-pages.mjs --api bound`: 8/8, output attached to #570.
- [ ] `pages-smoke-matrix.mjs --stage pages_bound`: 20/20, output attached.
- [ ] Stripe test-mode event through the staging host: 200.
- [ ] Rollback rehearsal (under *Rollback*) recorded.

## Cutover — owner, in this order

Do not start until: the real-preview evidence above is attached; a
production upload has passed `--api bound` and `pages-smoke-matrix.mjs --stage
pages_bound` on `defiscoring-web.pages.dev`; the staging rehearsal and the
rollback rehearsal are recorded; the owner has recorded where the `www`
redirect lives (*Canonical host*); and the owner has decided #468's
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
   without a route; Pages reaches it through the service binding. (Under
   `www` option (b), keep the `www` route.)
4. **Add custom domains** `defiscoring.com` and `www.defiscoring.com` to
   `defiscoring-web`; wait for the certificate to show *Active*. (Under `www`
   option (b), the apex only.)
5. **Verify the apex, then `www`**:
   `pages-smoke-matrix.mjs --stage pages_bound --base https://defiscoring.com --apex`
   and `release.json` = the Pages build revision. Then
   `pages-smoke-matrix.mjs --stage pages_bound --base https://www.defiscoring.com --apex`:
   every row must be a `301` to the apex with the same path and query. A `200`
   on any row means `www` is serving a second copy of the site: roll back.
   Then the Worker canary (`scripts/smoke.mjs`); its `www-redirect` check asks
   `www` for the root and for a deep path with a query, and fetches each
   `Location` once to see that it is not another redirect. `verify-pages.mjs`
   accepts only pages.dev hosts by design, so the apex and `www` are checked
   by the matrix.
6. **Stripe**: send a test event from the dashboard to
   `https://defiscoring.com/api/webhooks/stripe` and confirm a 200. The router
   forwards the raw body unchanged (`test/pages-router.mjs`), but this is the one
   path where a byte change breaks the signature.
7. **Retire** — only after the cutover has held (see the next section).

## Retirement plan — after the cutover only

**Owner decision (2026-12-15): Jekyll is not kept** (to be recorded on #79
and #583). Ruby removal is therefore no longer tied to the cutover:

1. **The Worker's static files move to the Node build now.** `wrangler.jsonc`
   `build.command` becomes `node scripts/build-site.mjs --target worker --out
   _site && node scripts/release-assets.mjs check-publish --site _site`; the
   `assets` binding, its directory and the SPA fallback are unchanged, so the
   whole-frontend rollback below keeps working. Parity has shown 0 differences
   (above), and every browser suite already runs on the Node build.
2. **Jekyll is removed when S03 applies the patch**
   [`docs/handoffs/2026-12-15/S02R-jekyll-retirement.patch`](handoffs/2026-12-15/S02R-jekyll-retirement.patch).
   Apply order: #908 (promote branch) → this branch → the S02-S03
   integration patch (`docs/handoffs/2026-12-16/S02-S03-integration.rebased-580e24bb.patch`) →
   `S02R-pages-promote.patch` (the `rc` and `verify-rc` jobs) → this
   retirement patch. It
   changes `build.command`; drops Ruby from `deploy.yml` (and the `printf`
   `release.json` stamp: the build writes its own) and `tests.yml` (job
   `site-build`, flag-on rehearsal via `SITE_CONFIG`); deletes the `parity`
   job from `pages.yml` and from every `needs` (`rc`, `production` and
   `Pages result`; the promote lane's `rc`/`verify-rc` stay); drops the Dependabot
   `bundler` entry; deletes `Gemfile`, `Gemfile.lock`, `.ruby-version`,
   `cloudflare.toml`, `github.toml` and the Ruby lines in `.replit`; and
   updates the tests that asserted Jekyll. `scripts/parity.mjs` stays as a
   tool (no CI job runs it). `scripts/pages-outcome.mjs` and
   `scripts/ci-baseline.mjs` already treat `parity` as optional, so the
   `Pages result` job (which runs the base branch's script) passes on the
   PR that deletes it.
3. **Before it is applied, the owner** turns off Workers Builds or changes
   its build command: it is recorded as `bundle exec jekyll build`, which
   fails once the Gemfile is gone (the `workers-builds` row of
   `docs/publishers.json`).
4. **GitHub Pages source None remains owner card A5** (R1 below). GitHub
   Pages builds the repository with its own Jekyll, whatever the `Gemfile`
   says; only that setting stops it.

Parity with Jekyll was **temporary evidence**: it proved the Node build matches
what production served. While it ran it was strict (#563):

- Both trees must exist, hold files, share files, and each carry the routes in
  `REQUIRED_ROUTES` (not empty). Two missing or empty trees fail.
- Copied files are compared byte for byte, JSON and the web manifest included.
  A timestamp in published data (`as_of`, `observed_at`, a release or evidence
  time) is content: any change to one is reported. They are compared as
  bytes and decoded only to name the differing line.
- A rendered file is normalised only where a build writes its own time: the
  "Page rendered … UTC" footer and the `?v=` cache-buster in pages; `<updated>`
  in `feed.xml` and `<lastmod>` in `sitemap.xml` where the value equals that
  tree's own build time; and the fields named in `GENERATED_JSON_FIELDS`
  (today `generated_at` in `assets/data/protocols.json`). A new template that
  writes `site.time` somewhere else shows up as a difference and is added to
  that list by name, not by widening a pattern. A file that is not valid
  UTF-8 is not normalised at all: its bytes differ, and the report says so.

The report's first line is the count of files compared. The retirement
table, as revised by the owner decision:

| # | Retire | Gate | Rollback impact |
|---|---|---|---|
| R1 | GitHub Pages publishing (Settings › Pages: source None) | The gate in the `github-pages-legacy` row of `docs/publishers.json` (#583). If the owner records it as **unused**, it does not wait for this cutover: DNS and Pages-settings confirmation, then unpublish, then 14 quiet days while main moves and 7 days with no GitHub Pages answer. Only if the owner keeps it as a **fallback** does it wait for the apex on Pages with the `pages_bound` matrix green for 7 days | none on record: no evidence shows it serving the apex, and the rollback below goes to the Worker, not to GitHub Pages |
| R2a | Jekyll as the Worker's `build.command` (replaced by the Node worker target) | the retirement patch; no cutover needed | none: the Worker keeps its assets, so the rollback below is unchanged |
| R2b | The Worker's `assets` binding and its `build.command` in `wrangler.jsonc` | R1, the apex on Pages, and the decision that whole-frontend rollback to the Worker is no longer needed | **removes** the instant whole-frontend rollback below; after R2b, rollback is Pages deployment rollback only |
| R3 | The `parity` job | the retirement patch (the owner decision removes the baseline) | none; `scripts/parity.mjs` stays as a tool |
| R4 | Ruby: `Gemfile`, `Gemfile.lock`, `.ruby-version`, the Jekyll host configs, the Ruby steps in `tests.yml` and `deploy.yml`, the Dependabot `bundler` entry | the retirement patch; Workers Builds off or re-pointed first | none |

## Rollback

Record first (cutover step 1): the Worker's routes, the Worker version id, and
the last good Pages deployment id. Each path below ends with a read-only check.

**Whole frontend back to the Worker** (valid until retirement step R2b):
1. Pause publishers that could interfere: hold merges to main, so neither
   `pages.yml` nor the Worker publishers run mid-rollback.
2. Remove the `defiscoring.com` and `www` custom domains from `defiscoring-web`.
3. Re-add the Worker routes `defiscoring.com/*` and `www.defiscoring.com/*`
   (or redeploy the recorded Worker version whose `wrangler.jsonc` still lists them).
4. Check: `pages-smoke-matrix.mjs --stage worker_today --base https://defiscoring.com --apex`,
   then the same with `--base https://www.defiscoring.com` (`www` rule).
   The Worker serves its last `_site` (Jekyll before the retirement patch, the
   Node worker target after it), exactly as before the cutover.

**A bad Pages deploy only:** Pages › defiscoring-web › Deployments › the
recorded good deployment › *Rollback to this deployment*. Check:
`/release.json` shows that deployment's revision, and the `pages_bound`
matrix passes. Then fix forward on main. The current-main guard stops an
older re-run from republishing over it.

**The API Worker only:** `wrangler rollback <version-id>`, independent of the
frontend. Check: `/health` `release` = that version's `RELEASE_SHA`, and the
Worker rows of the `pages_bound` matrix pass.

### Rollback rehearsal — owner, before the cutover (not yet done)

On the staging pair, restoring what was already verified rather than
rebuilding it:

1. With Pages deployment `P1` and Worker version `W1` live, run the two
   staging commands above and keep the output (the "before").
2. Publish a second Pages deployment `P2` and a second Worker version `W2`.
3. Pages › the staging project › Deployments › `P1` › *Rollback to this
   deployment*, and `wrangler rollback <W1 version id> --name <staging Worker>`.
4. Run the same two commands with `--sha` = `P1`'s revision and
   `--worker-sha` = `W1`'s. Both must pass exactly as in step 1:
   `/release.json` and `/health` name the earlier revisions.

Record:

- [ ] Date, `P1` and `P2` deployment ids, `W1` and `W2` version ids.
- [ ] Output of step 1 and step 4 attached to #570; both pass.

Not yet exercised anywhere: the service binding in the real runtime (locally
it needs the API Worker running under `wrangler dev` with its D1), and the
Stripe signature through the Pages origin. The staging rehearsal is where
those are first proven; steps 5–6 repeat them in production, and step 5 is the
first live check of the `www` redirect from the router.
