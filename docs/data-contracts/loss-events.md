# Data contract: external loss events and the exploit taxonomy

Version: 1.1.0
Taxonomy version: 1
Status: proposed (issue #507, parent #112). Not independently reviewed. No dataset is published with this contract.
Library: `worker/lib/loss-events.js` (`LOSS_EVENTS_VERSION`, `TAXONOMY_VERSION`)
Storage: `migrations/0052_loss_events.sql` and `worker/lib/loss-events-d1.js` (section 12)
Tests: `test/loss-events.mjs`

An external loss event is a past exploit or failure that affected a subject we cover, recorded once with its sources and its uncertainty. Class models, the protocol track and validators read the same record instead of each keeping a copy. The absence of a record is dated ("none recorded as of the review date"); it is never read as safety.

## 1. Name and scope

- The name is **external loss event**. Record ids use the prefix `ele_` (26 Crockford base32 characters, as in #149). It is a record id, not a registry subject id, so it is not one of the `ID_KINDS` in `worker/lib/ids.js`.
- It is not an *incident*. In this codebase an incident is a reviewer's grouping of our own alert events (#232: `incidents`, `incident_events`, `incident_dispositions`, ids `inc_`), and the internal review queue belongs to #235 (S14). No table, route, field or label in this contract uses either name. `test/loss-events.mjs` scans the library, the proposed schema and this document for it.
- Out of scope: scoring or weights (#113); alert incidents and dispositions (#232); outcome definitions, thresholds and calibration (#249); live detection of new events (#508); any bulk import from a third-party database before its terms are recorded (#195).

## 2. Record

One ledger entry is one **revision** of one event. A change (new figure, corroboration, retraction) is a new revision with a higher number. Nothing is updated or deleted.

| Field | Type | Unit | Unknown value |
|---|---|---|---|
| `event_id` | 'ele_' + 26 Crockford base32 | none | required; record rejected |
| `revision` | integer >= 1 | revision number | required; record rejected |
| `taxonomy_version` | string | none | required; record rejected |
| `event_kind` | enum EVENT_KINDS | none | required; record rejected (a candidate without a kind is not an entry) |
| `root_cause` | enum ROOT_CAUSES | none | 'unknown' |
| `state` | enum EVENT_STATES | none | 'reported' |
| `first_seen_at` | ISO-8601 date-time | UTC | required; record rejected |
| `confirmed_at` | ISO-8601 date-time or unknown | UTC | 'unknown' |
| `resolved_at` | ISO-8601 date-time, 'not_resolved' or unknown | UTC | 'unknown' |
| `subjects` | list of { subject_id (ast_/dep_/prt_/ent_/col_), role } | none | at least one required |
| `loss_channel` | enum LOSS_CHANNELS | none | 'unknown' |
| `loss_estimates` | list of { state, low, high, currency, method, source_confidence, source_ref } | decimal string in the stated currency | [{ state: 'unknown' }] |
| `recovery` | { state: value \| none \| unknown, amount?, currency?, source_ref? } | decimal string in the stated currency | state 'unknown' |
| `remediation_status` | enum REMEDIATION_STATES | none | 'unknown' |
| `timeline` | list of { at, description, source_ref } | UTC | empty list allowed; each entry needs a source |
| `sources` | list of { source_ref, role: evidence \| pointer } | none | at least one admitted evidence source required |
| `change_reason` | string or null | none | null; required when a revision changes event_kind, root_cause or taxonomy_version |
| `reviewer` | string | none | required; record rejected |
| `reviewed_at` | ISO-8601 date-time | UTC | required; record rejected |
| `review_by` | ISO-8601 date | UTC date | required; record rejected |
| `recorded_at` | ISO-8601 date-time | UTC (ledger time) | required; record rejected |

Subjects are registry ids (`ast_`, `dep_`, `prt_`, `ent_`, `col_`) with a role:

- `origin`: where the event happened (for example the exploited protocol);
- `affected`: a subject that lost value because of it (for example two deployments of one protocol);
- `dependency`: a subject that was exposed through something it depends on (an oracle, bridge or upstream protocol named as the origin).

At least one subject must be `origin` or `affected`.

## 3. Taxonomy (version 1)

The taxonomy is versioned and **additive only**: a later version may add kinds or root causes, never remove or rename one. `TAXONOMY_CHANGELOG` lists what each version added; the test checks it matches the constants. A public classification scheme may be cited as vocabulary only (`EXTERNAL_VOCABULARY_USE = vocabulary-only`), never imported as data.

| Event kind | Definition |
|---|---|
| `contract_exploit` | A defect in contract code was used to take or lock funds. |
| `oracle_manipulation` | A price or data feed the subject relied on was moved or corrupted to extract value. |
| `bridge_failure` | A bridge or its validators released, minted or locked assets incorrectly. |
| `governance_or_admin_compromise` | Governance or an admin key was captured or misused to change the subject. |
| `malicious_upgrade` | An upgrade introduced code that took or locked funds. |
| `insolvency` | Liabilities exceeded assets (for example bad debt or a reserve shortfall) without an exploit. |
| `chain_halt` | The chain or a sequencer the subject runs on stopped producing or finalizing blocks. |
| `exit_fraud` | The operators took the funds they controlled. |

| Root cause | Definition |
|---|---|
| `code_logic_error` | Incorrect logic, arithmetic or state handling in code. |
| `access_control` | Missing or wrong permission checks. |
| `key_compromise` | Private keys or signer sets were obtained by an attacker. |
| `oracle_design` | The feed design allowed manipulation or stale data. |
| `economic_design` | Parameters or mechanism design allowed a loss without a code defect. |
| `dependency_failure` | A dependency (bridge, oracle, custodian, upstream protocol) failed. |
| `governance_process` | The governance process allowed a harmful proposal. |
| `operational_error` | A configuration or deployment mistake by the operators. |
| `insider_action` | People with privileged access acted against users. |
| `consensus_failure` | Consensus or block production failed. |
| `unknown` | Not yet determined from primary evidence. |

### Changelog

- 1 (2026-12-14): the eight event kinds and eleven root causes above. Changed by the contract author (#507, commit fc09b625); reason: initial taxonomy for the external loss-event contract; reviewed in #507.

Every entry names `version`, `date`, `changed_by`, `reason` and `review_ref` (`TAXONOMY_CHANGE_FIELDS`). `taxonomyChangelogProblems()` returns an empty list only when every entry is attributed, versions increase, nothing is removed or renamed, the entries add up to the current kinds and causes exactly, and the latest entry is `TAXONOMY_VERSION`. Reclassifying one event is a new revision: `revisionProblems(records)` requires consecutive revisions recorded in order, and a revision that changes `event_kind`, `root_cause` or `taxonomy_version` must carry a `change_reason`; its `reviewer` is who made the change.

## 4. Loss figures and source confidence

- Per figure: `estimated` (a range, `low` ≤ `high`), `single_source` (one figure, `low` = `high`), or `unknown` (no figure; `low` and `high` absent).
- Amounts are decimal strings in the stated currency (ISO-4217 code or an `ast_` id). They are compared exactly, never as floating point.
- A figure is **never** stored without `method` (`onchain_trace`, `issuer_postmortem`, `third_party_estimate`) and `source_confidence`:

| Source confidence | Meaning |
|---|---|
| `onchain_reconciled` | The figure was reconciled against cited transactions. Required with `onchain_trace`. |
| `issuer_statement` | The affected team stated the figure; not reconciled on chain. |
| `third_party_report` | An admitted third party reported the figure; not reconciled. |

- Two sources with different figures are both kept. `lossRange(record)` reports the lowest low and highest high **with every source cited**; it does not average. Mixed currencies are returned as `mixed_currency` with each estimate, not converted.

## 5. Sources (#195)

Until #195 records a licence, entries rest on primary evidence only: the affected team's post-incident report, transaction hashes, block data, the audit or disclosure the team published. DeFiLlama (including its hacks endpoint), Rekt News, SlowMist Hacked, Immunefi, The Graph and the Aave API have no publication right found in the #505/#506/#507 primary-source evidence. They may appear only as `role: pointer` (they tell a reviewer where to look); `role: evidence` from those hosts and loss figures sourced from them are rejected (`NOT_ADMITTED_HOSTS` in `worker/lib/deployment-evidence.js`). A `corroborated` event needs two distinct evidence sources.

## 6. Review and validation

Every entry has `reviewer`, `reviewed_at`, `review_by` and at least one admitted evidence source; `validateEvent` rejects anything else. Every timeline entry has its own `source_ref`. Field names that would carry a probability, rate, score or safety statement are rejected.

A **subject review** (`validateSubjectReview`) records that a reviewer searched for events on one subject: `subject_id`, `reviewer`, `reviewed_at`, `review_by`, `taxonomy_version`, `sources_searched`, `recorded_at`. The review-by dates feed the #235 queue (consumer named, not built).

## 7. Ledger semantics (as of a date)

- The ledger is bitemporal. `recorded_at` is when we wrote the revision; event dates are facts inside it.
- Three times are kept apart (`timesOf(r)`): the **event time** (the earliest sourced timeline entry, `unknown` without one), **first seen** (`first_seen_at`, when it was first publicly observed) and the **observation time** (`recorded_at`, when this revision entered the ledger). An event may begin before it was first seen. A revision may state only what was known when it was recorded: `first_seen_at`, `confirmed_at`, `resolved_at`, `reviewed_at` or a timeline entry later than `recorded_at` is the problem `dated_after_recorded:<field>`, and a subject review's `reviewed_at` may not be later than its `recorded_at`.
- `ledgerAsOf(records, as_of)` returns, per event, the highest revision with `recorded_at` ≤ `as_of`. A revision recorded later is invisible even when it describes an earlier event (look-ahead guard for #248 replay cohorts).
- `eventsForSubject(records, subject_id, { as_of, roles })` filters by subject and role. Retracted events are returned in a separate `retracted` list and never count as found.
- `eventsByKind(records, kind, { as_of })` lists non-retracted events of one kind.

## 8. Subject query answers

`subjectStatus(records, reviews, subject_id, { as_of })` returns one of:

| State | When | Copy |
|---|---|---|
| `events_found` | At least one non-retracted event names the subject | "An external loss event is recorded for this subject as of <date>." |
| `none_recorded_as_of` | No event; the latest review is within its review-by date | "None recorded as of <review date>. This records what was reviewed; it is not a statement about future risk." |
| `review_stale` | No event; the latest review is past its review-by date | "No external loss event was recorded at the last review on <date>; that review is past its review-by date." |
| `not_reviewed` | No event and no review recorded by `as_of` | "This subject has not been reviewed for external loss events." |

A review without a readable review date and review-by date, or dated after the question, does not count. Of two reviews with the same date, the one that expires first counts.

No answer states or implies that a subject without a recorded event is safe. Nothing derives a rate, frequency or probability from event counts; the relation of events to outcomes and calibration belongs to #249.

## 9. Coverage

`coverage(reviews, cohortSubjects, { as_of })` reports, for a published cohort (membership is #150/#175, S07): cohort size, subjects with a current review, subjects whose review is stale, subjects not reviewed, and `coverage` as `{ numerator, denominator }` (`unknown` for an empty cohort). `target` is `null` with `target_state: unset until baseline measurement`; it is never defaulted.

### Reviewed dataset

The reviewed dataset is `docs/data-contracts/loss-events.dataset.json`: the contract and taxonomy versions, an as-of date, the cohorts it covers, the entries and the subject reviews. `datasetProblems` rejects any entry or review that fails validation or names a subject outside a published cohort; an unpublished cohort is listed with its reason and no subjects. `test/loss-events.mjs` validates the file and regenerates the table below from it (`datasetCoverage`, `renderDatasetCoverage`).

No cohort is published yet, so the dataset holds no entry and no review, and coverage is `unknown`, not zero. Curation is analyst work from primary evidence (section 5); it is not done in this repository change.

<!-- generated:dataset-coverage -->
| Cohort | State | Subjects | Reviewed (current) | Reviewed (stale) | Not reviewed | Coverage | Target | Note |
|---|---|---|---|---|---|---|---|---|
| `fungible` | not_published | unknown | n/a | n/a | n/a | unknown | unset | first-25 manifest is synthetic and not approved (#169); docs/validation/risk-cohort-first25-packet.json |
<!-- /generated:dataset-coverage -->

## 10. Relation to the #249 outcome ledger

One ledger, not two. The #249 event ledger (`docs/models/outcomes.md`) holds outcome types; this record supplies the cause, loss and affected-subject detail an outcome entry can cite as source evidence by `event_id` and revision. Whether a loss event becomes a further outcome type is a versioned change under #249 and is not decided here. This contract does not change `outcomes.md`.

## 11. Consumers (named, not built)

#188 and #191 incident lists held in class dossiers (they keep working until a card switches under #185), the protocol track (#505, factor `loss_events`), the #245 archive, #248 replay cohorts, and the #235 review queue for review-by dates.

## 12. Storage

Migration `0052_loss_events.sql` creates five append-only tables: `external_loss_event_taxonomy`, `external_loss_events` (keyed by `event_id`, `revision`), `external_loss_event_subjects`, `external_loss_event_sources` (sources, loss estimates and timeline entries) and `external_loss_event_reviews`. It holds the taxonomy version 1 terms and no event. The `CHECK` constraints mirror the enumerations and require method, source and source confidence on any loss figure.

- **One revision, one transaction.** Subjects and sources are written first and the event row last. The event row is refused without an origin or affected subject, an evidence source and a loss estimate. Once it exists, nothing can be added to that revision.
- **Revisions** are consecutive and recorded in order. One that changes the event kind, root cause or taxonomy version needs a `change_reason`.
- **Nothing is edited, deleted or replaced** (`INSERT OR REPLACE` included). A retraction is a new revision.
- **An unknown loss** is stored as `unknown` with no figure and needs no source. It is never 0.

`worker/lib/loss-events-d1.js` (`d1LossEventStore`) validates each record with this contract before writing and refuses a field the tables cannot hold (`not_storable`). A revision sent twice is `unchanged`; other content under a recorded revision is `revision_exists`. Reads take an `as_of` date and see only what was recorded by then. The subject status comes from `subjectStatus` (this library), so a subject with no event and no review is `not_reviewed`.

No route, job or page calls the store, and no source is wired. The `review-queue` job reads the latest review of each subject and queues it once it passes its review-by date (`docs/data-contracts/review-queue-producers.md`).

## History

- 2026-12-23 (storage, no record change except one field row): migration 0052 and `worker/lib/loss-events-d1.js`. `change_reason` joins the field list; `revisionProblems` already required it. The migration differs from the proposed schema: it stores `change_reason`, accepts an unknown loss without a source, and seals each revision with its event row.
- 1.1.0 (2026-12-15): reviewed dataset file, limited to subjects in published cohorts, with generated coverage (`datasetProblems`, `datasetCoverage`). Records and schema unchanged.
- 1.0.0 (2026-12-14): first version (#507). Record, taxonomy 1, loss figures and source confidence, #195 source rule, review and validation, as-of ledger, subject answers, coverage, proposed schema.
- 2026-12-16 (residual validation, no version change): event, first-seen and observation times kept apart (`timesOf`, `dated_after_recorded:*`); taxonomy changelog attribution (`TAXONOMY_CHANGE_FIELDS`, `taxonomyChangelogProblems`) and reclassification reasons (`revisionProblems`). Records valid before stay valid unless they state a time later than their own `recorded_at`. The version stays 1.0.0 so the change does not collide with the 1.1.0 bump in the open #670 work.
