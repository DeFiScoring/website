# Peer-product comparison protocol (`benchmark-protocol/2-draft`, #253)

Status: **draft protocol; no collection has taken place.** Nothing in this repository is a finding about any real product.
Implementation: `validation/lib/benchmark.js`. Rehearsal: `test/validation-benchmark.mjs` on `validation/fixtures/benchmark/` (synthetic products only).

Order of work:
1. This protocol, its rubric and the cohort manifest are committed **before** any collection.
2. Peers are selected by written criteria.
3. Each peer's terms are reviewed and recorded.
4. Collection follows, under permitted access only.
5. Results are scored with this scorer.
6. The publication rule decides whether anything leaves the internal record.

## 1. Frozen cohort

- **Cohort:** a dated subject list taken from a published snapshot's #245 `cohortManifest`, starting with the first-25 cohort and then 100. It includes subjects that are later delisted.
- **What is fixed:** the manifest hash and date go into the table header before any product is examined.
- **Cap weights:** exact decimal strings (#163). Ratios are computed exactly with no floats, and published to 6 decimals.

## 2. Peer set and permitted access

- **Selection:** peers are chosen by written criteria, recorded with the date. Candidates come from the roadmap's research anchors, but their contents are not asserted.
- **Terms review:** before any collection, each product's terms are read and recorded as `{recorded_at, permitted: [criteria]}`.
- **Permitted methods:** signed-out pages, published methodology, and public APIs within their stated terms. No scraping where terms forbid it, no credential sharing, no automated load beyond the terms, and no paid access unless the owner decides to buy it (an owner decision outside this plan).
- **Terms read too late:** the review must be dated before the collection. A review on the same day needs a time. Otherwise every cell is **not assessed** (`terms_review_not_before_collection`).
- **No terms review on record:** every cell for that product is **not assessed** (`no_terms_review`).
- **Criterion not permitted by the terms:** that cell is **not assessed** (`terms_do_not_permit`).
- **This product:** assessed under the same protocol, by a reviewer who did not build the feature where possible. Own-product evidence comes from #252.

## 3. Criteria and rubric (written before collection)

| # | Criterion | Measured | Value reported |
|---|---|---|---|
| 1 | Coverage | share of the frozen cohort with a rating or assessment | entity share, cap-weighted share, counts |
| 2 | Evidence accessibility | for a sample of rated subjects: are inputs and sources reachable by a **signed-out** reader, and in how many steps (clicks from the rating) | share reachable, median steps among those reachable, sample size |
| 3 | Freshness | collection time minus the newest *stated* observation time, using the latency definitions of #247 | median and max age in hours; count of undated items, shown and never treated as fresh |
| 4 | Replay | can a rating for a stated past date be retrieved or reconstructed | requested, retrieved, share |
| 5 | Warning precision | for #249 outcomes: share of warnings followed by an event within the horizon | only where the peer publishes dated history, and only when events ≥ `min_events`; otherwise `insufficient_data` with counts only |
| 6 | Time to answer | time for a reviewer to answer fixed questions (task-time protocol, #247) | sessions, successes, median seconds among successes |

**Rules fixed before collection:** `horizon_hours` and `min_events`. `min_events` is **pending baseline measurement**; while it is null, no precision is reported. The rules are part of the hashed table, so changing one changes `table_hash`.

**Nothing to measure:** an empty sample or no warnings is `insufficient_data`. An observation dated after the collection counts as undated.

**Cell states:** `assessed` (value plus `evidence_ref`), `not_assessed` (terms or access), `not_applicable`, `insufficient_data`, `disputed`.

## 4. Repeatability

- **Evidence:** dated evidence captures are retained privately, where terms allow. Every assessed cell cites its `evidence_ref`.
- **Collection record:** a step list or script per product and criterion.
- **Two raters:** two independent raters complete the rubric items for criteria 2 and 4. Agreement is reported. Each disagreement is kept and resolved by the recorded rule: the **most conservative** label, pending a third review. In the table the cell is `disputed`, with no value, until a third person has labelled every disputed item (`rater_reviews`).
- **Reproducibility:** re-running the scorer on the same frozen cohort and retained evidence reproduces `table_hash` byte-for-byte.
- **Re-run:** a scheduled re-run uses a new collection date and a new table. Earlier tables are kept.

## 5. Publication rule

A comparison is publishable only if all of the following hold. Otherwise it stays **internal_only**, with the reasons listed.
- every assessed figure traces to retained evidence;
- the cohort hash and date are shown;
- limitations are stated;
- every cell is shown, including not-assessed and unfavourable ones;
- a terms review is on record for every product, dated before its collection;
- two raters labelled criteria 2 and 4;
- the text passes `publishedTextProblems`: it names the cohort date and manifest hash, repeats each limitation, and has no superiority claim and no guarantee;
- legal/terms review and the designated owner's approval are recorded. The approval names the `table_hash` it covers and is dated after the collection.

Published text names the cohort date and limitations, contains no superiority claim beyond the measured cells, and contains no guarantee. Out of scope: marketing copy, any ranking of products, and any statement beyond what was observed on the collection date.

**Site-copy guard:** `lintComparativeClaims` flags comparative statements about other products ("more accurate than other …", "unlike competitors", "the only risk platform …"). A flagged statement must carry a comparison-record link, written `[comparison: cmp_<id>]` or `data-comparison-record="cmp_<id>"`. The id must be a complete entry in `docs/validation/comparison-records.json`, which is empty until the first approved publication. The rehearsal test runs the lint over every published `.html`/`.md` page; current copy has no such claim.

## 6. Rehearsal (synthetic)

There are three invented products:
- **A:** broad coverage of the smaller names; no replay; no dated history.
- **B:** narrower coverage, cap-heavy; good replay; terms exclude time-to-answer.
- **C:** no terms review.

Their hand-computed values are in `expected.json`. The test checks that the scorer reproduces every value for all six criteria, along with the states, rater agreement (9/10), the publication rule and the lint.

## 7. Frozen-cohort rehearsal: lineage, disclosure, freshness, abstention (synthetic)

`validation/lib/benchmark-rehearsal.js` runs the protocol end to end on the #245 fixture archive. `test/validation-benchmark-rehearsal.mjs` checks it.

1. **Freeze:** `cohortManifest` at day 15 freezes 30 subjects, including the one delisted on day 20. On the plain archive, its hash equals the §6 fixture cohort.
2. **Own-product evidence:** derived from the archive as of the freeze cutoff (`ownProductEvidence`). Coverage, freshness and replay are measured by the same rules as the peers. Two provider gaps on the freeze day **abstain**: they stay in the denominator (entity share 28/30), are listed as undated in freshness and are never counted as fresh.
3. **Scoring:** all products are scored by the §3 scorer, with the invented products A, B and C from §6.
4. **Lineage:** the bundle records:
   - protocol and scorer version;
   - `archive_replay_hash`, the #245 replay export at the cutoff;
   - cohort manifest hash and the share of manifest inputs resolved;
   - `rules_hash`, `cap_weights_hash`, per-product `evidence_hashes`, `terms_reviews_hash`;
   - collection time and `table_hash`.

   `verifyLineage` recomputes every field from the inputs and names each one that differs: a changed rule, edited evidence or another archive.
5. **Reproducibility:** a rerun, a different delivery order and a restatement ingested after the freeze all leave every hash unchanged.
6. **Disclosure:** the bundle states:
   - cohort date, manifest hash and ended count;
   - collection time;
   - `synthetic: true`;
   - limitations;
   - every non-assessed cell, with its reason.

   The statement passes the comparative-claim lint and makes no forecast and no ranking. The table carries no rank field.
7. **Publication:** the result stays `internal_only`: there is no owner approval, product C has no terms review, and the rehearsal retains no evidence.

## Remaining #253 acceptance (not in this slice)

- Peer selection and recorded terms reviews: owner and legal.
- The first collection run: after the first-25 cohort (#111) and own-product history (#252) exist.
- The `min_events` value: after baseline measurement.
- A completed, approved publication checklist: designated owner.
