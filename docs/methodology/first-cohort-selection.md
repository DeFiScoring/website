---
title: First cohort selection
version: 1.0.0
status: draft — published before the first snapshot (#169)
---

# First cohort selection (version 1.0.0)

This page describes how the first ranked cohort of fungible assets is chosen. The list is an output of this procedure. Nobody picks it by hand.

It is labelled **"first 25 eligible assets by published snapshot"**. That label makes no claim that the list is complete, accurate or suitable for any purpose.

Code: `worker/lib/cohort-selection.js` (`SELECTION_VERSION = '1.0.0'`). End-to-end fixture: `test/first-cohort.mjs`.

## Procedure

1. **Candidates.** The candidate universe is drawn from the licensed feed's listing (#114). Each candidate goes through registry identity resolution (#152) and receives an inclusion decision under the inclusion policy (#153).
2. **Comparable size.** For each candidate with both a price observation and a supply observation (#160), compute its USD circulating cap with the published arithmetic (#163). This figure is used only for ordering.
3. **Contenders.** A contender is a candidate that the inclusion policy **includes**, that carries **no withholding flag**, and whose cap can be computed. The withholding flags are:
   - under correction (#158);
   - source without a licence class (`licence-restricted`);
   - conflicting sources;
   - an unreconciled representation (#164).
4. **Selection.** The first 25 are the 25 largest contenders by cap. Ties are broken by canonical subject id ascending, which is the same tie policy as the rank snapshot (#165).
5. **Queue.** Every candidate that is larger than the 25th selected asset and is not ranked is listed in the excluded/unranked queue with its reason. So is every candidate whose size cannot be compared. Reasons come from the inclusion decision (for example `identity-unresolved`, `duplicate-representation`, `unranked:supply-not-attributable`) or from the withholding flag (`conflicting-sources`, `licence-restricted`).
6. **Snapshot.** The whole candidate set goes into the snapshot:
   - the selected contenders as eligible;
   - flagged or uncomputable included candidates as eligible, so that the builder withholds them with their reason;
   - excluded and unranked candidates as excluded;
   - contenders below the cut-off as excluded with reason `outside-cohort-size`.

   The header's universe counts therefore cover every candidate.
7. **Shadow, then publish.** Snapshots built during a shadow period are stored with status `incomplete` and are never public. Until the first snapshot is published, the public index answers `none-yet`, never with placeholder rows.

## Published with each snapshot

- **Reconciliation worksheet** (`buildWorksheet`, worksheet version `1.0.0`). For each ranked row, it gives:
  - the price and supply observation ids;
  - their values, sources, definitions and ages;
  - the netting applied;
  - the published cap and the cap recomputed from the observations.

  Every other row carries its exception. The worksheet cites the snapshot id, content hash and this selection version.
- **Coverage** (#167): entity coverage with numerator and denominator. Candidates that pass inclusion but fall outside the 25 count in the eligible denominator (owner decision, 10 December 2026), so the ratio shows how much of the eligible catalogue the first 25 cover. Cap-weighted coverage is `not-available` until a licensed reference total is named.
- **Shadow comparison** (`explainShadowDiff`). Between consecutive snapshots, every rank change must be explained:
  - by a change in the subject's own inputs; or
  - by subjects with changed inputs that crossed it.

  An unexplained change blocks publication.

## Independent review

A reviewer who uses only the public endpoints (`/api/v1/rankings/fungible`, `/api/v1/assets/{id}/capitalization`) and the worksheet can recompute every cap as price × supply ÷ 10^decimals, rounded to 6 dp, and check the rank order. The fixture performs this review on synthetic data.

## Not decided here

- **Live data waits on owner decisions.** The feed, its licence class and redistribution rights (#114, #195) are owner decisions. No live ingestion or publication happens before they are made.
- **The snapshot header does not yet cite the selection version.** The #165 header has no field for it, so the citation is carried by the worksheet. Adding `selection_version` to the header is a later #165 revision.
- **Re-evaluation cadence and the run-book thresholds** are set after a baseline is measured.
