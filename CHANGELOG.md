# Changelog

<!-- changelog-notes:start (assembled by scripts/changelog.mjs from _changelog/; edit the note files, not this block) -->

## Unreleased — recover #497 onto main (#878, #164, #167, #171)

#497 merged into the stack branch `claude/nice-lamport-y3bjdl-cap-recovery` after #401 had already carried that branch to main, so its changes never reached main. They are merged here unchanged:
- **#164 netting rules 1.1.0:** unreconciled supply is withheld (owner decision), and #164 and #165 now agree.
- **#167:** `worker/lib/deployment-chains.js` joins deployments to chains for per-chain coverage, with `test/deployment-chains.mjs`.
- **#171 RWA cohort rules 2.0.0:** distributed and represented cohorts ranked by NAV value, following RWA.xyz (owner decision), with `docs/methodology/rwa-cohorts.md`.

## Unreleased — registry query plans, as-published lifecycle checks, v1 list coverage and read limit (#150, #152, #157, #166)

- **#150:** `test/registry.mjs` records the SQL and bindings that `resolveDeployment`, `resolveContract`, `listDeployments` and `publishedDeployments` actually send, and asserts each uses an index with `EXPLAIN QUERY PLAN`. With the index disabled in the library (`+asset_id`, `+natural_key`), these checks fail while the older hand-written plan checks still pass.
- **#152:** fixture 05 checks the current deployment list and the list as published before the fourth deployment was recorded. Fixture 07 checks, in both arrival orders, the ticker and the migrated contract as published before each change was recorded.
- **#157:** the `/api/v1/excluded` list now states `matched` (rows under its filters) and the catalogue wording beside the queue totals, like the directory list. `excluded.json` is re-pinned; the change is additive.
- **#166:** `handleV1` takes an optional `readRateLimit` (the router's per-IP limiter). A refused read gets the typed v1 `rate_limited` error with 429, `Retry-After` and `no-store`. Reads fail open, and corrections keep their own limit. The router line is for session 03.

## Unreleased — First-cohort collection and feature-computation schedule (#182)

