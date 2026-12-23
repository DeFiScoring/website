# Observed, available and restated histories (#746, evidence G3)

- **Module:** `validation/lib/history-selectors.js` (pure: no I/O, clock or network).
- **Tests:** `test/history-selectors.mjs`.
- **Fixture:** `validation/fixtures/history-selectors/case-0955.json`.
- **Replay command:** `node scripts/validation/history-replay.mjs <fixture> [--threshold N] [--json]`.

**Status: fixture only.** The subjects, values, logs and the observer `study-1` are invented. Nothing here is a measured result. The module extends #245's point-in-time archive. It reads one set of recorded receipts three ways and never mixes the three answers.

## Why

A later download can be reproducible and still contain data the original decision could never have used. A replay therefore has to say which history it is reading:
- **as operated**: what the service used;
- **as available**: what a named observer could have used;
- **restated**: what is now known about the same state.

It must also stop duplicate deliveries of one economic claim from counting as corroboration.

## Receipt (one observation identity, `history-receipt/1`)

| Field | Meaning |
|---|---|
| `subject`, `metric`, `unit`, `kind` | What was observed, in its native unit. `kind` separates, for example, a market `quote` from a `conversion_rate`. |
| `value` | Decimal string. |
| `effective_at`, `effective_ref` | The state observed: its time and block hash or state id. `null` means unknown. |
| `known_by { at, proof }` | When it was known, with proof. `null` means unknown. |
| `acquired_at`, `admitted_at` | When the collector fetched it and when it was admitted. `null` means unknown. |
| `manifest`, `collector`, `digest`, `transform`, `rights_ref` | Selection manifest, collector, content digest, transform version and rights reference. |
| `revision_of`, `correction` | A correction names the receipt it revises and a reason: `issuer_restatement`, `collector_fix`, `unit_fix` or `not_permitted`. |
| `path`, `claim_root`, `upstream` | Delivery path, underlying economic claim, and upstream state: `evidenced`, `unresolved` or `contradicted`. |
| `access[] { observer, at, proof, recorded_at }` | Evidence that a named observer could read it, and when that evidence itself was recorded. |
| `identity.mapped_at` | When the subject's identity mapping was learned. |

An unknown time (`null`) never satisfies a "by the cutoff" test. Duplicate deliveries share a `digest` and the same reading (subject, metric, kind, unit, effective time, value, and the receipt a correction revises); they are one receipt and are reported. The digest alone is not enough, because one raw payload can carry many assets. A history keeps a delivery it could have used in preference to one it could not: by its own cutoff and, for `as_operated`, through a manifest in service.

## Selectors

| History | Uses a receipt when | Excluded reasons |
|---|---|---|
| `as_operated` (cutoff) | it is in the selection manifest in force and was acquired, admitted and effective by the cutoff | `not_in_service_manifest`, `acquired_after_cutoff`, `acquisition_unknown`, `admitted_after_cutoff`, `admission_unknown` |
| `as_available` (cutoff, observer) | the observer has access evidence at or before the cutoff, recorded by the cutoff, and the identity mapping was known by then | `availability_unknown`, `availability_backdated`, `identity_mapped_after_cutoff` |
| `restated` (decision cutoff, review cutoff) | the state in effect at the decision cutoff, with permitted corrections to **that same effective state** admitted by the review cutoff | `correction_not_permitted`, `different_effective_state`, `admitted_after_review_cutoff` |

For each subject, metric and kind, a history returns the latest effective state. A later state is never a correction of an earlier one: it is simply not yet in effect at an earlier cutoff.

## Independence, combination, contradiction

- **`economicInputs`** groups receipts by `claim_root`, so three delivery paths of one claim are one input. Only inputs whose upstream is `evidenced` count toward `meetsIndependence(receipts, n)`.
- **`combine`** refuses mixed kinds (`mixed_kinds`: a conversion rate and a quote are never averaged) and mixed units. It takes one value per economic input.
- **`applyContradictionRule`** applies rule `contradiction/1` (relative tolerance 2%). Within one subject, metric, kind and effective time, it withholds:
  - two evidenced independent inputs that differ beyond the tolerance (`material_contradiction`);
  - inputs that cite different block references (`mixed_block_reference`).

  Only that claim is withheld, and both inputs are kept in the record. The manifest hash is the same after a duplicate delivery.
