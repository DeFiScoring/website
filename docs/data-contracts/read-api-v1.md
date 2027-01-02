# Read API v1: directory (#157), beta

Status: **beta; handler module only.**
- `worker/handlers/v1/assets.js` exports `handleV1Directory(request, env, opts)`. It returns a `Response` for the routes below, or `null` so the router can fall through.
- Registering it in `worker/index.js`, adding `api.md` examples, and serving hot reads from KV are coordinated follow-ups through #200.
- Existing `/api/...` routes are untouched.
- Breaking changes after the M1 release gate need `/api/v2`.

| | |
|---|---|
| Handler | `worker/handlers/v1/assets.js` |
| Envelope | `worker/lib/read-envelope.js`, shared with #166 |
| Schema | `docs/data-contracts/schemas/read-api-v1.schema.json`, a subset of JSON Schema 2020-12: `type`, `required`, `properties`, `additionalProperties`, `enum`, `items`, `pattern`, `allOf`, `oneOf`, `not`, `$ref`. `$defs` covers the envelope, directory item, tombstone and resolution, plus `rankingRow`, `capitalizationDetail`, `historyPoint` and `correctionEntry` (#166). These four are closed (`additionalProperties: false`). A rankings row, capitalization detail and history point carries exactly one of `circulating_market_cap` and `indicative_value`; the nft cohort uses `indicative_value` (#172). `test/v1-payloads.mjs` validates every pinned payload against them, checks their enums against the code's constants, and requires mutated copies to be refused |
| Tests | `test/read-api-v1.mjs`, on synthetic registry fixtures. Run it with `node test/read-api-v1.mjs`; session 03 applies its `test/run.mjs` line (#200). |
| Source of truth | D1 registry tables (#150), inclusion decisions (#153) |

## Envelope

```json
{
  "data": [ … ] | { … },
  "meta": { "as_of", "known_at", "generated_at", "schema_version": "1.0.0-beta",
            "policy_version", "methodology_url", "license_notice", "coverage" },
  "status": "populated | empty | partial | stale | unavailable | error",
  "links": { "self", "next" }
}
```

- `as_of` is valid time: what was true then.
- `known_at` is record time: what the registry knew then. A read is reproducible for a fixed (`as_of`, `known_at`) pair.
- Times are ISO-8601 UTC.
- **Absent values are `null`, never `0`.** Each item has `null_reasons: { field: reason }`, where reason is one of `not-recorded`, `licence`, `not-applicable`, `not-available` or `unknown`. `lifecycle` is never null: it is always one of the `registry_assets.status` values (`candidate`, `active`, `delisted`, `migrated`, `redenominated`, `merged`, `retired`). `test/v1-payloads.mjs` reads the nullable fields from the schema and requires a reason for every null in every pinned directory item (#157).
- **Data-status words** are #119's (`STATUS_VERSION "1"`). They are pinned in `read-envelope.js` until #265 merges `worker/lib/data-status.js`; the test compares them with that module whenever it is present.

## Routes

| Route | Answers |
|---|---|
| `GET /api/v1/assets` | Catalogued subjects valid at `as_of`, in canonical-id order. Filters: `class`, `chain` (CAIP-2), `issuer` (entity id), `decision` (`included` / `unranked` / `excluded` / `pending`), `q` (ticker or display name). Also `limit` (1–200, default 50) and `cursor`. |
| `GET /api/v1/assets/{id}` | One subject with deployments, issuer, labels, control facets, relationships, inclusion decision and a `corrections` marker. The marker is `null` with reason `not-available` until #158. |
| `GET /api/v1/resolve` | `?chain=&address=[&standard=]`, `?address=` alone (EVM), `?provider=&provider_id=`, `?ticker=` or `?name=`. Outcome is `resolved`, `resolved-historical`, `ambiguous`, `tombstoned` or `not-found`. |
| `GET /api/v1/excluded` | The excluded and unranked queue at `as_of` (default: now), with reasons, policy version, decision date, `under_review` and provenance. Filters: `reason`, `class`, `chain`. A past read uses the decisions made, and the subjects catalogued, by the earlier of `as_of` and `known_at`. |
| `GET /api/v1/entities/{id}` | An issuer, custodian or other entity, and the assets linked to it (`issued_by`, `custodied_by`). |
| `GET /api/v1/registry/changes` | Lifecycle and correction events, in sequence order. Each names its `subject`; the flat `subject_id` holds the same id. Takes `since`, `limit` and `cursor`. `as_of` keeps the changes that had taken effect by then. `meta.coverage` counts the matching events and subjects of the whole feed. Each item has `provenance`. |

All routes take `as_of` and `known_at` (ISO-8601 or unix ms; `known_at` defaults to now and is clamped to now), except the queue and the change feed, which are current. `as_of` alone can still change when a retroactive correction is recorded, so it is cached for 60 s like a current read. A read with both `as_of` and `known_at` set describes a fixed moment and is cached for five minutes. To see what was published before a correction, pass a `known_at` just before the correction's lifecycle event was recorded.

### Rules
- **Tombstones are 200.** A retired, merged, redenominated or delisted id returns `status: tombstoned` (or `delisted`) with the reason, effective time and successor links. A `404` means only a well-formed id that was never issued, or one not yet valid at `as_of`.
- **A ticker never yields one guess.** When several subjects hold a ticker at `as_of`, the answer is `ambiguous` with every candidate and `subject_id: null`.
- **Neither does a name or a bare address.**
  - `?name=` matches a whole display or legal name, ignoring ASCII case, of any kind of subject: asset, collection, entity or protocol. A protocol has no read by id under `/api/v1`, so its candidate has `canonical_path: null`.
  - `?address=` without a chain looks at every EVM chain. Each candidate lists its `matches[] { chain, resolution }`. The same address held by two assets is `ambiguous`; add the chain to settle it.
  - At most 50 matches are read.
- **Nothing recorded after `known_at` shows.** A row's closing, a contract's migration or withdrawal, and an inclusion decision appear only from the time they were recorded. Until a withdrawal is recorded the deployment reads `active`, or `deprecated` with its end date if it had migrated; from then on it never held, at any `as_of`. A snapshot's `chains` and `?chain=` filter use the snapshot's own publication time.
- **Lifecycle is dated.** `lifecycle` and `status` are those that held at `as_of`, as known at `known_at`, in the list and in the detail. An asset delisted in March reads `active` for February. The `corrections` marker follows `known_at`.
- **Provisional deployments are never public.** Resolving one answers `not-found`.
- **Coverage wording.** Every list reports `meta.coverage`:
  - `scope: "catalogue"`;
  - `catalogued`, `matched`, `included`, `unranked`, `excluded` and `pending`, which always reconcile (`included + unranked + excluded + pending = matched`).

  "All" in this API means every catalogued subject, never every asset that exists. The same words are used in the coverage `wording` field.
- **Pagination.** The cursor carries `after` (last id), `as_of` and `known_at`. `known_at` is pinned on the first page, so a subject recorded mid-walk neither appears in nor reorders the walk, and each subject is visited exactly once.
- **Caching.**
  - Every 200 has an `ETag`: a hash of the body without `generated_at`. `If-None-Match` gives `304`.
  - A read pinned to the past (by `snapshot`, or by both `as_of` and `known_at`) is `public, max-age=300, must-revalidate`. Its data does not change, but its permission can: a source licence can end and a model can be withdrawn. Five minutes (`REVOCABLE_MAX_AGE_S`) is the longest a cache may go on answering after that (#754). A time after the request clock is read as now and cached as a current read.
  - A body that states a withdrawn model's rating, or that leaves out a licensed value on a reconstruction, is `no-store`, and no `If-None-Match` confirms it.
  - A current read is `public, max-age=60, must-revalidate`.
  - Errors from 503 are `no-store`, and so is every `429`.
  - Every answer to a write is `no-store`: the `POST /api/v1/corrections` receipt (`202`, which names one reporter's `request_id`) and each refusal of that request.
- **Licence withholding.** `opts.withheldFields` lists fields a source licence forbids publishing (#114, #195), for example `deployments.decimals`. They are returned `null` with reason `licence`.
- **Public.** The handler reads no cookie, session or key. Rate limiting stays with the router's per-IP mechanism. The router passes it as `handleV1`'s `readRateLimit` option, and every GET/HEAD is counted before dispatch. Over the limit, the answer is the typed error `rate_limited`: HTTP 429 with the v1 envelope, `Retry-After` and `cache-control: no-store`. Reads fail open: with no option, or a limiter error, nothing is refused. `POST /api/v1/corrections` keeps its own fail-closed limit (#166, `test/v1-dispatch.mjs`).

### Errors

`data: { error: { code, message } }`. The status is `error`, or `unavailable` for a 503.

| Code | HTTP |
|---|---|
| `invalid_id`, `invalid_parameter`, `invalid_cursor`, `invalid_as_of` | 400 |
| `not_found` | 404 |
| `method_not_allowed` | 405 |
| `registry_unavailable` | 503 |

An empty registry is `200` with `data: []` and `status: empty`, never 503.

## Rankings and capitalization (#166)

Module `worker/handlers/v1/rankings.js`, `handleV1Rankings(request, env, opts{now, withheldFields, staleAfterSeconds})`. It returns `null` for any other path. Everything is read from frozen #165 rank snapshots and the #160 observation rows they reference. Nothing is computed at read time.

| Route | Answers |
|---|---|
| `GET /api/v1/rankings/{cohort}` | Rows of one snapshot (`fungible`, `nft`, `rwa-distributed`, `rwa-represented`). Default: the latest published snapshot. `?snapshot=` addresses one revision; `?as_of=` (and optional `?known_at=`) picks one in time. `include=withheld,excluded,pending,tombstoned` or `all` adds non-ranked rows. Filters: `class`, `backing` (`fiat_backed`, `crypto_collateralized`, `algorithmic`; stablecoins only) and `chain` (CAIP-2). Also `limit` (1–500, default 100) and `cursor`. |
| `GET /api/v1/rankings/{cohort}/snapshots` | Every public revision, newest first, with counts, hash, restatement links and a link to its rows. |
| `GET /api/v1/assets/{id}/capitalization` | The subject's row in the latest published snapshot that includes it. With `?snapshot=`, `?as_of=` or `?known_at=`, the row is taken from the snapshot those select, using the same rule as the rankings read. A subject that has since left eligibility keeps the rank it had in that snapshot. If the subject is not in the selected snapshot, `rank_status` is `not-catalogued` and the reason is `not-in-this-snapshot`. The response includes price, supply and FX summaries walked to their observation rows, staleness, source verdict, a divergent-definitions block, netted representations with `netting_status` and `netting_reason` (null when the row records none), and FDV under its own key. |
| `GET /api/v1/assets/{id}/capitalization/history` | One point per snapshot time, oldest first, each with rank, rank status, and cap value or reason. Each point uses the latest revision public at `?known_at=` (default: now). Pages use `?limit=` (default 100, max 500) and `links.next`. The cursor carries the known-at time, so a snapshot or restatement published mid-walk neither appears in the walk nor shifts its pages. |

Row fields: `rank`, `rank_status` (`ranked` / `withheld` / `excluded` / `tombstoned` / `pending`), `tie` (another ranked row has the same published value; the #165 tie policy still gives distinct ranks, broken by subject id), `previous_rank`, `reason`, `circulating_market_cap {value, unit, reason, cap_status}` and the input observation ids. Display fields (#217): `ticker`, `display_name`, `class` (the primary class label) and `chains` (CAIP-2, the chains `?chain=` selects the row by; an empty list when no published deployment is recorded), each `null` with an entry in `null_reasons`: `not-recorded`, `licence`, or `not-available` when the registry tables are absent. They name the subject for a reader; they are not identifiers and are not part of the snapshot's hashed rows.

### Rules
- **A filter selects rows and changes no rank.** `rank`, `tie`, `previous_rank` and the universe counts stay those of the whole cohort. `meta.coverage.snapshot.filter` states the filter and `matched`. Labels and deployments are read as of the snapshot's time and as known at its publication, so a label recorded later does not change the page.
- **No zero for missing data.** A withheld, excluded or tombstoned row has `rank: null` and `circulating_market_cap.value: null` with a reason. A subject in no published snapshot reads `not-in-a-published-snapshot`.
- **Snapshot-addressed reads are byte-identical.** With `?snapshot=` (or an explicit `as_of` and `known_at`, neither in the future), `generated_at` and `known_at` are the snapshot's own `published_at` and `age_seconds` is `null`. The body and its strong ETag therefore do not change when newer snapshots are published, and the response is cached for five minutes. While the source licences stay the same, only a restatement of that revision changes its `status` and `superseded_by`; its rows never change. The capitalization read is stamped and cached the same way, for a subject in the snapshot and for one that is not (`not-in-this-snapshot`).
- **FDV at a snapshot (#587).** FDV is not part of the hashed snapshot rows, so a snapshot-addressed capitalization read fixes it with a knowledge cutoff: the snapshot's `published_at`. `fully_diluted_valuation` is the latest `computed` FDV row effective at or before the snapshot time that was recorded by then (`recorded_at <= published_at`) and that no row recorded by then supersedes.
- **Display fields at a snapshot (#217).** `ticker`, `display_name`, `class` and `chains` follow the directory's rules, read at the snapshot time with the snapshot's `published_at` as the knowledge cutoff, on every rankings read. A name recorded after publication therefore appears in the next snapshot and does not change the body of an earlier one. The directory read of the asset shows the current name.
  - A superseding FDV recorded after publication neither replaces nor hides the value the snapshot was published with.
  - An FDV first recorded after publication stays `null` in that snapshot's read.
  - The later value is returned for a snapshot published at or after its `recorded_at`: a later snapshot time, or a later revision of the same time. An FDV-only correction does not create a revision, because a restatement with identical rows is a `no-op`.
  - The divergent-definitions block lists the supply definitions observed by the snapshot time and known at the same `published_at`, as the ranked rows are. The supply a capitalization was computed from is therefore always among them, also in a restated revision.
- **A future time is not an address (#587).** An `as_of` or `known_at` after the request clock is read as now, as if it had been left out. What such a request selects moves with the next snapshot or restatement, so it is a current read on the rankings and the capitalization route: `generated_at` is the request time, the cache is 60 s with revalidation, and the FDV has no cutoff. Only a pair in which both times are at or before the request clock is snapshot-addressed.
- **Licence restrictions and pinned bytes.** A licence restriction (`withheldFields`, or a source whose licence is not active) is applied when the response is built. It nulls the price, supply, FX, capitalization and FDV values of the capitalization body whichever snapshot is addressed, so applying or lifting one changes the pinned bytes and ETag of that read. Copies cached for the day keep the earlier values until they expire; a restriction that must take effect sooner needs a cache purge. The rankings, history and coverage bodies depend on it in the same way.
- **Recording time is the writer's clock (#587).** The cutoff compares `recorded_at`, and `computeFdv` and `computeCap` store the writer's clock there, not the caller's value: a `recorded_at` passed in is only checked, and one more than `RECORDED_AT_SKEW_MS` (60 s) from the clock is refused with nothing stored. A row written after a publication therefore cannot pass that publication's cutoff, and the pinned read and its day-cached copies keep their bytes (`test/read-api-v1-caps.mjs`, `test/observations.mjs`). A historical import or a licensed backfill records at the time it runs, with the past date in `effective_at`; it is new knowledge and appears in snapshots published after it, never in one already published. Not covered: a row inserted with SQL directly, outside the helpers. A schema trigger comparing `recorded_at` with the database clock would cover that; it needs a migration slot (#200) and is listed as an optional database guard.
- **Default FDV policy (#587, owner decision 15 December 2026).** With no parameter, `as_of` alone or `known_at` alone, show the latest recorded FDV correction immediately, preserving current behavior. Snapshot-addressed reads retain the publication cutoff.
- **Knowledge cutoff (#587).** For `as_of` with `known_at`, the cutoff is the selected revision's `published_at` (`meta.known_at`), even when the requested `known_at` is later. A correction becomes visible in an addressed read of a snapshot published after it; an FDV-only correction does not itself create a new revision.
- **As of.** `as_of` picks the latest snapshot time at or before it, in its latest revision published by `known_at`. `known_at` defaults to now, as in the directory, so an old `as_of` reads a later restatement. Passing `known_at` reproduces what was public then.
- **previous_rank** comes from the latest earlier snapshot as it stood when this one was published, so it is fixed per snapshot.
- **States.** `none-yet` (200, no snapshot published for the cohort or before `as_of`), `partial` (some rows withheld), `stale` (current snapshot older than `opts.staleAfterSeconds`), `empty`, and 503 `unavailable` when snapshots cannot be read. A 503 is never an empty ranking.
- **Supply read from a chain says how old it is (#215, #209).** When a value was made from `chain_derived` supply, a current read has `supply_freshness {status, block_time, block, chain, stale_after_seconds, budget}` on the ranking row and on the capitalization detail. It describes the oldest such reading, netted legs included.
  - `status` is `current` or `stale`. The limit is the `supply_observation` budget of [`freshness.md`](freshness.md), two days and still provisional (`budget`).
  - Past the limit the detail's envelope is `stale` too, while its value is served. The value stays as published: it is marked, never changed, emptied or set to 0. Whether a very old one should be withheld is an open owner decision (E1).
  - The field is absent when no supply came from a chain, and on a read of a past date or snapshot. Such a read is a fixed record and keeps its bytes.
- **Counts.** `meta.coverage` repeats the snapshot's `n_*` counts. `include=all` returns exactly `catalogued` rows. The `wording` says these are catalogued subjects in the cohort, not every asset that exists.
- **Separate measures.** FDV is `fully_diluted_valuation`; TVL is `protocol_tvl` (`null`, reason `not-applicable`, for an asset). A null FDV has `null_reasons.fully_diluted_valuation`: `not-recorded` when no FDV row is on record by the read's cutoff; `licence` when the row exists but its value is withheld (the row id stays). Neither appears under `circulating_market_cap`.
- **NFT indicative value (#172).** The `nft` cohort (rankings, collection capitalization and history) serves floor × eligible supply as `indicative_value {value, unit, reason, cap_status, measure: "indicative", label}`, never as `circulating_market_cap`. The label reads "Indicative (floor × eligible supply), not market cap". The snapshot meta's `measure` is `indicative_value`, with the same label. `withheldFields: ["indicative_value"]` withholds it with reason `licence`. This follows the owner decision of 15 Dec 2026.
- **Real-world assets (#171).** Two cohorts by tokenization type, `rwa-distributed` and `rwa-represented`. Both serve supply × the issuer's NAV per token as `rwa_nav_value {value, unit, reason, cap_status, measure: "supply-at-nav", label}`, never as `circulating_market_cap`. Each row and detail also has `valuation`: the type and who reviewed it, the NAV's valuation date, series, source and age at the snapshot, and the steward evidence of a curated value (role, document, review date). It is `null` with `valuation_reason: "not-recorded"` when the snapshot stored none. There is no single `rwa` cohort and no total across the two.
- **NFT sales and bids (#172).** An `nft` row and detail also carry `executed_sales {status, reason, observed_at, source_id, window, count, volume, average_to_floor, wash_trading_flag}` and `bid_depth {status, reason, observed_at, source_id, unit, levels[], absorbable_floor_sales, exceeds_eligible_supply}`. They are evidence beside the value and never change it. A missing part has only its first four fields. `opts.withheldFields` may name either one.
- **Divergent definitions.** The latest supply observation per (definition, source) known at the snapshot time is listed, with `spread_bps` = (largest − smallest) × 10000 / smallest in whole-token units, floored, computed in exact integer arithmetic. The block lists alternatives; it never picks one.
- **Licence withholding.** `opts.withheldFields` may name `price`, `supply`, `fx`, `circulating_market_cap` or `fully_diluted_valuation`; the value is `null` with reason `licence` and the observation id stays. A cohort's ranked value is withheld on the ranking, the detail and the history alike; ranks stay. A row's `inputs.licence` does the same per observation.
- **Source licences on every figure (#114, #195).** Each figure is also checked against the register that the evidence read uses (`source-licences.json`, `api` channel), at the time of the request. A figure is served only while every source it was made from may be published; one whose source is not on record is not served. Otherwise it is `null` with reason `licence`:
  - a ranked value: its price, supply and FX observations and each netted supply leg; for NFT rows the floor and eligible-supply sources; for real-world assets the NAV and supply sources;
  - the detail's `price`, `supply`, `fx` and FDV, and each `divergent_definitions` amount (`null_reasons.amount_base`), with `spread_bps`;
  - `cap_weighted` coverage, on the ranking and on `/api/v1/coverage`: it is a sum of the ranked values, so one withheld value withholds it. One coverage request looks up the sources of the 90 latest snapshots in its range; an older sum has reason `licence-not-checked`, and `from` and `to` reach it.

  A withheld observed zero has no `cap_status` and reason `licence`, so the zero is not given away. Ranks, rows, source ids and observation ids stay. Every real provider is under review today, so no figure would be served.

**Measured cost** (`node test/read-api-v1-caps.mjs`, `MEASURE rankings` line, node:sqlite shim):
- A ranking page is 4 D1 statements at 25 and at 100 rows (11.6 KB and 41.3 KB). #167 adds one statement for `coverage_metrics`, and #217 adds two for the display fields, whatever the page size.
- The snapshot's content hash is the same for forward, reversed and shuffled member order.
- Exact ties are ordered by subject id.
- A 7-row cursor walk visits every rank once, in order.

Row `inputs` convention, written by the snapshot's caller: `{ price_obs_id, supply_obs_id, fx_obs_id?, source_verdict?, netted?: [...], licence?: {price?, supply?, fx?} }`. Each ranking row in a response also gives, for every cited observation, `price_source_id`, `price_observed_at`, `supply_source_id`, `supply_observed_at`, `fx_source_id` and `fx_observed_at` (#166). They are read from the cited observation rows (one query per observation table per page) and are `null` when nothing is cited. `test/read-api-v1-caps.mjs` walks each ranked row's ids to the stored observations and checks the subject, source and time.

## Ratings in force (#217)

Module `worker/handlers/v1/ratings.js`, `handleV1Ratings(request, env, opts)`. It returns `null` for any other path. Read only. Tests: `test/v1-ratings.mjs`.

`GET /api/v1/ratings` lists the published rating of every asset, one row each. It takes `?as_of=`, `?limit=` (1 to 500, default 100) and `?cursor=`.

- **Which rating:** the one the asset's own evidence read gives for the same date (`worker/lib/ratings-in-force.js`). Without `as_of`, that is the current snapshot of each risk cohort.
- **Order:** by asset identifier. It is not a ranking.
- **Row:** `subject`, `status`, `value` (risk severity 0 to 100, higher is more risk), `band`, `withheld_reason`, `confidence`, `coverage`, `horizon`, `as_of`, `published_at`, `model_version`, `snapshot_id`, `critical_condition`, `model_withdrawn` when it applies, and `overridden: true` when an override applies. Which override, and why, is on the asset's own evidence read. `value`, `band` and `horizon` are null unless `status` is `rated`.
- **No row** means the asset was never rated. With no rating at all, `status` is `none-yet`.
- **`meta.coverage`:** `assets`, `rated` and `snapshots`, the snapshots the list was cut from. If `snapshots` changes between pages, start again.
- **Failure:** a snapshot that cannot be read, or does not match its hash, answers 503. The list is never shortened.

## Peers and comparison (#219)

Module `worker/handlers/v1/compare.js`, `handleV1Compare(request, env, opts)`. It returns `null` for any other path. Read only. Tests: `test/v1-compare.mjs`.

| Route | Answers |
|---|---|
| `GET /api/v1/assets/{id}/peers` | The asset's peer group with its published definition, the peers in it, and every other asset of the same published ranking in `others`. That is the ranking the asset is in, named in `ranking_cohort`, or `fungible` if it is in none. |
| `GET /api/v1/compare?ids=` | Two to four assets side by side, with a `comparability` verdict. |

Both take `?as_of=`.

- **Peer group:** the same primary class and the same sub-class of the published vocabulary (`worker/lib/classification.js`), at the date asked for. An asset with no recorded class, no sub-class where its class has them, or more than one, has `status: "no_peer_group"` and a `reason`. Disputed labels do not count.
- **Peers:** `peers` and `others` hold only assets of the published ranking. Each rating is the one the asset's own evidence read gives for that date. `critical_condition` is the recorded critical condition of that rating (#525), or `null` if none is published. `members_not_ranked` counts the rest of the group. If ratings cannot be read, `rating_summary` is `null`, `ratings_status` is `unavailable` and the envelope status is `partial`. The status is also `partial` when there is no ranking or it exceeds 500 rows.
- **Withdrawn model (#754):** without `as_of`, a rating of a rolled-back model is `not_published`, as on the evidence read. At a past date it is shown with `model_withdrawn: true` (inside `rating_summary` for peers and `rating` for a comparison), and the answer is `no-store`.
- **Quantity (#174):** every rating or dimension with a figure carries `quantity`, `direction` and `horizon`, here and on the evidence and ratings reads.
- **Compared values** come from the directory, capitalization and evidence reads of each asset, called in-process, so they equal that asset's own answers and follow the same licence rules.
- **Subjects:** `status` is `ok`, `not_found` or `tombstoned`. A repeated identifier counts once. Identifiers past the fourth are named in `trimmed`; more than 20 is a 400. An unrated asset has a `rating` with `status: "not_published"` and a null value. A rating of a withdrawn model version, which only a read with `as_of` can return, also has `model_withdrawn: true`.
- **`comparability.checks`:** `subject_type` (all must be assets), `peer_group`, `model_version` and `as_of_spread` (rating dates at most 24 hours apart). `comparable` is true only if all four pass. A check that cannot be made, for example because an asset has no rating, has failed. With fewer than two assets to show, `checks` is empty and `comparable` is false. The answer never names a better asset.
- **Failure:** if any underlying read fails, the comparison answers 503. It never gives a verdict on part of the assets.

## Asset timeline (#218)

Module `worker/handlers/v1/timeline.js`, `handleV1Timeline(request, env, opts)`. It returns `null` for any other path. Read only. Tests: `test/v1-timeline.mjs`.

`GET /api/v1/assets/{id}/timeline?types=&from=&to=&limit=&cursor=` answers `events[]`, newest first, and `coverage { from, to, gaps[] }`. `limit` is 1 to 200, default 100. Later pages stay at the time the first page was read.

| `type` | Read from |
|---|---|
| `rating_published`, `band_changed`, `rating_withheld` | Each published risk snapshot that holds the asset (#179) |
| `model_version_changed` | Two snapshots in a row under different model versions |
| `coverage_lost`, `coverage_restored` | Published snapshots of the same cohort without the asset. The same interval is in `coverage.gaps`; `to` is `null` while it lasts. |
| `correction` | An accepted registry correction (#158), a reissued rating, or the current rating set back to an earlier snapshot. `amends` names the earlier event where there is one. |
| `override_applied`, `override_expired` | Audited review measures (#184) |
| `identifier_event` | Registry operations on the asset (#157) |

- **`attribution`** is `{ model_change, input_change, coverage_change }` or `null`. It comes from the attribution stored at publication. Between two ratings of one model version, the publication's own data rule is applied to the two stored items. If neither gives a cause, it is `null` and the summary says the cause was not recorded.
- **No score:** a summary names the band, never the number, so the history of a withheld asset holds no overall figure.
- **Not served:** a reviewer's free text, role or approval reference. New evidence is not an event of its own; `evidence_ids` and the evidence route give it for each snapshot.
- **Failure:** if any record cannot be read, or a stored rating does not match its hash, the answer is a 503, never a shorter history.

## Methodology changes (#220)

Module `worker/handlers/v1/methodology-changes.js`. Read only. Tests: `test/v1-methodology-changes.mjs`.

`GET /api/v1/methodology/changes?since=&type=&model=&limit=&cursor=` answers `entries[]`, newest first: `{ id, at, date, type, title, summary, effect, model_versions, cohorts, transition_id, asset_ids, snapshot_id, url }`. `model` is a family or one version. `limit` is 1 to 200, default 100.

| `type` | Read from |
|---|---|
| `model` | A version put into use, with its change note (#176, #185), or withdrawn by a rollback |
| `correction` | A reissued rating snapshot (#179). `asset_ids` names up to 50 assets whose overall rating changed. |
| `data-source`, `coverage`, `policy` | Nothing records these yet, so the list is empty. `types_recorded` names the types that are recorded. |

An entry exists only where a record does. A version put into use without a change note says that none was recorded. `test/v1-methodology-changes.mjs` checks that every model version behind a published snapshot has an entry dated on or before that snapshot.

## Asset evidence (#222)

Module `worker/handlers/v1/evidence.js`, `handleV1Evidence(request, env, opts{now, register, licenceRegister})`. It returns `null` for any other path. Tests: `test/v1-evidence.mjs`.

| Route | Answers |
|---|---|
| `GET /api/v1/assets/{id}/evidence` | The evidence of one asset in one published risk snapshot (#179): the item, each driver (dimension) with its severity, band and status, the features behind it and the observations behind each feature. Default: the cohort's current snapshot (its pointer). `?snapshot=` addresses one published snapshot; `?as_of=` picks the latest snapshot whose as-of and publication are both at or before that time. `?format=json` or `?format=csv` returns the export file instead of the envelope. |

Body (`data`), in the shape the browser export reads (`assets/js/research-export.js` `build()`), so the page, the JSON export and the CSV export use one builder:
- `subject` `{ subject_type: "asset", subject_id }` (#156): the asset, in the shape every `/api/v1` item uses ([subjects.md](subjects.md)). The id is the one the snapshot holds.
- `asset` `{ subject_type, asset_id, name: null, symbol: null, name_reason: "not-recorded", classes }`. A risk snapshot holds no display name.
- `snapshot` `{ snapshot_id, cohort_id, as_of, published_at, content_hash, revision_of, item_hash, model_version, model_role, model_card_url, aggregation, rating, dimensions, unattributed_features, evidence, links, critical_condition, overrides }`. `overrides` is the list of override markers the published item carries (#184), empty when there are none.
  - `rating` `{ status (lifecycle word), value (severity or null), band, label, direction, horizon, as_of, confidence, coverage, withheld_reason, reasons }`. No value or band is invented for an item that is not rated.
  - `dimensions[]` `{ key, label, required, state, status (#119 word), reason, severity, band, as_of, weight, contribution, evidence_ids, features[] }`. `weight` is `null` when the model aggregates without weights (`worst_of`); the export labels it `unavailable` with reason `not_weighted: worst_of`.
  - `features[]` `{ key, value, unit, status, feature_status, reason, observed_at (window end), computed_at, age_seconds, source (array), sources, window, definition_version, missingness, observations[] }`. A value whose window end is older than the version's `onboarding.max_input_age_days` is `stale` with reason `older_than_max_input_age`; a measured zero is `observed_zero`; a missing input is `null` with reason `input_<missingness>`. A driver that was not assessed and has no stored feature row lists one `unavailable` input with reason `no_feature_recorded`.
  - `observations[]` `{ observation_id, metric_key, value, unit, status, source, source_class, observed_at, ingested_at, age_seconds, raw_ref }`.
  - `cap_usd`, `cap_status`, `cap_as_of`, `rank`, `rank_status`, `rank_reason`, `cap_inputs { formula, price, circulating_supply }`: what the #166 capitalization read answers for this risk snapshot's `as_of` and `published_at`, never today's figure. `price` and `circulating_supply` (whole units) carry unit, status, time and source, so the figure can be computed again from the file. A price in another currency names the FX rate, its date and source in `formula`; netted representations are counted there and listed in `links.capitalization`. A value under a source licence is `null` with reason `withheld_under_licence: <licence>`. An asset in no ranking published by then has `cap_status: "unavailable"` and `rank_reason: "not_in_a_published_ranking"`. When the ranking cannot be read the reason is `capitalization_unreadable` and the answer is `no-store`. Only the `fungible` ranking is read: real-world assets have their own (#171).
- `superseded_by` `{ snapshot_id, as_of }` when a revision of this snapshot exists, else `null`. A superseded snapshot is still served as published.
- `evidence_items` (#184 extension): `{ status: "recorded", evidence_items_version, evidence[], counts, counterevidence, licence_register, overrides }` from `assetEvidencePayload()`. Only items recorded, and review decisions made, by the snapshot's as-of are counted. Each item keeps its `stance` and `role` (`counterevidence` for a contradicting item) and its `doc_url`. Without the `evidence_items` table the section is `status: "unavailable"`, reason `not-recorded`, never an empty "no evidence".
  - `overrides.applied[]`: the markers the published item carries (reason code, expiry), each with `applied_in_snapshot: true` and `state_now`.
  - `overrides.not_applied[]`: overrides recorded for the subject by the as-of that were not in force then (expired, revoked, not started), with `state_at_snapshot`. An expired override is never shown as applied.
- `licence_register`: the register version used, or `null`. On the default path it is `source-licences/1@<reviewed_at>:api`.

The envelope `status` is `partial` when the item is `partially_assessed` (assessed in part, no score), otherwise `populated`. Owner confirmed 2026-12-16 (#222): an item that was partially assessed and has no score stays `partial` in the endpoint and in the JSON and CSV exports; it is not reported as withheld or unavailable.

### Rules
- **Licence register: the channel register (owner decision 2026-12-16, #222/#195).** When the caller passes no register (the router passes none), the endpoint uses the channel register `docs/data-contracts/source-licences.json`. The file is bundled into the Worker as a JSON import: no fetch, no KV read or write. `sourceRegisterFor(reg, "api", now)` in `worker/lib/licence-register.js` converts it to the per-source shape `{ register_version, sources: { <source>: { redistribution, licence } } }`. A source is `allowed` only when every licence row naming it passes `fieldDecision()` on the `api` channel: active or expiring, an owner `decision_ref`, and a redistribution class that covers `api`. Otherwise it is `forbidden`, with `licence` set to `<licence_id> (<reason>)`, for example `lic-coingecko-public-api (licence_under_review)`. The same register applies to the `?format=json|csv` downloads, so the endpoint and both files withhold the same values.
- **Fail closed.** A register that fails `registerProblems()` (wrong schema, an active row without `decision_ref`, a document that is not an object) resolves to no register: nothing is cleared and `licence_register` is `null`. A source absent from the register is withheld with licence `not in the licence register`. A restricted observation, a feature built from any restricted source, and an evidence summary from one carry `value: null`, `withheld_under_licence: true`, the `source` and the `licence`. A withheld zero has status `observed`, never `observed_zero`, because that status states the value (#222). Today every row in the channel register is `under_review`, and the published risk-cohort sources are not listed in it. Until the owner records grants, the endpoint therefore withholds every value and names each one.
- **Injection (tests).** `opts.register`, already in the per-source shape, takes precedence; `null` means "no register". `opts.licenceRegister` is a `source-licences/1` document to use in place of the bundled file, read through the same conversion. Only `redistribution: "allowed"` clears a source.
- **Browser export register.** The page export reads `assets/fixtures/research/licences.json` (synthetic `demo-1`, keyed by display names such as `Demo market feed A`). It shares no source id with the channel register, so the two registers do not disagree on any source. The demo sources would all be `not in the licence register` under the channel register. The browser path is unchanged.
- **No recompute, no provider call.** The body is read from the stored item, its lineage chain and the evidence tables. `test/v1-evidence.mjs` and `test/risk-cohort-public-reads.mjs` fail on any outbound request.
- **Past as-of.** The snapshot then current: as-of and publication at or before the requested time, so a revision published later is not served for an earlier time and the original is marked superseded. Before any snapshot the answer is 404 `not_found` with `reason: "no_snapshot"` and the snapshots that exist. Current data is never served under an old date.
- **Not found.** An identifier in no published snapshot is 404 with `reason: "unknown_subject"` and `hint { resolver, candidates }`: `/api/v1/assets/{id}` for a canonical id, `/api/v1/resolve?ticker=` otherwise, and up to five published subjects sharing the first three characters. A subject in no cohort's current snapshot is 404 `no_current_snapshot` with its past snapshots.
- **Export.** `?format=json|csv` returns `research-export.js` `toJSON`/`toCSV` of `build(data, register)`: byte-identical to what the page builds from the same body, formula-safe CSV cells, `snapshot_id` and `model_version` on every CSV row, `content-disposition: attachment` named by asset and snapshot.
- **Caching.** `public, max-age=300`. The ETag is `"<snapshot_id>.<digest>"` (JSON) or `"<snapshot_id>.<format>.<digest>"` (files); the digest covers markers that can appear later (superseded, override state). `If-None-Match` gives 304. 404s are cached 60 s; 503s are `no-store`.
- **Withdrawn model (#754).** When the current rating came from a rolled-back model version, a read without `snapshot` or `as_of` is 404 `not_found` with `reason: "model_withdrawn"` and the snapshot to read instead, `no-store`. A read that names the snapshot or an as-of still answers, marked `model_withdrawn` (in the JSON and CSV exports too), but is `no-store` and never a 304.
- **Errors.** `invalid_id`, `invalid_parameter` (format, snapshot, both `snapshot` and `as_of`), `invalid_as_of`: 400. `not_found`: 404. `method_not_allowed`: 405. `registry_unavailable` (no database, unreadable snapshots, failed integrity check): 503.
- **Registration.** Declared in `V1_ROUTES` and dispatched by `handleV1`. The contract-index row and the `test/run.mjs` line are requested from session 03 on #200.

## Measured cost, for #114

Reproduce with `node test/read-api-v1.mjs`; it prints a `MEASURE` line. Synthetic fixture on the node:sqlite D1 shim:

| Catalogue | List bytes | List D1 statements | List time (shim) | Detail bytes |
|---|---|---|---|---|
| 25 assets | ~22.6 KB | 7 (was 127) | ~2 ms | ~2.0 KB |
| 100 assets | ~88.8 KB | 7 (was 502) | ~4–8 ms | ~2.0 KB |

The list loads names, labels, published deployments, lifecycle events and inclusion decisions for the whole as-of set in one statement each (`prefetch` in `assets.js`, `decisionsAt` in `inclusion.js`). It uses the same predicates and order as the per-subject readers. So the statement count no longer grows with the catalogue, and the test checks that every list item equals the per-subject detail projection field for field.

**Rows read** come from D1 itself, in the local Cloudflare runtime. The shim
cannot report them. Reproduce with `node scripts/measure-read-api.mjs` (about
15 seconds). Synthetic assets, one published ranking:

| Request | Bytes, 25 | Statements, 25 | Rows read, 25 | Bytes, 100 | Statements, 100 | Rows read, 100 |
|---|---:|---:|---:|---:|---:|---:|
| Asset list, whole catalogue | 30301 | 7 | 254 | 119480 | 7 | 1004 |
| Asset list, 10 per page | 12639 | 7 | 254 | 12662 | 7 | 1004 |
| Asset search | 13696 | 7 | 254 | 13697 | 7 | 1004 |
| One asset | 2443 | 14 | 20 | 2443 | 14 | 20 |
| Ranking, whole cohort | 17790 | 8 | 229 | 65949 | 8 | 904 |
| Ranking, 10 per page | 8369 | 8 | 229 | 8376 | 8 | 904 |
| Ranking by snapshot id | 17836 | 8 | 229 | 65995 | 8 | 904 |
| One capitalization | 1447 | 6 | 19 | 1447 | 6 | 56 |
| Capitalization history | 738 | 2 | 28 | 738 | 2 | 103 |

The first measurement read 435 rows more for every check that a table exists,
because it asked `sqlite_master`, which has no index. One asset made that check
five times and read 2,195 rows; it now reads 20. The checks now name the table
instead, and `test/read-api-v1.mjs` and `test/read-api-v1-caps.mjs` fail if a public read asks
`sqlite_master` again.

The rows read still grow with the catalogue, because every catalogued subject is projected so that filters and counts are exact. For more than a few hundred subjects, the public list should still be served as a replaceable hot read from KV or a cache, with D1 as the source (#114). Shim times are not Workers latencies. Limits wait for a baseline measured on real data.

## Router registration and exposure policy

All 18 method/path rows in `V1_ROUTES` are enabled by default, preserving
the routes already served by the Worker. Four of them are the #179 snapshot
reads, routed on the owner's decision of 2026-12-16 (see below). The Worker binding
`V1_API_ENABLED=false` disables them together. A disabled request responds
with the typed v1 `not_found` envelope and HTTP 404. This setting is read
by the dispatcher for both direct Worker requests and requests forwarded by
a bound Pages router. Pages without an API binding returns 503
`api_not_bound`.

The Worker dispatches `/api/v1` and `/api/v1/*` to `handleV1`, the single
v1 dispatcher. Unknown v1 paths receive the same typed 404 envelope with a
route-specific message. The rest of the API namespace returns JSON 404s
on unmatched paths. GET and HEAD `/api/` serve the documentation page.

The 17 GET operations issue no writes. POST corrections remains limited to
five submissions per minute per IP and returns 503 if the rate limiter or its
KV store is unavailable. Successful, refused and unbound requests are
covered by the dispatcher and front-door tests.

## Risk snapshot reads (#179)

Module `worker/handlers/snapshots.js`, `handleSnapshots(request, env, opts{evaluators, now, maxAgeSeconds})`, last in the dispatcher's order. It reads `env.HEALTH_DB`, like the other `/api/v1` reads (owner decision 2026-12-16; earlier drafts read `env.DB`). It returns `null` for any path outside `/api/v1/snapshots`.

| Route | Returns |
|---|---|
| `GET /api/v1/snapshots/latest?cohort=…` | The cohort's current snapshot (`current`, `current_but_aged`, or `withdrawn` when every model version in it was rolled back; `withdrawn_versions` names them) or 404 `no_snapshot_yet`; 400 `cohort_required` |
| `GET /api/v1/snapshots/{id}` | The snapshot and its items as published, with the superseded marker; 404 `unknown_id` |
| `GET /api/v1/snapshots/{id}/items/{subject_type}/{subject_id}` | One item; 404 `unknown_id`, `item_withheld`, `subject_not_in_cohort` |
| `GET /api/v1/snapshots/{id}/items/{subject_type}/{subject_id}/reconstruct` | The recomputed chain with `equal`, the published hashes and `hash_equal`; `superseded` and `model_withdrawn` as on the item, and `no-store` when withdrawn; 503 `evaluator_unavailable`. A value in the chain whose source licence does not permit it now is `null` with `withheld_under_licence`, `values_withheld` is `true` and the answer is `no-store` (#195) |

A malformed id is 400 `invalid_snapshot_id`; a stored snapshot that fails the read integrity checks is 500 `integrity_error`, `no-store`. When the database or the record of withdrawn model versions cannot be read, every snapshot read is 503 `snapshots_unavailable`, `no-store` (#754). The full contract is [`docs/models/snapshots.md`](../models/snapshots.md).

**Body shape.** These routes keep the handler's own body (`{ snapshot, ... }`, `{ status }` or `{ error }`), not the envelope above. Whether they move to the envelope is session 03's ruling and is not made here. Until then `assets/js/api-client.js` lists the routes but does not interpret them as envelope payloads: their errors are plain HTTP errors with no typed code, and a 2xx body is a `schema` error (`test/api-client.mjs`).

## Follow-ups
- **KV hot reads and a stale state.** `status: stale` needs a freshness budget for the directory, set after a baseline is measured.
- **The corrections marker** (#158) and its change-feed events.

## Corrections name their subject (#156)

Each entry of `GET /api/v1/corrections` and `GET /api/v1/assets/{id}/corrections` has `subject { subject_type, subject_id }`, and so does the per-asset answer itself (`data.subject`). The flat `subject_id` and `subject_type` stay, with the same values. `correctionEntry` requires `subject`.

## Pinned example payloads (adapter contract for Session 06)

`test/fixtures/v1-payloads/` holds one response per case. There are 29 cases covering all 18 routes in `V1_ROUTES`:
- directory: list with a cursor, detail, tombstone, corrected ticker, excluded, licence-withheld fields, unknown id, storage unavailable (503);
- registry: resolve, excluded, entity, registry changes;
- corrections: global log, per-asset log with marker, intake receipt;
- rankings: partial cohort with a withheld row, snapshots, capitalization history;
- capitalization: ranked, withheld, licence-withheld price, storage unavailable (503);
- coverage;
- an unknown `/api/v1` route;
- snapshot reads (#179): latest with none yet, unknown id, malformed id, unknown item, unknown reconstruct. No risk snapshot exists in this world; populated snapshot bodies are pinned by `test/snapshot.mjs`.

Each file holds the request, the owning handler, the HTTP status, the content type, cache and ETag headers, the full body, and `shape`, the recursive key/type tree of the body. Arrays merge their elements' shapes.

`node test/v1-payloads.mjs` builds the synthetic world twice and checks that:
- the two builds give byte-identical payloads, because ids are seeded and hashes and cursors are pinned exactly;
- every route has an example;
- no payload carries the reporter's contact or note;
- every body is the typed envelope, and every error has `data.error.code`, except the snapshot reads, which are checked against their own shape (JSON with a string `status` or `error`, no `data`);
- each payload still equals its pinned file, key shape included.

A handler change that alters a public field fails here until the examples are regenerated with `node test/v1-payloads.mjs --update` and the diff is reviewed.

These payloads are synthetic. They are not rankings and are never published (#195).
