# Changelog

## Unreleased — Load-test base fee and approved ceiling (#203, #193)

- `load-prices.json`: the Workers Paid base fee ($5/month) and the approved
  monthly ceiling ($50), both set by the project owner on 2026-12-13.
  `scripts/loadtest/run.mjs` passes the ceiling to the driver, so reports
  carry it. The comparison is computed once usage is measured and a monthly
  volume is given.

## Unreleased — Replay datasets (#199)

- The replay harness on main is the one this branch keeps: `test/lib/replay.mjs`
  (`createReplay`, `loadDataset`), datasets under `test/datasets/<id>/`,
  generator `scripts/gen-dataset.mjs` and recorder `scripts/record-dataset.mjs`.
  Layout notes are in `test/datasets/README.md`.
- Requests are matched by the credential-free identity from #194
  (`safeLocator` plus a body digest). An unmatched request throws
  `ReplayUnmatchedError` and still fails the suite if the caller catches it.

## Unreleased — Load-test guard refuses trailing-dot production hosts (#203)

- `scripts/loadtest/guard.mjs` strips a trailing dot before comparing hosts,
  so `https://defiscoring.com./`, which resolves to production, is refused.

## Unreleased — Load-test cost on Workers Paid prices (#203, #193)

- `docs/architecture/load-prices.json` names the plan (Workers Paid, owner's
  decision) and fills each unit's overage price, included allowance and read
  date (2026-12-11, official Cloudflare pages). Adds `kv_writes`, which the
  driver now passes to the cost model.
- With a plan named, `computeCost` keeps per-run figures at the overage rate
  and projects the month as usage above each allowance plus the base fee.
  The base fee was not read, so the projection and the ceiling comparison
  stay uncomputed (`plan_base_fee_unread`). The dry run stays `unpriced`,
  because D1 rows are not measurable offline.

## Unreleased — Integration evidence: packages resolve, crashes named (#436 follow-up)

- `scripts/integration-evidence.mjs` links the checkout's `node_modules`
  into its temporary worktree, so suites that import `@noble/*` run. A suite
  that dies before printing a count is reported as `crashed`, with its first
  error line. Session 08's portability note on #436.

## Unreleased — Data-status vocabulary counts as enabled release evidence

- `worker/lib/data-status.js` is on main, and the release-candidate harness
  runs its producer. `data-status-vocabulary` in
  `test/fixtures/release-candidates/required.json` is enabled so that run
  is required evidence instead of a failure for a module the tree already has.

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

## Unreleased — Release evidence is enforced (CI audit)

