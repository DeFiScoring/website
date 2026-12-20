# Cohorts, last-complete-cohort preservation and the as-of cache (#198)

Contract version: **1** · Modules: `worker/lib/cohorts.js`, `worker/lib/asof-cache.js`, `worker/lib/cohorts-d1.js` · Tests: `test/cohorts.mjs` (D1 part: `test/lib/cohorts-d1-checks.mjs`)

A failed crawl must never replace good data with nothing. A crawl writes into a *staging* cohort, and only a *complete* cohort becomes what readers see, through one compare-and-swap of a per-dataset pointer. When a crawl fails, readers keep the last complete cohort with its original `as_of`, labelled stale once it is past its freshness budget.

`cohorts.js` and `asof-cache.js` are pure. Storage is `worker/lib/cohorts-d1.js` over migration 0061: `cohorts` rows plus a `current_cohort` pointer per dataset in D1, with a rebuildable KV copy (see [Storage](#storage-d1-and-kv)). It follows these rules. Freshness budgets belong to #146 (`worker/lib/freshness.js`), and `selectServed` takes that module's evaluation as an injected function.

## Cohort states

`staging` → `complete` → `promoted` → `superseded`, or → `abandoned`.

| Function | Rule |
|---|---|
| `newCohort({ dataset, cohort_id, as_of, started_at })` | Starts a staging cohort. `as_of` is the observation time the cohort describes. |
| `addItem(cohort, item)` | Adds one item per subject: `{ subject_id, status, value?, reason? }`, with a #119 status. A status other than observed carries a `reason` and no value, so there is no zero-fill. An identical re-add is a replay and changes nothing. A different item for the same subject is refused (`duplicate_subject`). |
| `completeness(cohort, expected)` | A cohort is complete when every expected subject (from the registry, #110) has an item, observed or with an explicit exception status, and no subject is unexpected. `coverage` is the share of expected subjects that were observed. |
| `finalize(cohort, expected, { policy })` | Moves the cohort to `complete`, or to `abandoned` with a reason. A partial cohort completes only when the dataset's policy says `allowPartial`, and `minCoverage` still applies. |
| `abandon(cohort, reason)` | Records a failed crawl. Nothing already promoted is touched. |
| `promote(pointer, cohort, { expectedVersion, current })` | Compare-and-swap. The pointer moves only if its version is still the one the caller read. Of two racing promotions exactly one wins, and the loser becomes `superseded` (`pointer_moved`). A cohort older than the current one never replaces it. The previous cohort becomes `superseded` and is retained, so frozen historical ranks (#111) can be served. |

## What readers get: `selectServed`

`selectServed({ pointer, getCohort, evaluate, latest })` returns `{ view, reason, usable, status, cohort_id, as_of, age_ms, coverage, items, refresh }`.

| `view` | When | `usable` | `status` (#119) |
|---|---|---|---|
| `fresh` | The promoted cohort is within its stale budget. | yes | `observed` |
| `stale` | Past the stale budget, past the withhold budget, or of unknown or invalid age. The cohort is the **same** promoted cohort, never an empty or partial substitute. | yes before the withhold budget, no after (shown, but not used in scores or ranks; #146) | `stale`, or `unavailable` once withheld |
| `partial` | The promoted cohort completed under `allowPartial`. Coverage is shown. | yes | `partial` |
| `unavailable` | No cohort has ever completed, or the promoted cohort's row is missing. `items` is `null`, never `[]`. | no | `unavailable` |

`refresh` names the most recent crawl when it is not the one being served (`{ cohort_id, state, reason }`), so a stale answer can say *why* it isn't fresher, for example `abandoned: missing_subjects`.

### Reason codes

| Code | Meaning |
|---|---|
| `no_complete_cohort` | No cohort for this dataset has ever been promoted. |
| `promoted_cohort_missing` | The pointer names a cohort whose row cannot be read (an error, not empty data). |
| `within_budget` | Fresh. |
| `past_stale_budget` | Served stale, still usable. |
| `past_withhold_budget` | Served stale, shown but withheld from computation. |
| `unknown_age` | The cohort's `as_of` is missing or unreadable. Treated as stale and unusable. |
| `invalid_age` | The cohort's `as_of` is in the future beyond clock skew (#146). Treated as stale and unusable. |
| `partial_by_policy` | The cohort was completed under an explicit partial policy. |
| `missing_subjects` | The crawl did not cover every expected subject. The cohort is abandoned. |
| `unexpected_subjects` | The crawl returned subjects outside the expected list. The cohort is abandoned. |
| `no_observations` | Nothing in the crawl was observed (for example, every read timed out). The cohort is abandoned whatever the policy, so a total outage never replaces the last complete cohort. A verified empty read (`observed_zero`) counts as observed. |
| `below_min_coverage` | The cohort is under the policy's minimum coverage. It is abandoned. |
| `not_staging` | Items were added to, or the crawl was finalized on, a cohort that is no longer staging. |
| `not_complete` | Only complete cohorts can be promoted. |
| `pointer_moved` | Another promotion won the race. The cohort is superseded. |
| `older_than_current` | The cohort describes an older `as_of` than the promoted one. It is superseded. |
| `dataset_mismatch` | The cohort and the pointer belong to different datasets. |
| `withdrawn` | The pointer's cohort is withdrawn. Readers get explicit unavailability, not its items. |
| `cached_not_current` | A cached copy is for a cohort other than the pointer's (superseded, or written by a late cache warmer). It is refused and the store answers. |
| `cached_not_promoted` | A cached copy has the current id but is not in state `promoted`. It is refused. |
| `cached_unreadable` | The cached bytes do not parse as a cohort. They are refused. |

**Cached reads** (`readCachedCohort({ pointer, cachedText, getCohort, withdrawn })`): the pointer, read from D1, picks the current cohort. A KV copy is used only when it is that cohort, promoted and not withdrawn. Otherwise the cohort is read from the store and the refusal reason is returned. A superseded cohort left under the fixed `cohort:<dataset>:current` key therefore cannot be served. `selectServed` takes the same `withdrawn` callback.
| `duplicate_subject` | A different item was added for a subject that already has one. |
| `bad_status` | The item has no subject, a status outside #119, or a non-observed status without a reason. |
| `value_without_observation` | An unavailable or insufficient item carried a value. |
| `crawl_failed` | The default reason for an explicitly abandoned crawl. |

### Bytes

`serializeCohort` gives the single canonical byte form (keys sorted at every depth), used for the D1 row, the KV copy and comparisons. `cohortHash` is the sha256 of those bytes. When KV is emptied, the promoted cohort is rebuilt from D1 with identical bytes.

## Storage (D1 and KV)

`migrations/0061_cohorts.sql` creates `COHORTS_SCHEMA` from `worker/lib/cohorts-d1.js` unchanged (slot claimed on #200). It is additive. `d1CohortStore(db, { now })` persists the pure rules:

| Table | Holds |
|---|---|
| `cohorts` | One row per `(dataset, cohort_id)`: state, `as_of`, `started_at`, `completed_at`, reason, coverage, partial, `body` (the `serializeCohort` bytes) and `body_sha256`. |
| `current_cohort` | The pointer of each dataset: `cohort_id`, `previous_cohort_id` and `version` (1 or more; no row means version 0, nothing promoted). |

| Method | Rule |
|---|---|
| `saveCohort(cohort)` | Writes a staging, complete or abandoned cohort, replacing that cohort's earlier staging row. A promoted or superseded row is never rewritten (`immutable`). A promoted or superseded cohort cannot be written here at all (`promote_via_store`). |
| `promoteCohort(dataset, cohort_id, { expectedVersion })` | Runs the pure `promote` on the stored rows, then writes one D1 batch (a transaction). The row becomes `promoted` only while the pointer is still at `expectedVersion` and the row is still `complete`. The pointer moves only if that row is now promoted. The previous cohort becomes `superseded` only if the pointer moved. A cohort that loses (`pointer_moved`, `older_than_current`) is stored as superseded. A row that stopped being complete in between gives `not_complete` and changes nothing. An unknown id is `not_found`. |
| `readPointer(dataset)` | The pointer, or the empty pointer. |
| `getCohort(dataset, cohort_id)` | The stored cohort, or `null`. If the bytes no longer match `body_sha256` or do not parse, it throws with reason `corrupt_row`. |
| `rebuildCache(kv, dataset, { withdrawn })` | Writes the promoted row's `body` to KV under `cohort:<dataset>:current` byte for byte, so the copy equals `serializeCohort` of the promoted cohort and has the same `cohortHash`. With nothing promoted, or the current cohort withdrawn, it deletes the key. A KV error is reported (`kv_error`), never thrown. |
| `readCurrent(kv, dataset, { withdrawn })` | `readCachedCohort` with the D1 pointer. D1 is read for the cohort only when the copy is missing, refused or unreadable, or KV errors. |

A body over `MAX_BODY_BYTES` (1,900,000 bytes, under D1's 2 MB value limit) is refused before any write (`too_large`). Nothing in the worker constructs the store yet; endpoint wiring is #110/#111.

## As-of cache envelope (`asof-cache.js`)

This is a variant of `worker/lib/cache.js`, which keeps its signature and current callers. Callers move to the variant with their owners; the NFT case is #106/#123.

Envelope: `{ v, value, as_of, ingested_at, status, source, cohort_id?, evidence_ref?, reason?, soft_expires_at }`.

`envelopeGet` returns one of five outcomes:

| Outcome | Meaning |
|---|---|
| `hit` | The envelope is within its soft expiry (its freshness window). |
| `soft_expired` | The envelope is past its soft expiry but still stored. The caller serves it as stale or refreshes it. |
| `not_current` | `envelopeGet(kv, key, { now, expect })` was given the publication the authority selects (for example `{ cohort_id }`), and the stored envelope is for another one. No envelope is returned; `stored` names what was found. |
| `miss` | Nothing is stored, or KV's hard TTL elapsed. A hard expiry is indistinguishable from a miss by design. |
| `error` | KV threw, or the stored bytes are not an envelope (legacy bare `[]` included). |

`envelopePut` refuses three kinds of write:

- **A failure stored as data.** An empty-looking value (`[]`, `{}`, `0`) is storable only with status `observed_zero`, meaning the source affirmatively said "none". An `unavailable` or `insufficient` envelope must have `value: null` and a reason.
- **An explicit failure marker beyond its time limit.** `failureMarker({ reason, source, now })` lives at most `FAILURE_MARKER_MAX_TTL_S` (300 s), so a recovered provider is retried soon.
- **Demo data**, which is never cached.

A KV write error is reported (`kv_error`), never thrown, and the previously cached envelope stays in place.

## Not in this version

- A dataset whose cohort is larger than `MAX_BODY_BYTES` needs items stored outside the row (R2 or per-item rows). No dataset is that large today.
- Endpoint wiring of `as_of`, `cohort_id` and `status` into the M1 read endpoints (#110/#111), and the HTTP cache headers (#193).
- Migrating existing `cacheGet` callers.
- Numeric freshness budgets (#146 / #109).
