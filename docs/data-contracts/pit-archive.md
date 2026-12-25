# Point-in-time input archive: record format and as-of rules (`pit-archive/1`)

Owner: #245 (fixture format and as-of acceptance, session 10). The D1 store is in §10; raw evidence objects belong to #114. Identifier shape and lifecycle states belong to #110 / #149 / #152. Status words belong to #119.
Reference implementation: `validation/lib/pit-archive.js` (pure, offline). Acceptance suite: `test/validation-archive.mjs`.
Fixture: `validation/fixtures/pit-archive/generate.mjs` (synthetic). A readable sample is in `example.jsonl`.

This is the **export and fixture format**. The D1/R2 layout chosen by #114 must round-trip to it: `exportReplay` from storage must produce the same bytes as the reference implementation for the same entries. Consumers: walk-forward #248, outcomes #249, baselines #251, history #252, benchmark #253.

> All fixture data is synthetic. It describes no real asset, and no rating, ranking or conclusion may be drawn from it.

## 1. Two times on every entry

| Field | Meaning |
|---|---|
| `observed_at` | Valid time: when the world was in the stated state (ISO-8601 UTC, `…Z`). |
| `ingested_at` | Knowledge time: when the archive first learned it. |

**As-of rule.** A read at knowledge time `T` sees only entries with `ingested_at <= T`. For each version key, it sees the latest such version. It never sees a later version, and it never sees that a later version exists: entries carry only backward links (`version`, `supersedes`).

## 2. Observation entry