- **`dependenciesAt(edges, t)`** covers transport, collector, venue, issuer, contract and transform edges. Branch changes are timed events, and an edge with no evidence is `unresolved`.

## Replay

`replay(fixture, decision)` returns:
- the three histories, each labelled by `history` and each with its own manifest hash, with withheld claims removed and listed;
- the contradiction record, one per history (`history-replay/2`). The rule runs over the receipts that history could know: acquired and admitted by the decision cutoff, accessible to the observer by that cutoff, or admitted by the review cutoff. Later evidence never withholds an earlier input;
- dependency states at the decision cutoff;
- decision reversals (restated versus as operated);
- denominators: receipts, duplicate deliveries, unknown availability, identities learned later, unresolved and contradicted dependencies, decision reversals and withheld claims (distinct claims, and a count per history).

The command prints the same result, with `--json` for machine-readable output. Its threshold is a fixture stand-in for the decision being replayed, not a model.

## Fixture walk-through (UTC, 2026-12-01; decision cutoff 10:00, review 10:30)

| Receipt | Effective | Available | Admitted | as_operated 10:00 | as_available 10:00 | restated 10:30 |
|---|---|---|---|---|---|---|
| 100 | 09:55 | 09:57 | 09:58 | 100 | 100 | — |
| 92 (restates 100) | 09:55 | 10:21 | 10:22 | — | — | **92** |
| 95 | 10:10 | 10:11 | 10:12 | — | — | — (later state) |

If acquisition is delayed to 10:05, `as_operated` has no input (`acquired_after_cutoff`). `as_available` still uses 100 because 09:57 access is demonstrated. Access evidence first recorded at 10:40 is `availability_backdated`.

## Mapping stored observations onto receipts

`receiptFromObservation(obs, opts)` maps one stored observation onto a `history-receipt/1` receipt. It accepts a worker lineage observation (a row of the `observations` table or an observation of `lineageChain()`) or a #245 pit-archive entry.

| Receipt field | Worker observation | #245 archive entry |
|---|---|---|
| `id` | `observation_id` | `pit:` + hash of subject, dataset, source, observed and ingested times |
| `metric` | `metric_key` | `dataset` |
| `collector`, `path` | `source_id` | `source` |
| `effective_at` | `effective_at`, else `observed_at` | `observed_at` |
| `admitted_at` | `ingested_at` | `ingested_at` |
| `acquired_at` | `ingested_at`, as an upper bound (`acquired_at_basis: "ingested_at_upper_bound"`) | same |
| `digest` | `raw_hash`, else `content_hash`, else a hash of id, value and status | hash of id, value and status |
| `rights_ref` | `licence:<licence_id>` from the envelope, else `unknown` | `storage_class:<class>` |
| `revision_of`, `correction` | `supersedes_id`; `not_permitted` unless the revision reason is a permitted correction | none |

The envelope does not carry the rest, so the adapter marks it unknown and lists it in `unknown`. `known_by` is null and `access` is empty, so `as_available` excludes the receipt as `availability_unknown` and never treats it as available. `upstream` is `unresolved`, so it never counts toward independence. Each receipt is its own claim (`claim_root: "unknown:<id>"`). `manifest` and `transform` are `"unknown"` unless the caller names them. An unavailable observation or a hash-only archive entry keeps `value: null`, which `validateReceipt` refuses: there is no value to replay. Checks: `test/history-selectors.mjs` "adapter: …".

## Not claimed

The #197 ingestion and #245 storage owners map this onto D1/R2; the adapter above maps the record shapes, not the storage. The selectors define what a replay means; they do not store anything. Coordination with #161, #175, #184, #196 and #512 does not block this work. Real study observers, access logs and manifests replace the fixture once the gates are met.
