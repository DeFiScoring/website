# Secrets registry — DeFi Scoring

Single source of truth for every credential the project uses, where it lives, and why.

## TL;DR — destination policy

| Destination | What goes here | How to set |
|---|---|---|
| **Cloudflare Worker Secrets** | Every runtime secret. The Worker is the only thing that reads them. | `wrangler secret put NAME` (or `./scripts/setup-worker-secrets.sh`) |
| **Cloudflare `vars` block** (`wrangler.jsonc`) | Public, non-sensitive runtime config (URLs, TTLs, allow-lists, public addresses) | Edit `wrangler.jsonc` and `wrangler deploy` |
| **GitHub Actions Secrets** | CI/CD-only credentials needed by the deploy workflow | Repo → Settings → Secrets and variables → Actions |
| **`.env.example` → local `.env`** | Local-dev script config (no real secrets) | Copy `.env.example` to `.env`, fill placeholders |

## Architecture (why this split)

- **Cloudflare Worker** (`worker/index.js`) is the only runtime. It serves the API *and* the static site built by `scripts/build-site.mjs --target worker` (`assets.directory: ./_site` in `wrangler.jsonc`).
- **Static site** is fully prerendered — it never reads `process.env` / `import.meta.env` at runtime. Public values it needs (e.g. `STRIPE_PUBLISHABLE_KEY`) are fetched from Worker endpoints like `/api/billing/config` so they can rotate without a rebuild.
- **`scripts/refresh-scores.mjs`** is a local-dev helper that hits the deployed Worker. It only needs non-secret config (`WORKER_BASE_URL`, `REQUEST_TIMEOUT`).
- **GitHub Actions** (added in `.github/workflows/deploy.yml`) needs exactly **one** secret to deploy: `CLOUDFLARE_API_TOKEN`.

## Audit status (last reviewed: 2026-05-03)

✅ No `.env` files committed. None ever existed in `git log`.
✅ No `sk_live_*`, `sk_test_*`, `pk_live_*`, `whsec_*`, `ghp_*`, `xoxb-*`, `AIza*`, JWT (`eyJ*`), or PEM private-key literals anywhere in tracked source, configs, frontend, `_site/` build output, or `attached_assets/`.
✅ Every Worker consumer reads `env.X`. No fallback string literals.
✅ `.gitignore` blocks `.env`, `.env.*`, `*.env`, `secrets.*`, `*.pem`, `*.key`.
✅ Frontend never imports secrets. `STRIPE_PUBLISHABLE_KEY` is delivered via `/api/billing/config` server-side at request time.
✅ `dashboard/market-intel.html` with `assets/js/market-intel.js` (usage telemetry, operator-only) accepts `ADMIN_TOKEN` as a user-typed password and keeps it in `sessionStorage` for that tab only. No embedded value.

**No rotation required.** Nothing is exposed.

## 1. Cloudflare Worker Secrets (CF-S)

Set with `wrangler secret put NAME` from the project root. **Every entry below MUST be set before production traffic is served.**

### 1a. Server-only secrets (never reach the browser)

