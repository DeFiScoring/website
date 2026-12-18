# First-25 risk reconstruction packet (#183, #182)

Version 1 (2026-12-14). History: version 1 is the first packet.

**Synthetic.** Every value in the packet is invented and describes no real asset. The packet is not a published rating. The models have no validation history against outcomes (plan: #118, [walk-forward](../models/walk-forward.md), [benchmark protocol](benchmark-protocol.md)). **No independent review has been performed.** This packet prepares the evidence for one; the review itself is an open gate.

- Packet: [`risk-cohort-first25-packet.json`](risk-cohort-first25-packet.json). Its `body` is hashed (`body_sha256`, sha256 of canonical JSON). `provenance` (command, commit, generation date, node version) is outside the hash.
- Generator: [`scripts/risk-cohort-packet.mjs`](../../scripts/risk-cohort-packet.mjs). It is offline and has no clock in the body.
- Test: `test/risk-cohort-packet.mjs`. It checks that the committed body regenerates byte for byte, that each of the 25 members has one outcome, that the exports recompute, and that the gates stay open.

## Reproduce

```
git checkout <provenance.commit>
npm ci
node --no-warnings --import ./test/lib/net-guard.mjs scripts/risk-cohort-packet.mjs --check
```

`--check` rebuilds the body and compares its hash with `body_sha256`. `--write` regenerates the file. The net guard refuses any outbound connection. Node 22 or later is needed (`node:sqlite`).

## What it runs

The cohort is session 04's frozen first-25 manifest (`test/fixtures/cohort/first-25-manifest.json`). It is read only, and its sha256 is in `cohort.manifest_sha256`. The manifest has no asset class, so each member takes the class and inputs of a #183 member template, assigned round-robin. The approved #169 membership and classes are not available yet.

For each run, the generator does the following:
1. It serves synthetic collector pages to the generic fixture adapter.
2. It writes them through the #197 contract (`worker/lib/risk-features.js` `collectRiskPage`).
3. It computes features and a coverage record per subject (`computeAndRecord`).
4. It publishes with the coverage record as the publication context (`worker/lib/risk-cohort.js` `coverageContext`).
5. It reconstructs every item from its lineage chain. It also recomputes every evaluated item from its export alone. An item withheld before evaluation has no decision inputs, so its export reports `export_status: not_reconstructable_from_export` and `via_export_alone: null`, rather than echoing the published outcome. That item's withholding is re-derived from the registry as of publication.
6. It admits the snapshot's inputs into a #245 archive in memory.
7. It evaluates the #246 gates with `scripts/release-gates.mjs`.

| Run | Licence register | Freshness budgets | Published chain reads | Result |
|---|---|---|---|---|
| `repository_records` | none (#195 pending) | none (#146) | none | nothing rated: protocol tokens withheld, inputs `licence_missing` / `read_unpublished`; other classes `class_model_not_ready` |
| `synthetic_fixture` | the repository's own `synthetic` class | 30 days, labelled fixture-only | `evm`, fixture-only | rated, `required_dimension_insufficient`, `input_stale` and `class_model_not_ready` all occur |

The fixture budgets, chain family and history days are test parameters. They are not proposed limits.

## For the reviewer (#183 exercise)

`reviewer_exports` contains:
- one rated protocol token;
- one protocol token withheld for a missing input;
- one protocol token withheld for a stale input.

Each export holds:
- the published item;
- the decision inputs;
- the model version, parameters and card reference;
- every input feature with its observations (source, class, observed and ingested times, value and status) and the reasons an input did not count.

To reconstruct:
1. Read `docs/models/cards/protocol-token.md` and the export's `model.params`.
2. From `features`, rebuild each dimension and apply the bands and abstention rules (`docs/models/bands-and-abstention.md`).
3. Compare the result with `published`. For a withheld item, check that the missing inputs you find match the non-assessed dimensions in `published.dimensions`.
4. Write the record in the shape of `independent_review.record_template`. Include every step that needed help.

`worker/lib/risk-cohort.js` `recomputeFromExport` is the automated version of steps 2 and 3. The test runs it on the packet's JSON alone.

No rated native asset can be reconstructed. No native class model has passed its gate (#187, S09), so every native member is withheld before evaluation.

## Open gates (none is closed by this packet)

`open_gates` lists each gate with its issue, owner and reason:
- the independent reconstruction and its written record;
- the risk-research pre-publication review;
- licence records (#195) and the source hierarchy (#161);
- freshness budgets (#146);
- the native model (#187);
- the approved cohort (#169);
- real collectors (S06/S07; S03 for cron);
- the snapshot and model routes (S03);
- durable archive storage (#245/#114);
- owner approval of the release gates (#246) and of activation;
- `history_days` derived from evidence.

`release_gates` records which #246 gates were evaluated here (provenance and no-fabrication pass in both runs). For each of the others, it gives the reason it cannot be enforced from this packet.
