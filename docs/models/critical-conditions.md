# Critical conditions

Status: draft vocabulary, pending review (#525). Vocabulary version: `1-draft`. Code: `CRITICAL_CONDITIONS`, `CONDITION_CODES` and `CONDITIONS_VERSION` in [`worker/lib/overrides.js`](../../worker/lib/overrides.js). Schema: `migrations/0048_override_conditions.sql`. Tests: [`test/overrides.mjs`](../../test/overrides.mjs), [`test/asset-bands.mjs`](../../test/asset-bands.mjs).

A critical condition names **what happened** to a subject: a confirmed exploit, broken backing, halted redemption. An override reason code (`material_incident`, `source_dispute`, …) says why a reviewer acted. A condition is optional on an override and is recorded only on reviewed evidence. A model, a scorer or a language model never records one.

## Vocabulary

The confirming evidence types are from the evidence taxonomy (#194, [`worker/lib/evidence.js`](../../worker/lib/evidence.js)). A computation (`derived`, which includes any model output) or a vendor feed (`market_feed`, `protocol_aggregate`) never confirms a condition.

| Code | Definition | Confirming evidence |
| :--- | :--- | :--- |
| `confirmed_exploit` | Funds or positions of the subject were taken or locked through an unintended use of its code or keys. | `chain_state`, `curated_research` |
| `compromised_oracle` | A price or data feed the subject depends on reported values that were manipulated or wrong, and the subject acted on them. | `chain_state`, `curated_research` |
| `broken_backing` | Assets claimed to back the subject are missing, encumbered or worth materially less than claimed. | `issuer_disclosure`, `chain_state` |
| `impaired_redemption` | Holders cannot redeem or withdraw on the stated terms (paused, gated, delayed beyond terms or refused). | `issuer_disclosure`, `chain_state` |
| `compromised_admin_control` | Upgrade, mint, pause or treasury authority is held or used by a party outside the stated governance. | `chain_state`, `curated_research` |
| `bridge_failure` | A bridge the subject depends on stopped honouring transfers or lost the assets it holds. | `chain_state`, `curated_research` |
| `settlement_failure` | Trades, transfers or claims on the subject did not settle on the stated terms. | `chain_state`, `issuer_disclosure` |
| `insolvency` | The issuer or operator is in a formal insolvency process, or has stated it cannot meet its obligations. | `issuer_disclosure`, `curated_research` |

The list comes from the research candidates. It is agreed in review against the class cards' failure modes (#187–#192). Changing it means a new vocabulary version and a new migration that replaces the vocabulary trigger.

## Recording a condition

A condition is part of an override record ([overrides.md](overrides.md)), not a second record type. The override keeps its kind, reason, evidence, actor role, approval reference, expiry and review-by date. The condition adds:

- `condition_code`, from the table above;
- `condition_evidence_type`, one of that code's confirming types;
- `condition_evidence_ref`, which must be one of the override's own `evidence_refs`;
- `conditions_version`, written by the library.

The library refuses `condition_code_unknown:<code>`, `condition_evidence_type_cannot_confirm` and `condition_evidence_ref_not_cited`. It also refuses `condition_evidence_type_mismatch` when the evidence store holds the reference under another type, or under none: declaring a stored computation as `chain_state` does not make it one.

The schema (migration 0048) is a second, wider check. One trigger refuses a code or an evidence type outside the vocabulary, and one requires all four fields together and a cited reference. It does not check that the type is one of *that code's* confirming types: only the library does.

Where migration 0048 is not applied, `createOverride` refuses an override that names a condition with `condition_storage_unavailable` and writes nothing. It never stores the override without its condition. An override without a condition keeps the id and record hash it had before conditions existed.

Who may confirm a condition is decided under #239 and #242.

## What a condition changes

Nothing numeric. Recording a condition changes no severity, band, label, reason or legacy value. The override's kind (`withhold` or `cap_dimension`) does what it always did, and the test compares every item of three publications with and without conditions.

A condition held by a `cap_dimension` override cannot be averaged away, nor hidden by hysteresis or by a dimension that is not assessed: the overall severity is never below the override's floor ([overrides.md](overrides.md)). In addition, a `weighted_mean` parameter document must declare `aggregation.non_compensating`, and the overall severity is never below those dimensions either ([bands-and-abstention.md](bands-and-abstention.md) §6).

## Where it is shown

- **Snapshot and item API.** The override marker on each affected item gains `condition_code`, `conditions_version` and `review_by`. This holds for rated, partially assessed and withheld items. Markers of overrides without a condition are unchanged, so those items hash as before.
- **Exports.** `overrideExportFields(item)` gives the export row `critical_condition_state`, `critical_condition_codes` and `critical_condition_text`, next to the override ids, kinds, reason codes and expiries.
- **Per-item summary.** `conditionSummary(markers, as_of)` returns the state, codes and text for an item. Every public snapshot item (`getSnapshot`, `getItem`) carries it as `critical_condition`, derived at read time from the stored markers and the item's as-of; it is not part of `item_json` or `item_hash`.
- **Citation.** `DefiCitation` (`assets/js/rating-citation.js`) names a recorded condition beside the rating, outside the collapsed citation, for every rating state. Absence is quoted with its date in the full citation. A record without the field says nothing.
- **Research export.** `rating.critical_condition` in JSON and `critical_condition_*` rows in CSV. A snapshot that does not carry the field exports `not_reported`.
- **Cohort export.** The ranking table's CSV and JSON carry `critical_condition_state`, `critical_condition_codes` and `critical_condition_text` on every row, so a rating never leaves the page without the condition beside it. A row without the field exports `not_reported`.
- **Legacy protocol score.** `GET /api/score/{slug}` gains one key, `critical_condition`, when the slug has a registry mapping (#159). It lists the conditions in force at the time of the answer. The score and band do not change. If the overrides cannot be read, the key is left out.
- **History.** `overrideHistory` entries carry the condition code when the override started and when it expired or was revoked.

## States

| State | Meaning |
| :--- | :--- |
| `none_recorded` | No condition recorded for the subject at the as-of. The text is "no critical condition recorded as of <date>". It never reads "none" or "safe". |
| `active` | An override in force names the condition. |
| `review_overdue` | The override is still in force, but its review-by date has passed. |
| `ended` | The override expired or was revoked. Older snapshots still show the condition as published. |

## Not yet done

- The vocabulary is a draft. People still have to review it against the class cards.
- The ranking API (`/api/v1/rankings`) serves no rating, and the asset watchlist has no API route yet. There is nothing to attach a condition to, so those citations say nothing about conditions. Whoever adds a rating to either payload adds `critical_condition` beside it; the pages already read that field.
- Automatic detection is out of scope (#188–#191, #201).

History: 2026-12-14, vocabulary `1-draft` and the override condition fields (#525). 2026-12-14, `critical_condition` on public snapshot items, read time. 2026-12-23, storage (migration 0048), citation, research export and the legacy protocol score.