| Name | Used by | Format | Notes |
|---|---|---|---|
| `STRIPE_SECRET_KEY` | `worker/lib/stripe.js`, `/api/billing/*` | `sk_live_…` / `sk_test_…` | |
| `STRIPE_WEBHOOK_SECRET` | `/api/webhooks/stripe` HMAC verify | `whsec_…` | |
| `STRIPE_PRICE_ID_PRO` | `/api/billing/checkout` | `price_…` | $15/mo Pro plan |
| `STRIPE_PRICE_ID_PLUS` | `/api/billing/checkout` | `price_…` | $49/mo Plus plan |
| `SESSION_HMAC_KEY` | `lib/auth.js` cookie signing | 32+ random hex chars | Rotating logs out everyone |
| `IP_HASH_PEPPER` | rate-limit hashing | 32+ random hex chars | |
| `INTEL_SALT` | `/api/intel/event` wallet hashing + DSAR | 32+ random hex chars | |
| `REVIEW_TELEMETRY_KEY` | Review usage figures and account deletion (#802). Used only with `REVIEW_TELEMETRY_ENABLED=true`. Do not replace it while rows exist | 32+ random hex chars | |
| `ADMIN_TOKEN` | `/api/intel/{summary,export}` (the shared-secret retention route is retired; use `POST /api/admin/retention/run`) | 32+ random chars | Bearer auth |
| `GITHUB_TOKEN` | `/api/report-issue` (runtime, not CI) | `ghp_…`, `repo` scope | Distinct from `CLOUDFLARE_API_TOKEN` in GHA |
| `RPC_URL_<chainId>` | `lib/providers.js`: contract reads, native balances and transaction counts from our own node | `https://…` | One per chain. An address can contain a key, so it is a secret. See [below](#what-a-complete-wallet-scan-needs). An endpoint enrolled through the registry stores a reference id only (#210). |
| `ETHERSCAN_API_KEY` | `lib/providers.js` v2 multichain | 34 chars | A free key is not enough for a wallet scan on its own: see [below](#what-a-complete-wallet-scan-needs) |
| `MORALIS_KEY` | Token lists and NFTs: a node has no index of the tokens an address holds | JWT-ish | Needed for a whole score: see [below](#what-a-complete-wallet-scan-needs) |
| `RESERVOIR_KEY` *(optional)* | NFT enrichment | UUID | |
| `COINGECKO_KEY` *(optional)* | Pro pricing tier | `CG-…` | Free tier works without |
| `GOOGLE_SA_EMAIL` | Gmail SA for outbound alerts | `*@*.iam.gserviceaccount.com` | |
| `GOOGLE_SA_PRIVATE_KEY` | Gmail SA PEM PKCS#8 | `-----BEGIN PRIVATE KEY-----…` | |
| `GMAIL_SENDER` | Workspace user the SA impersonates | `alerts@defiscoring.com` | |
| `TELEGRAM_BOT_TOKEN` | `/api/alerts` Telegram delivery | `<botid>:<hash>` | |
| `TURNSTILE_SECRET` | Cloudflare Turnstile server verify | `0x…` | |
| `OFAC_LIST_URL` | Sanctions overlay refresh (`lib/sanctions.js`, daily cron) | `https://…` | Pre-signed URL — treat as secret. Returns `{"addresses":["0x…"],"source":"…"}` or a bare JSON array. Optional: without it, screening enforces the built-in seed list only. `SANCTIONS_FEED_URL` is accepted as an alias. |

#### What a complete wallet scan needs

A wallet score is stored only when no input failed to read, and the history,
the badge and score alerts use stored scores only. One scan asks for balances,
lending positions and the first transaction on five chains, nearly all at once.

A **free Etherscan key** allows 3 calls a second for all chains together and
100,000 a day, and it leaves out Optimism and Base (Etherscan's documentation,
December 2026). So something has to be set beside it. The table was checked
against stand-ins for the providers that keep to these limits, not against the
live services:

| Set beside `ETHERSCAN_API_KEY` | Balances | Lending | Account age | Score stored |
|---|---|---|---|---|
| `MORALIS_KEY` and our four nodes | yes | yes | yes, without Optimism and Base | **yes** |
| `MORALIS_KEY` only | yes | Ethereum only | as above | **no** |
| the four nodes only | no | yes | as above | **no** |

- **The four nodes** are our own: `RPC_URL_10` (Optimism), `RPC_URL_42161` (Arbitrum
  One), `RPC_URL_8453` (Base) and `RPC_URL_137` (Polygon). Each is the address
  of a JSON-RPC endpoint. Set it with `wrangler secret put`, because such an
  address can contain a key. For Ethereum, set
  `RPC_URL_1`. Until then the public address in `ETH_RPC_URL` (`wrangler.jsonc`)
  is asked. Without them the explorer has to answer the lending reads
  of these chains, and it refuses that many at once.
- **`ETHERSCAN_API_KEY` stays necessary:** without it the account age is not read
  and counts as neutral. A node keeps no list of the transactions of an address,
  so on Optimism and Base the age needs a paid Etherscan plan.
- **A scan sends many requests:** about 45 for a usual wallet and up to about 80
  for one with many tokens and loans, in the same check. Cloudflare's free plan
  allows 50 per call of the Worker, so it is not enough. The scheduled rescore
  keeps its own limit (`RESCORE_SUBREQUEST_BUDGET`, 80 unless set).
- **To see which provider keys the live site has**, open
  `/api/portfolio/_diag?address=<any public address>` and look at
  `MORALIS_KEY` and the `RPC_URL_…` names under `keys_present`.
- **To have that checked against the table above**, give the names to a script. It reads and prints names only,
  never a value, and changes nothing:

  ```bash
  npx wrangler secret list --format json | node scripts/provider-config-check.mjs
  ```

### 1c. Chain-source credentials for enrolled endpoints (#210)

The account-wide provider keys above (`ETHERSCAN_API_KEY`, `MORALIS_KEY`, …) are the **legacy path** of `lib/providers.js`. They keep working until that code moves onto the registry adapters (#205/#212). An endpoint enrolled through the registry (#204/#214) never uses them. It uses a **credential reference** instead:

- **One secret per provider-chain endpoint**, wherever the provider allows. Each one has its own Worker secret, named in upper snake case (for example `RPC_ETH_MAINNET_PROVIDERX_V2`). The value is set only with `wrangler secret put` or the dashboard. No API accepts it, and the admin API refuses any body that carries a value.
- **The reference** (`cred:<name>`) and the secret's name are stored in `chain_credentials` (migration `0033`). The control plane sees only a fingerprint, `fp:<8 hex>` (a SHA-256 prefix) recorded at verification. No value and no URL is ever stored, returned or logged.
- **Endpoint URLs** are `bind:<NAME>` locators that resolve to a Worker secret. Treat them as secret too, because a URL can embed a key.
- **To rotate one endpoint's credential**, follow these steps. Both credentials stay valid during the overlap, so no request fails.
  1. Put the new secret under a new name.
  2. Add the reference. It starts in `pending_verification`.
  3. Verify it with a read-only network-identity probe.
  4. Activate it. The old reference becomes `retiring`.
  5. Retire the old reference.
  6. Delete the old secret.
- **Revocation** is immediate and applies to one reference only. The next request fails closed with `unavailable`, and so does any request still in flight. Routing falls back for that chain only.
- **Changes** go through one hook. It needs the `credentials.rotate` permission, writes the durable audit row (#236) in the same batch, and requires step-up when `STEP_UP_ENFORCE` covers `credentials` (#242). Until step-up is enforced, only `fixture` and `simulator` references are accepted, so production references cannot be created.
- **Inventory:** `GET /api/admin/credentials` lists each reference with its state, its fingerprint, and its created, verified, last-used, last-rotated and expiry times. It also flags expiring, expired and unused references.

Contract: `docs/data-contracts/chain-credentials.md`.

### 1b. Public values that still live in CF Secrets (rotatable without rebuild)

These reach the browser via Worker config endpoints. Storing them as secrets (not `vars`) lets you rotate them without redeploying the static site.

| Name | Delivered to frontend via | Format |
|---|---|---|
| `STRIPE_PUBLISHABLE_KEY` | `GET /api/billing/config` | `pk_live_…` / `pk_test_…` |
| `WC_PROJECT_ID` | (TODO) `GET /api/wallet/config` | UUID |
| `TURNSTILE_SITE_KEY` | (TODO) Same | `0x…` |

## 2. Cloudflare `vars` (public, in `wrangler.jsonc`)

Visible in the deployed bundle. Not secret. Edit `wrangler.jsonc` and redeploy.

| Name | Purpose |
|---|---|
| `ADMIN_BOOTSTRAP_ADDRESS` | Public 0x address *nominated* for the owner bootstrap ceremony (#243, `docs/owner-lifecycle.md`). Nomination grants no role: the nominee must complete the step-up-protected ceremony, once per environment. **Retiring:** until cut-over it still sets the legacy admin flag on that wallet's first SIWE login. That path is removed only after a successful ceremony and rehearsal. ⚠️ moved here from secrets — see "Migration steps" below |
| `STEP_UP_ENFORCE`, `STEP_UP_METHODS`, `STEP_UP_FRESHNESS_MS` | Step-up rollout (#242, `docs/step-up.md`). The freshness window is an owner decision with **no default**: unset means step-up is unavailable and enforced actions fail closed. Not set in `wrangler.jsonc` today. |
| `OWNER_RECOVERY_WAIT_MS` | Owner-recovery waiting period (#243). An owner decision with **no default**: unset means every recovery step is refused (cancel still works). Not set today. |
| `IDENTITY_LINK_OPTION`, `IDENTITY_LINK_LIFETIME_MS`, `IDENTITY_LINK_MODE` | Verified identity link (#238). The option and the lifetime are owner decisions with **no default**: unset means no link can be created. Mode defaults to `off`. Not set today. |
| `ALLOWED_ORIGINS` | CORS allow-list (comma-separated) |
| `ETH_RPC_URL` | Public RPC fallback for the compatibility profile (#212). An enrolled endpoint does not put its URL or key in this file. |
| `PROTOCOL_CATALOG_URL`, `SNAPSHOT_API_URL` | Public data sources |
| `DSAR_CONTACT_EMAIL` | Email shown on the privacy page |
| `DATA_RETENTION_DAYS` | Days before the retention prune deletes usage reports (`intel_events`). Scores (`health_scores`) are kept at least as long as the longest score history a plan sells (`SOLD_HISTORY_DAYS`, 365 days), whatever is set here |
| `*_CACHE_TTL_SECONDS` | KV cache TTLs (audit, score, exposure, health, profile, protocol catalog) |
| `AUDIT_MAX_SOURCE_CHARS` | Audit input cap |
| `GITHUB_REPO_OWNER`, `GITHUB_REPO_NAME` | Issue target for `/api/report-issue` |

### Enrolled chain endpoints (#210)

Managed-provider keys in §1 (`ETHERSCAN_API_KEY`, `MORALIS_KEY`)
stay account-wide for the providers already in `worker/lib/providers.js`.
An enrolled owner endpoint does not add another account-wide key. The
registry stores a credential **reference** (`worker/lib/provider-registry.js`,
`credential_refs` on the control-plane manifest). The secret value stays in
the connector's key file on the owner's host (`docs/ops/connector-local.md`)
and is never written to a response, a page, a log line or a D1 column.
Rotation and revocation are per endpoint. Revoking one reference does not
change results for an unrelated chain. Production issuance of those
references is an owner action (#202 `production-credentials`) and is not done
here.

### Customer sign-in rollout

Wallet SIWE uses the existing session configuration. Email codes and Google sign-in are independently opt-in. Apply and verify migration `0015_account_identities.sql` on a populated staging copy first. Its preflight query checks ambiguous wallet ownership. Reserve enough D1 space for the copied account-dependent tables and verify row counts and foreign keys after the migration. A staging backup and restore rehearsal should precede a production rollout.

| Setting | Use |
|---|---|
| `ACCOUNT_APP_ORIGIN`, `ACCOUNT_API_ORIGIN` | Exact HTTPS application and API origins, without paths. Use the same origin for Google sign-in. Configure the app origin in the existing CORS policy for a split-origin email deployment. |
| `AUTH_EMAIL_ENABLED` | Set to `true` after configuring the Gmail sender above. This sender delivers verification codes to supported email addresses. |
| `AUTH_GOOGLE_ENABLED` | Set to `true` after registering the Google web OAuth client. Register the exact API origin followed by `/api/auth/google/callback` as its authorized redirect. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Set the web client ID and store its secret as a Worker secret. Use a separate client for staging. |

Wallet API clients adding another wallet must fetch a nonce while signed in using `GET /api/auth/nonce?intent=link&address=…`. Submit the resulting wallet proof to `POST /api/wallets/link` in the same recent session. Ordinary SIWE sign-in retains its existing nonce URL.

The credential-free Worker tests use locally signed test tokens and a mailbox transport fixture. On a staging binding with synthetic accounts, exercise SIWE, a delivered email code, and a real Google callback. Verify the same account after explicit linking, safe rejection for a method claimed elsewhere, and continued access to signed-out research. Check `/api/auth/methods` and authenticated `/api/auth/me` from a clean browser session. Turning off a provider flag stops further sign-ins through that provider; existing sessions follow their normal expiration or explicit revocation.

## 3. KV / D1 / R2 / AI bindings (`wrangler.jsonc`)

The IDs (`5ff718ea7c8d4df1b23b2924dec9bf91`, etc.) identify Cloudflare resources. Cloudflare's threat model treats these as non-secret — access is gated by your Cloudflare account, not the ID. Leave them in `wrangler.jsonc`.

## 4. GitHub Actions Secrets (CI/CD only)

Set at: *Repo → Settings → Secrets and variables → Actions → New repository secret*.

| Name | Used by | Why |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | `.github/workflows/deploy.yml` | Auth for `cloudflare/wrangler-action@v3`. Create at https://dash.cloudflare.com/profile/api-tokens with the **"Edit Cloudflare Workers"** template scoped to the `defiscoring` account. |

`CLOUDFLARE_ACCOUNT_ID` is **not** a secret — it's already public in `wrangler.jsonc` line 7.

### 4a. Pages (`.github/workflows/pages.yml`) — environment secrets, not repository secrets

| Name | Where | Scope |
|---|---|---|
| `CLOUDFLARE_PAGES_API_TOKEN` | Environment secret in **`pages-preview`** and **`pages-production`** | *Account › Cloudflare Pages › Edit* on the `defiscoring` account only. Separate from the Worker's `CLOUDFLARE_API_TOKEN`; never a repository secret. |

Rotation (#134):

| Secret | Rotation owner | Cadence | Last rotated |
|---|---|---|---|
| `CLOUDFLARE_PAGES_API_TOKEN` | Repository owner (Settings → Environments and the Cloudflare account) | Not decided: the owner records it here. Rotate at once if the token was ever printed or pasted outside the two environments. | Not recorded. The owner writes the date only, never the token or its id. |

To rotate: create the new token with the same scope, replace it in **both** environments, then revoke the old one in Cloudflare. The next Pages run on `main` (or a labelled preview) shows that the new token works.

Owner setup (Settings → Environments), done **after** the workflow's guard has merged:

- `pages-production`: deployment branches **main only**. Used by two jobs on each push to main (#81): `rc` (upload of the release candidate to the preview branch `rc-<sha12>`) and `production` (promotion of the same artifact once it verified). Required reviewers here would gate both uploads, so two approvals per push; see docs/release-promote.md.
- `pages-preview`: **required reviewers**. A preview runs only for a same-repository PR that has the `pages-preview` label while the repository variable `PAGES_PREVIEWS` is `true`. The upload job runs the base branch's lockfile Wrangler with `--ignore-scripts`, so the reviewer only has to read the PR's `pages.yml` diff.
- Preview deployments keep **no service bindings**: `verify-pages.mjs --api unbound` fails a preview whose dynamic routes answer.
- `PAGES_API_BOUND` (repository variable) stays unset until the production API binding exists; until then production verification is a static-only milestone.

A missing token never prints a value and uploads nothing. In `pages-production` it fails the job before upload, naming the environment. In `pages-preview` the preview ends as `not-configured` (neutral, not a code failure; see docs/release-guards.md).

## 5. Local development (`.env.example` → `.env`)

The only env vars local devs need are for `scripts/refresh-scores.mjs`:

| Name | Default | Purpose |
|---|---|---|
| `WORKER_BASE_URL` | `https://defiscoring.com` | Worker to hit from the script |
| `REQUEST_TIMEOUT` | `20` | HTTP timeout in seconds |

Copy `.env.example` to `.env` and edit. `.env` is gitignored.

## Migration steps (one-time)

To execute the destination changes documented above:

1. **Set `CLOUDFLARE_API_TOKEN` in GitHub Actions Secrets** so the new workflow can deploy.
2. **Set the nominee's public address** in `wrangler.jsonc` → `vars.ADMIN_BOOTSTRAP_ADDRESS` (it already holds a value; check that it is the intended one). This is the designated owner's own step. The address is nominated only: the owner role comes from completing the bootstrap ceremony (#243). Never repeat the value in issues, PRs, commit messages or logs (`docs/identity-hygiene.md`).
3. **Deploy once** (manually or via a push) so the new var is live.
4. **Remove the old secret** so it can't drift:
   ```sh
   npx wrangler secret delete ADMIN_BOOTSTRAP_ADDRESS
   ```
5. **For any optional secret you don't use yet** (`MORALIS_KEY`, `RESERVOIR_KEY`, `COINGECKO_KEY`, `WC_PROJECT_ID`, `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET`), the Worker treats them as falsy and falls back gracefully — no need to set placeholders.

## Setting all CF Worker Secrets at once

Run `./scripts/setup-worker-secrets.sh` for the full interactive sequence, or run individual `wrangler secret put NAME` commands.

## Rotation runbook

See `threat_model.md` § "Rotation runbook" — covers `SESSION_HMAC_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `TELEGRAM_BOT_TOKEN`, `GOOGLE_SA_PRIVATE_KEY`, `IP_HASH_PEPPER`, `INTEL_SALT`.

## External attestation heartbeat (#573)

`ATTEST_HEARTBEAT_URL` is an optional repository Actions secret containing the
external monitor's HTTPS completion-ping URL. Only the hourly attestation's
final heartbeat step reads it, after required evidence is uploaded. It grants
no deployment access. Do not log or commit the URL. Service provisioning and
the missed-ping/recovery exercise are pending; see `docs/release-evidence.md`.

The outside scheduler that starts the hourly attestation holds a **fine-grained
GitHub token**: this repository only, permission Actions: read and write, 90
days at most. It is stored at that service and nowhere in GitHub. It can start,
cancel and re-run this repository's workflows, and it cannot read or change code
or secrets. A "Deploy to Cloudflare" run it starts would publish `main`'s head.
Steps, rotation and revocation: `docs/ops/runbook-hourly-attestation.md`.