| Field | Type | Notes |
|---|---|---|
| `kind` | `"observation"` | |
| `subject_id` | canonical id | `ast_ / dep_ / col_ / ent_ / prt_` + 26 Crockford base32 (#149). A wallet address cannot match. |
| `source` | string | Key in the single source register (#161/#195). |
| `dataset` | string | e.g. `price_usd`, `depth_usd_2pct`. |
| `observed_at`, `ingested_at` | ISO time | See §1. |
| `effective_date` | `YYYY-MM-DD` | The date the value is used for. |
| `unit` | string | Explicit unit; no implicit currency. |
| `value` | number, string or null | null unless status is `observed`, `observed_zero` or `partial`, and always null for `hash_only`. |
| `value_hash` | `sha256:…` or null | Hash of `{"value":…}`, kept for every value, including hash-only ones. |
| `derived` | object or null | Whitelisted derived features. Set only for `hash_only`. |
| `status` | #119 word | Storable: `observed`, `observed_zero`, `partial`, `unavailable`, `conflicting`. `stale` is a read-time judgement, and `demo` is never archived. |
| `reason` | string or null | Required unless the status is `observed` or `observed_zero`. |
| `storage_class` | `full`, `internal` or `hash_only` | What the archive may keep, taken from the source register at admission. It is distinct from the #194 `licence_class` (licence terms); the default mapping is in §7. |
| `content_hash` | `sha256:…` | Canonical JSON of everything except `ingested_at`, prefixed with the format. |

**Version key:** `(subject_id, source, dataset, observed_at)`.

## 3. Membership entry (time-bounded universe relation)

| Field | Notes |
|---|---|
| `kind` | `"membership"` |
| `universe` | Cohort name, e.g. a published top-N list. |
| `subject_id` | Canonical id. |
| `valid_from` | Date of entry into the universe. |
| `valid_to` | Exclusive end date, or null while active. |
| `end_reason` | `delisted`, `migrated`, `redenominated`, `merged`, `split` or `withdrawn` (the #152 operations). Set together with `valid_to`. |
| `successor_id` | Canonical id, for migration, redenomination or merge. |
| `evidence` | Short reference to the dated evidence. |
| `ingested_at`, `content_hash` | As for observations. |

**Version key:** `(universe, subject_id, valid_from)`.

An ending is a *new version* of the interval, ingested when it became known. A subject that later ends stays in every cohort it belonged to. `cohortAsOf(D)` returns it as `active` for every `D < valid_to`, and under `ended`, with its reason and successor, from `valid_to` on.

## 4. Building an archive from deliveries

- **Order-independent:** deliveries may arrive in any order.
- **Ordering:** for each version key, entries are ordered by `(ingested_at, content_hash)`.
- **Duplicate delivery:** content equal to the previous version is a redelivery. It is dropped, and the earliest ingestion wins.
- **Restatement:** different content is appended as `version n+1`, with `supersedes` set to the previous hash. Nothing is overwritten. A correction back to an earlier value is still a new version.
- **Ambiguity:** two different contents for one key at the same `ingested_at` are refused (`ambiguous_restatement`).
- **Archive hash:** the hash over `(content_hash, ingested_at)` of all entries in canonical order. It is identical for any delivery order or duplicate pattern.

## 5. Gaps and staleness

- Deliveries claiming `observed` or `observed_zero` require a non-null value at admission, before licence redaction. A genuine zero is accepted; a hash-only stored row may still omit its raw value when its value hash is retained. An outage is stored as an explicit gap entry: `status: "unavailable"`, `reason`, `value: null`. Absence of a record is not a gap.
- `valueAt(series, D)` never carries a value forward silently:
  - **Latest entry is a gap:** returns the gap. The last usable value is offered only under `carried`, marked `stale`, with `age_ms`.
  - **Latest usable value older than the budget:** returns `status: "stale"`, `reason: "older_than_budget"`, with the age.
  - **Nothing known:** returns `unavailable` / `no_record`, never zero.
- **Before the first ingestion:** an as-of read returns `before_archive: true`, not an empty world.

Freshness budgets per dataset are #109/#146's. `valueAt` takes the budget as an argument.

## 6. Cohort manifest

`cohortManifest({universe, date, cutoff})` returns `{format, universe, date, cutoff, subjects[], ended[], inputs[], manifest_hash}`:

- `subjects[]` and `inputs[]` (content hashes) are sorted.
- `manifest_hash` is the canonical hash of the rest of the manifest.
- `resolveManifest` must resolve 100% of `inputs` to archive entries, and each entry must be one the snapshot could use (#588, applied to the archive):
  - **Identity:** an observation of a subject in `subjects[]`. A membership record, or an observation of another subject, is `foreign`.
  - **Availability:** `ingested_at` at or before `cutoff`. Anything later is `late`.
  - **Superseded inputs:** an input that a restatement ingested before the cutoff had already superseded is accepted when the manifest cites it explicitly and both checks pass (owner decision on #588, recorded in #684). It is listed under `superseded` with the newer hash.
  - `ok` is true only when nothing is `missing`, `foreign` or `late`.
- **Publication gate:** `publicationGate({archive, manifest, write, lastComplete})` publishes only when the archive write succeeded and `resolveManifest` is `ok`. Otherwise publication is blocked, with reasons `archive_write_failed`, `inputs_unresolved` or `no_manifest`, and the last complete cohort stays served with status `stale` from the blocked date. With no complete cohort yet, the status is `unavailable`, never an empty or partial cohort.
- `lateArrivals(manifest)` lists entries observed on or before the snapshot date but ingested after its cutoff, flagging restatements.

## 7. Storage classes (licence constraint)

| Class | Stored | In replay export |
|---|---|---|
| `full` | value | value |
| `internal` | value | hash only |
| `hash_only` | `value_hash` + `derived` only; the raw value is dropped at admission | hash and derived features |

Default from the #194 `licence_class` (session 12), fail-safe:
- `synthetic`, `public_domain`, `open_attribution` → `full`
- `vendor_terms_restricted`, `unknown` → `hash_only`

A source whose recorded terms explicitly allow internal storage is registered as `internal`. The register (#161/#195) is the authority; this mapping applies only when it is silent.

## 8. Personal data and retention

- **Closed schema:** the field sets are closed, and an unknown field such as `wallet` is refused at admission.
- **No wallet data:** subject ids must be canonical, so a wallet address cannot enter. Wallet histories stay out of the archive unless aggregated.
- **Retention:** the archive is exempt from the 180-day behavioural prune (`runRetentionPrune`). The table naming and the before/after count test against the real job are remaining acceptance for #114 / #245's storage owner.

## 9. Replay export (JSONL)

- **Header line:** `{format, from, to, knowledge_time, first_archive_date, count, entries_hash, note}`.
- **Body:** one canonical JSON entry per line, in archive order.
- **Determinism:** the export is byte-identical for any delivery order.
- **Window start:** windows cannot start before `first_archive_date` unless a licensed historical dataset is added (DeFiScoring/website#245), and no historical backfill is claimed. The header `note` states this.

## Acceptance status for #245

Covered by `test/validation-archive.mjs`, against the format and the fixture:
- As-of for day 15 and day 25 (delisted subject).
- The restatement is hidden before its ingestion time.
- Identical manifests across duplicates and out-of-order delivery.
- Explicit outage gap with no silent carry-forward.
- 100% manifest resolution, with identity and ingestion-time checks. An explicitly cited superseded input is accepted (#588).
- A failed archive write or an unresolved input blocks publication and keeps the last complete cohort, labelled stale.
- Hash-only licence.
- No wallet field.

Covered by `test/pit-archive-store.mjs`, against the D1 store (§10):
- The replay export from storage is byte-identical to the reference.
- 100% of a published snapshot's inputs resolve to an entry by hash.
- The real retention job leaves every entry in place, and the tables have no wallet column.

Remaining:
- Migration 0079 in production, and the owner's opening of the archive.
- Publishing the real first archive date. It needs a licensed source (#195).
- Collectors that write membership and outage entries (#182).

## 10. D1 store

Tables: `migrations/0079_pit_archive.sql`. Library: `worker/lib/pit-archive-store.js`.

| Table | Holds |
|---|---|
| `pit_archive_entries` | Admitted entries, one row per entry and ingestion time. `version` and `supersedes` are derived when the archive is read. |
| `pit_snapshot_inputs` | Which entry each input observation of a snapshot is. |
| `pit_archive_opening` | One row, recorded once, with the role and the reason. |

- **Before the opening** nothing is enforced. A publication may archive its inputs, but does not have to.
- **After the opening** a publication run must pass `archive`. The entries, the links and the snapshot are written in one batch. If an input cannot be archived, the run is recorded as `failed` and the last complete snapshot stays current.
- **The database enforces it too:** a snapshot cannot become current while any of its inputs lacks a link, whoever writes the row. A link must name an entry with the same subject, source, dataset, times and value as the observation.
- **Rollback:** a snapshot published without an archive cannot become current again after the opening. Open the archive before the first real publication.
- **Statuses:** the lineage statuses `insufficient` and `unpriced` are stored as `unavailable`, with the reason `collector_<status>`.
- **Limit:** for a hash-only source the database cannot compare the value, because it is not stored.
- `archiveStatus()` returns the first archive date, or null while nothing is stored.
