# Critical conditions

Status: draft vocabulary, pending review (#525). Vocabulary version: `1-draft`. Code: `CRITICAL_CONDITIONS`, `CONDITION_CODES` and `CONDITIONS_VERSION` in [`worker/lib/overrides.js`](../../worker/lib/overrides.js). Proposed schema: `test/fixtures/overrides/proposed-override-conditions.sql` (migration slot requested on #200). Tests: [`test/overrides.mjs`](../../test/overrides.mjs), [`test/asset-bands.mjs`](../../test/asset-bands.mjs).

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

The list comes from the research candidates. It is agreed in review against the class cards' failure modes (#187–#192). Changing it means a new vocabulary version and a new migration for the column constraint.

## Recording a condition

A condition is part of an override record ([overrides.md](overrides.md)), not a second record type. The override keeps its kind, reason, evidence, actor role, approval reference, expiry and review-by date. The condition adds:

- `condition_code`, from the table above;
- `condition_evidence_type`, one of that code's confirming types;
- `condition_evidence_ref`, which must be one of the override's own `evidence_refs`;
- `conditions_version`, written by the library.

The library refuses `condition_code_unknown:<code>`, `condition_evidence_type_cannot_confirm` and `condition_evidence_ref_not_cited`. The proposed schema refuses the same with a `CHECK` on the code and type and a trigger that requires all four fields together and a cited reference.

Until the additive columns exist, `createOverride` refuses an override that names a condition with `condition_storage_unavailable` and writes nothing. It never stores the override without its condition. An override without a condition keeps the id and record hash it had before conditions existed.

Who may confirm a condition is decided under #239 and #242.

## What a condition changes

Nothing numeric. Recording a condition changes no severity, band, label, reason or legacy value. The override's kind (`withhold` or `cap_dimension`) does what it always did, and the test compares every item of three publications with and without conditions.

A condition held by a `cap_dimension` override on a non-compensating dimension cannot be averaged away. A `weighted_mean` parameter document must declare `aggregation.non_compensating`, and the overall severity is never below those dimensions ([bands-and-abstention.md](bands-and-abstention.md) §6).

## Where it is shown

- **Snapshot and item API.** The override marker on each affected item gains `condition_code`, `conditions_version` and `review_by`. This holds for rated, partially assessed and withheld items. Markers of overrides without a condition are unchanged, so those items hash as before.
- **Exports.** `overrideExportFields(item)` gives the export row `critical_condition_state`, `critical_condition_codes` and `critical_condition_text`, next to the override ids, kinds, reason codes and expiries.
- **Per-item summary.** `conditionSummary(markers, as_of)` returns the state, codes and text for an item. Every public snapshot item (`getSnapshot`, `getItem`) carries it as `critical_condition`, derived at read time from the stored markers and the item's as-of; it is not part of `item_json` or `item_hash`.
- **History.** `overrideHistory` entries carry the condition code when the override started and when it expired or was revoked.

## States

| State | Meaning |
| :--- | :--- |
| `none_recorded` | No condition recorded for the subject at the as-of. The text is "no critical condition recorded as of <date>". It never reads "none" or "safe". |
| `active` | An override in force names the condition. |
| `review_overdue` | The override is still in force, but its review-by date has passed. |
| `ended` | The override expired or was revoked. Older snapshots still show the condition as published. |

## Not yet done

- The citation component (S11) and the research export page do not render the field yet.
- The legacy protocol payload has no additive condition field yet (#180). It needs `legacy-additive.js`, the router and a protocol subject id (#159).
- Automatic detection is out of scope (#188–#191, #201).

History: 2026-12-14, vocabulary `1-draft` and the override condition fields (#525). 2026-12-14, `critical_condition` on public snapshot items, read time.
