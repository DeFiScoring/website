# Changelog

## Unreleased — Cohorts and as-of cache envelope (#198)

- New `worker/lib/cohorts.js` (pure). A crawl writes a staging cohort, and
  only a complete cohort (every expected subject observed or carrying an
  explicit #119 exception) is promoted, by compare-and-swap on the dataset's
  pointer. `selectServed()` keeps serving the last complete cohort, byte for
  byte and with its original `as_of`, after a failed crawl. Past the
  freshness budget (#146, injected) it is labelled stale; past the withhold
  budget it is shown but not usable. Every answer carries a reason code.
- New `worker/lib/asof-cache.js`, an envelope variant of the cache. Reads
  return hit, soft_expired, miss or error. It refuses to store `[]`, `{}` or
  `0` unless the source affirmatively answered `observed_zero`, and caps
  explicit failure markers at 300 s. `worker/lib/cache.js` is unchanged.
- Contract in `docs/data-contracts/cohorts.md`. No migration and no endpoint
  change yet.
- A crawl in which nothing was observed (for example, every read timed out)
  is abandoned as `no_observations` whatever the policy, so a total outage
  can never replace the last complete cohort. `observed_zero` still counts.
- `test/cohorts.mjs` also runs the selector over #332 replay datasets
  (clean-cohort-25, provider-timeout, partial, verified-empty, stale, and an
  interrupted crawl). This is fixture-only: no network and no worker boot.
## Unreleased — API: legacy score endpoints are frozen (#180)

- The legacy score endpoints are frozen: the wallet credit score (300–850), the Protocol Safety Score (0–100), the badge, the share card, the health-score history and the `alert.fired` webhook body keep their paths, field names, types, scales, band keys and status codes. Only additive fields may appear. A golden-shape test (`test/api-legacy-shapes.mjs`) fails on any removal, rename or retype.
- Asset risk ratings will be served only under `/api/v1`, never on an unversioned path, and with no conversion to or from either legacy score. Per-field notes and the versioning rules are in `docs/api-migration.md`, linked from the API page.

## Unreleased — Evidence store interface (#196)

- New `worker/lib/evidence-store.js`: a content-addressed, create-only object store behind injected `bucket` and `manifest` interfaces.
  - It redacts before writing. The request is stored as #305's `safeLocator`; a body or envelope that `containsCredential` matches is refused; wallet-scoped responses are refused in M1.
  - Reads are verified, and a mismatch is reported as `tampered`.
  - Expiry leaves a tombstone, and `publishWithEvidence` publishes nothing without its evidence.
- New `worker/lib/licence-class.js`: the five provisional licence classes (pending #195) that the #245 archive maps to `storage_class`.
- Fakes in `test/lib/fake-r2.mjs` and `test/lib/fake-evidence-manifest.mjs`. Contract in `docs/data-contracts/evidence-store.md` and `docs/data-contracts/licence-classes.md`. No binding or migration; the runtime is #377.
- `putObject` verifies bytes already present at a content key. Mismatched
  bytes fail as `object_mismatch` with no row (session 07, #490).

## Unreleased — Read-only feed monitor logic (#201)

- New `worker/lib/source-monitor.js` (pure, injected fetch). Probes record
  reachability, latency, attempts, schema conformance, value and the data's
  own timestamp, and store the #194 `safeLocator` identity, never a URL.
  Data staleness is judged only by the injected #146 `freshness()`.
- `aggregate()` keeps four questions apart. Source state is ok, degraded,
  rate-limited, failing, misconfigured, schema-drift, diverging,
  not-configured or unknown. `data_status` is observed, observed_zero, stale
  or none. `licence` is reported, and an unknown licence is never an outage.
  A retry that recovers is not a failure.
- An upstream error envelope (HTTP 200 with `status: "0"`) is classified as
  `rate_limited` or `upstream_error`, never as schema drift. A verified
  empty answer and stale data from a healthy source open no incident.
- `incidentUpdates()` notifies once per incident, and
  `probeRequestsPerDay()` checks worst-case probe volume (counting retries)
  against each budget. The suite runs on #332 replay datasets only.
- Persistence, admin health, cron and notification wiring are separate.
  Contract in `docs/data-contracts/source-monitor.md`.

## Unreleased — Release ledger and evidence verdict (CI audit)

- **Rollback targets follow publication, not record regeneration (#553).**
  `scripts/release-ledger.mjs` ordered releases by each record's
  `generated_at`, so re-running an older run's `release-record` job made that
  run the current release and the rollback target. Entries are now ordered by
  when the upload finished (the upload receipt's `finished_at`); an entry with
  no receipt is placed by run id and is never a rollback target.
- A published state needs an upload receipt and a verified state needs a smoke
  record about that upload: the same commit, checked no earlier than the
  upload finished, from an attempt no older than the upload's. An upload job
  that ran and left no receipt is `outcome-uncertain`, including one that
  failed (it was `not-published`). The record says why a green verify job
  does not count (`verify.not_counted`).
- A later attempt that uploads nothing (a full re-run of a superseded run)
  keeps the run's earlier upload, end state and ledger position.
- Ledger entries carry run id, attempt, artifact id and digest, commit and
  Worker version id, and state whether they can be a rollback target and why
  not. A target needs a version id and an artifact digest. The upload receipt
  now names its run and the artifact it uploaded (`deploy.yml`, step "Record
  upload result").
- A `verify_only` record marks the upload that had finished when it checked
  and never reorders entries; one dated before the upload changes nothing.
  An entry with no receipt is settled by a passing check made after its
  record was written; it stops reading as uncertain and is still not a
  rollback target (no version id).
- The missing-receipt rule also holds from the second attempt on: an upload
  job that ran again after a verified attempt, ended failed or cancelled and
  left no receipt is `outcome-uncertain`, not the earlier attempt's
  `published-verified`. The summary heading for a missing receipt no longer
  says the upload failed, and "uploaded nothing" is only said when the record
  supports it.
- The same order is used by `consecutiveUnverified`, the uncertain-upload
  finding in `scripts/release-evidence.mjs` and `last_verified` in
  `scripts/ci-baseline.mjs`.
- **The evidence verdict needs the serving release itself verified (#584).**
  `scripts/release-evidence.mjs` reported `verified` for a release that failed
  verification whenever an earlier release, or an earlier version of the same
  commit, had passed: the earlier release supplied a confirmed rollback
  target, and nothing read the serving run's end state. `verified` now
  requires that the run that published what production serves ended
  `published-verified` or `verify-rerun-passed`; otherwise the report adds
  `served-run-unverified` (`attention`, or `unknown` with no end state on
  record). The rollback target is unchanged. Reports that were `verified` in
  these cases become `attention`; the report stays advisory.
- Ledger entries carry the latest check of their upload (`last_verify`), so a
  `verify_only` run that fails after a release was verified is visible:
  `served-run-reverify-failed`, `attention` for a failed assertion and
  `unknown` when the host gave no answer. The entry's end state and rollback
  eligibility do not change. `attest.yml`'s fixtures job also runs when
  `scripts/smoke.mjs` changes, because the evidence fixtures build their smoke
  records with it.
- **The evidence verdict no longer survives a lost second read or an
  attestation without a usable time (#586).** The report reads `/health` and
  `/release.json` again after the attestation. A stamp that is missing on that
  read (`worker-stamp-missing`, `static-stamp-missing`: `attention`) or gets
  no answer (`worker-stamp-unreachable`, `static-stamp-unreachable`:
  `unknown`) blocks `verified`, and so does a Worker commit that changed
  (`worker-identity-changed`). `/health` was read once only before.
- An attestation whose `checked_at` is absent or not a time is
  `attestation-time-invalid`, and one more than 5 minutes ahead of the
  report's clock is `attestation-time-future`; both are `unknown`. They were
  `fresh`. `--max-age-hours` and the new `--max-skew-minutes` must be numbers
  (more than 0, and 0 or more), otherwise the CLI prints usage and exits 2:
  `--max-age-hours abc` used to make any attestation fresh. The severity of a
  lost stamp and the two limits are listed for review in
  `docs/release-evidence.md`.
- **A release record must be its run's own, and the report says when it
  cannot tell which version serves (#585).** The collector accepted any
  schema-1 record a run handed back. A record that names another run id,
  attempt or commit than the run it was listed under is now `mismatched`: a
  read failure, left out of the ledger, with the field named
  (`records-mismatched`). The reachable case is a later attempt that never
  wrote a record.
- `verified` also requires that the serving run was verified against the
  attested host (`served-run-other-host`), that every run for the served
  commit still active after the serving upload left a record
  (`served-commit-run-unrecorded`), and that no unverified version of the
  served commit is on record beside the serving one
  (`served-version-unverified`). Reports that were `verified` in
  these cases become `unknown` or `attention`; the report stays advisory.
- The report has a "Serving version" row (`serving_version` in
  `evidence.json`): the version the ledger has for the served commit, stated
  as known by commit, or "identity unverified" with every candidate when the
  commit has more than one published version. No version id is read from
  production. How the report should learn one is an open owner decision, in
  `docs/release-evidence.md`; no Worker response and no credential changed.
- A served commit whose run is listed but whose record could not be read
  (mismatched, rate-limited, not fetched) is no longer called "never
  published by the deploy workflow". The ledger step is given the fetch
  report (`release-ledger.mjs --fetch-report`), reports the publisher as
  `unknown` with the unread runs and prints no error line for it; the
  evidence report adds `publisher-unknown` (`unknown`) in place of
  `publisher-unidentified`. This is what a re-run of the serving run looks
  like while it is in progress.
- **Gaps in the scheduled attestation are findings (#573).** The evidence
  report printed "2/24 in 24 h" and raised nothing. It now reports
  `schedule-gap` (runs missing from the last 24 h, with the longest gap;
  slots are expected only since the first scheduled run), `schedule-overdue`
  (the last completed run before this one is more than three intervals old)
  and `schedule-unknown` (the run list could not be read).
- The report reads what earlier scheduled runs left in their `attestation`
  artifact. `evidence.json` has `observations`: the last attempt and,
  apart from it, the last observation that got an answer. Three unreachable
  attestations in a row are `attestation-unreachable-repeated`; a previous
  run that left no `attestation.json` or `evidence.json` is
  `evidence-missing`.
- `scripts/attest.mjs` no longer answers `unreachable` (exit 0) when one
  endpoint already stated a mismatch and the other check got no answer.
  `release: null` with a timed-out `/release.json` is `unknown-release`, and
  two different commits with a failed compare request are `mixed`; both exit
  1 and record what gave no answer (`partial`, `unanswered`).
- The report can fail its step on the schedule findings (`--fail-on`);
  `--fail-on` with no code (no value, or an empty one) is a usage error
  (exit 2), like a code it does not know. `attest.yml` does not pass it. An
  alert that does not depend on this workflow's own schedule is an open
  owner decision, in `docs/release-evidence.md`; no schedule, alert channel
  or secret was added.

## Unreleased — Reproducible integration evidence (#200)

- New `scripts/integration-evidence.mjs`. It merges given local refs onto a
  base in a throwaway worktree, runs named suites under the network guard,
  and prints a JSON report with SHAs. `--union <file>` keeps both sides of
  listed files only, such as stacked CHANGELOG sections. Recorded runs and
  commands are in `docs/architecture/integration-evidence.md`. The new
  `test/integration-evidence.mjs` is standalone, with no `test/run.mjs` edit.

## Unreleased — Ingestion idempotency contract (#197)

- New `worker/lib/ingest-contract.js` (pure): an observation key and a content hash that leaves out provenance; an atomic `applyBatch` with an attempt ledger, revisions with `supersedes`, late data, ambiguity refusal and dead letters; `reconcileReorg`, which orphans and never deletes; and `latestOf`.
- `test/ingest-contract.mjs` runs the contract on the canonical #332 datasets (`clean-cohort-25`, `out-of-order-pages`, `reorganization`, `restatement`, `malformed-body`) through `createReplay`, with `test/lib/fake-observation-store.mjs` modelling one D1 batch.
- Contract in `docs/data-contracts/ingestion-idempotency.md`. No migration and no job wiring.
- Re-lands #368, which merged into a branch base and never reached `main`.
- A reused `attempt_id` whose facts differ (`batchDigest`) is refused as
  `attempt_id_reused` instead of being replayed; `attemptIdFor()` builds
  page identity plus digest. Found by session 07 with #351's scheduler.

## Unreleased — Token prices come from the token's own contract (#155)

- Some long-tail tokens now show as **unpriced** instead of an approximate
  price. When a token's contract was missing from the price providers'
  per-chain indexes, the portfolio used to look the token up by its ticker and
  take the first match, so an unrelated or worthless token calling itself, say,
  `ABC` (or one whose symbol was unknown) was valued at another asset's price
  and inflated the portfolio total. That ticker lookup is removed. Every price
  now comes from a source keyed by the token's contract (CoinGecko by contract,
  then DefiLlama by chain and contract).
- `GET /api/portfolio` marks each holding `priceStatus: "priced" | "unpriced"`
  with an `unpricedReason`, adds `unpricedCount` per chain and for the whole
  response, and a `pricingStatus` of `complete` or `partial`. Unpriced holdings
  add nothing to `portfolioFiat`. Legacy `positions[]` rows gain `price_status`.

## Unreleased — Wallet backend fixes

Bug-fix pass over the wallet path: SIWE sign-in, sessions, multi-wallet
linking, and the wallet-scoped scoring endpoints.

**Sign-in was broken end to end in the deployed topology**

- `ds_session` was always issued `SameSite=Lax`. The dashboard is served from
  `defiscoring.com` and calls the worker on its own hostname, so every API
  call is cross-site — and a Lax cookie is never sent on one. `/api/auth/verify`
  set a cookie the browser then refused to return, so `/api/auth/me` 401'd
  immediately after a valid signature and no wallet could stay signed in. The
  cookie now follows the request: `SameSite=None; Partitioned` when the caller
  is cross-site, `Lax` when the worker also serves the site. The logout cookie
  carries matching attributes so it actually clears the session.
- New: Origin allowlist check on every mutating `/api/` request. `SameSite=None`
  gives up SameSite's incidental CSRF protection; this replaces it. Requests
  with no Origin (curl, the Stripe webhook) are unaffected.

**Wallets that could never sign in**

- Smart-contract wallets — Safe, Argent, Coinbase Smart Wallet, every ERC-4337
  account — are contracts with no recoverable key, so ECDSA recovery could
  never validate them. Added EIP-1271 verification (`isValidSignature`, both
  the final `bytes32` ABI and the pre-final `bytes` ABI used by older Safe and
  Argent deploys) as a fallback when recovery doesn't match.
- 64-byte EIP-2098 compact signatures were rejected outright; now accepted.
- `ethCall` gained a public-RPC tier (`ETH_RPC_URL` / `RPC_URL_<chainId>`) so
  contract-wallet sign-in still works without an Alchemy key.

**SIWE message parsing**

- Key/value pairs were scanned across the whole message, including the
  statement — the one field a calling dapp fully controls — so a
  `Nonce: …`-shaped statement could shadow real fields. Parsing is now scoped
  to the field block proper, located by the mandatory `URI:` line.
- Fixes along the way: multi-line statements, messages with no statement at
  all (the wagmi/rainbowkit default), a `Resources:` block, scheme-prefixed
  domains (`https://defiscoring.com wants you to…`), and CRLF line endings.
- Nonce consumption is now a single guarded `DELETE`, so two concurrent
  `/api/auth/verify` calls carrying the same nonce can no longer both mint a
  session.

**Wallet data + linking**

- Native-coin prices had no fallback: one CoinGecko 429 (routine on the
  keyless free tier) priced ETH at 0, reported the wallet as $0, and silently
  dropped the portfolio pillar — 25% of the score — to a neutral 50. Added the
  DefiLlama tier that ERC-20s already had.
- `/api/wallet-score` read `?tier=1` while `/api/portfolio` reads `?tier=all`,
  so a default call scored DeFi positions over 11 chains and the portfolio over
  5 — two pillars computed on different chain sets, at ~2× the intended
  subrequest budget. Both now share one contract.
- Alchemy token metadata was fetched one subrequest per token (up to 100 per
  chain), blowing the 50-subrequest Worker limit on the first chain and leaving
  the rest of a wallet's chains unscanned. Batched 25 per request.
- Etherscan's `proxy` module speaks raw JSON-RPC and never sets `status`, so a
  reverted or rate-limited `eth_call` returned `undefined` as though it were a
  successful empty result — a failed `balanceOf` became "holds 0 of that token".
- `/api/wallet-score` now persists to `health_scores`, so `/badge/{addr}.svg`
  and the score history are populated by the endpoint the dashboard actually
  calls (previously only the legacy Ethereum-only `POST /api/health-score` wrote).
- Re-linking an already-linked wallet returns success instead of an error — it
  is the desired end state, and a double-click surfaced as "link_failed".
- Unlinking a wallet now deactivates its alert rules. `alert_rules.wallet_address`
  is not a foreign key, so the 5-minute cron kept scanning and emailing about
  wallets the user had explicitly disconnected.
- `POST /api/account/delete` (DSAR erasure) was hard-wired to a 503 saying it
  needed SIWE proof of ownership. SIWE has shipped, so it is implemented:
  session-gated, erases the user and every wallet they have proved ownership of.
- The daily retention cron never pruned `siwe_nonces` or expired `sessions`;
  both grew unbounded on the hot path of every signed-in request.

**Tests**

- `npm test` — four suites booting the real worker against a `node:sqlite`-backed
  D1 shim running the real `migrations/`. Requires Node >= 22.5.

## Unreleased — DeFiScoring Overhaul

The overhaul is being shipped in numbered phases. Each phase lands as one or
more focused commits on `main`. Phase 0 is read-only.

### Phase 0 — Audit (no code changes)

- `AUDIT.md` written. Covers Jekyll config + Ruby drift, the 1.9 kLOC
  Cloudflare Worker (routes, bindings, CORS, secrets, write endpoints), the
  vanilla-JS dashboard surface, the five existing D1 migrations, third-party
  scripts and SRI gaps, link health, and security headers.
- Top finding: the headers declared in `cloudflare.toml` are almost certainly
  not being shipped in production because the live deploy uses
  Cloudflare Workers (`wrangler.jsonc`), which does not read `cloudflare.toml`,
  `_headers`, or `_redirects` (both empty in the repo). Phase 1 fixes this by
  injecting headers from inside the Worker.

### Phase 1 — Hygiene & hardening

**Worker / API**

- New: security-header middleware applied to every static + API response —
  `Strict-Transport-Security: max-age=63072000; includeSubDomains; preload`,
  `Content-Security-Policy` (per-origin allowlist; jsdelivr + unpkg for the
  dashboard libs, Google Fonts, the Worker subdomain + chain RPCs in
  `connect-src`, `frame-ancestors 'none'`, `object-src 'none'`,
  `upgrade-insecure-requests`), `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY`, `Referrer-Policy: strict-origin-when-cross-origin`,
  `Permissions-Policy: geolocation=(), microphone=(), camera=(), payment=(),
  usb=(), interest-cohort=()`, `Cross-Origin-Opener-Policy: same-origin`,
  `Cross-Origin-Resource-Policy: same-site`. (`worker/index.js`,
  `applySecurityHeaders`.)
- New: real CORS allowlist driven by `env.ALLOWED_ORIGINS` (comma- or
  whitespace-separated). The previous `Access-Control-Allow-Origin: *` was
  hardcoded and the env var was dead config; now the var is the source of
  truth, the matched origin is echoed back, and `Vary: Origin` is set so
  caches key correctly. Wildcard is still accepted for transitional/dev use
  and will be removed when Phase 2 introduces session cookies (which are
  incompatible with `*`). (`worker/index.js`, `corsHeadersFor`,
  `wrangler.jsonc`.)
- New: `finalizeResponse` middleware in the `fetch()` entrypoint —
  every outgoing response (including those built by the legacy `json()`
  helper) is re-stamped with the request-aware CORS headers and the
  security-headers bundle. This was the fix for an issue caught in code
  review: the original allowlist only ran on `OPTIONS` / 429 / 404, while
  the bulk of API responses still went out with the legacy wildcard.
- New: KV-backed sliding-window rate limiter (`rateLimit`) wired into the
  expensive endpoints — `POST /`, `/profile`, `/api/profile`, `/api/exposure`,
  `/api/audit`, `/api/health-score`, `/api/chatbot/message`,
  `/api/report-issue`. 20 req/IP/min for AI endpoints, 5 req/IP/min for
  GitHub-issue creation. Returns 429 + `Retry-After` when exceeded.
  (`worker/index.js`.)

**Frontend / supply chain**

- Pinned `lucide` from `@latest` to `0.474.0` and added Subresource Integrity
  (`integrity="sha384-…"` + `crossorigin="anonymous"`
  + `referrerpolicy="no-referrer"`) to all four CDN scripts loaded by
  `_layouts/dashboard.html` (chart.js, jspdf, jspdf-autotable, lucide). A
  compromised CDN can no longer inject arbitrary JS into the dashboard.

**Accessibility**

- Skip-to-content link added to `_layouts/default.html` (target `#main`) and
  `_layouts/dashboard.html` (target `#defi-main`). Hidden until keyboard
  focus, then visible at top-left with brand cyan + gold focus ring.
- `:focus-visible` baseline added to `assets/css/footer.css` so every
  button / link / input shows a clear 2px cyan ring under keyboard
  navigation, even where component CSS reset `outline: none`.

**Privacy / consent**

- The opt-in telemetry banner (previously dashboard-only) is now also
  included from `_layouts/default.html`, so the consent prompt is shown
  consistently across the public landing area as well — the banner stays
  hidden until a wallet is connected, no analytics fire without explicit
  opt-in, and the choice is persisted under `defi:intel:consent` in
  `localStorage`.

**Deferred to a Phase 1 follow-up (called out so they aren't forgotten)**

- _Nonce-based CSP._ Current CSP still allows `'unsafe-inline'` for inline
  JSON-LD blocks and the small bootstrap scripts in the layouts. Migrating
  to `'strict-dynamic'` + per-request nonce via `HTMLRewriter` is queued.
- _Image transcoding to WebP/AVIF + responsive `srcset`._ The largest assets
  in `attached_assets/` are excluded from the build by `_config.yml`; the
  in-build candidate (`assets/media/movie.jpg`) is the only material win.
  Needs `sharp` / `imagemagick` in the toolchain — separate PR.
- _`bundle update` + `bundle audit`._ Risky alongside the other Phase 1
  changes; will land as its own commit after smoke-testing the build with
  Ruby 3.3.5 (current Replit workspace runs 3.2.2 vs CI's 3.3.5 — also
  flagged).
- _Live `axe-core` sweep._ Needs a headless browser; recommended to wire
  `@axe-core/cli` into CI alongside `lighthouse-ci`.
- _`privacy.md` + `terms.md` rewrite._ The Phase 1 spec itself notes these
  should be updated to "match what the site actually does once wallet
  connect + dashboard ship" — i.e. after Phases 2 and 3 land.

### Phase 2 — Read-only SIWE wallet auth (planned, not yet implemented)
### Phase 3 — Admin SPA at `/admin` with R&D data capture (planned)

### Phase 4 — Compliance &amp; safety rails

Phase 4 was scoped against the assumption that Phases 2 (SIWE auth) and 3
(admin SPA + `wallet_snapshots` table) had already shipped. They have not, so
this phase ships every safety rail that stands on its own and registers
fail-closed routes for the items that genuinely need wallet-ownership proof.

**Sanctions screening (OFAC SDN, fail-closed)**

- `worker/index.js` ships an inline `SANCTIONED_ADDRESSES` set seeded with the
  Aug 2022 OFAC Tornado Cash designation and runs `extractAddressFromRequest()`
  on every incoming request before any handler. URLs and JSON bodies are both
  checked; matches return a generic `403 { success:false, error:"Request
  blocked." }` with no detail about why. The list is intentionally swappable
  for a KV-backed live feed (Chainalysis / TRM / OFAC SDN XML) without
  changing the `isSanctioned()` interface.

**Per-address + per-IP rate limits**

- New `rateLimitByAddress()` runs alongside the existing per-IP `rateLimit()`
  so a botnet rotating IPs but reusing a wallet still hits the cap, and a
  single host hammering many wallets still hits the per-IP cap.
- Wired into the address-aware endpoints: `/api/intel/event` (≈ /api/track,
  30/min/IP + 60/min/address), `/api/report-issue` (≈ /api/feedback,
  5/min/IP + 10/hour/address), and the existing AI / score / profile /
  audit / chatbot endpoints (20/min/IP + 30/min/address default).

**Data retention &amp; nightly Cron Trigger**

- `wrangler.jsonc` now declares `triggers.crons: ["17 3 * * *"]` and a
  `DATA_RETENTION_DAYS=180` var. The new `scheduled()` handler in
  `worker/index.js` calls `runRetentionPrune(env)` which deletes
  `intel_events` and `health_scores` rows older than the cutoff. The
  `intel_daily_aggregates` rollup table is intentionally untouched — those
  aggregates are kept indefinitely per the data retention policy.
- Operations can run the prune on demand via
  `POST /api/account/retention/run` (gated by the existing `ADMIN_TOKEN`
  secret).

**DSAR endpoints**

- `GET /api/account/export?address=0x…` returns a JSON dump of every row in
  D1 that references the address (`health_scores`, `watchlists`,
  `community_votes`, plus `intel_events` resolved by recomputing the
  `HMAC-SHA256(sha256(addr), INTEL_SALT)` double-hash). Read-only; no auth.
  Anyone can call this for any address — but the response reveals nothing
  not already on the public chain. The signed-link-via-email variant from
  the spec is queued behind Phase 2 (SIWE) + a mail integration.
- `POST /api/account/delete` returns a fail-closed `503` with a message
  pointing the user at `privacy@defiscoring.com` for manual deletion. Soft-
  delete with a 30-day purge cannot ship safely without SIWE proof of
  wallet ownership — otherwise anyone could delete anyone's data.

**Disclaimer surfacing on every scoring output**

- The `json()` helper now stamps `disclaimer: "Not financial advice. …"`
  onto every successful response that contains a scoring-shaped field
  (`score`, `scores`, `profile`, `audit`, `breakdown`, `riskProfile`,
  `history`). The full text continues to live at `/disclaimer/`. The
  footer disclaimer remains on every public page, and the dashboard's
  "Not Financial Advice" callout is unchanged.

**Account &amp; Privacy pages (`/account/`, `/account/privacy/`)**

- New `account/index.html` — landing page that links to the privacy
  preferences, the DSAR export endpoint, and the email-based deletion
  flow, plus a plain-language data retention summary.
- New `account/privacy.html` — granular consent UI with two toggles:
  - Anonymized usage telemetry (`defi:intel:consent`, the existing
    dashboard banner key).
  - "Share anonymized wallet snapshots with DeFiScoring research"
    (`defi:research:consent`, default off, revocable). The snapshot
    table itself lands with the admin SPA in Phase 3; consent is captured
    now so we have it on file from day one.

**Deferred to a follow-up (called out so they aren't forgotten)**

- _Account-bound DSAR delete with 30-day purge._ Needs SIWE.
- _Email-delivered signed download link for DSAR export._ Needs a mail
  integration (Resend / SES / Mailgun) and an account model.
- _`wallet_snapshots` table + the 24-hour delete job triggered by revoking
  the research consent._ Needs the table, which is a Phase 3 deliverable.
- _Login-time SDN check that fails closed with a generic error._ Login
  itself doesn't exist yet (Phase 2). The same `isSanctioned()` helper
  will be reused at the SIWE handler when it ships.

### Phase 5-6 — TBD per spec
