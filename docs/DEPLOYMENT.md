# Production deployment — Cloudflare Worker (unified)

Production is served by the Cloudflare Worker defined in [`wrangler.jsonc`](../wrangler.jsonc): the API routes and, as its static assets, the Node build's `_site` (`scripts/build-site.mjs --target worker`), from one origin. The one publisher that should change it is [`.github/workflows/deploy.yml`](../.github/workflows/deploy.yml) on a push to `main`: it tests, builds once, runs `wrangler deploy` with the release stamp, and verifies `/health` and `/release.json` ([`docs/release-publisher.md`](release-publisher.md)).

That is the intended state, not yet the only one. Every path that can publish, its role, current state with dated evidence, retirement gate and rollback owner is in **[`docs/publishers.json`](publishers.json)** (#583, checked by `test/publishers.mjs`, which is not yet in `test/run.mjs` or any workflow, so CI does not run it; its runner line is pending on #200). On 2026-12-14 four paths were active: `deploy.yml`, Cloudflare Workers Builds (a second, unstamped publisher of the same Worker, to be removed under #548), `pages.yml` (Cloudflare Pages project `defiscoring-web` on `pages.dev`, not the apex yet) and the legacy GitHub Pages build. The dated record is [`docs/release-evidence-record-2026-12-14.md`](release-evidence-record-2026-12-14.md).

`npm run deploy` is disabled on purpose: it used to run a bare `wrangler deploy` of whatever tree it was started in, with neither release marker. Publish by merging to `main` or with Actions → "Deploy to Cloudflare" → Run workflow.

## Canonical URLs

| Surface | URL |
| --- | --- |
| Site + dashboard | `https://defiscoring.com` |
| API | `https://defiscoring.com/api/…` (same origin) |
| Badge SVG | `https://defiscoring.com/badge/{wallet}.svg` |
| Share card | `https://defiscoring.com/card/{wallet}.svg` |
| Public score of an address | `https://defiscoring.com/dashboard/score/?wallet={wallet}` |
| Health | `https://defiscoring.com/health` |
| `workers.dev` alias | `defiscoring.<account>.workers.dev`: **the production Worker** with production D1, KV, AI and secrets. It is not a staging environment and must not be used as one (#80, #134). |

`www.defiscoring.com` answers a 301 to the same path and query on the apex. The Worker does this today. After the Pages cutover the Pages router answers it (#570, owner choice (a)). Both give the same status and `Location`, and following it lands on a page the apex serves (`test/pages-router.mjs`, www checks).

## GitHub Pages — legacy publisher, retirement gated

GitHub's built-in "pages build and deployment" still builds every push to `main` and publishes it to the repository's `github.io` project address. The records available say it does not answer the apex: `scripts/smoke.mjs` `home-page` fails if a GitHub Pages header appears there, and the 2026-12-14 17:43Z attestation saw the static response served by Cloudflare. Its role (unused, or a fallback) is an **owner decision not yet recorded** (#583). The gate is the one in the `github-pages-legacy` row of [`docs/publishers.json`](publishers.json):

1. **Owner decision** on #583: unused, or fallback with a reason.
2. **If unused — read-only confirmation first:** in the DNS provider, apex and `www` have no record pointing at `*.github.io`; in repository Settings → Pages, no custom domain is set. Paste both, dated, on #583.
3. **Then** Settings → Pages → source **None**. To undo, set the source back to branch `main`.
4. **Closure evidence** (observation windows, not met yet): 14 days with no Pages build while `main` moves (`legacy_pages.retirement_evidence: met` in the release evidence), and 7 days in which no evidence has `served_by: github-pages`.

If the owner keeps it as a fallback instead, it is retired at step R1 of [`docs/pages-migration.md`](pages-migration.md). The [`CNAME`](../CNAME) file has been removed from the repo so GitHub Pages cannot claim the domain on a later build.

## Legacy config files

`cloudflare.toml` and `github.toml` (Jekyll host configs for Cloudflare Pages
and GitHub Pages / Netlify, never read by the Worker deploy) were removed with
Jekyll, Ruby, `Gemfile` and `Gemfile.lock` (#79; owner decision: Jekyll is
not kept). The static site is built by `scripts/build-site.mjs` only.

Security headers, CORS, and caching are injected by [`worker/index.js`](../worker/index.js) via `applySecurityHeaders` / `finalizeResponse`.

## Required secrets

See [`SECRETS.md`](../SECRETS.md). The Worker upload needs `CLOUDFLARE_API_TOKEN`; it should live only in the `production` environment, restricted to `main` (owner step, #78). The Pages uploads need `CLOUDFLARE_PAGES_API_TOKEN` in the `pages-preview` and `pages-production` environments (#134). The production and preview prerequisites, each marked present, missing or unknown, are in the dated record linked above.

Node addresses are not needed for an upload. `ETH_RPC_URL` is a plain variable in `wrangler.jsonc`; an `RPC_URL_<chainId>` is a secret, because an address can contain a key. How they map to registry endpoints is in [the HTTPS adapter's compatibility profile](data-contracts/https-rpc-adapter.md#eth_rpc_url-compatibility-profile-212-scope-item-7) (#212).

## Local development

```bash
npm ci
npm run migrate:local
node scripts/build-site.mjs --target worker --out _site   # the Worker's assets (wrangler.jsonc build.command)
npx wrangler dev --local --port 8787
```

Set `window.DEFI_API_BASE = "http://127.0.0.1:8787"` in the browser console when testing the dashboard against local wrangler dev.