- The release-candidate harness (`test/release-candidates.mjs`, part of `npm test`) now fails instead of reporting (#554). Until now it printed seven findings and exited 0. `test/fixtures/release-candidates/required.json` lists each feature, whether it is enabled on main and the producers it requires; the run fails when a required producer is absent, not tested, errored or ran zero cases, when a feature marked not enabled is present after all, and when a contract or gate section is neither evaluated nor listed as waiting for a named pull request.
- A finding fails the run unless `test/fixtures/release-candidates/exceptions.json` holds an entry for exactly that finding with a role, an owning issue, a reason, an audit reference and an expiry of at most 90 days. The seven research-export findings on main (two headline values under `conflicting`, five rating statuses outside the v1 vocabulary; owner #222) are recorded there and expire on 12 January 2027: from that date `npm test` fails until the export is fixed or the entries are renewed by a reviewed change. A new or changed finding, an expired entry and an entry whose finding is gone all fail. The export itself is unchanged.
- For 14 days before an entry expires every run prints a warning, as an annotation on the run under GitHub Actions. `npm test` is also the test job the deploy workflow builds after, so a lapsed entry stops deploys as well as pull requests; whether deploys should depend on that date is for the owner to confirm and is not changed here.
- A feature marked not enabled must be set to enabled in the pull request that lands its module, or `npm test` fails on main afterwards. This applies to the data-status vocabulary as soon as `worker/lib/data-status.js` lands (PR #265, or the change for #551 if it is first).
- The browser acceptance matrix (`test/acceptance/browser-matrix.cjs`, run by hand, not part of `npm test`) no longer passes a run that tested nothing (#564). With neither requested engine installed it used to exit 0 and write eight workflow steps as reached with engine `none`. It now exits 1 when no engine was tested, when an engine named by the new `--require-engines` was not tested, and when a tested engine opened no view; an unknown engine name is a usage error (exit 2).
- Workflow evidence for the #246 `workflows` gate is built from recorded actions. Each step (discover, inspect, compare, export) is bound to its view by `workflow_steps` in the view table instead of by position, and a table that leaves a step unnamed is refused. At 1280×800 and 390×844 the runner now reaches the asset by Tab and Enter, picks the assets and opens the compare route by keyboard, downloads both export formats, and loads the index's no-match answer; a step is reached, and a state listed, only at the size where that happened. A state is listed only when every workflow view asked for it showed it, and a workflow view whose loading or failed state is in the page but not visible fails the run. `test/matrix-evidence.mjs` (part of `npm test`) checks these rules offline.
- `scripts/release-gates.mjs` fails the `workflows` gate when a run's engine is `none` or any name other than chromium, firefox or webkit.

## Unreleased — API: legacy score endpoints are frozen (#180)

- The legacy score endpoints are frozen: the wallet credit score (300–850), the Protocol Safety Score (0–100), the badge, the share card, the health-score history and the `alert.fired` webhook body keep their paths, field names, types, scales, band keys and status codes. Only additive fields may appear. A golden-shape test (`test/api-legacy-shapes.mjs`) fails on any removal, rename or retype.
- Asset risk ratings will be served only under `/api/v1`, never on an unversioned path, and with no conversion to or from either legacy score. Per-field notes and the versioning rules are in `docs/api-migration.md`, linked from the API page.

## Unreleased — Dated valuations stay reproducible (CI audit)

- `computeCap` and `computeFdv` refuse a price or supply observation that
  belongs to another subject (another `subject_id`, or the same id string
  under another `subject_type`), and any price, supply or FX input ingested
  after the derived row's `recorded_at`. Both are a `TypeError` with nothing
  stored. The same inputs recorded at or after their ingestion still compute.
  No caller in the Worker derives rows yet, so no stored data changes. Rules
  and the refusal form are in `docs/data-contracts/capitalization.md`;
  whether an already superseded input is accepted stays an open decision,
  pinned by a test (#588).
- The rank snapshot builder withholds a member as `stale-input` when its
  price, its supply or a given FX input has no observation time (missing or
  `null`), instead of ranking it on the strength of the inputs that are
  dated. `persistSnapshot` and `restateSnapshot` re-check the invariants and
  re-hash the header and rows first, and refuse a build that no longer
  matches its `content_hash` as `rejected-integrity`, writing nothing.
  `replaySnapshot` and `scripts/replay-rank-snapshot.mjs` no longer report a
  match for an archive whose stored row was changed while its inputs were
  not; the row is named and the script exits 1. Archived rows may be in
  builder shape or as stored (`inputs` as JSON text). When the rebuild fails
  and the archived header is partial, the stored rows are not judged
  (`rows_consistent` is `null`) instead of being blamed. New `reconcileSnapshot`
  helper reports ranked rows that do not reconcile with the observations
  they cite (not found, another subject's, or a different value); it is not
  yet a publication gate, and a netting list does not excuse a difference
  until #164 defines its amounts. No job builds or publishes snapshots yet,
  so no stored data changes; `builder_version` stays `1.0.0` (#589).
- `GET /api/v1/assets/{id}/capitalization` addressed to a snapshot id, or to
  an explicit `as_of` and `known_at`, returns the fully diluted valuation
  recorded by that snapshot's `published_at`: the FDV row and any row
  superseding it must both have been recorded by then. A correction recorded
  later no longer changes or hides the value, and a first FDV recorded later
  stays `null` there; the later value is read from the next publication on.
  These reads are now stamped with the publication time and cached for a day
  like the rankings read, for a subject in the snapshot and for one that is
  not, so the same request returns the same bytes and ETag. An `as_of` or
  `known_at` after the request clock is read as now and no longer counts as
  an address, on the rankings route as well: what it selects moves with the
  next publication, so it is a current read with the 60 s cache (the rankings
  route cached it for a day before). Reads that name
  no snapshot and no (`as_of`, `known_at`) pair are unchanged and still show
  the latest recorded FDV; whether they should, and whether the requested
  `known_at` rather than the revision's publication time should be the
  cutoff, are open decisions written in
  `docs/data-contracts/read-api-v1.md` and pinned by tests. Also open and
  written there: the cutoff trusts `recorded_at`, which the writer supplies,
  so an FDV row back-dated to before a publication still changes that
  snapshot's pinned read. A licence restriction (`withheldFields`) changes
  the pinned capitalization bytes and needs a cache purge to reach cached
  copies. `/api/v1` is not registered in the Worker yet, so no served
  response changes (#587).
- `test/read-api-v1-caps.mjs` and `test/first-cohort.mjs` now run in
  `npm test` (registered in `test/run.mjs` after `rank-snapshot`), so the
  checks for #587 and for `reconcileSnapshot` (#589) run in CI.

## Unreleased — Evidence store interface (#196)

- New `worker/lib/evidence-store.js`: a content-addressed, create-only object store behind injected `bucket` and `manifest` interfaces.
  - It redacts before writing. The request is stored as #305's `safeLocator`; a body or envelope that `containsCredential` matches is refused; wallet-scoped responses are refused in M1.
  - Reads are verified, and a mismatch is reported as `tampered`.
  - Expiry leaves a tombstone, and `publishWithEvidence` publishes nothing without its evidence.
- New `worker/lib/licence-class.js`: the five provisional licence classes (pending #195) that the #245 archive maps to `storage_class`.
- Fakes in `test/lib/fake-r2.mjs` and `test/lib/fake-evidence-manifest.mjs`. Contract in `docs/data-contracts/evidence-store.md` and `docs/data-contracts/licence-classes.md`. No binding or migration; the runtime is #377.
- `putObject` verifies bytes already present at a content key. Mismatched
  bytes fail as `object_mismatch` with no row (session 07, #490).

## Unreleased — Credential-free request identity (#194)

- New `worker/lib/request-identity.js`: a credential-free, normalized request
  identity for evidence locators and the #199 replay datasets. It redacts
  secret query parameters, Alchemy path keys and userinfo, and drops JSON-RPC
  ids. `test/evidence.mjs` pins redaction, stability, and the identity hash.
- New `worker/lib/licence-class.js` and `docs/data-contracts/licence-classes.md`:
  the five provisional licence classes (pending #195) that replay datasets
  (#199) and the evidence store (#196) enforce, and that the #245 archive maps
  to `storage_class`. `test/evidence.mjs` checks the archive mapping covers
  exactly these classes and never stores values for restricted ones.

## Unreleased — Served-site verification (CI audit)

- The Pages verifier and the smoke matrix no longer pass unsuitable answers
  (#552). `scripts/verify-pages.mjs`: the `headers` check requires `/pricing/`
  to be the pricing page (200 HTML) before reading its headers; `--api bound`
  compares `/health` `release` with the expected Worker revision
  (`--worker-sha`, default `--sha`) and reads `GET /api/auth/methods` (200
  JSON, `no-store`, boolean `wallet`/`email`/`google`) in place of
  `/api/v1/status`, a path the Worker does not route; `--api unbound` accepts
  a HEAD 503 only with the router's headers and a matching GET
  `api_not_bound`. `docs/pages-smoke-matrix.json`: Worker-owned rows state an
  exact status and content type; the `{ "api": true }` form is gone and the
  `api-v1` row is now `auth-methods`. The `share` row asks for the zero
  address and a body marker (`contains`), so it still tells the route from
  the Worker's unrouted 404 once the assets binding is retired; the unbound
  HEAD row states the router's JSON type. Still open for the owner: whether the
  site and the Worker must be the same commit once `PAGES_API_BOUND` is set
  (`docs/pages-migration.md`, Verifying).

- The Jekyll parity check no longer passes on two empty trees or hides a
  changed timestamp (#563). `scripts/parity.mjs` fails when either tree is
  missing or empty, when the trees share no file, or when a route in
  `REQUIRED_ROUTES` is absent or empty on either side, and prints the count of
  files compared. Copied JSON and the web manifest are compared byte for byte,
  as bytes: a file that is not valid UTF-8 is never compared as decoded text.
  Timestamps are normalised only where a build writes its own time: the "Page
  rendered" footer and `?v=` cache-buster in pages, `<updated>` in `feed.xml`
  and `<lastmod>` in `sitemap.xml` when equal to that tree's build time, and
  `generated_at` in `assets/data/protocols.json`. Real builds of this branch:
  2,320 files compared, 0 differing.

- The Pages router redirects the `www` host to the apex (#570). After the
  cutover `www` lands on the router, which had no host check: static paths
  were served there as a second copy of the site, and the Worker canary's
  `www-redirect` check would have failed after every deploy. The router and
  the Worker now share `canonicalRedirect()` (`worker/lib/edge-headers.js`):
  any request on `www.defiscoring.com` is one 301 to the same path and query
  on the apex; pages.dev hosts are never redirected. The Worker's own answers
  are unchanged. `docs/pages-smoke-matrix.json` gains a `www` rule that
  `scripts/pages-smoke-matrix.mjs` applies to every row on the `www` host,
  whatever the stage. `scripts/smoke.mjs` `www-redirect` also asks for a deep
  path with a query and fetches each `Location` once. Still open for the
  owner: whether `www` is attached to Pages or stays on the Worker's route,
  and the staging and rollback rehearsals (`docs/pages-migration.md`).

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

## Unreleased — Repaired test scripts (CI audit)

- `test/workerd-evidence.mjs` follows the store's current mismatch rule
  (#558). Different bytes at a content key: the write is `write_failed` /
  `object_mismatch`, the object is unchanged, no manifest row exists, the
  read is `missing` and the publication is `unavailable`. A separate case
  overwrites a stored object through the raw R2 binding and expects
  `tampered` with no bytes. The check that pinned the old unverified write
  is removed. Test and `docs/workerd-runtime.md` only; the store is unchanged.
- `test/schema-readiness.mjs` no longer replays a migration order no
  database can have (#559). Out-of-order histories are generated from the
  prerequisites the migrations show when applied, and each is applied to an
  empty database before use. One throwing case is that case's failure; the
  rest and the summary still run. `scripts/schema-readiness.mjs` reports a
  recorded order it cannot replay (0025 before 0019) as drift of kind
  `unreplayable-history`, naming the migration and the SQLite error, and
  exits 1 without a stack trace; tables and columns are then not compared.
  New cases cover a missing, a removed and a renamed migration in the 0018+
  range. The suite now runs in `npm test`.
- `test/api-legacy-additive.mjs` runs to its summary again (#562). The
  adapter in `worker/lib/legacy-additive.js` no longer adds a `subject`:
  the wallet response already carries `{ subject_type, subject_id }` (#156)
  and the adapter was refusing to overwrite it with a `{ type, id }` one.
  It now adds `quantity` and `scale` (and `model` on the protocol payload)
  and leaves the served subject as it is; a protocol subject waits for the
  slug mapping (#159). The refusal to overwrite an existing key is unchanged
  and is checked per key. A throw in one case is that case's failure. The
  golden shapes list `subject` for the wallet cases, so removing or
  reshaping it fails `test/api-legacy-shapes.mjs`. `docs/api-migration.md`
  says which additive fields are served. The adapter is still not wired
  into the router; the suite now runs in `npm test`.
- `test/migration-d1-limits.mjs` no longer reads the old 0017 from git
  history (#575). In a one-commit checkout it printed a SKIP line for the
  equivalence comparison and reported `1/1 passed`. The pre-amendment bytes
  are now `test/fixtures/migrations/0017_provider_registry.pre-amend.sql`,
  accepted only when their sha256 is the `previous_sha256` recorded for
  0017 in `docs/contract-index.json`. A missing or altered fixture fails
  both equivalence checks by name. The summary prints required and skipped
  counts, and a required check with no result fails the run. The self-test
  shows each of these failing, plus a changed and a dropped seed row. It
  builds the baseline for those two rows itself and runs the default mode
  in a copy of the tree with the fixture missing and altered, so the run
  `npm test` starts reaches the required checks, names the fixture in its
  first FAIL line and prints the 3-check summary; a throw in the self-test
  is one failed check. The suite now runs in `npm test`; no migration
  changed.
- `test/workerd-runtime.mjs` runs to the end again (#557). Group D read
  the two directories under `worker/lib` as files and threw `EISDIR`, which
  lost the summary, the `--json` file and all of group M. The static TTL
  scan now walks `worker/index.js`, `worker/lib` and `worker/handlers`
  at every depth, reads regular `.js` files only and checks each low
  literal TTL's own binding. Each group runs inside a wrapper: a throw
  is that group `crashed`, the later groups still run, the JSON is written
  after every group and the summary is always printed. A run passes only
  when every requested group passed; an unknown or empty `--only` value
  exits 2 instead of reporting `0/0 passed`. Group C compares `job_runs`
  with a stated expectation per cron before the first tick, after it and
  after the replay, and fails on a missing, extra or open run or another
  outcome. The re-score job's `failed` then `skipped` is pinned as today's
  behaviour; the owner's confirmation is still open. The tick's scheduled
  time follows the clock (the latest 03:17 UTC), where a fixed December
  2026 date would have failed the group from June 2027, once the score it
  inserts fell outside the 180-day prune. Test and
  `docs/workerd-runtime.md` only; the harness is still not in `npm test`
  or a workflow (#200).
- `test/contract-index.mjs` passes again and now runs in `npm test`
  (#560); it was 44 of 47. `docs/contract-index.json` is brought up to the
  tree: the twelve migrations that had landed as `planned` (0018–0021,
  0024–0027, 0032, 0034, 0036, 0037) are `main` with their sha256, their 44
  tables are `implemented`, 52 runner lines are `main`, and
  `observation_attempts` and `observation_dead_letters` are listed under
  #175, whose migration creates them (#197 writes them; the open
  "observation identity" overlap says so). `scripts/contract-index.mjs`
  changes in three ways. A migration file whose entry is still `planned`, or
  `main` without a sha256, is now a failure (`migration-not-promoted`,
  `migration-no-checksum`), not a note, so a one-line edit is caught for
  every file on disk; landed tables, routes and runner lines are still only
  listed, and the test prints that list as a NOTE instead of failing on it
  (whether they should fail is left to the owner). `--base <ref>` (or `CONTRACT_INDEX_BASE`) compares `migrations/`
  with a base commit: a file the base has must keep its bytes, name and
  slot, which also catches an edit made together with its recorded sha256;
  a ref that does not resolve is `base-unresolved`, never a skip. Route
  facts come from `V1_ROUTES`, from what `handleV1` answers for each entry
  and from whether `worker/index.js` reaches `handleV1`; string literals
  such as `'/api/v1/'` are no longer read as endpoints. The 14 declared
  routes stay `planned` and are reported as not served: `worker/index.js`
  does not call `handleV1`, so the Worker answers every `/api/v1` path with
  its plain 404. No migration, route or Worker code changed. `tests.yml`
  now fetches a pull request's base commit by SHA and passes it to
  `npm test` as `CONTRACT_INDEX_BASE`, and the test fails if that wiring is
  removed; this step has not yet run on GitHub. An empty value (a push) is
  no base, and git is asked about the checkout whatever `GIT_DIR` says.
  `pages.yml` and `deploy.yml` pass no base: there, and on a push, a
  one-commit checkout prints a NOTE for the comparison of the repository
  itself.
- `test/workerd-flow.cjs` passes again (#565); it was 17 of 19 on every
  run from 12 December 2026, because the export check accepted only dates
  matching a fixed early-December pattern while the row is seeded two days
  before the run. The check now parses the downloaded CSV: the header is
  the handler's nine columns, exactly one row has the seeded day and chain,
  and that row carries the seeded totals and average. "Now" is read once
  and the day comes from one helper that takes the clock as an argument
  (`test/lib/workerd-flow-util.cjs`); `--now <UTC instant>` replaces it.
  A new offline suite in `npm test`, `test/workerd-flow-util.mjs`, runs
  the helper and the real export handler under a stubbed clock at year
  ends, 28/29 February, month ends and either side of midnight UTC, and
  pins the handler's inclusive `?days=` cutoff, which had no test. The
  compare step is implemented by keyboard at both sizes (pick two assets
  on `/research/`, follow the tray to `/research/compare/`) and is no
  longer reported as missing. The script uses the shared browser launcher
  (`CHROMIUM_PATH`) and prints one line when there is no browser. It now
  runs in the browser job of `tests.yml`. The account export download by
  keyboard is still listed as unimplemented, with #566 for the browser
  session it needs. No Worker or site code changed.

## Unreleased — Ingestion idempotency contract (#197)

- New `worker/lib/ingest-contract.js` (pure): an observation key and a content hash that leaves out provenance; an atomic `applyBatch` with an attempt ledger, revisions with `supersedes`, late data, ambiguity refusal and dead letters; `reconcileReorg`, which orphans and never deletes; and `latestOf`.
- `test/ingest-contract.mjs` runs the contract on the canonical #332 datasets (`clean-cohort-25`, `out-of-order-pages`, `reorganization`, `restatement`, `malformed-body`) through `createReplay`, with `test/lib/fake-observation-store.mjs` modelling one D1 batch.
- Contract in `docs/data-contracts/ingestion-idempotency.md`. No migration and no job wiring.
- Re-lands #368, which merged into a branch base and never reached `main`.
- A reused `attempt_id` whose facts differ (`batchDigest`) is refused as
  `attempt_id_reused` instead of being replayed; `attemptIdFor()` builds
  page identity plus digest. Found by session 07 with #351's scheduler.

## Unreleased — Scoring boundary tests (CI audit)

- New `test/score-boundaries.mjs` (#592): every ladder of the wallet score is evaluated just below, at and just above each threshold, and the composite score at the boundaries of its adjustments and of the 300 to 850 clamp. Before this, 29 of 37 one-comparison changes (for example `<` to `<=`) passed the existing suites, including one that moves the loan pillar from 20 to 0 at a health factor of exactly 1.
- Expected values live in `test/fixtures/score-boundaries.json`, keyed by `SCORE_MODEL_VERSION` (and by the freshness-registry and alert-state versions). A version with no table fails the suite, and a moved threshold fails it until the table changes; the rule for the table is a version bump and a new table in the same reviewed change.
- New `scripts/score-mutants.mjs`, run by hand when a threshold changes: it applies each change to a temporary copy and reports detected, survived and setup error separately. `test/score-mutants.mjs` keeps the runner working. See `docs/models/change-control.md`.
- Also pinned: that the account age is rounded down to whole days; the freshness budgets of `price_observation`, `wallet_score` and `governance_votes`; one alert rule in each direction and the default `score_change` delta. The other freshness budgets and the default alert triggers are not pinned; `docs/models/change-control.md` lists the limits.
- Each table records its row counts, so a boundary row removed from a ladder fails `npm test`. The mutation script exits 2, not 1, when its copy cannot be made, and its self-test no longer depends on wording in `worker/lib/score.js` other than the listed threshold line it changes.
- No scoring behaviour changes. The 80% concentration boundary is pinned as it is today and noted for the model owner.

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

## Unreleased — Legacy health-score route uses the abstaining engine (#173)

- `POST /api/health-score` ran its own four-pillar model with no abstention
  gate: an address with no activity got 520 · Poor, a scan with every source
  down got 575 · Poor from neutral placeholders, a Snapshot GraphQL error read
  as zero votes, and each result was persisted with no model id — which the
  public badge then displayed. The route now calls the same engine as
  `GET /api/wallet-score` (`scoreAndPersistWallet`), so the same input gets the
  same `scored` / `reason`, abstentions write no row, and every row carries
  `model` and `source: "health-score"` in `source_json`. Legacy response fields
  (`wallet`, `score_band`, `pillars`, `adjustments`, `persisted`, `history`,
  `cached`) are kept.
- Cache key bumped `health:v1:` → `health:v2:` so numbers cached before the fix
  are never replayed. Abstentions cache for `HEALTH_ABSTAIN_TTL_SECONDS`
  (default 120), scores for 30 minutes.
- `dashboard.js` no longer falls back to the legacy route; `health-score.js`
  and `onboarding.js` show a "not scored" notice instead of a number when
  `scored` is false. `health-score.js` share link no longer references an
  undefined `band`.
- Test: `test/legacy-health-score.mjs` (28 checks; 5 pass on main).
- Test: an unscored legacy answer keeps the legacy fields, reads `score_band: "unscored"`, and has the
  same pillars as `/api/wallet-score`. With every source down, no pillar is marked `real` (S02-N15).
- Test: on both routes, every number is finite. A score is an integer from 300 to 850, or null. Coverage and
  pillar weights are in [0, 1], and the weights sum to 1 (S02-N44).

## Unreleased — Unavailable inputs never produce a score (CI audit)

- **Contract change, `GET /api/score/{slug}` (#551, #119):** `score` and `band`
  are nullable. A component that was not observed earns no points (an unknown
  7-day TVL change used to earn 50, so an empty upstream body was a cached
  15 · red). Below `min_coverage` the score is withheld with
  `status: "insufficient"`; above it and below full coverage it is labelled
  `partial` with its `coverage`. New fields: `status`, `reason`,
  `status_version`, `coverage`, `min_coverage`, `inputs`, `pillars.*.status`
  and `pillars.*.components`. Legacy breakdown fields are kept and are `null`
  when unobserved.
- A JSON `null`, array or string body, and a null `currentChainTvls`, no longer
  answer HTTP 500: an unreadable body is 502 `unavailable` with a `reason`.
- Cache key `score:v1:` → `score:v2:`, so numbers cached before the fix are
  never replayed. Only a score is cached; a withheld score is not written.
- New shared vocabulary `worker/lib/data-status.js` (`status_version: "1"`),
  contract in `docs/data-status.md`; the model moved to
  `worker/lib/protocol-score.js`. The risk badge shows "Not scored" for a
  withheld score.
- Wallet score: a first-transaction date remembered from an earlier scan no
  longer turns a total outage into a score. A wallet scanned in the last week
  used to come out of an outage with a number at 15% coverage, stored and shown
  on its badge; it is now unscored (`data_unavailable`) and no row is written.
- Tests: `test/unavailable-inputs.mjs` drives one failure table through
  `GET /api/wallet-score`, `POST /api/health-score` and `GET /api/score/{slug}`
  (no number, no row, no cached number, prior state untouched, recovery on a
  clock-aware cache); `test/protocol-score-status.mjs` covers the vocabulary
  and the protocol model.
- Not decided here, recorded in `docs/data-status.md`: whether abstentions may
  be cached briefly, the 0.5 coverage threshold, and registering the abstaining
  protocol model as a new version.
- Badge, share card and share page (#591): a stored score that could not be
  read (no database binding, or the query failed) used to render as "no scan
  yet" / "Not scored" with a shared-cache lifetime, the same picture as a
  wallet nobody had scanned. It now says "unavailable", answers
  `cache-control: no-store` and carries `x-defiscoring-data-status:
  unavailable`. A stored score and a successful empty read are unchanged, byte
  for byte. The HTTP status stays 200.
- `scripts/smoke.mjs` `badge-svg` reads the score token whole: an integer from
  300 through 850 or the unscored state. A label showing -712 or 850.5 used to
  pass on the three digits inside it. An unavailable badge fails the check, so
  a release deployed without its score database is no longer verified.
- Not decided here, recorded in `docs/data-status.md`: 503 or 200 for an
  unreadable badge, what the badge shows for a stored value outside 300-850,
  and a production canary row for the smoke check.
- Review fixes (#551): a TVL history point whose date no Date can hold (for
  example microseconds) answered HTTP 500 on `GET /api/score/{slug}`; the
  7-day change is now dated to the reading instead, as it already was for a
  non-numeric date. `test/unavailable-inputs.mjs` also drives
  `POST /api/exposure`, the second reader of the protocol score cache: a
  `score:v1:` number is not replayed into an exposure row, and a withheld
  score reaches the row as unscored.
- Not decided here, recorded in `docs/data-status.md` (decision 8) and pinned
  in the suite: with only the explorer down the protocol route still returns
  a number, labelled `partial` at coverage 0.5, and caches it for six hours.
- Review fix (#591): `scripts/smoke.mjs` `badge-svg` asks again, within the
  settle window, when the badge is marked unavailable, and fails only if it
  still is. One failed read of the score history during verification used to
  end a good release as published-unverified.
- Test only (#590): `test/legacy-row-carryover.mjs` starts from state stored
  before the fix, the 575 outage row with no model id and its `health:v1:`
  cache entry (`test/fixtures/legacy-outage-row.json`, captured from main). In
  an outage neither wallet route returns a number, the old entry is not
  served, no row is written and the stored row is byte-identical; history
  lists it with `model: null`; a later scan adds a versioned row that the
  badge then shows.
- Known gap, unchanged (#590): until that later scan the badge, share card
  and share page still present the stored 575. The suite records the three
  readers as strict expected failures. Which stored rows to hold back and what
  to show in their place is the owner's decision, recorded in
  `docs/data-status.md`.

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
