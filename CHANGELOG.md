# Changelog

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