- New `worker/lib/cohort-schedule.js`: `COHORT_SCHEDULE` defines a daily run (the #170 rule of seven daily snapshots) in four stages: `collect`, `curated_review`, `compute`, `publish`.
  - Every stage evaluates at one `as_of`. There is one attempt per input per tick, and nothing is carried forward as fresh.
  - Budgets are unset until measured.
- Helpers:
  - `planRun(manifest, tick)` builds the deterministic plan for one tick;
  - `scheduleProblems` checks that every manifest entry is scheduled exactly once and that the stages run in order;
  - `budgetFitsCadence` refuses a freshness budget shorter than a day.
- New doc: `docs/models/first-cohort-schedule.md`.
- New test: `test/cohort-schedule.mjs` (24/24). Its SUITES line is requested from S03.
- Not wired: the daily tick `17 3 * * *` would run it once S03 routes it. No collector is built.

## Unreleased — Restore exports are versioned and checksummed; identity links survive a rehearsed restore; revocations kept in R2 (#751, #531)

- `scripts/restore-rehearsal.mjs`: a dump used for restore carries an export
  manifest (`restore-export/1`): schema version, migration ledger head read
  from the dump's `d1_migrations`, restore point, row count and
  order-independent SHA-256 per table, and a checksum of the whole dump.
  `rehearse()` refuses before loading anything when the manifest is missing
  (`export_manifest_missing`) or does not match (`export_manifest_mismatch`,
  with kinds and table names, never row values), or names another schema
  version or ledger head than the restoring code expects. The CLI reads the
  committed `test/fixtures/restore-rehearsal/export-manifest.json`, so the
  trusted immutable hashes no longer come from the dump being restored.
- The synthetic fixture adds wallet links and account identities with
  cascading foreign keys and audit actors. New post-restore checks:
  `relationship_orphaned`, `link_rerevoked` (links revoked before or after
  the restore point, identities unlinked after it) and
  `audit_actor_unattributable`. A naive restore without the corrective ledger
  now fails four named checks. Fixture-only; no deployed database is read.
- Revocation ledger in R2 (owner decision 2026-12-16): new
  `worker/lib/revocation-ledger.js`. Revocations of sessions, API keys,
  wallet links and identity links are appended as create-only,
  content-addressed objects under `revocations/`. Each key holds the
  revocation time and the SHA-256 of the canonical entry. Entries carry no
  secrets and no personal data: session ids and identity subjects are stored
  as digests, and emails, credentials and raw keys are refused. A write
  failure is returned, not dropped. After a restore, every object is
  re-hashed, tampered ones are reported, and the verified revocations are
  re-applied to D1 idempotently. `scripts/restore-rehearsal.mjs
  --revocations r2` rehearses it against an in-memory R2 fake. The R2 binding
  is provisioned by the owner; there is no wrangler change.

## Unreleased — The legacy score payloads state their scale (#180)

- `GET /api/wallet-score` now adds `quantity` and `scale { min, max, direction, bands_ref }`, whether or not the wallet is scored.
- `GET /api/score/{slug}` now adds `scale` and `model { family_id: "protocol-safety", version: "legacy-2026", superseded_by: null }` to every score-shaped answer, `unavailable` (502) included. An invalid slug or an unknown protocol gets none of them.
- Additive only. No legacy key is removed, renamed, retyped or given a new value. A body that already has one of these keys is refused, never overwritten (`worker/lib/legacy-additive.js`).
- The protocol fields are added when the answer is served. The score cache, last-good and abstention cache hold the handler's own payload, so a replay carries the fields once, with the same values.
- `test/api-legacy-additive.mjs` now checks the real router's HTTP responses (55 checks). That is the follow-up #562 recorded. Reverting either wiring fails the suite: 38/48 for the wallet route, 46/52 for the protocol route.
- The protocol payload gets no `quantity`. The #174 inventory names it `risk_severity`, and `test/api-legacy-shapes.mjs` refuses an asset-severity value on an unversioned route. The owner ruled on 2026-12-18 that the legacy protocol payload carries no `quantity`.
- Updated: `test/protocol-score-status.mjs` and `test/status-matrix.mjs` kept `model` free for this descriptor. They now require it to be exactly the registered one, the same on a fresh answer and a stale replay.
- Not changed: `POST /api/health-score` (#173), and the protocol `subject` (#159).

## Unreleased — A truncated provider list is unavailable, not complete (#119)

- Owner ruling (2026-12-18): a list whose answer says more pages exist is unavailable.
- `worker/lib/nft.js`: an Alchemy `pageKey`, Moralis `cursor` or Reservoir `continuation` fails that tier with reason `truncated`. The next tier is asked; if none answers in full, the chain is `unavailable` with `collections: null`. A truncated page is never labelled `observed` and never cached.
  - Before: the first page was returned and cached as the wallet's complete NFT list.
- `worker/lib/providers.js` `getErc20Balances`: an Alchemy `pageKey` fails the Alchemy tier, and Moralis, then Etherscan, are asked.
  - Before: the first page of token balances was returned as the full list.
- `test/provider-scenarios.mjs`: the four pagination cases now check the fixed behaviour, and their entries are retired from `test/known-failures.json` (9 → 5). Undoing the fix fails all four.
- Not changed: the reader's own caps (Alchemy ERC-20 at 100 tokens, the Etherscan tier at 8) still drop rows without saying so. They are a budget decision (#144).

## Unreleased — Asset-watchlist store, alert metric catalogue, quiet-hour DST fixes (#226, #227, #228)

Off by default: the routes answer only when `ACCOUNT_RISK_API_ENABLED` is
`"true"`. They need migration 0060 applied first.

- Migration `0060_asset_watchlists_alert_preferences.sql` (additive) creates:
  - the three asset-watchlist tables from #897's proposal, unchanged;
  - `subject_alert_rules`, which stores threshold rules on assets, watchlists
    and portfolios;
  - `alert_preferences`, which stores quiet periods and per-channel overrides.
- `worker/handlers/account-risk-v1.js` serves `/api/v1/watchlists/assets…`,
  `/api/v1/alerts/{metrics,rules,rules/dry-run,rules/{id},preferences}`. These
  are the paths the existing asset-watchlist and threshold-rule pages already
  call. Every route needs a session, and owner scope is enforced in SQL.
- `worker/lib/alert-rules-store-d1.js` is the D1 repository behind the
  existing `alert-rules-v1` service. It gives the same answers as the
  in-memory repository, and updates are conditional on the version.
- `worker/lib/alert-preferences.js` refuses an unknown time zone, an equal
  start and end, and a channel the user does not own. Writes need `If-Match`.
- `worker/lib/asset-registry-resolver.js` checks watchlist items against the
  canonical registry:
  - a retired asset is refused with its successor;
  - an ambiguous ticker is not guessed;
  - a missing registry is answered 503.
- Account export includes the new tables. The asset-watchlist store's delete
  no longer relies on foreign-key cascade.
- The alert metric catalogue is `alert-rules-v1.js`. #897's
  `alert-metrics.js`, its test and its contract are removed, because they
  duplicated it and nothing imports them.

Also from #897 (S10R):

- #226: `worker/lib/asset-watchlist-store-d1.js`, a D1 store for asset
  watchlists  (now migration 0060).
  It is owner-scoped and stores canonical ids only. Tombstoned items are kept.
  The quota key `asset_watchlist.size` is independent of watched wallets and
  refuses writes until a value is approved. Import is two-step and all or
  none. The contract and the legacy-list retirement plan are in
  `docs/data-contracts/asset-watchlist-store.md`.
- #228: two daylight-saving bugs in quiet hours are fixed. A window ending in
  the repeated hour was quiet again during the repeat. A window that opened
  in the first pass of a repeated hour closed early. There is now an optional
  digest size cap with an overflow summary. A policy override that leaves
  `digest_max_items` out keeps the default cap of 50; only an explicit `null`
  sends one uncapped digest. The dashboard's "Recent triggers"
  list shows `sent` as success with readable reasons. A standalone
  `test/alert-store-workerd.mjs` runs the `json_each` claim path on workerd's D1.

## Unreleased — Treasury and performance sections in Pro report exports (#783, #784)

These sections sit behind `pro_reports`, which stays off. Everything runs on simulated data, in the browser. Nothing is uploaded.

- A frozen treasury cash-coverage schedule (#783) or performance attribution bridge (#784) can now be added to a personal Pro report. It is printed, and exported as CSV and JSON, through the same local export as the rest of the report. Every bill amount, covered amount, shortfall range, bridge line and LP figure appears once, with its cutoffs, evidence, exclusions and section hash. A correction names the section it replaces.
- The time-weighted return keeps its exact value, for example 2/25, labelled "exactly +8%". It is never written in the money column.
- Fix: a report shown in another currency or unit no longer relabels attached figures in CSV. Attached rows keep their own currency at unit 1, and print says so. Before, a USD 80,000 row in a EUR, unit-1000 report read as 80 million EUR.
- Short numbers in attached print tables no longer wrap mid-value.

## Unreleased — Public routes no longer return exception text (#1054)

- When a public route fails, the response now carries a fixed message with
  the same status code, not the exception's own text. Before, a database
  outage on the watchlist or vote routes returned the D1 driver message, with
  table and column names. AI, catalogue and source-fetch failures returned the
  upstream error. An unhandled error anywhere returned `Internal error:` plus
  the message (S12 criterion 48, #944).
- The top-level catch now answers `{"success":false,"error":"internal_error"}`.
  Other routes keep their existing message without the appended detail, for
  example `DB read failed`.
- The detail is still logged server side, tagged with the route
  (`worker/lib/error-body.js`).
- `test/error-exposure.mjs` makes each of these routes fail on purpose and
  checks that the response no longer carries the error text. The list of
  remaining sites drops from 21 to 9: admin, the signed Stripe webhook,
  signed-in report helpers and internal results.

## Unreleased — Class-model robustness, concentration, network profile and pilot cases (#704)

**Class-model robustness on all six classes (#250, #621)**

- Metamorphic relations for the native, protocol-token, NFT and derivative libraries (61 new relations: order, redelivery, point in time, unit, monotone, clock), beside the existing stablecoin, RWA and common-dimension sets. 24 findings were fixed at root cause and kept as named regressions in `known-findings.json`; the KNOWN register stays empty. Every fixture's `evaluate*()` output is byte-identical before and after.
- The #250 currency, outage and stale-quarantine families now run against all six class evaluators (`validation/fixtures/class-robustness/class-invariants.mjs`); where a family cannot apply, the test asserts why.
- Policy choice for review: when two protocol-token supply readings tie on the latest date, the smallest circulating figure is used.

**Decision packages for outside compute, code analysis and validation roles (#528, #510, #527)**

- Three undecided M3 rows in `docs/architecture/prerequisites.json` (`outside-cpu-batch-compute`, `outside-accelerator-compute`, `outside-analytical-store`); none blocks an M0–M2 issue.
- `docs/architecture/outside-compute.md`, `docs/decisions/deployment-code-analysis.md`, `docs/models/independent-validation.md`: options, evidence present or not obtained, proposals for the owner. Nothing is chosen.

**Shared concentration library and dated attribution (#513)**

- `worker/lib/concentration.js` (pure): top-n share, HHI, effective number, threshold count, Gini and normalized entropy. Each figure names its level (`address`, `operator`, `entity`) and its unattributed share, and is reported under two bounds (unattributed participants independent, or one entity). Attributions are dated, labelled and keyed with `holderKey`. An attribution that is expired, not current, of an excluded method, below the stated confidence floor or conflicting is left unattributed. No parameter is defaulted.
- `class-native.topShare` and `class-nft.holderConcentration` delegate to the library with identical outputs. `topNShare`, `operatorConcentration` and the look-through HHI are unchanged and shown equivalent on their fixtures. No expected value changed.
- Contract `docs/data-contracts/attribution.md`. The `registry_attributions` table and three entity kinds are requested from #200; this change adds no migration.
- Tests: section 8 of `test/common-dimensions.mjs` and a `#513` section in `test/lookthrough.mjs`.

**Network risk profile research draft (#514)**

- Draft card `docs/models/cards/research/network-profile.md` (`network-profile-risk@0.1.0-draft`; under `research/` because the S05-094 check admits only the six class issues at the top level): five-part frame, applicability matrix by mechanism, factor sources and the supported networks classified. Every threshold is null, so it abstains with `class_model_not_ready`, and no network receives a score, band or rank.
- `worker/lib/network-profile.js` (pure):
  - inheritance: a child is never better than its parent, and a withheld parent makes the child `insufficient`;
  - the single-sequencer flag;
  - `conflicting` for dated facts that disagree;
  - a deployment's dependency reading, with cycle and depth protection.
- No `network` subject type is added; that needs #156 via #200.
- Tests: a `#514` section in `test/class-native.mjs` with synthetic fixtures in `test/fixtures/network-profile/`.

**Lending liquidation specification and reference case (#509, #516)**

- New `docs/models/lending-liquidation.md`, a research specification. It
  covers scope, actors, inputs (each with its source contract, or "not
  collected today"), rules, metrics in #231 scenario wording, benchmark and
  evidence requirements, and entry preconditions.
- **Reference case (synthetic).** `validation/lib/liquidation-reference.js`
  runs three positions over two steps against a depth ladder, in exact
  rational arithmetic. Five scenarios cover: everything clears, depth runs
  out (bad debt 178.75 after a 50 reserve), oracle delay, unprofitable, and
  missing depth (`insufficient`, no number). Each is hand-computed in the doc.
- **Entry gates.** `advanced-model-entry.json` gains a `lending_liquidation`
  family (`gate_unmet`, venue unknown) with the six #509 entry conditions, all
  not met. It also gains a proposed, undecided #202 row,
  `position-level-lending-data`, and #509 becomes a consumer of the existing
  outside-compute row.
- `test/validation-advanced-entry.mjs`: 24 → 41 checks.

**Pilot-shaped validation cases with unknown inputs (#580)**

- **Cases.** `validation/fixtures/pilot/cases.mjs` holds 12 synthetic cases
  built from existing fixtures, because the owner's pilot list is not in the
  repository. Each states its source, as-of time, applicability (class model,
  or not applicable with the reason) and required inputs. An input that no
  fixture provides is `unknown` with a reason, never 0.
- **Runner.** `validation/lib/pilot.js` runs the stablecoin and RWA
  evaluators. It checks future-data exclusion, replay after restatement,
  duplicate on-chain logs, stale price, issuer grouping and the redemption
  queue. Each report line is labelled `synthetic` or `recorded`. Unknown
  cases are counted with the inputs named, and they enter no metric.
- **Finding, not changed.** The stablecoin evaluator counts every freeze
  event it is given, so logs must be deduplicated before evaluation.
- New `test/validation-pilot-cases.mjs`, 35 checks; registration is requested
  on #200. New `docs/validation/pilot-cases.md`.

**Walk-forward tail-risk block; explicit no-warning rule (#248, #511)**

- **Tail-risk block (#511).** `runWalkForward` takes an optional
  `tail_risk: { subjects, method, level, dataset?, params? }`. Each fold then
  carries a `walk-forward-tail/1` block per subject: horizon, level, method,
  sample size, exceedances, and the Kupiec and Christoffersen results from
  `exceedanceBacktest`. Short history abstains with the tail-risk reason,
  count and minimum, and carries no statistic. A fold reads nothing after its
  test end.
- **Unchanged bytes when off.** The report stays `walk-forward-report/1`, and
  `test/walk-forward.mjs` pins the fixture report's content hash and version
  from before the change.
- **`min_severity: Infinity` (#248 finding).** It is now refused with
  `invalid_spec` by `runWalkForward` and `reportVersion`, as are `-Infinity`
  and `NaN`. `null` is the documented form for a run that issues no warnings.
- `test/walk-forward.mjs`: 26 → 42 checks, all on synthetic data.

The same pilot suite also keeps main's archive-guard cases (`validation/lib/pilot-cases.js`). Both runners report in one `n/m passed` line.

## Unreleased — Session 06 design variants for client books, developer, AI connection, review and integration prototypes (#713)

Design research only, on simulated data. Nothing in the product changes.

- Ten new prototype boards in `docs/design/issue-713/pass4/`, built into
  `prototype/713/pass4/`. The pages are noindex, bannered, out of the nav and
  never fetch anything.
  - Client books (#723): a book switch clears the draft, a viewer sees only their own
    book, and an approval names the book and revision.
  - Developer sandbox (#726): shows 200, 422, 429, 503 and superseded responses, and an
    unavailable value is never shown as 0.
  - AI connections (#727): a phone and the first desktop frame. They cover the grant
    preview, what data leaves, revocation and strict mode. They keep the plan quota,
    hosted AI tokens and provider costs separate. ChatGPT, Claude and local-agent
    compatibility are all marked unverified.
  - Report review and reconstruction (#734) and integration lifecycle (#737).
  - Portfolio imports on phone (#733): manual entry, CSV column mapping, row review
    with invalid units and overlaps isolated, confirm and undo. The file stays on
    the phone.
  - Shared loading, offline and retry states for the risk boards (#729–#733).
- No pass 1–3 board changed. The generator gains a `pass4` entry with no canvas,
  and a `reflow` flag so phone boards fit 320 px.
- `test/prototype-713-pass4.cjs` is a browser sweep outside `npm test`. It found
  0 failures in 558 renders and passed 164 acceptance invariants. This is
  emulation, not a test with people, devices or assistive technology.

## Unreleased — Diligence annex: missing fields, legal wording and export parity (#1051)

The annex stays off for external use. It runs on synthetic records only and
has no production caller (#808).

- A fact with no reviewer, no verification state or no recheck date is now
  shown as missing. Before, it could appear as verified (S18-F12).
- A fact whose wording implies a legal or accounting status is now withheld
  until a reviewer approves it. This covers "investor-protected",
  "off-balance-sheet", "cash equivalent", "insured" and "guaranteed", and
  wording inside structured values (S18-F11).
- The printable annex now names the version it corrects. The check that the
  printable and machine-readable annexes match now compares every model
  inventory entry, not just their count (S18-F13).

## Unreleased — A Pro report can no longer silently leave out a wallet (#1018)

Fixtures only. No route, flag, binding, price, model call or charge changes.

- A portfolio snapshot now records the membership version it was taken
  from, inside its hash. A sealed view that claims another version, or a
  snapshot without one, is refused.
- The Pro report bridge rebuilds the snapshot from the book and refuses one
  that does not match, so a snapshot taken before a wallet was added cannot
  produce a complete-looking report.

## Unreleased — Route coverage sweep and eight UI fixes (#741, #742, #833; #1032–#1039)

- Admin console: the "Sign in required" lockout card no longer renders beside
  the console for signed-in administrators (`[hidden]` was outranked by
  `display: grid`). A signed-in account without admin rights is labelled
  "Signed in · no admin access" instead of "Not signed in" (#1032).
- Dashboard and admin prose links use the accent colour instead of the
  browser's default blue, which measured 2:1 on the dark surfaces (#1033).
- Dashboard layout and admin pages gain a "Skip to content" link as the
  first Tab stop. Before it, a keyboard user needed 15 Tab presses to reach
  page content (#1034).
- `/api/migration/`, the notes linked from `/api/`, is served by Pages
  instead of being forwarded to the API Worker, which answered a JSON 404. Any
  built page under an API prefix must now route to static (#1035).
- Wallet Scanner button contrast is 6.4:1 (was 3.16:1), and the page has one
  `h1`. Twelve dashboard pages and the home page stop naming the brand twice
  in their document title, and the site build now checks for this (#1036).
- Six placeholder-only form controls get accessible names (#1037). The
  badge URL wraps at 320 px (#1038). An asset link with no identifier now
  says so instead of quoting an empty string (#1039).
- `scripts/validation/route-coverage-sweep.cjs` loads every built route at
  320×568, 390×844 and 1440×900 under signed-out, member, Pro and admin
  fixtures. Results are in `docs/validation/route-coverage/`. These runs are
  emulated Chromium only, with no physical device or screen reader.

## Unreleased — Shared observation jobs on D1: storage, scheduler and watchdog (#998, #848)

Migration `0059_shared_observations.sql`, additive. Nothing calls it yet:
no cron, route or flag, and nothing reads a chain.

- Several portfolios watching one address share one public read job. A job
  holds only the read parameters: it has no tenant, portfolio, rule or payer,
  so a shared fetch cannot carry one subscriber's rights or charges to another.
- Each observation is projected to each subscribed portfolio separately, from
  that portfolio's own membership, rules and AI authorization at that moment.
  A portfolio that stops watching during a refresh is dropped, with the reason
  recorded; the others are unaffected. Observations are kept as evidence.
- The scheduler reserves capacity for current risk alerts, so a backlog of
  background reads cannot delay them.
- Missed expected work becomes a monitoring interruption for every subscribed
  portfolio. A zero AI balance or a blocked assistant never suppresses it or a
  deterministic alert, and community activity alone never starts a paid run.
- The account export includes your subscriptions and projections.

## Unreleased — Pro report files carry only what the preview shows (#778, #743)

Behind the `pro_reports` flag, which stays off.

- CSV and JSON exports now follow the report's layout, as the print (PDF)
  copy already did. Before, a report built from the Blank, Lending stress or
  Exceptions-only template printed no holdings, but its CSV and JSON still
  listed every holding with its value, and so did the recipient copy.
- Anything the layout leaves out is named in all three files
  (`left_out_by_layout` in JSON and CSV, a line under the print header), so
  an empty list never reads as "nothing held".
- A new 80-case check renders every template, book state, audience and
  currency into PDF, CSV and JSON, and compares them row by row. Synthetic
  examples for each template are in `docs/validation/pro-reports-s35/`.

## Unreleased — Cloudflare qualification on fixtures: admission, Gateway gates, strict reads, outbox, rewind, position math, costs (#884, #712)

Fixture-only work for #785–#789, #791 and #793. Nothing is wired into a route, binding or migration, and no live source is called.

- #785: `docs/decisions/cloudflare-network-admission.{json,md}` holds 25 network decisions. Ethereum is candidate-only and the other 24 are blocked.
  - Sepolia and the fixture chain are kept in test namespaces.
  - `worker/lib/network-admission.js` gives the requested source, the effective source and the reason for each read. An unknown chain, an obsolete or unsigned revision, or a bridge deposit never selects live ingestion.
  - The default mode (#258) is unchanged.
- #786: `worker/lib/gateway-eligibility.js` and a public record that holds statuses only.
  - Silence is never approval, and a missing quote counts as an unknown cost.
  - Five uses are decided separately, with no inheritance between them. A lapsed gate counts as blocked.
  - Test access is decided separately from commercial release.
- #787: `worker/lib/chain/strict-gateway.js` reads from one source and never falls back to another provider. Backoff is bounded.
  - Each failure is classified.
  - Fixtures cover the 1/127/128/129 lookbacks and the 799/800/801 log splits.
  - Reads are pinned to a block hash. A hash that differs between the start and end of a read is detected.
  - A proof anchored to the same gateway is reported as self-consistency only, not independent consensus.
  - Method matrix: its test and mainnet columns stay unverified.
- #788: `worker/lib/chain/ingest-outbox.js` simulates the ingestion write path:
  - a fenced-lease coordinator and a content-addressed outbox;
  - a crash matrix showing that each event takes effect exactly once;
  - four watermarks guarding the release pointer;
  - batches of 10, 5 retries, and dead-letter replays with receipts.
- #789: `worker/lib/chain/fork-recovery.js` handles reorgs and backfill:
  - classifies forks and quarantines a fork, with independent review before release;
  - rebuilds as a new generation and activates it only after its digest is checked;
  - a range runner that halves its range, splits filters, stops at a gap, suspends and records a no-go;
  - a resumed run gives the same result as a clean run.
- #791: `worker/lib/position-math.js` computes exact LTV, health factor and buffer, with protocol (WAD) and display rounding.
  - It covers the 12,500 / 8,000 / 80% table and positions below, at and above the threshold that all display 1.00.
  - Each input defect has an explicit outcome.
- #793: `worker/lib/cost-model.js` and `docs/architecture/pilot-cost-profiles.json` project costs over 36 months for 4 profiles.
  - Credits and grant expiry are reconciled, and USD/CHF needs a dated rate.
  - Unpriced meters stay variables, so the totals are lower bounds.
  - Unit costs and D1-vs-R2 operation counts are included.
- Contract: `docs/data-contracts/cloudflare-qualification.md`.

Gap-fills (S12, stacked on this PR):

- #785: the generated admission view escapes backslashes before pipes, which closes CodeQL alert js/incomplete-sanitization. The view's bytes are unchanged.
- #788: `missingRanges()` (also exported as `gaps()`) reports each missing block range with an alert flag, instead of only a held watermark.
- #788: when a window arrives again with a different hash or end, or overlaps a held window, it is refused before any write. The refusal is recorded as a fork signal and routed to fork classification.
- #789: a rewind reports the balances and alerts it changes.
- #793: cost totals roll up into storage, replay, API, report, shared ingest and platform, and reconcile against gross. Replay usage has its own cost line; a shared meter's allowance is counted once. New `replay_1000_blocks` unit vector, proposed and not measured.
- #785–#791: the seven suites from #884, plus the new `test/qualification-gaps.mjs`, are registered in the runner.
- Verification record: `docs/verification/2026-12-18-qualification-s12.md`.

## Unreleased — #803 consumers: withdrawn revisions, decimals, blocks and timestamps (#1042)

Test code only (`test/consumers/`). Nothing in the product changes.

- When every revision of a record is withdrawn, the CSV consumer now reports
  no current revision instead of `-Infinity` (S18-F03, #803).
- The JSON consumer flags amounts that are not exact decimals, such as
  `"1e3"`. Both consumers withhold a non-integer block instead of truncating
  it. The JSON consumer orders notifications by time, so timestamps with
  offsets sort correctly (S18-F04, #803).

## Unreleased — API keys follow account suspension (#127)

- An API key whose account is suspended, or whose account no longer exists,
  is refused with `401 account_unavailable` on `/api/wallet-score` and is not
  metered. Keys are not revoked: lifting the suspension restores them.
- `test/api-keys.mjs` drives the suspension through the admin route and adds
  the orphaned-key case.

## Unreleased — Withdrawn report access stays closed after replay and restore (#1030, #751)

Fixture-only changes to the Pro recipient path:

- A recipient link opens only while the book's owner still consents to
  sharing that book, and only for a copy of that book. Withdrawing the
  sharing consent also ends the book's existing links, so consenting again
  later does not re-open them.
- Withdrawing archive consent after a report is queued stops the copy from
  being stored. Replaying the job changes nothing.
- After a restore from backup, consent withdrawals are re-applied with the
  other revocations. The restore check refuses to resume when the
  revocation log is missing, older, edited or contains an unknown record.
- An offline restore report counts affected objects, denied reads, reads
  still open and copies already downloaded (which cannot be recalled).
- An independent oracle checks the observed, available and restated
  history selectors (#746).

No migration, route, setting or production data changed.

## Unreleased — Seeded ranking journey for release evidence (#759)

- `worker/lib/reliability/ranking-journey.js` reads the real `/api/v1` ranking, snapshot list, coverage, corrections, capitalization detail and history routes for one cohort. It checks them against the release evidence and against each other, and reports every hold, not only the first.
- New checks catch a financially wrong release that answers 200 on every route: a higher rank worth less than the rank below it, a value that price × supply of its cited observations does not reproduce, and detail or history that disagree with the ranking.
- Fact age is measured from `observed_at` against an inclusive budget. Republishing a seven-day-old observation does not renew it.
- `test/reliability-ranking-journey.mjs` (31 checks) runs on the seeded synthetic world. The record is `docs/rehearsals/2026-12-18-ranking-journey.json` (local simulation), and the containment runbook is `docs/ops/semantic-release-hold.md`. The rendered-page pass (E7/6) is not run.

## Unreleased — Network admission lists two test modes (#739, D8)

Research prototype only, on simulated data. Nothing here is product code or
backend behaviour.

- `pass3/O24Desk` now lists the 25 mainnet decisions plus two test modes:
  Sepolia (testnet) and fixture mode (no network, recorded fixtures). The
  test modes are listed apart, are never published and have no live switch.
  Filters read "All 27" and "Test modes 2". The empty state says "Show all 27".
- Blocked networks' data path now reads "Not admitted · bridge records only",
  and the detail says Ethereum-side bridge records are not coverage of that
  network. "Bridge-only view" no longer appears.
- `pass3/O24Phone` triage text names both test modes. The Coverage3 U176 row
  and README decision D8 are updated, and D8 is marked resolved.
- New browser check `test/prototype-713-o24-test-modes.cjs` (17/17 in
  emulation), added as a tests.yml step.

## Unreleased — Universe configuration gate and a fixture identity fix (#241, #237)

No route, table, migration, binding or flag changes. No source is enabled.

- A universe change (include, exclude or unrank a subject; switch a source on
  or off for one use) is decided by a pure gate. It needs the
  `universe.configure` permission, a reason and step-up, and refuses a change
  made against a stale version. Analysts and auditors can preview a change
  and cannot make one.
- A source cannot be switched on without a recorded licence basis, and the
  refusal names the missing field. A recorded basis is a record that a review
  took place, not a statement that a use is compliant.
- The sign-in test no longer uses the deployed admin address. It uses an
  address from a throwaway test key, and a check now fails if any test reuses
  an address or e-mail from the deployed configuration.

## Unreleased — Agent security pass: injection, exfiltration and fabricated citations (#863, #864)

Fixtures and a mock Workers AI binding only. Nothing enables hosted AI, a route or billing.

- Specialists get fixed instructions as a system message. Evidence is sent as
  `untrusted_evidence`, with whitelisted fields and bounded text.
- Model output has a closed schema. `tool_calls` and `actions` are refused at
  any depth, claim fields are whitelisted and sizes are bounded.
- The editor narrative is normalized before its numbers are checked (Unicode
  minus, full-width digits, digit groups). It is refused if it carries links,
  markup, addresses, hidden characters, instructions, number words or an
  unaccepted scope.
- Claim ids are looked up per task. An output with no supported or contested
  claim is not charged. Cancellation reaches the editor call, and a run-level
  deadline caps every call.
- Model output can no longer crash the coordinator after dispatch and leave
  the payer hold open.
- `test/agent-security.mjs` has 84 checks. On the S15 base it gives 36/84. The
  record is in `docs/validation/agent-security/2026-12-18.md`, and the diagram
  in `docs/architecture/agent-orchestration.md`.

## Unreleased — Portfolio intelligence: cross-feature seam checks and acceptance matrix (#843, #715)

Fixtures only. No route, flag, binding, price, model call or charge changes.

- New `test/integration-pi-s36.mjs` checks the seams between features that
  were built separately. Its 43 checks cover membership, the sealed view,
  loan health, model comparison, plan rights, Pro capabilities, the pricing
  table, the analysis plan, quote, acceptance, reservation, settlement, news
  rights and the assistant projection. 31 pass. 12 reproduce integration
  defects, each named by its issue (#1018–#1021, #1023–#1024). It is deferred
  in the test manifest until it is added to the runner.
- `docs/verification/2026-12-18-s36-integration.md` records the dependency
  map, a per-capability acceptance matrix, the features that are implemented
  but not independently verified, and the remaining release gates.

## Unreleased — Methodology hub: one page per model card (#220)

New public pages at `/methodology/models/`, linked from the methodology
page. No route, flag, migration or rating changes.

- The hub lists every rating model with its registered version, registry
  state, readiness-gate state and whether its overall ratings are published.
  Today it states that 0 of 6 asset classes have passed the gate, so every
  overall asset rating is withheld.
- Each model card has its own page: what it measures, its direction and
  horizon, required inputs, intended and prohibited uses, exclusions, known
  limitations, validation status and change history.
- The pages are generated from the model cards and the model registry by
  `scripts/methodology-hub.mjs`; a test fails if a committed page drifts from
  them, so no version or gate state is typed by hand.

## Unreleased — Workload isolation for shared provider budgets (#144)

- `worker/lib/workload-isolation.js`: lane admission for customer, ingest, backfill and replay work on one provider window.
  - A customer reserve that background work cannot take.
  - A backfill share capped beneath forward ingestion (#145).
  - Background shedding under customer pressure.
  - Replay at zero provider cost, from dataset transport into a `replay:*` sink only, never started from a request (#197).
  - Two-phase reserve/commit/release with idempotent op ids, per-window booking for out-of-order charges, and lapsing holds for interrupted jobs.
- `docs/data-contracts/workload-isolation.md`: the contract, the observability fields and the proposed alerts.
- `test/workload-isolation.mjs` with `test/fixtures/workload-isolation/scenarios.json`: 12 failure fixtures, 200 seeded interleavings, and a `clean-cohort-25` replay that leaves provider windows and the published store byte-identical.
- Unrouted and off by default. The shared ledger follow-up below needs no new binding.

Follow-up: shared ledger on D1 compare-and-set.

- `worker/lib/workload-isolation.js`: the ledger is now one atomic read-modify-write per decision (`update(key, fn)`).
  - Op ids are de-duplicated inside the window record that books the spend.
  - `commit`/`release` take the decision that `reserve` returned.
- `d1LedgerStore()` shares the ledger across isolates through compare-and-set on the existing `job_checkpoints` table (0016), with bounded retries. No new table, binding or migration slot. It follows the data-plane record (#193), which rejects Durable Objects as a second state store.
- `ledger_unavailable` (proposed default for the owner to confirm): customer calls are admitted and flagged degraded; background and replay are refused; a corrupt record is never overwritten.
- `pruneLedger()` removes old `lane-ledger` rows only.
- Window records stay small. Each op is stored as a compact entry, and only admitted ops with a cost and customer refusals are recorded, up to a cap. A refused background op is decided afresh on redelivery.
- `test/workload-isolation.mjs` 65/65 in about 1 s, adding D1 shim cases: a two-isolate CAS race, contention, unavailability, a corrupt record and pruning.

## Unreleased — #803 consumers: unknown notification kinds and restricted amounts (#1011)

Test code only (`test/consumers/`). Nothing in the product changes.

- Both review-interchange consumers now report a notification whose kind is
  neither `correction` nor `withdrawal`, and never apply it. Before this, such
  a notification made its revision current (S18-F01, #803).
- Both consumers now withhold an amount delivered on a restricted or withheld
  record, and flag it, so a delivered `"0"` can no longer read as zero
  (S18-F02, #803).

## Unreleased — Settle checks judge the release the deploy run published (#548)

CI only. No production setting, publisher or deployment changes.

- The +5 and +30 minute settle checks in `attest.yml` no longer go red when
  the deploy run that triggered them published nothing. A run whose `upload`
  was skipped because `main` had moved on still completes as `success`; its
  settle check used to compare production with `main`'s newer head and report
  `behind` (attest run 50182266116 after deploy run 50180856677, 17 Dec).
- `scripts/settle-verdict.mjs` decides the job's colour against the commit
  the run released: `not-published`, `settled` and `superseded` are green;
  an older commit, an unstamped build, a commit not on `main` or mixed
  commits are `displaced` and red; a production or GitHub read that fails is
  `unknown`, never clean and never displaced.
- Written by S15 on 17 Dec (`2a9272ca`); that commit reached its branch after
  PR #874 had merged, so it never shipped. Carried onto `main` unchanged by
  S29.

## Unreleased — Changelog notes take merge order from main's history (#999, #598)

- `scripts/changelog.mjs` reads the landing order from `--landed-ref`, which defaults to `origin/main` when the clone has it and otherwise to `HEAD`. The ref is named in the output. On a PR branch that had merged main, every note brought in by that merge used to tie and fall back to number order, and that order reached main through #946.
- `CHANGELOG.md` is refreshed to main's landing order. The notes are the same, and nothing outside the assembled region changes.
- On a shallow clone, `test/changelog.mjs` now reports the merge-order check as not run instead of leaving it out of the total.

## Unreleased — Node track: production checkpointer in the acceptance suite, health values, connector review (#215, #209, #207)

Test and documentation changes only. No route, binding, migration or flag
changes. Nothing is enrolled or activated.

- The bring-your-own-node acceptance suite (#215) now runs the production
  checkpointer (#208) over the HTTPS (#212) and outbound-connector (#213)
  adapters for outcomes 1, 3 and 5. The readiness report names them as
  deciding modules. It still says every outcome is partly decided by a test
  double, because features come from the reference follower.
- Node health (#209): the admin view's seven fields are checked against
  expected values on every fixture, not only for presence.
- Outbound connector (#207): an independent review is recorded, with Option B
  and C limits read from Cloudflare documentation. One finding is in private
  security triage, so the design is not accepted yet.

## Unreleased — Serve the Pro report capabilities route (#774)

`/api/v2/reports*` is now routed in the Worker. Only one route answers with data: `GET /api/v2/reports/capabilities`. It needs a session and returns the server's decision for the caller's own subscription: what the account may create, save and export, and why not where it may not. Every other route keeps answering `404 feature_disabled` while `PRO_REPORT_FLAGS` is unset, which is today's setting.

- With the flags off, these routes now read no report tables, so nothing new is touched before the report storage migration lands.
- Cross-site POSTs are refused by the existing origin check before the handler runs.

## Unreleased — Release evidence judges the static release on its own record (#584)

_S20; also #585 and #570._

- `scripts/release-evidence.mjs`: `collect --workflow pages.yml` now reads the
  Pages artifact (`pages-release-record` / `pages-release-record.json`,
  `RECORD_SOURCES`). A record of the other component is `mismatched` on
  `component`.
- `scripts/release-ledger.mjs` `identifyPublisher` and the `report` command
  take a declared static publisher (`--static-publisher worker|pages`, or
  `RELEASE_STATIC_PUBLISHER`; default `worker`, other values exit 2). With
  `pages`, `/release.json` is matched against the Pages ledger only, and
  `verified` also needs the Pages release to be verified by its own record.
  New findings: `static-run-unverified`, `static-run-reverify-failed`,
  `static-deployment-unverified`, `static-rollback-none`, `static-records-*`,
  `static-publisher-invalid` and `static-publisher-inconsistent`. Also a
  "Static release" summary row.
- `attest.yml` (`attest` and `settle` jobs): new step "Collect Pages release
  records" (`collect --workflow pages.yml` into `records/pages`). The ledger
  and report steps get `--pages-fetch-report` and `RELEASE_STATIC_PUBLISHER`
  from the repository variable of that name, defaulting to `worker`. Behaviour
  is unchanged until the owner sets it to `pages` at the Pages cutover.
  `docs/release-evidence-record-2026-12-14.md` lists the variable.

## Unreleased — Crosswalk findings are kept, and provider coverage reconciles to the registry (#154)

- Provider reconciliation findings are now stored by migration
  `0058_crosswalk_findings.sql`, with a ledger row for every provider run:
  - each finding keeps both sides' values, their sources, the observation
    time and a stable dedupe key;
  - running the same listing again changes nothing.
- A partial, failed or empty provider run is recorded but clears no finding
  and changes no mapping. An outage is never read as a resolution.
- A finding a steward has dismissed or accepted is not reopened by later
  runs.
- A coverage summary per provider and chain, as of any time, counts every
  registry deployment once as mapped, disputed or unmapped. Its totals
  equal the registry's own.
- Nothing schedules the runs yet, and no public route serves the summary
  (#109, #157).

## Unreleased — Risk prototype pass 5 for ten design briefs (#716)

- Covers #716–#722, #724, #725 and #728 (issue #713 prototype). New research prototype pages under `prototype/713/pass5/` (noindex, simulated data, not linked
  from site navigation), built from `docs/design/issue-713/pass5/`. Each brief has a phone page at
  390, a reflow page at 320 and a desktop page at 1440:
  - shared frame, state labels and fixture viewer (#716);
  - landing and sample portfolio (#717);
  - phone navigation, deep links and first-run recovery (#718);
  - watchlist changes and unknown positions (#719);
  - health factor and liquidation sensitivity (#720);
  - alert rules, escalation with reassign, and retractions (#721);
  - score scales, missing inputs and evidence changes (#722);
  - Pro report creation and CSV/JSON export on the device, with no AI tokens (#724);
  - plan boundaries on mobile (#725);
  - discovery, comparable peers and point-in-time rankings (#728).
- Browser checks at 390, 320 and 1440 px cover every state, reflow and 31 behaviours
  (`test/prototype-713-pass5.cjs`). Not tested with people, devices or assistive technology.

## Unreleased — `/api/v1` examples in api.md, replayed against the router (#157, #166)

No route, migration or flag changes.

- The corrections receipt is no longer cacheable. The answer to
  `POST /api/v1/corrections` (the `202` receipt, which names one reporter's
  `request_id`, and every refusal) and every `429` are now
  `cache-control: no-store`. Before, they were `public, max-age=60`.
- A null `fully_diluted_valuation` in the capitalization detail now names
  its reason. It is `not-recorded` when no FDV row is on record, and
  `licence` when the row is withheld. The pinned payloads are re-pinned:
  three capitalization files and the intake receipt.

- `api.md` gains §9. It documents the public `/api/v1` reads (directory,
  resolve, excluded queue, entities, change feed, corrections, rankings,
  snapshots, capitalization, history and coverage) and the corrections
  intake. Each route has a request and its response. The section also
  describes the envelope, typed errors, `as_of`/`known_at`, pagination,
  caching, and the rule that unknown values are `null` with a reason, never
  `0`. Counts are of catalogued subjects, not of the whole market.
- `test/api-contract.mjs` replays every `/api/v1` example through the real
  router, on a synthetic registry rebuilt for each request and at a fixed
  clock. On top of the existing shape checks, it requires:
  - exact values for the fields an integrator branches on;
  - strict nulls;
  - the v1 envelope;
  - an example for every `V1_ROUTES` row;
  - the cache headers the page promises.

  A request example may now carry a body, and a `// 503 — storage
  unavailable` example is replayed against unreadable storage.
- New `test/lib/v1-world.mjs`: the synthetic world from `test/v1-payloads.mjs`,
  moved into a module so it can be shared.

## Unreleased — Liquidation cascade research prototype on fixtures (#509)

Research tooling only. Nothing is served, scheduled, stored or shown, and every
input is synthetic. Figures are scenario results for stated inputs, not
forecasts or probabilities.

- A specification and prototype extend the #509 reference case (#704) to
  several lending markets that share one collateral depth ladder and one mark.
  The liquidations' own sales move the mark, and depth refills at a stated
  rate. With both at zero and one market, it reduces to the reference case.
- Each market's result splits into a direct part (the market run alone) and an
  indirect part (through the shared depth and mark), and the parts sum exactly
  to the joint result, so nothing is counted twice.
- Ablations compare the model with the single-step baseline. Ranges over
  stated parameter bounds use the stress lab's result shape, and are withheld
  when any point in the grid abstains.
- An independent Python calculation agrees exactly with the prototype on every
  fixture and on seeded cases.

## Unreleased — Security and trust register, outside-service disclosure gate, and error-text hardening (#541)

No page is published yet. That needs the owner's attestation and a recorded
security review of the text.

- `_data/trust_register.json` holds the trust page's statements, the
  confirmation rows behind each one, and the processor list.
  `scripts/trust-register.mjs` checks it, and `test/trust-register.mjs` runs
  the check (50 checks).
  - The build check fails when a processor has no purpose, a statement has no
    confirmation row, an owner attestation is past its review date, or a
    footer link is empty (the four #541 fixtures).
  - It also fails on certification, audit, uptime, compliance, encryption or
    isolation wording, and on internal names.
- **Every outbound call in the Worker** (39 call sites) and **every external
  origin in the browser's Content-Security-Policy** (12) must map to a listed
  processor. Every literal host in `worker/` must be a processor host or a
  listed link. Adding a new third party without listing it fails the test.
- Re-deriving the list from the code found services that S15's draft did not
  list: Telegram (alerts), GitHub (the in-app issue form, whose reports are
  public), and the static CDNs. The check also confirms The Graph is not
  called.
- privacy.md section 5 differs from the processor list. The differences are
  recorded in a list that can only shrink. privacy.md itself is unchanged,
  because it is legal text (#544).
- `docs/trust/confirmation-record.md` is generated from the register. The
  test fails if it is out of date.

Security fixes found while listing outside services:

- **Billing checkout and portal** (`worker/handlers/billing.js`): when Stripe
  refuses a request, the signed-in caller gets only `stripe_checkout_failed`
  or `stripe_portal_failed`.
  - Before, the response carried Stripe's own message. That message can name
    customer and price identifiers, and for a rejected key it quotes the key
    in masked form.
  - The log line now records only Stripe's status, type and code, so the
    message is kept out of the logs too.
- **`test/error-exposure.mjs`** (18 checks) lists every place in `worker/`
  that puts exception text into a response (CWE-209), with who can receive it.
  - A new place fails. A fixed place must be removed from the list, so the
    list only shrinks.
  - 12 public places remain, all in `worker/index.js`, including the top-level
    catch that S12 recorded (#944). Their fixes are requested from S03.
- **In-app issue reports:** `worker/lib/report-issue.js` builds the GitHub
  issue payload. Only the title and body come from the reporter:
  - labels come from a fixed list;
  - the page, wallet and user-agent fields cannot inject markdown, and the
    wallet is marked as not verified;
  - mentions are defused;
  - GitHub's response text is not returned to the caller.

  `worker/index.js` `handleReportIssue` uses it (wiring applied 2026-12-18).
  `test/report-issue.mjs` has 36 checks; the router checks drive the real
  handler and fail if it stops using the lib.

## Unreleased — Workflows: dependency-review-action v5 (#976, #574)

- Dependency review moves from v4.9.0 (Node 20) to v5.0.1 (Node 24). Its
  inputs are unchanged and the failure threshold stays `high`.

## Unreleased — Workflows: upload-artifact v7 in the Pages workflow (#975, #574)

- pages.yml's five uploads move from upload-artifact v4 (Node 20) to v7.0.2
  (Node 24), matching the other workflows and its download-artifact v8 pair.
  Uploads stay zipped and still report the artifact id that the credentialed
  jobs check before uploading to Cloudflare.

## Unreleased — Independent oracle for the validation math (#248, #249, #251)

Verification only. No product claim, displayed number, route or model changes.

- New suite `s28-validation-oracle`. It re-derives these from the written specs and agrees exactly on seeded synthetic cases:
  - concordance;
  - Spearman correlation;
  - lead-time quartiles, missed events, false alarms and censoring;
  - peg-loss, drawdown and liquidity-shock labels;
  - the volatility baseline;
  - walk-forward event attribution.
- Ten divergences from the specs and two open questions are recorded for their owners. Each one is pinned to `docs/verification/s28/evidence-records.json`. Among them:
  - a missing price is labelled as a peg loss or a 100% drawdown;
  - abstaining before an event removes the event from the walk-forward counts;
  - the comparison counts unresolved horizons as non-events;
  - the comparison checks its minimum on decision rows rather than distinct, paired events.

## Unreleased — per-leg netting amounts at publication (#164)

Owner decision (15 Dec 2026): each netted leg records its own amount, so netted rows can be published and replayed.

- `worker/lib/cohort-selection.js`: the per-leg contract (`NETTING_CONTRACT_VERSION` 1.0.0).
  - An `inputs.netted` entry with `supply_obs_id` is an amounted leg: `{supply_obs_id, amount_base, decimals, chain, reason, counted?}`.
  - Counted supply is the gross supply minus the uncounted legs, in exact integer arithmetic at the larger scale. The cap is recomputed from it.
  - The worksheet reports `netting_applied`: the gross amount, each leg (amount, chain, source, `observed_at`) and the counted amount.
  - Seven `netting-*` refusal reasons.
  - Entries without amounts keep the earlier behaviour (the cited supply must already be net).
- `worker/lib/rank-snapshot.js`: `loadCitedObservations` also loads the legs' supply observations, in chunks of at most 90 ids.
- `test/rank-snapshot.mjs`: 14 new checks (148/148). A controlled regression that drops the subtraction fails 6 of them.
- Docs: `docs/data-contracts/capitalization.md` "Netted rows".

No migration, no change to `test/run.mjs` or `worker/index.js`, and no change to the snapshot hash or the row schema.

## Unreleased — Usage and AI costs screen behind pro_shell (#860, #856, #861)

Simulated data only. The page makes no request and reserves, charges or collects nothing. It is off by default (`pro_shell`).

- `dashboard/usage.html` with `assets/js/pro/usage-app.js` and `usage-view.js`: plan rights apart from AI charges, a quote with an estimate and a hard maximum, explicit acceptance (tick box, no double submission), a receipt, a monthly statement with CSV, a personal ceiling, and the weekly review with its own ceiling, pause, reconfirm and cancel.
- `scripts/usage-sample.mjs` generates `assets/js/pro/usage-sample.js` from the real contracts; `--check` fails when they differ.
- An unknown amount shows "Unavailable", never zero. A report viewer sees no financial detail.
- `_data/nav.yml`: one Pro sidebar entry. `test/site-build.mjs` and `test/pages-router.mjs`: 30 dashboard pages.
- Tests: `test/pro-usage.mjs` (43 checks) and `test/pro-usage.cjs` (42 browser checks), both deferred in `test/manifest.json` until the runner lists them.
- Design evidence: `docs/design/usage-856-861/`.

## Unreleased — Metered AI ledger: acceptance, ceilings, immutable prices, reconciliation (#858, #856, #857, #859, #860, #861)

Fixtures only. Nothing here binds a Durable Object, calls a model, charges, collects or changes a price. Every route stays `qualified: false`.

- S15's usage modules (#856–#861) are now on main: plan rights that keep Pro
  reporting at zero AI, Workers AI receipts, the per-payer Durable Object,
  settlement, the quote/receipt/statement builders and recurring reviews.
- No AI hold without an explicit acceptance of the exact price shown
  (`worker/lib/price-acceptance.js`).
- Members can set their own monthly AI ceiling. Each recurring review has a
  separate monthly AI ceiling; when it is spent, the AI section is skipped and
  nothing is charged.
- Price-book revisions are immutable. Usage that names no revision is no
  longer charged.
- Provider usage is reconciled against customer receipts
  (`worker/lib/usage-reconcile.js`). Any difference freezes paid dispatch.
- A per-run cost model (`worker/lib/usage-economics.js`) leaves unpriced
  infrastructure as unpriced rather than guessing it.
- Invariants and their checks: `docs/data-contracts/usage-ledger-invariants.md`.

## Unreleased — Plan comparison and account states for Pro reports (#817)

Behind `pro_reports` and `pro_shell`, both off. Synthetic billing records only. No checkout, no price change, no billing call.

- On the pricing page and the workspace Plan tab you can compare any two plans
  side by side. The comparison fits a 320 px screen with no scrolling and no
  word split across lines. It comes from the same capability rules as the
  full table, the New report button and the server check.
- The account panel now shows renewal (renews, ends after a cancelled renewal,
  ended), restoration after a lapse, an expiring trial, and seats (in use,
  full, over, unknown). Seats never decide whether you can make your own
  report.
- Assistant (AI) usage has its own line, apart from the report entitlement.
  Reports never use AI. Usage beyond the allowance shows its cost as unknown,
  not zero, until a unit price is on record.
- A missing or unreadable plan record is shown as Unknown and no longer throws.
  New report work pauses. Local files stay available.

## Unreleased — Account center: currency on return, data rights, team, notifications and company sign-in (#816)

Behind `pro_shell`, off. Synthetic data only. Nothing is sent, deleted or switched on.

- When you come back to a view saved in another currency, values show only
  with a rate dated within the last 24 hours. Otherwise they are withheld and
  the currency label stays as it was. They are never shown in USD under
  another label.
- Deletion receipts read the answer the existing `POST /api/account/delete`
  gives. Finished, kept under a retention rule, did not finish (207) and
  unavailable are separate states. A receipt lists what was removed and what
  was kept, until when and why. It links to the issue form. It never says a
  downloaded file was deleted.
- Team members are listed with their roles, removed and invited states, and
  seats. Only owners and admins see full email addresses.
- The assistant-written digest follows the AI permission. Withdrawing AI
  leaves the other notification channels as they were.
- Company sign-in shows a readiness checklist only. It is never switched on
  from here, and an owner who can sign in by email code is required as the
  recovery path.

## Unreleased — Challenge a figure, blind review and corrected report, on fixtures (#752)

A research prototype behind the `challenge_journey` preview gate. Simulated data only; no route, notice or deletion is live.

- A recipient of a dated Pro or advisor report can challenge one figure or one
  wallet association in the exact version they hold. A repeat submission
  returns the same case. Their case status never shows reviewer identity,
  private notes or another book.
- Two reviewers seal judgments without seeing each other's. A conflict
  recuses and returns the case for assignment. Insufficient evidence, no
  judgment, disputed and publication pending are separate states. An edit
  after approval stops the approval from publishing.
- A correction links the original and the replacement both ways, lists what
  changed and what still stands, and is told apart from a later event.
  Revoked or restricted access gets a minimal status. No text claims that a
  downloaded copy was deleted.
- Report history, the HTML page and print show the same version status line.
- Revocation and restore are synthetic inputs until #751 lands.

## Unreleased — Phone boards for settings, consent and model review (#735, #740)

Research prototype only, on simulated data. Nothing here is product code.

- New 390 px board `pass3/I20Settings` (#735). It covers the seven settings
  checks that only had a desktop frame: wallets, privacy, display currency,
  invitations, consent receipts, export, and correction or deletion. A
  missing or stale exchange rate keeps amounts in USD, labelled USD.
  Device-only, queued-offline and synced changes are listed apart. An
  expired invitation or a full team shows nothing from the book.
- New 390 px board `pass3/M25Review` (#740). It covers backtests, cohorts,
  exceptions and rollback. The candidate model is shown beside the approved
  one. A proposer pressing approve on their own release or rollback is
  refused and logged.
- Every state of both boards opens with `?scenario=`. Coverage3, the coverage
  map and the pass 3 hub are updated: 132 of 203 checks now have phone and
  desktop frames, up from 122.
- New browser check `test/prototype-713-p20-p25.cjs`, 52/52 in emulation.
  The record is in `docs/handoffs/2026-12-17/design-p20-p25-phone.md`.

## Unreleased — Test shims: KV expiry, batch atomicity pinned, cron completion vs invocation, D1 delivery order (#142, #82, #197)

- `test/d1.mjs` KV now honours `expirationTtl` and `expiration` against an injectable clock (`new KV({ now })`, default `Date.now()` read per call): an expired key reads as missing and is left out of `list()`, which now reports each live key's `expiration`. Values stay plain strings in `.m`.
- New deferred suite `test/shim-semantics.mjs` (29 checks): D1 `batch()` all-or-nothing on UNIQUE, FOREIGN KEY and CHECK failures at any position, no open transaction after a failure, concurrent batches do not mix; KV expiry at the boundary; a D1 + KV fixture through `worker.fetch` with an expired and an unexpired rate-limit bucket; an inventory that classifies every KV fake under `test/`.
- New deferred suite `test/cron-completion.mjs` (12 checks): through `worker.scheduled`, a tick where one retention-prune sub-task fails records the invocation and its finish as `failed` and leaves `last_success_at` (jobSummary and job-lag) at the previous healthy tick; invoked-never-finished, `partial` and `skipped` runs are never completions.
- New deferred suite `test/write-order-d1.mjs` (8 checks): on the D1 observation store, reversed and shuffled delivery leave identical rows and the same latest value (by effective time); replaying the whole sequence adds no row; a repeated attempt id adds no attempt.

## Unreleased — Evidence modules refuse plugged ledgers, sign errors and unknown provenance (#747, #750, #772, #773, #826, #828)

- Lending ledgers no longer reconcile when the gap is closed by an oversized
  rounding, a negative fee, a misspelt movement direction or a receipt used
  twice (#747).
- A health factor is withheld, not published, for negative debt or
  collateral, or for a threshold written as a percent (#750).
- A challenger ranking is not robust when scenario values are missing. A
  tie is reported as a tie (#772).
- A second observation with no known upstream source does not count as
  independent corroboration (#773).
- A position reported twice with different amounts leaves the overlap
  unresolved, whatever the order of the reports (#826).
- A NaN or negative circulating supply yields no rank. Equal
  capitalisations share a rank despite rounding noise (#828).
- A new suite, `test/evidence-oracles.mjs`, recomputes each issue's stated
  figures with its own exact arithmetic. Synthetic fixtures only.

## Unreleased — Wallet-feature purpose policy fails closed on malformed grants and inherited names (#745)

- A grant whose subject set is not a list, or a grants context that is not a
  list, is now denied with `no_authorization_decision`. Before this change,
  `decide()` threw an error.
- A purpose or action named `__proto__`, `constructor`, `toString` or
  `hasOwnProperty` is now `unknown_purpose` or `unknown_action`. It used to be
  reported as a disabled purpose. The audit record stores `unknown` in place
  of the name.
- The permitted-fields and retention table is frozen at every level, so a
  caller cannot add a field or lengthen retention at run time.
- Fixtures only. The policy is still not wired into any handler (#239, #156).

## Unreleased — Outcome cohort: no rate before review, reviewer labels reconciled, observed-only means observed (#748)

- A cohort that meets its support rule is `eligible_for_review` with its
  counts only. The probability is withheld until the calibration review
  approves it.
- Reviewer final labels must agree with the ledger outcomes they adjudicate.
  Any mismatch blocks calibration as `adjudication_not_reconciled` and is
  listed row by row.
- A cohort with observed and unresolved rows is mixed evidence. It is no
  longer labelled `observed_evidence_only`.
- The residual checks from 2026-12-16 are applied: the plan must match its
  sealed registration, and a position with a missing status stays in the
  population as `unknown`.
- Synthetic fixtures only. No empirical benchmark is complete, and no
  reviewer has adjudicated real labels.

## Unreleased — Independent verification record S18 (#803, #871, #821, #823, #808, #794, #873)

Verification only. No product behaviour changes, and nothing is enabled.
Every input is synthetic.

- A third review-interchange consumer, written from the contract alone, matches
  the answer key. Differential cases show that the two existing consumers
  promote a notification of unknown kind, and pass on a restricted record's
  `"0"` as zero. Under #803 both are critical, so the integration stays blocked
  (#803).
- An exact-arithmetic oracle confirms every Pro report health factor, buffer,
  LTV, subtotal and flow figure across JSON, CSV and print. At an exact
  rounding tie, the loan-health page and the Pro report round the displayed
  health factor differently (#871).
- Probes record fail-open behaviour in the research evidence register, the
  permitted-use matrix and the diligence annex. None of the three is used in
  production (#821, #823, #808).
- Draft release rows for #873: all untested, none released.

Record: `docs/verification/2026-12-18-s18-independent-verification.md`.

## Unreleased — Lending pilot fixtures and the source activation packet (#712)

Offline modules and suites for the five Cloudflare qualification items that
PR #884 does not build:

- an Aave replay from a pinned manifest (#790);
- shared repricing compared with periodic alerts on one fixture (#792);
- a preregistered outcome cohort study (#794);
- a Morpho market and vault look-through (#795);
- hub/spoke and hooked-pool topology with per-deployment admission (#796).

The Aave and Morpho fixtures are reconciled against independent Python
references.

Also added:

- `docs/decisions/source-activation-packet.{json,md}`, the owner decision
  packet for #195 and #785–#787. It lists 13 decisions, the evidence for each
  of the 25 network decisions, the Gateway gates, the pinned-read assumptions
  and the assurance levels.
- A gate that keeps reachability separate from permission to use and
  redistribute data.
- Independent probes for the #884 fixtures.

No source is enabled, nothing is purchased, and no setting, secret or route
changed.

## Unreleased — Portfolio membership and proof of control on D1 (#973, #844, #846)

Migration `0056_portfolio_membership.sql`, additive. Nothing is wired to a
route yet (the authenticated endpoints are #847); no flag changes.

- Membership changes for a portfolio are stored as an append-only event log.
  Each change names the version it was made against; SQL lets exactly one of
  two stale editors write, and the other gets `409 stale_version`.
- A watched or imported address never records control. A client cannot
  claim proof: control is recorded only from a stored, unexpired, unused
  proof for the same book, account, purpose and membership generation.
- Proof challenges are one-use and expiring. Of racing completions exactly
  one gets an outcome. A removal or relink spends every pending challenge for
  that account in that book only. Contract and delegated accounts stay
  unverified without an admitted exact-chain state read; no network is ever
  defaulted.
- Every removal is also written to a log that is not keyed to the portfolio
  row, so a book restored from a backup is reconciled and a revoked link
  does not come back. Deleting the user deletes the log.
- A request that carries a private key, seed phrase or mnemonic is refused
  before anything is read or stored. No signature is stored.

## Unreleased — Browser client and export acceptance gaps (#538, #222, #124)

- `assets/js/api-client.js` (item 38): a replaced request never surfaces its answer.
  - `latest()` turns a late success from a replaced call into `aborted`.
  - `get()` returns `aborted` when the caller aborted while the body was being read, or while a fixture was resolving.
  - Before this change, a fetch that ignored the signal, or a slow fixture, delivered the stale answer last and successfully.
- `assets/js/research-export.js` (items 46 and 48): the CSV now has an `export` section with `export_version`, `demo`, the demo `notice` and `licence_register`. A CSV read on its own now says what it is and whether it is demo data. Before this change, the demo marker was in the JSON only.
- `test/direct-fetch-baseline.mjs` (item 39):
  - Every remaining direct `fetch()` file names a documented reason category: credentialed, mutating, legacy_unversioned, external_or_static or migrate.
  - A signed-out `/api/v1` GET must be filed as `migrate`. Today those files are `research-source.js` and `registry-record.js`.
  - The scan now covers inline `<script>` in tracked HTML. Four sites are baselined, including the trust page's `/health` probe.
- Tests:
  - `test/api-client.mjs` 54/54, with 2 new stale-response checks;
  - `test/research-export.mjs` 33/33, with 5 new checks for CSV identity, the demo marker, LF/CRLF escaping and 42-digit precision;
  - `test/direct-fetch-baseline.mjs` 4/4.
  - The client and identity checks fail on the previous code. The escaping and precision checks pin behaviour that was already correct.

## Unreleased — A correction notice is bound to one approved version; regeneration refuses incomplete inputs (#750, #234)

- Regenerating a stored report whose recorded inputs are incomplete now
  answers `409 inputs_incomplete` and names the missing inputs, instead of
  rendering from a partial set. A lookthrough's price snapshot counts as an
  input that must still be retained (#234).
- A corrected report's status names the input version that was challenged
  and, where recorded, its replacement, the correction case and the decision
  (#234, #752).
- A correction notice issued with its review panel is refused unless that
  panel approved exactly the version being published; an edit after approval
  leaves nothing to publish (#750).

## Unreleased — Due evidence and expiring overrides reach the review queue every day (#235)

- A daily job, `review-queue`, now puts records that need a reviewer into the
  review queue:
  - an inclusion decision past its review-by date;
  - an override whose evidence is past its review-by date;
  - an override that expires within 14 days, while it still applies.
- Each cause is raised once. An item a reviewer has resolved or dismissed is
  not reopened the next day. A new review or expiry date is a new cause.
- Items and their history are stored by migration `0053_review_queue.sql`.
  Until that migration is applied, the job records that it skipped and
  writes nothing.

## Unreleased — Rank changes name their cause; backfill findings separate gaps from restatements (#165, #145)

- Comparing two rank snapshots of a cohort now says why each rank moved:
  - a changed price;
  - a changed supply;
  - an eligibility change (the asset entered or left the ranking);
  - a policy version change;
  - displacement (another asset moved past it).
  A change that none of these explains is reported as unattributed. It is
  never silently accepted.
- A backfill's findings now mark each one as `missing` (a page recorded as a
  gap, with its reason) or `restated` (a stored value that has a later
  revision, with every revision listed). Nothing is overwritten.
- The capitalization scenarios now include one dataset where duplicate
  tickers and a stale NFT floor occur together.

## Unreleased — Operational alerts name an owner and a first recovery step; divergence records what it compared; restore drill times each data class; support delivery list hides secrets (#148, #201, #531, #759)

- Each scheduled-job status (#148) now carries the owning issue and, when it
  raises a warning, a recovery action for that state. Delayed work (runs
  succeed, backlog too old) and failed work (runs fail) keep separate states,
  separate wording and separate actions.
- A source-monitor incident notice (#201) names the monitor's owning issue
  and the first step for its state.
- A diverging source now records which two sources were compared, each value
  and when it was observed, and the gap between the observations. Values
  observed more than one interval apart are flagged.
- The admin alert-deliveries list no longer returns the tenant's alert
  content. It shows only a masked destination: the origin of a webhook URL,
  the first character and domain of an email, and the last four digits of a
  telegram chat. A URL in an error message is cut to its origin. Replay still
  sends to the full destination, read on the server.
- Each release-gate hold (#759) carries its expected response: whether
  publication or the release is held, the first action, and the owner.
- The local restore drill (#531) reports verification time for each data
  class it exercises, and names the classes it does not exercise as
  unmeasured. These are fixture timings, not recovery-time objectives.

## Unreleased — abstention caching and Pages validation (#551, #552)

- Cache labelled protocol abstentions for five minutes in a separate namespace, preserving HTTP 502 for unavailable inputs and leaving scored/last-good data intact. Wallet abstentions retain their 120-second default. The three call sites stay in `worker/index.js`; the entry-file ratchet records 3343 lines and 78 functions (#532).
- Require wallet sign-in to be enabled on the Pages auth probe. The smoke matrix checks no-store and pairs unbound HEAD refusals with same-path GET proof.
- Record the owner-confirmed shared-SHA default and explicit Worker-revision override.

## Unreleased — Flow explorer and news evidence on fixtures (#852)

Covers #849–#861. Behind `pro_shell`, which stays off. Everything runs on
simulated data: there is no feed, no remote browsing, no inference and no billing.

- New flow explorer at `/dashboard/flows/` (#852). It filters by wallet, date
  and asset, and the filters are kept in the URL. A swap shows as one row,
  with its pool legs as detail. A one-wallet view explains why a transfer
  changes class there; the book's membership does not change. An evidence
  drawer shows the receipts behind each row. You can compare with a
  superseded revision, and add the flows to a local report.
- Flow reconciliation quarantines incomplete movement records instead of
  dropping one as a duplicate. It also matches checksummed member addresses
  (#849).
- The joint shock now shocks debt as well, and lists positions it cannot
  value as exclusions instead of failing (#851).
- New news and governance evidence modules (#853–#855):
  - each source is admitted for specific uses, and removing a source keeps
    its items out of later exports, recaps and model contexts;
  - copied reports count once, and observations taken over different windows
    or from different source families are never averaged;
  - claims are mapped to holdings, with each holding counted once, and a rumor
    never changes a health factor.

  The **News impact** tab on Dossiers shows this, including a no-news state.

## Unreleased — Incidents and research sections can be added to a report (#811)

Covers #808–#815.

Behind `pro_shell` and `pro_reports`, both still off. Everything runs on simulated fixtures.

- An alert case can be added to a report from the risk inbox. The report keeps
  the original time and evidence, every replacement, gap and false recovery,
  the assignment and any blocked delivery. It is frozen in the revision and
  appears the same way in the print preview, CSV and JSON (#811).
- New `/dashboard/dossiers/` screen with three tabs: protocol dossier (#813),
  asset-class sections (#814) and look-through exposure (#815). Each tab can
  add its section to a report.
- A failed sign-in, a rejected watch, a dismissed onboarding dialog and Back
  from a report draft all return to the route and filters you started from.
  A rejected watch now gives its reason in words and puts focus back on the
  address (#809).
- The diligence annex (#808) is in its own pull request and is not part of
  this change. Reports still work without it.

## Unreleased — Route weight checks in CI; research pages stop jumping when data arrives; proposed budgets (#537)

- `test/perf-baseline.cjs` runs in the CI browser job. It fails when the
  chart library is requested on a route that draws no chart, or when a route
  asks for a third-party host not listed in `test/fixtures/perf-hosts.json`.
  Its regression fixture is an injected third-party script.
- Fixed: the research index, asset detail and comparison pages moved by
  0.40–0.58 of the screen (cumulative layout shift) when their data landed.
  Measured after the fix: 0.02–0.09 at 1280px and 390px. The pages now
  reserve one screen, the index filters appear with the first answer, and the
  asset page stays busy until its content is written.
- Fixed: a hidden, empty status strip drew a bordered box on the research index
  while loading and when the data was unavailable.
- Added: per-route budgets for weight, requests, layout shift and the "good"
  timing thresholds, set from a measured run (`test/fixtures/perf-budgets.json`,
  `docs/validation/perf-budgets.md`). A heavy-script fixture checks the
  evaluator on every run.
- Changed: the owner approved the budgets on 2026-12-18. A route over its
  budget now fails the CI browser job; a legitimate rise updates that route's
  budget in the same PR, with its reason.

## Unreleased — Every route is reachable or unlinked on purpose; index search contract tested (#536)

- `test/nav.mjs` now fails when a non-admin dashboard or research page is
  neither in the sidebar nor in a register that says why and which file links
  to it. The named file is checked for the link. Four routes are reached
  only by a direct link today: the states gallery, portfolio import, and
  the reviewer incident and report pages. They are listed as known gaps for
  the #536 navigation map.
- `test/research-index-a11y.cjs` checks the index search at 1280px and 390px.
  It runs by keyboard, announces the match count, never opens a match for
  the reader, and every result shows its type and identifier.

## Unreleased — Shared table checks run on every change; watchlist caps keep every digit (#535)

- `test/data-table.mjs` and `test/table-markup-baseline.mjs` now run in
  `npm test`, and `test/data-table-a11y.cjs` runs in the CI browser job. All
  three were in the repository but ran nowhere.
- The asset watchlist formats circulating cap with the shared table
  formatter instead of `toLocaleString`, which rounded the API's decimal
  string to three places. The watchlist suite checks that one asset's cap
  reads the same on the watchlist, the public index and the comparison.

## Unreleased — Score trend: a stretch with no snapshot is a break in the line (#534)

- The wallet score trend used to draw two snapshots ten days apart as one
  ordinary step. Such an interval now plots as a break labelled "no snapshot
  (N days)", appears as its own row in the data table, and is counted in the
  chart's summary sentence.

## Unreleased — Browser acceptance matrix runs in CI (#139)

- The 390px, 200% zoom, keyboard, deep-link, state and chart matrix now runs
  on Chromium in the browser job, on the default site and, for the research
  views, on the `research_entry` rehearsal copy. Any failure not listed as a
  linked known deviation fails the job, as does Chromium not running (#140).
- Measured locally: about 140 s for the default views and 90 s for the
  research views.

## Unreleased — Watched wallets and wallet overview: a failed read says Unavailable or Partial, never empty, $0 or "no activity" (#138, #226)

- `/dashboard/watchlist/` showed "No watched wallets yet" when `GET /api/watched-wallets` failed (500, 503, a body without `entries`, or a network error). It now shows an "Unavailable" alert that says the list is not empty, with a keyboard-reachable "Try again". A real empty list, a never-scanned wallet ("no scan yet") and the signed-out prompt are unchanged. `test/states-a11y.cjs` covers each case at 390px, 1280px and 200% zoom; 30 of its new checks fail on the previous page.
- `/research/watchlists/` linked the unbuilt `/dashboard/watchlist.html`; it now links `/dashboard/watchlist/`, and `test/site-build.mjs` no longer allows any dead internal link.
- When every chain fails, Portfolio Value, Open Positions and Active Alerts
  read "Unavailable" instead of "$0.00" and "0". With 2 of 5 chains failed the
  value carries "Partial · 2 of 5 chains unavailable"; a verified empty wallet
  reads "No holdings".
- The stats row is `aria-busy` while loading, and no card is left on its
  placeholder dash afterwards. Watched Wallets says Unavailable or Signed out
  when the quota call fails.
- An unreachable alerts backend no longer counts as zero alerts.
- When the score service and the chain reads both fail, the credential says
  "Score unavailable" instead of "this wallet has no on-chain activity".
- The score trend note uses the shared Unavailable state when the chart
  cannot be drawn.
- The pull-request template points contributors to `docs/state-vocabulary.md`.
- When `/api/portfolio` fails, the on-chain fallback returns a snapshot marked
  `partial` instead of throwing on an undefined variable, so the overview can
  say the data is partial rather than show an error or an empty wallet.

## Unreleased — Organisation assurance panel prototype (#822)

- `prototype/risk-pro/assurance.html` is generated from `worker/lib/risk/tenant-assurance.js` on a two-tenant synthetic store. It shows:
  - role reviews;
  - sign-in and region, with unsupported options disabled;
  - the cross-tenant separation matrix over five channels;
  - key rotation and restore;
  - the portable export with exclusions;
  - the offboarding checklist;
  - states for export progress, failed verification with retry, retention hold, revocation and empty.

  No key material or digest is embedded.
- Browser checks at 390, 320 and 1440 px cover keyboard use, reflow, retry, revocation and the denied role. A shared grid rule stops wide tables from widening the page.

## Unreleased — Validation residual checks: denominators, frozen calibration rule, shock membership (#772)

- `scripts/validation/outcomes.mjs` `warningMetrics` returns `denominators`. Each rate names its numerator and denominator: `missed / events` and `false_alarms / warnings` (#249).
- `scripts/validation/rare-event.mjs`: `preRegister` requires a `calibration_rule`. `registeredCalibration` calibrates under it, and `decisionRecord` refuses a result calibrated under any other rule (#772).
- `validation/lib/invariants.js` adds `accountedRanking` and `checkShockMembership`. Under each market shock, every cohort member is ranked or abstains with reasons. Members cannot silently disappear, be added or be counted twice (#250).
- Applied the reviewed #907 residual patch for #801–#808, #824 and #830–#831.
- `scripts/verification/validation-probes.mjs` runs the 50 residual checks. The record is in `docs/verification/2026-12-16-validation.md`, and the risk records gained sections on limitations and unverified claims.

## Unreleased — Risk completeness, claims, ledgers and validation studies (#760)

Covers #760–#773, #783, #784, #801–#808 and #821–#831.

- Wallet scans write to `health_scores` only when complete (default chains, no failed input). Filtered or interrupted scans are answered with a `scan_scope` and change neither the badge, the history nor the rescore watermark (#760). `test/causal-outage.mjs` and `test/wallet-score-inputs.mjs` now score default-scope scans.
- Exact-rational risk modules under `worker/lib/risk/`, each with its own contract:
  - scenario inputs, liquidation replay and governed change (#761–#763);
  - redemption dossiers, bridge ledger, cash allocation and performance ledger (#764–#767);
  - LP, staking, vault waterfall and synthetic leverage (#768–#771);
  - Pro report sections (#783, #784), exit depth (#825), mandate editor (#827) and dated FX treasury (#829);
  - tenant assurance (#822), review telemetry (#802), explanation evaluation and the research assistant (#804, #806), surface parity (#807) and the diligence annex (#808).
- Validation harnesses under `scripts/validation/`: rare-event and alert-bias studies (#772, #773), the evidence register (#821), permitted use (#823), rating stability (#824), as-known replay (#826), rank stability (#828), willingness-to-pay (#801), the mobile study (#805), and pilot and renewal economics (#830, #831). Two independent consumers reconstruct the review interchange fixture (#803).
- Research prototypes in `prototype/risk-pro/` (noindex, no network) for #783, #784, #805–#808, #827 and #829, with browser checks for reflow, keyboard use and recovery.
- Owner-only steps are listed in each `docs/validation/risk/` record. They include recruitment, offers, model runs, independent sign-offs, migrations and production wiring.

## Unreleased — Recorded datasets carry their provenance; seeded property tests (#199)

- `scripts/record-dataset.mjs`: a recorded manifest now names `source` (the
  hosts read, from credential-free request identities), `captured_at` and
  `permitted_use` (the fixed text for its licence class).
- `test/lib/replay.mjs` `verifyDataset()`: refuses a recording missing any of
  the three, and a synthetic dataset without its generator seed.
- `test/lib/seed.mjs`: seeded randomness for property tests, with a
  `TEST_SEED` override and failure details that name the seed and the replay
  command. `test/ids.mjs` uses it; its stream is unchanged.
- `scripts/verification/test-infra-probes.mjs` and
  `docs/verification/2026-12-16-test-infra.md`: independent probes for the 20
  test-infrastructure items of #199, #206, #556, #568, #579, #580 and
  #593–#598, run on main and on #696 and #698.

## Unreleased — Tail-risk compute record: fit time and memory per asset (#511)

- `scripts/validation/tail-risk-compute.mjs` measures each of the nine tail-risk methods, and all of them together, on four synthetic assets of 1000 returns. Each row gives the median and maximum fit time, the heap allocated, the heap retained, and the process peak RSS. The record names its runtime and venue: offline tooling, not measured on Workers, no #202 row needed.
- `docs/models/tail-risk-compute.json` holds the record. `test/validation-tail-risk.mjs` refuses one with a missing row, no venue, or no exposed GC. The compute note in `docs/models/market-tail-risk.md` links it.

## Unreleased — Loss-event dates must be real calendar dates (#507)

- `taxonomyChangelogProblems()` reports `invalid_date:<version>` for a
  changelog entry whose date is present but is not a real date. An empty
  date is still reported once, as unattributed.
- Loss-event dates no longer accept impossible days such as `2026-02-30`,
  which `Date.parse` silently rolls over to March. This applies to the
  record, review and timeline fields as well as the changelog.
- The day is checked from the year, month and day digits against that
  month's length, leap years included. A valid end-of-day time such as
  `2026-01-01T24:00Z`, which `Date.parse` moves to the next day, is accepted.

## Unreleased — Residual class-evidence checks for RWA, NFT, derivative and stablecoin models (#171)

Covers #171, #172 and #187–#192 with synthetic fixtures only. Nothing is published, served or deployed.

- New `test/class-evidence-residual.mjs` runs 49 probes against the class
  models and cohort transforms. It lists 18 known gaps and fails when an
  unlisted gap appears or a listed one closes.
- New class evidence map at `docs/validation/class-evidence/2026-12-16.md`:
  a verdict, source and remedy for each of the 50 checks.
- Patches under `docs/validation/class-evidence/patches/` for files owned by
  open PRs (#704, #933, #878). They cover the following:
  - legal priority, instrument and custodian made visible;
  - attestation type and period;
  - evidence without a reviewer not read;
  - review state of excluded NFT collections;
  - leverage basis, staking and bridge edges, and LP valuation source;
  - peg window, reserve period and scope, and oracle dependencies;
  - as-of steward evidence in cohort replay.
- New `docs/methodology/nft-indicative-cohort.md`, the file #172 names. It
  defines eligible supply and the stale rule; the floor budget is still unset.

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

## Unreleased — S07 read API v1 payload schemas (#166)

Schemas and tests only; no runtime, migration, `test/run.mjs` or
`worker/index.js` change.

- **Closed `$defs` for the cap and ranking reads:**
  `docs/data-contracts/schemas/read-api-v1.schema.json` adds `rankingRow`,
  `capitalizationDetail`, `historyPoint` and `correctionEntry`, built from
  `decimalString`, `capValue`, `rankStatus` and `observationSummary`.
  The nft cohort uses `indicative_value` instead of `circulating_market_cap`
  on the row, the capitalization detail and each history point (#172).
  Exactly one of those keys is accepted.
- **Validation:** `test/v1-payloads.mjs` checks every pinned rankings,
  capitalization, history and corrections payload against those definitions.
  It requires 10 mutated copies to be refused and the schema enums to equal
  `ROW_STATUS`, `CAP_STATUS` and the corrections constants. The validator is
  `test/lib/schema-lite.mjs` (`allOf`, `oneOf` and `not` included).

## Unreleased — Regenerate a report from its stored inputs and verify it (#234)

- `worker/lib/report-regenerate.js`: `regenerateSnapshot(record, deps)` rebuilds a record's typed snapshot from its stored identifiers only, through the producer that made it: an `asset` report through research-export (`build`) from the stored published snapshot and the licence register stored under `registry_version`; a `portfolio_exposure` report through the #120 RWA report builder from stored holdings and module snapshots. Other report types answer `unsupported_kind`. A missing stored input answers `input_missing` naming it; a store that answers with another snapshot, register or model version answers `input_mismatch`. Current data is never used in their place.
- `regenerateAndVerify(record, deps, { artifacts })` recomputes the content hash, compares it with the stored hash (`verifyStored`, `verifyRegeneration`), re-renders every format and compares each stored artifact byte for byte (`verifyArtifact`), with per-format field differences.
- `test/report-regenerate.mjs` (41 checks, offline, on the committed Aurelia research fixture): two regenerations byte-identical with the stored hash; pruned snapshot or register gives `input_missing`; a changed register version or register content, a tampered artifact and an altered stored record give a mismatch with the differences listed. Runner line requested on #200.

## Unreleased — Reviewer, saved-view and export workflow gaps (#232, #225, #231, #233, #234, #235, #224)

- **Incidents (#232, #225):** an `assign` action (set or clear, audited, compare-and-set, reviewer only) under an `assign_policy` parameter; the default `self_only` is the least-privilege option until the owner decides who may assign others. A stored report can be attached to an incident: the report must name the incident in its hashed inputs, it is re-hashed before attaching, both sides are recorded, and every read re-verifies the attachment (`verified`, `hash_mismatch`, `deleted`, `missing`). `readIncident` serves the detail page.
- **Review queue (#235):** each listed item says, per action, whether the caller can act and why not (`role_not_permitted`, `subject_unknown`, `final_state`, `claimed_by_other`, `already_holder`, `not_claimed`), by the same rules the transition applies.
- **Saved views (#233):** parameter schemas for the watchlist, portfolio, incident queue and review queue. A pinned portfolio view is pinned to a stored look-through run (`lkt_…`); work queues are live only.
- **Reports (#234):** `worker/lib/report-render.js` renders JSON, CSV, HTML and PDF from one stored record, refuses a record that fails its content hash, carries the same identity block in every format, and regenerates each format byte for byte. `test/report-render.mjs` (runner line requested on #200).
- **Curated stress figures (#231):** the yield module's "95% VaR" drawdown figures and "Stress-test scenarios" chart are captioned as illustrative curated values with their date and source; `test/claims.mjs` fails an uncaptioned VaR, projected-drawdown or stress-test figure.
- **Journeys (#224, #225):** `docs/portfolio-journey.md` and `docs/reviewer-journey.md` map each step to its module and suite. The owner walkthroughs and sign-offs are outstanding.
- `docs/data-contracts/reviewer-api.md`: the store contract runs 11 checks (the text said 9).

## Unreleased — A Snapshot HTTP error is a failed input, not an observed score (#124, #551)

- `worker/lib/score.js` `pillarGovernance`: a non-2xx Snapshot answer now
  carries `error: "http_<status>"`. `failedInputs` then lists it, so the result
  is `partial` with `inputs_failed`, and is not persisted.
  - Before: a 503 scored as `status: "observed"` and wrote a `health_scores` row.
  - A thrown fetch or a GraphQL error body was already handled.
- `test/legacy-health-score.mjs`:
  - The abstention's `health:v2` entry is pinned at exactly 120 s (#551).
    Before, a TTL mutation from 120 to 240 survived.
  - Abstaining cases are checked for no `INSERT INTO health_scores` statement,
    so the code guard is tested on its own, apart from the schema.
  - A new one-provider-down case: the answer is partial, nothing is persisted,
    and the cached copy replays as partial.
  - Owner decision (#551): a partial result is to be cached for 120 s, like
    an abstention, rather than the 1800 s score TTL. The TTL is set in
    `worker/index.js`, which is shared, so the code change and its test are
    requested from S03 on #200.

## Unreleased — Residual verification for wallets, portfolio, usage and agents on fixtures (#844)

Covers #844–#866 on fixture accounts only. Nothing here enables billing, hosted AI or a route.

- Proof of control is bound to the exact account and purpose it was given
  for. A relink, a removal, a source change or a purpose change drops it;
  only a fresh proof naming the same account and purpose restores it (#846).
- Price books carry `effective_from`. `bookAt` and `classifyReceiptAt` price
  work by the book in force when it was requested, and never reprice earlier
  work with a later revision (#857).
- Model runs record the membership version they used, so a comparison across
  memberships is named even when the snapshot at the cutoff is unchanged
  (#851).
- The flow manifest no longer depends on input order. New
  `worker/lib/flow-trace.js` resolves a chart point to its cited economic
  transaction and refuses a selection made on a replaced manifest (#852).
- New `worker/lib/shared-observation.js`: one public read job per address,
  with alerts, unlinking and AI charges projected per book (#848).
- New `assets/js/pro/book-return.js`: the mobile wallet hand-off returns to the
  same book, selection and filters (#845).
- `test/portfolio-usage-residual.mjs` verifies the 20 residual properties.
  The conclusions are in `docs/validation/portfolio-usage/2026-12-16.md`.

## Unreleased — Personal reports, review boundary and Pro product contracts, behind flags (#743, #774–#782, #809–#820)

Everything here is off by default. `pro_reports` and `pro_shell` are false in
`_config.yml`; the restricted report actions need `PRO_REPORT_FLAGS`, which is
unset. Turning either on is the owner's decision.

- Reports page `/dashboard/reports/` (noindex, hidden from navigation while
  the flag is off): create, save and reopen local drafts, templates, a
  composer with locked disclosures and a privacy review, an exceptions-only
  preview, and matching PDF (print), CSV and JSON exports (#743, #774–#778).
- One capability resolver shared by the page, the plan table and the Worker.
  A lapsed plan still reopens and exports what was authorized locally (#774).
- Frozen, typed report revisions with a content digest, and subtotals that
  reconcile with coverage labels such as "1 of 3 assessed" (#775).
- Worker modules and a proposed schema for client books with consent
  receipts and no self-approval, opt-in signed copies, revocable recipient
  links with corrections, and recurring drafts. The `/api/v2/reports` route
  is not wired yet (#779–#782).
- Contracts and tests for the shell, risk inbox, alert cases, coverage
  ledger, dossiers, multi-asset sections, exposure, scope, plans, admin and
  trust center; a flag-gated bottom navigation, a "Reports by plan" pricing
  section and a `/trust/` page (#809–#820).
- Portfolio → report: with the flag on, the portfolio page offers "Create a
  report from this portfolio". Unpriced holdings stay unvalued, failed chain
  scans are listed as exceptions, and the wallet address is in no id (#743).
- Pricing: the feature grid no longer overflows at 320px.
- Risk inbox `/dashboard/inbox/` and workspace `/dashboard/workspace/`
  (noindex, `pro_shell` only, labelled sample data). The inbox has loan
  stress with hand-off to Reports, alert cases with delivery outcomes and
  corrections, and the coverage ledger. The workspace covers return paths,
  per-permission consent withdrawal, plan entitlements, admin access by role
  with controls off, and recovery states (#810–#812, #816–#820).
- Reports built from a portfolio name one membership revision and one
  observation cutoff. Health factors are per account and never pooled, flows
  show what you gave and received rather than venue legs, and an accepted
  explanation can be removed without changing any figure (#844–#852, #871).
- Loss-event records keep event time, first-seen time and ledger time apart;
  a revision cannot state a time later than when it was recorded, and every
  taxonomy change and reclassification names who made it and why (#507).
  Residual validation for #748, #772 and #801–#808, #824 is recorded in
  `docs/validation/residual/2026-12-16.md`, with patches for the owners.

## Unreleased — Integration sweep: S02 release patch, account export, every test classified (#200)

Session 03 applied the shared-file requests recorded on #200 for work already on main.

- The rebuilt S02 workflow patch (#671): settle checks and schedule watch
  after a deploy, Pages consent and superseded handling, Tests result and
  Pages result jobs, and reserved paths answering 404 before the assets
  binding (#548, #555, #569, #573, #582, #78).
- Account export includes personal-feature data (#255).
- `worker/index.js` may not grow in lines or top-level functions (#532).
- 37 more suites run in `npm test`, plus two browser steps (#535, #537).
  Every `test/` script is classified in `test/manifest.json`, and an
  unclassified one now fails the suite (#556).

## Unreleased — Dependency and price-shock templates, stress propagation prototype, oracle and bridge profiles (#519, #520, #521)

All three are fixture-only. There is no route, table or migration, and nothing is shown to users.

- **#519.** `worker/lib/scenario-shocks.js` adds four versioned templates to the stress-lab engine: `bridge_failure@1`, `issuer_unavailability@1`, `network_halt@1` and `price_shock@1`.
  - Affected holdings are read from recorded #517 edges. A subject with no edge of the required kind gets a typed `template_not_available` naming the missing kind, and no numbers.
  - Every template carries `mechanics` and `behaviour` assumptions and a stated recovery or "none assumed". No shock size is set: sizes are request-only until #113.
  - `runComposite()` applies an ordered list of shocks, including `peg_loss@1` as the depeg leg. A shared leg is affected once, and conservation is reported.
  - `breachSearch()` finds the smallest parameter value that breaches a threshold, by deterministic bisection with a tested evaluation bound.
  - The generated assumptions page is `docs/data-contracts/scenario-assumptions.md`. The contract is 2.1.0 in `docs/data-contracts/scenarios.md`.
  - The three #231 templates and their tests are unchanged. `scenarios.js` only exports `checkLegs`.
  - `test/scenarios.mjs` grows from 73 to 122 checks.
- **#520.** `docs/models/research/stress-propagation.md` is the spec, with a rule and an availability tag per edge kind, the replay design, the compute measurement and the entry conditions.
  - The prototype is `scripts/validation/stress-propagation.mjs`: attenuation, threshold, delay, feedback, a cycle-termination rule and depth and step bounds. It returns a vector result, compares against the single-step and look-through baselines, and evaluates entry conditions from artefacts.
  - Replay is blocked on #507 and #245.
  - New suite `test/stress-propagation.mjs`, 28 checks.
- **#521.** Research cards `docs/models/cards/research/bridge-profile.md` and `oracle-profile.md`. The reference functions are in `worker/lib/dependency-profiles.js`:
  - dated fact states;
  - bridge exposure from `depends_on:bridge` edges, each representation once, with the unpriced share shown;
  - escrow against minted (`unreconciled`);
  - feed age against the feed's own rule;
  - divergence against a corroborated price;
  - CUSUM change detection, for review only;
  - critical findings that qualify dependents' status.

  No score and no probability of compromise is given. New suite `test/dependency-profiles.mjs`, 44 checks.

## Unreleased — Reliability reconciliation for incomplete telemetry (#753, #754, #755, #756, #757, #758, #759)

Offline modules and suites. Missing telemetry does not raise the reported
service level. Cached and historical reads follow the current publication
authority. A restored timeline is fenced by generation. Mixed-version jobs
apply once or are held. The alert scanner claims a row before it sends.
Live reads keep a frozen envelope while replay is saturated. A seeded
ranking journey fails release evidence on its own hold reason.

Also recorded: the simulated enrollment walk in
`docs/ops/enrollment-rehearsal.md` (#214), and the Cloudflare limits read
into the connector design (#207). The independent security review is still
open. No production setting, secret, or route changed.

## Unreleased — Research views: focus on the heading after navigation, not-found under the SPA fallback (#136, #139)

- After a deep link, a reload or back/forward, keyboard and screen-reader focus
  lands on the research view's heading. Sorting, filtering and the as-of select
  still keep focus on their own control.
- An unknown asset identifier says "Asset not found" when the Pages fallback
  answers the missing record with the home page, instead of reporting an outage.
- The display-currency select on the audit and dashboard pages shows a focus
  ring again, and the methodology score table scrolls inside its box on narrow
  screens instead of widening the page.

## Unreleased — Recovery classes, offline restore rehearsal and data-plane test gaps (#531, #144, #146, #196, #199)

- #531: `docs/architecture/recovery.md` lists ten data classes. For each it gives:
  - the system of record;
  - what is immutable and how it is restored;
  - what a code rollback leaves unchanged;
  - an objective that is still to be set after a baseline measurement.

  The platform features it relies on are cited with links and read dates.
- #531: `node scripts/restore-rehearsal.mjs` restores a synthetic dump into an in-memory database and re-applies the corrective ledger.
  - It checks immutable-table hashes, append-only triggers, snapshot evidence, audit continuity, re-revocation, re-deletion and billing that is not re-applied.
  - Production targets are refused. Isolated targets are refused until the register approves them.
  - The test is `test/restore-rehearsal.mjs`. A dated record is in `docs/rehearsals/`.
- #144: a wallet scan writes to none of the observation tables.
- #196: preflight refuses an isolated environment that reuses the production R2 bucket.
- #199: the replay Queue shim drives `applyBatch` through retry and dead-letter.
- #146: every dataset passed to the freshness registry must have a row.

## Unreleased — Heartbeat secret in the dated prerequisites inventory (#126)

- `docs/release-evidence-record-2026-12-14.md` §3.1 lists `ATTEST_HEARTBEAT_URL`
  (repository secret, owner-provisioned, not yet set), the external completion
  heartbeat for the scheduled attestation that #681 added to `attest.yml`.
  `test/publishers.mjs` is back to 108/108.
- The Ruby row now records that `.ruby-version` (3.3.5) and the CI
  workflows (`ruby-version: '3.3.14'`) disagree, and that CI builds on 3.3.14.

## Unreleased — Smoke streak in the evidence report; no stale automation claims (#84)

- `scripts/release-evidence.mjs` `report`: `smoke.consecutive_unverified`
  (from `consecutiveUnverified()`, which nothing called before), a "Smoke
  streak" summary row, and `smoke-unverified-repeated` (`attention`) at two
  in a row. Kept apart from the attestation streak and from score freshness.
- `scripts/refresh_scores.py`: the docstring no longer says the content
  "stays fresh"; `test/toolchain.mjs` refuses that claim.
- Docs that said `test/publishers.mjs`, `test/workflow-guards.mjs` or
  `test/access-refusals-worker.mjs` "fails when …" now say that no runner
  line or workflow runs them yet (#200).

## Unreleased — Score parity across surfaces; entitlement edges (#83)

- `test/score.mjs`: one stored wallet score (partial coverage 0.65) reads the
  same score, band, model and coverage through `GET /api/wallet-score`,
  `/api/health-score/:addr/history`, `/badge/:addr.svg`, `/card/:addr.svg`
  and `/share/:addr`. A newer row from another model shows under its own
  model id with its band derived from its score, never today's model or a
  stale stored band. `/history` exposes score and model only; its band is
  derived from the score, and it carries no coverage field.
- `test/billing-webhook.mjs`: entitlement edges through real webhook
  deliveries and `worker/lib/tiers.js`: `cancel_at_period_end` keeps Pro until
  Stripe's deleted event; `past_due` keeps Pro inside the paid period and is
  free after it; checkout to Pro, an upgrade to Plus and a downgrade back each
  take effect on the next request.
- `worker/lib/tiers.js` (owner decision 2026-12-15): an `active` subscription
  with `cancel_at_period_end` reads as free once `current_period_end` has
  passed, even if Stripe's `customer.subscription.deleted` never arrives. A
  missed webhook can no longer keep a paid tier past the paid period.

## Unreleased — No automation writes remote D1; later tables seeded; four crons (#82)

- `test/toolchain.mjs`: no workflow step, no package script other than the
  owner-run `migrate:remote`, and no script under `scripts/`, `test/` or
  `tools/` writes remote D1 (`d1 migrations apply`/`d1 execute` without
  `--local`, D1 `--remote`, running `migrate:remote`, D1 HTTP write
  endpoints); `deploy.yml` contains no migration command; no `pre`/`post`
  lifecycle hook. Negative fixtures name the refused step.
- `test/migrations-order.mjs`: a migration that alters, drops, guards
  (trigger, unique index) or rewrites an existing table with no seeded rows
  now fails, named. New seeds: model registry rows in `populated-0021.sql`
  (before 0025's trigger changes) and a `populated-0027.sql` stage with
  observation and cap/fdv rows (before 0042's derived-row guards). 55 tables
  no later migration touches are still listed as not compared.
- `docs/architecture/data-plane.{json,md}`: "Three crons" now reads four
  (`17 3`, `*/5`, `*/15`, `*/30`); `test/data-plane.mjs` pins the count and
  cadences against `wrangler.jsonc`.

## Unreleased — The wallet breakdown and protocol badge state the validation status (#524)

- Wherever the wallet score breakdown or a protocol score badge shows a
  number, it now says: "Not yet validated against outcomes. It does not
  state a probability of default, loss or exploit." This is the sentence
  each legacy model card states. On the badge it is in the tooltip and in
  the accessible name, after the score.

## Unreleased — One shared RWA grade and tier table; no typed wallet or protocol cut-offs (#523)

- `assets/js/rwa-grade-bands.js` is the one 300–850 grade and tier table
  (`rwa-asset-heuristic@browser-2026`). The ten RWA modules that kept a
  private copy now call it. No displayed grade, tier or colour changes for
  any score.
- The dashboard headline reads the Excellent floor from the shared wallet
  band table. Onboarding no longer says "ahead of most wallets we score",
  a claim with no measured basis.
- The wallet scanner takes each exposure's band and high-risk flag from
  `/api/exposure`.
- `test/browser-scorers.mjs` also fails on an unlisted band table.
- When the scoring service does not answer, the dashboard now says the
  score is unavailable ("not a zero") instead of showing a "Preliminary"
  300–850 number. That number came from a separate, unregistered browser
  formula (`defi-onchain.js`) shown under the wallet band names; it is
  removed. The scan now also finds linear score-scale remaps and inline
  weighted composites, so such a formula cannot come back unlisted.

## Unreleased — Alert digests: bounded size, cross-runtime limit checks, subject-rule library (#228, #227)

- Quiet-period digests are split at `digest_max_items` (default 50, provisional),
  oldest first. Each part is its own message and claim, and every event keeps its
  original time.
- `test/alert-store-d1-limits.mjs` checks the D1 alert store under D1's
  100-parameter limit on the node shim and, with `--workerd`, on local workerd D1:
  claims of 48 and 150 ids, 101-item reads and inserts, and a 120-event digest
  through the pipeline. Both runtimes must give identical results.
- The D1 alert store suite now checks that a send with an unknown outcome is never
  resent across restarts, and that a durable retry is sent once.
- `worker/lib/alert-rules-v1.js` (#227) adds a library, with no route yet, for
  rules on assets, watchlists and portfolios. It offers only metrics whose data
  source can produce events, and refuses the rest with a reason. It validates
  rules, labels dry runs as replays of past data, and provides a CRUD service with
  quota and version checks. Legacy wallet rules are unchanged.

## Unreleased — Changelog notes trial: one file per PR, assembled and checked (#598)

Option A of #598. Owner decision (2026-12-16): adopt it, list notes in merge order, keep the assembled `CHANGELOG.md` committed. A PR adds its note file only; the committed region is refreshed on `main` with `node scripts/changelog.mjs --write` (full history needed), so PRs never touch it and cannot conflict there.

- A PR adds its release note as `_changelog/<issue-or-pr-number>-<slug>.md`
  instead of a section under the title of `CHANGELOG.md`, so two PRs no
  longer conflict there.
- `scripts/changelog.mjs` checks the notes (duplicate number or heading, bad
  name, heading or front matter, empty body, conflict markers, a note that
  repeats or contradicts a `CHANGELOG.md` section, a lost entry against
  `--base`) and assembles them between two marker comments in merge order:
  most recently landed on the first-parent history first, notes not yet
  landed above them (`--order number` keeps the old rule). A shallow clone
  cannot see landing order and is refused for `--write` and
  `--require-current`. Text outside the markers is never changed.
- `test/changelog.mjs`: fixture cases for each failure, shuffled-input
  determinism, byte equality outside the markers, a two-branch Git merge,
  merge order on a temporary repository, the shallow-clone refusal, and
  publication guards for `dist/` and `_site/`.
- Existing `CHANGELOG.md` sections are unchanged.

<!-- changelog-notes:end -->

## Unreleased — Workflows: actions/checkout v7 everywhere (#574)

- attest.yml, pages.yml and the deploy verify job move from checkout v4
  (Node 20) to v7.0.1 (Node 24), the release the other workflows already
  use. No input changes. `checkout v4` leaves the pending-majors list, so a
  v4 pin coming back fails the action check.

## Unreleased — Workflows: dependency-review-action v5 (#574)

- Dependency review moves from v4.9.0 (Node 20) to v5.0.1 (Node 24). Its
  inputs are unchanged and the failure threshold stays `high`.

## Unreleased — NFT indicative value under its own key (#172)

Owner decision (15 Dec 2026): the NFT cohort is never served as a capitalization.

- `worker/handlers/v1/rankings.js` serves the `nft` cohort's value as `indicative_value`, with `measure: "indicative"` and the label "Indicative (floor × eligible supply), not market cap". This applies to every ranked row, collection capitalization detail, history point and the snapshot meta.
- Licence withholding by name covers `indicative_value`.
- The fungible and RWA cohorts are unchanged.
- `test/cap-scenarios-api.mjs`: two #172 gaps become checks, and five more checks are added (detail, history, meta, withholding, and fungible unchanged). Result: 34/34.
- Docs: `docs/data-contracts/read-api-v1.md`.
- The closed `rankingRow`, `capitalizationDetail` and `historyPoint` schemas accept `indicative_value` for the nft cohort and refuse it beside `circulating_market_cap` (#691).

No migration, no change to `test/run.mjs` or `worker/index.js`, and no pinned payload change.

## Unreleased — S07 registry acceptance gaps (#159, #153, #149)

Library and test changes only; no migration, `test/run.mjs`, `worker/index.js`
or workflow change.

- **Field-level seed parity (#159):** `registryFieldParity()` in
  `worker/lib/registry-seed.js` compares the seeded registry with the
  in-repo lists, field by field. `test/registry-parity.mjs` requires it to
  be in sync and requires one mutation per list, plus two registry-side
  mutations, to be reported as drift.
- **Independent catalogued count (#153):** `test/inclusion.mjs` checks
  `inclusionCounts().catalogued` against a distinct count of registry assets
  plus decided subjects, and that no subject has two current decisions.
- **Collision vs redenomination (#149):** `test/registry-lifecycle.mjs`
  contrasts the two cases. A shared ticker leaves both ids resolved and
  infers no succession edge; only an explicit redenomination tombstones the
  old id with its successor.

## Unreleased — stored score continuity (#590, #591)

- Current-score readers withhold unversioned legacy rows whose four source flags are explicitly `real:false`; history remains intact and a later versioned scan restores display. Explanations, watched wallets and alerts follow the same rule.
- Invalid stored scores now use HTTP 200 unavailable images/pages with `no-store`, as failed reads already do. Successful empty reads keep the unscored state.
- Owner confirmed #587 default latest FDV with addressed publication cutoff, and #588 acceptance of explicitly cited superseded inputs; existing tests pin both choices.

## Unreleased — S02 release evidence, Pages cutover and publication integrity (#107)

Release scripts, tests and documents only; every workflow, `wrangler.jsonc`
and `worker/index.js` change is in
`docs/handoffs/2026-12-15/S02-S03-integration.patch` (rebuilt on #681 with the
scheduled-attestation heartbeat; it replaces the 2026-12-14 copy), for session
03 (#200).

- **Served-release evidence (#584, #585, #586, #573, #548):**
  `scripts/release-evidence.mjs`
  - Judges the release production serves, never an older verified one.
  - Unknown: check times that are not strict ISO with a zone, or are in the
    future; invalid limits.
  - A served Worker version with no id on record is reported as
    `version identity unverified`.
  - A `schedule` subcommand watches the scheduled attestation from another
    trigger.
  - `--second-publisher` reads Workers Builds check runs:
    `second-publisher-build`, `release-displaced`, and
    `second-publisher-unread` (unread, incomplete or short commit).
  - `scripts/attest.mjs` takes `--offset-minutes` and `--after-run` for the
    +5 and +30 minute settle checks.
- **Publication-ordered ledger and rollback (#553, #132, #81, #554):**
  - One rollback rule. A target is verified against its own upload, has a
    version (or Pages deployment) id and an artifact digest, and its latest
    check did not fail or leave no result.
  - New `release-ledger.mjs rollback-target`.
  - Pages records (`pages-upload`, `pages-verify`, `pages-finalize`, now
    with `--superseded`) are kept as a separate Pages identity.
  - Validation sections claimed by an enabled feature fail on an error.
- **Smoke and Pages verification (#77, #552):**
  - A 5xx on the last attempt is unreachable, never a pass.
  - `--sha` must be the full 40-character SHA.
  - Bound-mode badge, onchain, card and share contracts.
  - The smoke matrix states a body form for each row.
- **Workflow guards (#78, #134, #569, #582):** offline tests, as strict
  known gaps that the S03 patch closes.
  - `scripts/preview-consent.mjs` re-checks consent after approval,
    against the commit the build merged onto.
  - `scripts/pages-outcome.mjs` gives one Pages end state, including
    `superseded` and `record-failed`.
  - `test/workflow-guards.mjs` runs workflow steps through stand-ins.
  - `workflow_run` is allowed only for read-only observers of the deploy
    workflow on main.
  - Rehearsals are in `docs/release-guards.md`.
- **Publish allowlist and routing (#555, #563, #79, #80, #570):**
  - `scripts/publish-manifest.json` is shared by both builds, with
    filename/hash manifests.
  - `worker/lib/internal-paths.js` names the paths never served.
  - Parity drops nothing silently.
  - The API migration notes are published at `/api/migration/`.
    `docs/` is not published.
  - `test/site-build.mjs` resolves every internal link on every page. One
    dead link already on main is recorded by name.
- **Publishers (#126, #133, #548, #583):**
  - `docs/publishers.json` and `test/publishers.mjs` are the one publisher
    inventory.
  - `npm run deploy` is disabled.
  - `docs/release-evidence-record-2026-12-14.md` is the dated read-only
    identity and prerequisite record, with observation windows marked
    OUTSTANDING.
- **New suites requested for `test/run.mjs` (#200):** preview-consent,
  pages-outcome, workflow-guards, internal-paths and publishers, plus attest,
  release-ledger and ci-baseline, which until now ran only in attest.yml.

## Unreleased — Re-score subrequests use the confirmed platform limit (#143)

- `test/job-matrix.mjs` compares a re-score tick with the confirmed Workers
  Paid subrequest limit (10,000). A tick of 64 fits, so the Free-plan
  allowances for assertion (e) are retired. The same tick still overruns its
  configured budget of 45; those assertion (f) cases are registered in
  `test/known-failures.json` until a recorded baseline sets the scan cost
  (#143, #203).

## Unreleased — #200 queue integrated: ten suites, 0042, browser workflow, slots 0045–0052

- After #649, #663 and #664 landed: `control-events` and `control-events-d1` (#649), `compute-run` (#663) and `validation-toolchain-spike` (#664) are registered. S09's `compute-run`, `advanced-model-entry` and `market-tail-risk` contracts are indexed as draft. Slots 0043 and 0044 stay planned: both PRs merged without a migration file.
- `test/validation-advanced-entry.mjs` reads `docs/models/cards/` recursively. #667 (#524) moved the legacy cards into `cards/legacy/`, which crashed the suite (EISDIR) once it ran. The legacy cards are checked as before, and the suite is 22/22.
- `test/run.mjs` now runs ten suites that were on `main` but in no runner, each requested on #200: `quota-api` (#642), `api-client` and `direct-fetch-baseline` (#646), `alert-missing-data`, `legacy-row-class` and `badge-score-cases` (#650), `derived-row-guards` (#657), `return-series` (#643), `validation-advanced-entry` (#653) and `validation-tail-risk` (#658). It also runs `browser-env` (#660).
- Migration `0042_derived_row_guards.sql`: #657 merged with the triggers still under `test/fixtures/cap-d1/`. The file is moved to its allocated slot, and only its first two header lines are rewritten. `test/derived-row-guards.mjs` now compares the migrations without 0042 against the migrations with it.
- `.github/workflows/tests.yml`:
  - S12's Google sign-in browser step, after the workerd keyboard flow (#648, #566). The consent page is answered by the local HTTPS listener, because Playwright continues a 303 hop and never hands it to `context.route`. The email case clicks the form's submit button;
  - S05's workflow patch (#660, #579, #597): a pinned runner, the shared `scripts/browser-install.sh`, a revision check, the `research_entry` control and flag-on rehearsal, and the first-failure artifact. Its last hunk was placed after the admin Health step, which landed after the patch was written.
- `.github/workflows/deploy.yml`: S05's patch also gives the deploy job the shared browser install. The offline retry checks in `test/worker-release-contract.mjs` and `test/release-record.mjs` now run that script.
- `docs/contract-index.json`:
  - 0042 is promoted to main with its sha256;
  - the new registrations are recorded;
  - slots 0045–0052 are planned for S08's eight proposals on #670, in its request order with model monitoring first.

## Unreleased — D1 evidence manifest for the release gate (#550)

- `scripts/release-schema-gate.mjs --manifest` evaluates a reviewed evidence manifest instead of a slot list. The manifest holds the database id, capture time, `d1_migrations` names, the sha256 of each applied file, and the column rows with their fingerprint. The gate recomputes readiness itself and refuses with a named state:
  - `missing`, `malformed`, `unconfigured` (no maximum age set) and `wrong-database` (not the `HEALTH_DB` id in `wrangler.jsonc`);
  - `stale`, and `evidence-changed` (at the upload re-check);
  - `renamed` (including a rename within the same slot), `changed` (an applied file was edited), `drift` and `pending`.
- `scripts/schema-readiness.mjs --emit-manifest` writes the manifest from the same read-only dump. A file that does not apply in file order no longer crashes its table-naming pass.
- `scripts/release-record.mjs finalize --schema-evidence` records the evidence sha256, capture time and database id.
- `test/worker-release-contract.mjs` has one fixture per state, CLI exit codes, and the two probes from #550: 0012 with edited bytes, and 0020 renamed in its slot. The slot-list gate still returns `ready` for both; the manifest refuses them.
- Not switched on. The `deploy.yml` change (`--require` in `candidate`, a re-check at the top of `upload`, and evidence in the release record) is prepared as `docs/handoffs/2026-12-14/S03-550-deploy.patch`. Applying it waits for the owner's choice of evidence source and maximum age, because until a manifest exists it stops every deploy.

## Unreleased — Migrations 0040 and 0041 allocated; index promoted (#200)

- Session 11's two schema proposals are now migrations, in request order:
  - `0040_alert_store.sql` (#623): `alert_rule_state`, `alert_events`, `alert_observations`, and the `alert_deliveries` rebuild;
  - `0041_portfolios.sql` (#624): `portfolios`, `portfolio_sources`, `portfolio_import_runs`, `portfolio_positions`.

  Their statements are byte-identical to the proposals; only the header comments were rewritten. `test/alert-store-d1.mjs` and `test/portfolio-store-d1.mjs` read them from `migrations/`. Like every migration, they reach production only through the owner's `npm run migrate:remote`.
- `test/migration-ledger.mjs` found that once 0040 exists, a second execution of 0011 (a lost ledger row) drops 0040's eight `alert_deliveries` columns and their values without an error. 0011 is now listed in `NOT_REPLAY_SAFE` next to 0017, and `docs/release-publisher.md` § 7 names both.
- `docs/contract-index.json`:
  - adds the two slots and their seven tables;
  - promotes the 13 entries that had landed (the routing and chain-checkpoint tables, and four runner lines);
  - registers `model-history` (S05) and `failover-rehearsal` (#634). Both suites are now in `test/run.mjs`.
- `tests.yml` (Worker job): the #215 node readiness report is written to the
  job summary and uploaded as the `node-readiness` artifact (session 08's
  request); `npm test` stays the gate.

## Unreleased — Populated upgrade compares values, not only counts (#594)

- `test/migrations-order.mjs` `checkPopulatedUpgrade()` now snapshots every
  row of every table before each post-baseline migration and compares it
  afterwards over its original columns. A changed value is reported with the
  table, the row's primary key and the column; a dropped or renamed column
  on a populated table fails. Usage rows are compared per `(key_id, day)`.
- `REVIEWED_TRANSFORMS` (empty on main) is the only way a migration may
  change, drop or rename populated values; an entry that matches nothing
  fails as stale.
- A third seed stage, `test/fixtures/migrations/populated-0021.sql`, puts
  rows in job state, registry and lineage tables. Tables that never hold rows
  are printed as not compared.
- The script prints a countable total and is registered in `test/run.mjs`.
  On main's 33 migrations: 68/68 checks pass, with 3,922 row comparisons and
  no transformation listed. With the comparison switched off, 20 of the new
  self-test cases fail, including all ten value edits from #594.

## Unreleased — Size cut counts in the eligible coverage denominator (#169, #167)

- Coverage rules 1.1.0 apply the owner's decision of 2026-12-10: in a
  fixed-size cohort, candidates that pass the inclusion policy but fall
  outside the size cut count in the `entity` denominator. First-cohort
  fixture: 25/37 (was 25/27); expansion fixture: 25/150 -> 100/152 (was
  25/28 -> 100/103).
- Snapshots are unchanged: those candidates stay `excluded:outside-cohort-size`
  rows, `n_eligible = n_ranked + n_withheld` holds, and the withheld-rate
  gate is unaffected. Coverage rows carry `rules_version` 1.1.0.
- Pinned `/api/v1/coverage` and rankings payloads regenerated (denominator
  5 -> 6, rules version, wording, ETags). Tests: coverage 45/45,
  first-cohort 46/46, cohort-expansion 25/25, cohort-replay-oracle 20/20,
  v1-payloads 54/54; reverting the rule fails 6 checks across four suites.

## Unreleased — Rollback alias on the capitalization read; incomplete provider runs change no mapping (#170, #154)

- The capitalization read follows the rollback alias (`currentSnapshotId`)
  like the rankings read. Before, with the alias set, rankings served the
  pinned snapshot and capitalization the newest one. A subject outside the
  pinned cohort now reads as not in that snapshot. `test/cohort-expansion.mjs`
  25/25 (2 new; both fail without the change).
- `applyAcceptedProposals` refuses a proposal whose listing comes from a
  partial, failed, timed-out or empty provider run
  (`rejected-incomplete-run`); the mapping table and the event ledger stay
  byte-identical. `test/crosswalk-apply.mjs` 29/29 (5 new; all fail without
  the change).

## Unreleased — Publication requires reconciled rows (#589)

- `persistSnapshot` and `restateSnapshot` now reconcile a complete build
  against the stored observations its ranked rows cite
  (`loadCitedObservations` + `reconcileSnapshot`) before writing. Any
  unreconciled row (`observation-not-found`, `foreign-subject`,
  `value-mismatch`) refuses the build as `rejected-unreconciled`, writing
  nothing. Incomplete builds are never public and are not checked.
- Netted rows stay explicit: a `netted` list adjusts nothing until #164
  contracts leg amounts, so a netted row whose cited supply is the gross
  supply is refused.
- `reconcile: false` is an explicit opt-out for fixtures and archive
  replays built from declared, never-stored inputs. The fixtures that use it
  say so where they call it.
- Tests: `test/rank-snapshot.mjs` 134/134 (13 new); removing the check
  fails 9 of them.

## Unreleased — Derived rows record at the writer's clock (#587)

- `computeCap` and `computeFdv` store the writer's clock as `recorded_at`
  (`clock.now`, default `Date.now()`). A caller's `recorded_at` is only
  checked; more than `RECORDED_AT_SKEW_MS` (60 s) away from the clock is a
  `TypeError` and nothing is stored. This closes the back-dated-write gap
  left open by #602: an FDV written after a snapshot's publication but
  stamped before it no longer changes that snapshot's pinned
  capitalization read.
- Historical imports and licensed backfills record when they run, with the
  past date in `effective_at`; they appear from the next publication on.
  Observation times and existing snapshots are not rewritten.
- Tests: `test/observations.mjs` 95/95 (8 new), `test/read-api-v1-caps.mjs`
  156/156 (7 new). With the check removed, 5 and 4 of them fail.
- Not covered: rows inserted with SQL outside the helpers. A trigger
  comparing `recorded_at` with the database clock needs a migration slot
  (#200).
## Unreleased — Unregistered suites registered (#200)

- **100 suites added to `test/run.mjs` SUITES** (integrator batch, session 03).
  Their test files were already on main, but neither `npm test` nor a
  workflow step ran them. Each one passed on its own under the net guard
  before it was added. They are appended after the existing lines in seven
  commented groups. `NET_GUARD_WARN` stays empty.
- **`test/admin-health-ui.mjs` (#148) is a new step in the "Site build,
  deploy dry-run and browser checks" job**, placed after the other browser
  steps. It needs Playwright and Chromium, which the Worker job does not
  install, so it is not in SUITES.
- `docs/contract-index.json`: 64 existing `test/run.mjs` registrations move
  from requested/carried/unrequested to `main`. 36 suites that had no entry
  get one at `main`, with the PR that added the test file. The browser step
  gets a `.github/workflows/tests.yml` entry. No line applied here is listed
  as stale.
- Repairs made first, so that these suites pass on main:
  - `worker/lib/chain/input-trace.js` imported `@noble/hashes/sha256` and
    `@noble/hashes/utils`, which @noble/hashes 2.x (#478) no longer exports.
    It now imports `sha2.js` and `utils.js`. Six suites failed on this import:
    admin-nodes-view, input-trace, node-journey, node-ops-payloads,
    non-evm-readiness and runtime-acceptance-s08.
  - `test/causal-outage.mjs` and `test/status-matrix.mjs` (#124, from #265)
    expected payloads that main changed on purpose. A wallet score whose
    sources are down abstains with no `status` (#551), and the release-gate
    evidence now maps it with `fromWalletReason()`. The protocol payload has
    no `model` key, so the S02-086 replay check now compares methodology,
    `min_coverage` and `as_of`, and checks that no `model` key appears.
- Not registered:
  - `test/migrations-order.mjs`: it passes, but it prints no "n/m passed"
    total or PASS/FAIL lines, so the runner cannot count its checks.
  - `test/migration-readiness-scenarios.mjs`: a CLI that requires
    `--readiness PR@sha or path`. It is not a suite.

## Unreleased — Load-test base fee and approved ceiling (#203, #193)

- `load-prices.json`: the Workers Paid base fee ($5/month) and the approved
  monthly ceiling ($50), both set by the project owner on 2026-12-13.
  `scripts/loadtest/run.mjs` passes the ceiling to the driver, so reports
  carry it. The comparison is computed once usage is measured and a monthly
  volume is given.

## Unreleased — Real outputs through the release-contract evaluator (#83, #106)

- **The evidence adapter passes the asset module's own `score` (S02-089).**
  `test/causal-outage.mjs` used to send `score: null` to the
  `no_fabrication` gate for the RWA asset module, whatever the module
  produced. A withheld module that also emitted a number in `score`
  therefore passed (75/75 under that mutation). The three asset entries
  now pass `module.score ?? null`, and the same mutation fails the gate
  with "asset/empty: score 640 beside insufficient".
- `test/causal-outage.mjs` now builds a `release-evidence/1` bundle from the
  payloads it really receives from the worker and the browser modules, and
  judges it with `scripts/release-gates.mjs` (#314). Covered: the
  `no_fabrication` gate over all five paths (wallet, protocol, asset, NFT,
  export) and the `data_status`, `genuine_zero`, `freshness`, `withheld` and
  `export_reproducible` contracts. Freshness is judged at each value's own
  time against the `worker/lib/freshness.js` budgets. 11 new checks,
  including a negative control: putting back a zero for an outage and a
  carried-over row makes the same bundle block.
- Gates other sessions own (`control_plane` #236; flag-gated provenance,
  top-25, workflows, restore) get no evidence here and are checked not to
  pass. `CAUSAL_EVIDENCE_OUT=<file>` writes the bundle so the release job
  (#107, Session 03) can evaluate it; nothing is wired into CI here.
- The first run found four #119 gaps in real outputs, fixed in their own
  PRs: #362, #281 and #390.

## Unreleased — One outage followed end to end (#124)

- **Regression fixtures added to the same scenario (64 checks):**
  - An RWA token held while its issuer has no evidence record.
  - The evidence file absent (404). In both cases the asset score is
    withheld (no value or grade, excluded from the composite), and the
    holding stays listed with its contract and exact base-unit quantity,
    unpriced.
  - A partial scan exports its own source, ISO `as_of`, reason and reported
    coverage.
  - Day 4 (T2) pins the registry's 3-day protocol budget.
- New `test/causal-outage.mjs`, 57 checks. A single wallet and a single
  clock. DeFiLlama, Reservoir and the wallet RPC fail by timeout, by HTTP
  error and with a malformed body; then Etherscan and the price feeds fail.
  It checks:
  - the protocol score cache and its last-good copy;
  - `/api/score`, the exposure row and the risk badge;
  - `/api/nfts`;
  - `/api/wallet-score`, the stored row and the `score_change` alert;
  - the RWA asset score and its report snapshot in JSON, CSV, PDF and HTML.

  It also covers the stale budget, recovery, partial reads, a garbage RPC
  answer, verified-empty (`observed_zero`) sources and conflicting sources.
  Stale data keeps its own time and source, and never introduces holdings.
- It found two defects, each fixed in its own PR: a partial wallet scan was
  exported as complete or as `$0`, and a wallet score alert fired on an
  outage. Without those fixes, 5 checks fail.
## Unreleased — Status-matrix: recovery chronology and the withhold edge (#124)

- Tests only. A valid read after an outage is `observed` and dated by that read, and the next outage replays
  the newer observation, aged from it (S02-N22). One second inside the 3-day budget, the last-good score is
  still served as `stale` with its original `as_of`. One second past it, the score is withheld (S02-N27).
- `test/provider-scenarios.mjs` (#396) reads the `{ status: "unavailable" }` NFT result the same way
  `provider-matrix` does (10/10 on main and on this branch). Without this, it failed once #487 registered it.

## Unreleased — NFT status matrix; stored entries must be labelled (#124, slice 2)

- **A late valid answer after an outage keeps its own time (S02-21).** In
  `test/status-matrix.mjs`, a slow refresh reads the feed at tA. The feed
  then goes down and a read at tB is `unavailable`. When the slow refresh
  finishes, it is `observed` and dated tA, before the outage report. The
  score cache and last-good copy are dated tA, a later read while the feed
  is down is a cache hit dated tA, and the stale replay's age is measured
  from tA. Dating by finish time fails three checks.
- **The stale badge names its source (S02-23).** A stale protocol badge's
  aria-label now says where the score came from ("last observed score from
  defillama+etherscan, 7h old (as of …); current read failed: …"), not only
  its age and `as_of`. Checked in `test/status-matrix.mjs` row 4.
- **A name-only protocol through the legacy consumers (S02-16).**
  `test/status-matrix.mjs` adds a DeFiLlama body that knows the protocol only
  by name. `/api/score` withholds it (`insufficient`, with a reason). The
  `/api/exposure` row has no score and no band, keeps the reason and is not
  high-risk; the summary counts it as unscored. The badge reads "Not
  scored". A mutation that gives a withheld exposure row a default band
  fails the new check.
- **`provider-matrix` follows the #123 NFT reader (integration with #329).**
  The two NFT `error-envelope` entries in KNOWN_DEFECTS are removed, as the
  suite asks once a fix lands: a 200 error body is now `unavailable` and the
  next tier is tried. The NFT invoker compares an observed answer by its
  collections, and `classify()` reads an outage as `status-unavailable`,
  the result the inventory documents. 15/15; before this, 12/17 on the
  merged tree.
- **NFT: a genuine zero after a nonzero reading (S02-084).** Following the
  documented `observed_zero` rule, a verified-empty answer after a cached
  count of 3 is `observed_zero` with totals 0 and a new `as_of`, and it
  replaces the stored entry, even in a store that ignores TTL. An outage at
  the same point is `unavailable`, never zero.
- **NFT: a repeated failure does not extend the replay (S02-069).** In row 4
  of `test/nft-status-matrix.mjs`, a second failure inside the 300 s window
  replays the same `as_of` and leaves the stored entry unchanged. A mutation
  that re-stamps the cached entry on replay fails the check.
- A stored NFT entry is replayed only when it is labelled: an observed
  status that matches its list, a known source tier, and an `as_of` inside
  the 300 s window (`isReplayableNftEntry`). An unlabelled, hand-written or
  expired entry used to be replayed as a confirmed "no NFTs" whenever the
  store ignored the TTL. Now the providers are asked again, and an outage
  reads `unavailable`.
- `as_of` follows the worker clock (`Date.now()`).
- New `test/nft-status-matrix.mjs`. It covers the six #124 conditions for
  the NFT surface (verified empty, timeout, malformed, stale, partial,
  conflicting) and seven unlabelled-entry fixtures. It also records that no
  alert rule or export reads NFT data yet.

## Unreleased — NFT reader: an outage is not an empty wallet (#123)

- **Unreadable counts (S02-066).** A provider count was parsed as
  `Number(x || 0)` and collections with a non-finite or zero count were then
  dropped. So a collection whose count was missing or unreadable silently
  vanished, and a wallet whose only collection had such a count read as
  `observed_zero`, "no NFTs". Such a collection is now listed with
  `count: null` and kept out of every total. `count_excluded` states how many
  were left out, and the response is `partial` with
  `reason: some_counts_unreadable` and a reduced `coverage`. An explicit
  count of 0 is still dropped.
- **Response-level labels.** The `/api/nfts` response also carries
  `coverage` (answering chains / requested), `as_of` (oldest answering
  chain), `source`, and `reason` when `partial` (`some_chains_unavailable`)
  or `unavailable`. Before this, only the chain rows had them, so the
  response failed the #119 value-object contract checked by the #314
  release-contract evaluator.
- **Contract change — `GET /api/nfts`:** each chain row and the response
  carry `status` (`observed`, `observed_zero`, `partial`, `unavailable`),
  `status_version`, `as_of` and `source`. When every provider fails for a
  chain, `collections`, `totalCount` and `totalFloorEth` are `null` with a
  `reason` and per-provider reason classes (no URLs or credentials). Top-level
  totals cover only answering chains (`chains_observed` / `chains_requested`)
  and are `null` when none answered. They used to be `[]` / `0`, identical to
  a wallet with no NFTs.
- A malformed provider body (missing list, wrong types, non-JSON) is a failure
  of that tier and the next tier is tried; each tier has an 8 s timeout.
- An unknown floor price is `null` (it was `0`) and is excluded from
  `totalFloorEth`, counted in `floor_excluded`.
- Failures are never cached; the cache key moved to `nft:v2:` so cached empty
  answers from before are not served. `partial` and `unavailable` responses
  are `Cache-Control: no-store`.

## Unreleased — Data status carried through cache, exposure, badge and alerts (#124, slice 1)

- **Repeated failures do not extend last-good (S02-069).** Pinned in
  `test/status-matrix.mjs` row 4. Across failures on day 1 and day 2 the
  stale replay keeps the original `as_of`, its age keeps growing, and the
  stored last-good stays byte-identical. The score is withheld one second
  after the 3-day `protocol_catalog` budget, counted from the original
  observation. No handler change: the failure path never writes.
- **Overlapping refreshes (S02-028).** A protocol score's `as_of` is now the
  time DeFiLlama answered, not the time the handler finished after its
  Etherscan reads. An older observation never replaces a newer stored score
  or last-good copy (`newerStored`). Before, a slow refresh that read the
  feed first but finished last was stamped with its finish time and
  overwrote the newer copy. Tests in `test/status-matrix.mjs` also cover a
  cache hit keeping its source and `as_of` (S02-024) and a stale replay
  keeping its model (S02-086).
- `reconcile()` keeps each source's reading in `observations` (the #119
  ruling on `conflicting`).
- **Stored copies carry their labels.** Protocol-score cache entries now
  include `status`, `as_of`, `source` and `coverage`. An entry missing any of
  them is never replayed as a value; the score is recomputed.
- **Stale fallback.** Each score is also kept as the last observed copy for
  the `protocol_catalog` withhold budget of the freshness registry
  (`worker/lib/freshness.js`, #146; currently 3 days, read through the new
  `withholdSeconds()`). When DeFiLlama fails, that copy is served as `stale`
  with its original `as_of`, `age_seconds` and the failure reason. Beyond the
  budget, or with a future `as_of`, the answer is `unavailable`. An earlier
  draft used its own 7-day `SCORE_STALE_MAX_SECONDS`, which would have served
  scores the registry withholds.
- **Exposure index.** `POST /api/exposure` rows carry `status`, `reason`,
  `coverage`, `as_of`, `source` and `age_seconds`. A withheld or failed score is
  `score: null, band: null` with its reason, never a default band.
  `summary.by_status` is new. The cache key is bumped to `exposure:v2:`.
- **Risk badge.** Not found, unavailable (with reason), not scored, stale
  (with age), partial and "sources disagree" are now distinct, each with an
  `aria-label`. A score with no band shows a neutral "Score" pill, no longer
  "Medium".
- **Alerts.** A tick whose input is unavailable now keeps the rule's last
  observed snapshot. Previously the snapshot became `null`, so on recovery a
  `price` or `health_factor` rule re-fired a breach it had already reported,
  and `score_change` silently re-bootstrapped and missed a real change.
- **Conflicting values.** New `reconcile(observations, { tolerance })` in
  `worker/lib/data-status.js`. When sources disagree beyond the tolerance it
  returns `conflicting` and abstains. The tolerance must be measured; there is
  no default.
- Test: `test/status-matrix.mjs` (36 checks; 21 fail before this change). It
  covers six feed conditions (verified empty, timeout, malformed, stale,
  partial, conflicting) and checks the cache, API, exposure, badge and alert
  outcome for each. `test/protocol-score-status.mjs` now expects `stale`
  within the budget and `unavailable` beyond it.

## Unreleased — RWA copy states the actual provenance (#129)

- **AI advisor "live" claims.** Several places called the curated module
  scores "live": the chatbot page subtitle, its card, its opening message,
  and its PDF headings ("LIVE COMPOSITE PORTFOLIO SCORE", "Live Module
  Scores") and methodology. They now say the module results are curated
  records with their own dates, and that only TVL is read from DeFiLlama. The
  opening message no longer promises an "institutional report". A new check
  in `test/rwa-provenance.mjs` scans all 14 RWA pages and scripts. "live" may
  appear only beside a DeFiLlama or wallet read, or in a "not live"
  disclaimer.
- **Asset score.** The asset-score subtitle, provenance banner and dashboard
  tile no longer call it "FICO for tokenized real-world assets" or attribute
  scores to "issuer reputation" and "redemption pathways". Instead, factors
  are scored only from dated research records, and TVL is a live read from
  DeFiLlama. The banner no longer says nothing on the page is read live. The
  page now shows the fetch time beside the live read.
- **Export.** The export is renamed "RWA Research Export" on the page, card,
  tile, PDF title, CSV header and filenames. It is no longer called an audit,
  an "institutional" report, or a revenue feature. Every surface now says
  that nothing is sent when you export, and a test fails if anything ever
  defines the `logMarketEvent` hook.
- **Exposure.** The banner matches #122: the sample appears only without a
  wallet, and unpriced holdings are excluded.
- **Manifest.** `rwa-provenance.json` gains a `provenance` list (figure,
  kind, source) for the asset-score, exposure and export entries.
- **Tests.** `test/rwa-provenance.mjs` (+21 checks) asserts that the three
  surfaces name the same sources and that "live" appears only beside a named
  live source. `test/claims.mjs` (+12 checks) bars FICO, audit, resale and
  guarantee wording on these pages. 15 + 2 of the new checks fail on the
  previous copy.
- **Chatbot PDF methodology.** It claimed that AI recommendations come "from
  a curated 10-issuer registry"; the model's prompt has no such registry. It
  also gave a fixed module list "(1, 3–8)" for the composite. The text now
  says the recommendations are written by a language model and are not
  DeFi Scoring ratings. It states the snapshot's own composite rule: the
  mean of the modules that reported an observed score.
## Unreleased — RWA evidence and export checks (#120, #121, #128)

- Tests only; no behaviour change. New fixture checks pin rules that held but were not asserted:
  - Custody evidence alone gives no oracle rating, points or diagnostics, in the asset score and in the
    Oracle Integrity module, which exports `insufficient`.
  - A known issuer whose evidence is all expired, future-dated or undated gets no score, grade or tier.
  - A redemption restriction keeps its own `as_of` and source, not the issuer factor's.
  - A partial portfolio aggregate stays `partial`, with its coverage, in the CSV, JSON and HTML exports.
  - Portfolio exposure scores by issuer: ticker case and spacing do not matter, and a ticker alone or under an
    unknown issuer is not scored as the known issuer.
  - An expired redemption review is `stale` (`review_expired`) and withholds the score. An active, dated
    restriction is `observed` at its own rating. A known issuer with no NAV evidence gets no score. A holding
    observed at $0 is listed as `$0` and counted as priced, not unpriced.
- The AI-output inventory (#389) no longer lists `rwa_chatbot_scraper`. This branch removes the page-text score
  scraping, and the inventory says to drop an entry once it is fixed (`test/ai-narrative.mjs` 63/63).

## Unreleased — An outage no longer fires a wallet score alert (#124)

- **Bug.** During a provider outage, failed reads were scored as empty
  ("No positions found", a neutral pillar). With the account age still
  cached, the wallet got a number different from its real score (593
  instead of 543 in the fixture). That row was persisted, so `score_change`
  fired on the outage (+50) and again on recovery (−50).
- **Fix.** `GET /api/wallet-score` now adds `status`: `observed`, or
  `partial` together with `inputs_failed`, which lists failure classes only.
  A `partial` score is not persisted, so history, the badge and the cron's
  `score_change` input only compare complete observations. Existing fields
  are unchanged. This is interim until a stored row can carry its own
  status, which needs a migration slot via #200.
- New `worker/lib/score-inputs.js`. Tests: `test/wallet-score-inputs.mjs`,
  15 checks; 6 of them fail against the old handler.

## Unreleased — RWA export keeps a partial or stale wallet scan (#120, #124)

- **Bug.** A wallet scan where some token reads failed, and none of the
  answered reads found a balance, was exported as `observed_zero`: a total of
  `$0`, with the text "Wallet scanned: no RWA holdings found." A partial scan
  with rows was exported as complete.
- **Fix.** The snapshot now keeps the scan's own status (`partial` or
  `stale`) with its reason and `as_of`. The total is a floor marked
  `partial` (or `stale`) in JSON, CSV, PDF and HTML, and the report is not
  marked complete.
- The snapshot is now deeply frozen, so every format of one export renders
  the same record and no consumer can change it in between. The renderers
  were already pure; a test now checks it.
- **Found by** the #124 causal outage fixture. Tests:
  `test/rwa-report-snapshot.mjs`, 5 new checks; 4 of them fail before the fix.
- **#119 value-object fields.** A partial scan states its `coverage` (share
  of tracked-token reads that answered, computed by the wallet scan in
  `rwa-asset-score.js`); a complete one is `coverage: 1`; a partial scan that
  did not report coverage stays `null`. A module dated by day
  (`"2026-10-01"`) is exported with the ISO `as_of`
  `"2026-10-01T00:00:00.000Z"`. Both gaps were found by running the causal
  fixture's real outputs through the #314 release-contract evaluator.
  **Changed assertion:** `test/rwa-dossier-modules.mjs` now expects that exact
  ISO value instead of the bare date. It is the same day and just as strict.
- **#416 findings (Session 14).** A partial scan that did not report its
  coverage is exported with `coverage: 0` and
  `coverage_basis: "lower_bound_not_reported"`, not `null`. That follows the
  #119 ruling that `partial` carries a coverage. A total that is partial
  because some holdings are unpriced now states `total_coverage`: the scan's
  coverage times the priced share of listed holdings. It appears in JSON and
  CSV, so unpriced rows are counted, never valued. **Changed assertion (this
  PR's own):** "unstated coverage stays null" is now "lower bound 0, marked".
- **Holding identity and native quantity (S02-042, S02-048).** Export rows
  now carry `chain`, `contract` and `quantity_raw`. `quantity_raw` is an exact
  integer in base units, read from the scan's `eth_call` balance; decimals are
  not in the registry, so none are assumed. Two tokens that share a symbol
  stay distinct rows, and an unpriced holding keeps its amount with no USD
  value. An unreadable quantity or contract is `null`, never 0. CSV gains
  three trailing columns, and PDF and HTML gain Contract and Quantity columns.
  **Changed assertions:** the parity tests now also compare `contract` and
  `quantity_raw` across JSON, CSV, PDF and HTML (stricter). The toolkit PDF
  text pattern includes the two new columns.

## Unreleased — An outage no longer fires a wallet score alert (#124)

- **Bug.** During a provider outage, failed reads were scored as empty
  ("No positions found", a neutral pillar). With the account age still
  cached, the wallet got a number different from its real score (593
  instead of 543 in the fixture). That row was persisted, so `score_change`
  fired on the outage (+50) and again on recovery (−50).
- **Fix.** `GET /api/wallet-score` now adds `status`: `observed`, or
  `partial` together with `inputs_failed`, which lists failure classes only.
  A `partial` score is not persisted, so history, the badge and the cron's
  `score_change` input only compare complete observations. Existing fields
  are unchanged. This is interim until a stored row can carry its own
  status, which needs a migration slot via #200.
- New `worker/lib/score-inputs.js`. Tests: `test/wallet-score-inputs.mjs`,
  15 checks; 6 of them fail against the old handler.

## Unreleased — A missing FX rate no longer relabels USD (#73)

- `/api/portfolio?fiat=XXX`: when the USD→XXX rate is unavailable the
  portfolio is priced in USD and labelled so (`fiat: "USD"`,
  `requested_fiat`, `fx.status: "unavailable"` with a `reason`). It used to
  multiply USD prices by a made-up rate of 1 and label them XXX. New fields on
  every response: `requested_fiat` and `fx` (`status`, `rate`, `as_of`,
  `source`). A malformed `?fiat=` prices in USD.
- The FX rate is cached with its `as_of` under `px:fx:v2:usd:*`; the old
  `px:fx:usd:*` entries are not read.
- Dashboards format portfolio figures in the response's currency and show a
  note when it fell back to USD; the snapshot fallback declares `fiat: "USD"`.
- **Bug (S02-N26).** A cached FX rate was replayed whatever its `as_of`, so a cache that returned an entry late,
  or with no date, still converted. Now a rate older than its 600 s budget, or with no `as_of`, is `unavailable`,
  and the portfolio stays in USD. Test: `test/fx-status.mjs` (22/22; the two new expiry checks fail on the old code).

## Unreleased — RWA research modules: no default issuer, no generic profile (#128)

- The six research modules (issuer due diligence, custody & PoR, legal &
  compliance, liquidity & redemption, oracle integrity, risk-adjusted yield)
  used to fall back twice: first to a hard-coded issuer when none was set,
  then to a generic `FALLBACK` profile when the issuer was not in their table.
  The generic profile was scored and rendered as if observed — e.g.
  "300 · D · High Risk", "Oracle incidents (7-day) 49".
- **Unassigned and unknown issuers.** With no issuer selected, a module shows
  "No issuer selected" and a chooser. An issuer with no record shows "No
  research record". Neither state shows a score, grade, tier or metric.
  `FALLBACK` and `calculate("__fallback__")` are removed.
- **Exact matching.** Issuers resolve by exact (case- and space-insensitive)
  match on the key or the record's `aliases`. Substring matching is gone.
- **Dated records only.** A curated record is used only when it carries
  `as_of`, `review_by` and `source`. It then renders under a
  `curated_research` banner showing the date and source. Past `review_by`, it
  is flagged `stale`. A record missing a scoring field is `partial`: the score
  is withheld and the field listed. The shipped records carry no dates, so
  they are withdrawn ("record not dated") until research dates them. That is
  the intended interim state.
- **Typed results.** Each module now publishes a typed result to the RWA
  report snapshot (#120): `status`, `issuer_id`, `value`, `as_of`, `source`,
  `label`, `reason`.
- **Null issuer propagates.** A `defi:rwa:issuer` event with a null issuer
  clears the modules.
- **Legal wording.** The legal module's headline now reads "Regulatory
  research review" and says it is not a compliance determination and not
  legal advice.
- Shared gate: `assets/js/rwa-research-record.js`, loaded before the modules
  on all eight pages that use them.
- Test: `test/rwa-dossier-modules.mjs` (94 checks; the unknown-issuer case
  fails on the old modules).

## Unreleased — RWA Asset Risk Score needs dated evidence (#121)

- An empty DeFiLlama answer used to render 720 · A- under a hard-coded issuer.
  Unknown issuers in an unknown category were scored as tokenized treasuries.
  Oracle points came from issuer reputation and redemption points from the
  category. A wallet scan in which every read failed showed "Wallet scanned,
  no RWA tokens".
- **Evidence-only scoring.** Each of the five evidence factors (issuer, NAV,
  redemption, custody, oracle) is now scored only from its own dated, sourced
  record in `assets/data/rwa-evidence.json`. A factor without a record earns
  no points. A record past its review date is `stale`: it is flagged and not
  counted. The overall score, grade and tier are published only when all six
  factors are observed; otherwise the score is withheld and the missing
  evidence is listed. Model `rwa-asset-2`; rule in `docs/rwa-asset-score.md`.
- **No default issuer.** `activeIssuer` is `null` unless a held token or an
  evidence record names the issuer. `defi:rwa:issuer` fires with `issuer: null`.
- **Table.** Rows without evidence say "not rated". Missing TVL says
  "unavailable", not `$0.00`, and sorts last; the ordering basis is stated.
- **Wallet scan.** `walletScan` now carries a status: `unavailable` (with a
  reason), `partial`, `observed_zero` or `observed`.
- **Report.** `assetRisk` and the holdings are published to the RWA report
  snapshot (#120).
- The evidence dataset ships empty: every asset is "not rated" until risk
  research enters records.
- Test: `test/rwa-asset-score.mjs` (42 checks; fixture A fails on the old code).

## Unreleased — Portfolio RWA exposure: no invented values (#122)

- A detected RWA holding with no observed value is now **unpriced**: listed,
  counted ("unpriced: N"), and excluded from the total, weights, HHI and the
  score. It used to be given a value of up to $100,000 by its position in the
  list and scored under a "Live wallet" chip.
- A connected wallet with no RWA holdings shows an empty state with no score
  (it used to be shown the sample portfolio at 850 / A+); an empty list never
  scores (the 650 / B default is gone); a scan that could not run is shown as
  unavailable, distinct from empty.
- An issuer with no curated profile is unassigned and not rated (the 540 /
  0.45 fallback profile is gone). The score is computed only over holdings
  that are priced and assigned, is marked partial with the basis stated, and
  is withheld below 50% coverage by count (placeholder threshold).
- The sample portfolio appears only with no wallet connected, is marked on
  every card, and is published to the report snapshot as `demo`.

## Unreleased — RWA export from a typed snapshot (#120)

- New `assets/js/rwa-report-snapshot.js`: modules publish results to
  `window.DefiRwaReport`; the audit toolkit and the RWA chatbot read one typed
  snapshot (`schema_version: "rwa-report/1"`, schema in
  `docs/rwa-report-snapshot.md`). No export code reads module markup.
- **JSON export shape changed**: it is now the snapshot (adds
  `schema_version`, `status_version`, per-module `status`, `as_of`, `source`,
  `model_version`, `coverage`; `composite.included` / `of`; holdings
  `total_status`, `unpriced_count`). CSV gains status/source columns.
- A connected wallet whose scan found nothing exports an empty report (it used
  to export five invented holdings worth $346,000 under the wallet's label); an
  unpriced holding is listed as unpriced and excluded from totals (it used to
  be given a value of $100,000 or less by position); a module that did not
  report is `unavailable` (numbers in prose or error text used to be read as
  scores). With no wallet the report is a watermarked sample and is never
  logged as an export event.
- Until modules publish (#121, #122, #128), every module is reported as
  `unavailable` and the composite is withheld.

## Unreleased — Data-status contract; protocol score abstains (#119)

- **Owner rulings on #416's findings.** A `partial` value object must carry
  a `coverage` in [0, 1): `statusValue()` now accepts `coverage` and refuses
  a `partial` without one. For `conflicting`, the value object's own `value`
  is `null`, and the per-source readings are kept in `observations`. The docs
  said "both values kept", which was ambiguous; the #314 gate's
  null-value rule is the intended one.
- New shared vocabulary `worker/lib/data-status.js` (`status_version: "1"`):
  `observed`, `observed_zero`, `stale`, `partial`, `unavailable`,
  `insufficient`, `unpriced`, `demo`, `conflicting`. Contract in
  `docs/data-status.md`.
- **Contract change — `GET /api/score/{slug}`:** `score` and `band` are now
  nullable. Every pillar and component reports a `status`; an unobserved
  component earns no points (an unknown 7-day TVL change used to earn the full
  50 stability points, so a name-only DeFiLlama body scored 15/100 "red").
  Below 50% `coverage` the score is withheld (`status: insufficient`). New
  fields: `status`, `reason`, `status_version`, `coverage`, `min_coverage`,
  `model` (`protocol-2`), `inputs`, `pillars.*.status`, `pillars.*.components`.
  Legacy breakdown fields are kept and are `null` when unobserved.
- A JSON `null`, array or string body from DeFiLlama now answers 502
  `unavailable` like other unreadable upstream answers (a `null` body used to
  be an HTTP 500). Nothing unreadable is cached.
- Cache key bumped `score:v1:` → `score:v2:` so cached v1 payloads (no status)
  are never replayed. Withheld scores are cached for 5 minutes
  (`SCORE_ABSTAIN_TTL_SECONDS`), scores for 6 hours as before.
- The risk badge renders a withheld score as "Not scored" instead of a band.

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
