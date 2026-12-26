# Class readiness gate

Status: draft (#186). Library: [`worker/lib/class-gate.js`](../../worker/lib/class-gate.js). Schema: `model_gate_artifacts` and `class_gate_events` in [`migrations/0019_model_registry.sql`](../../migrations/0019_model_registry.sql). Tests: [`test/class-gate.mjs`](../../test/class-gate.mjs). Public table: [gate-status.md](gate-status.md).

No class receives a public overall rating until a version of its model has passed this gate. Until then every subject in the class is withheld with `class_model_not_ready` (#178). Assessed dimensions may still be shown; a version that declares `dimensions.standalone` shows only those (see "Dimensions while not ready" below).

## The five artifacts and their definition of done

Each artifact is stored with the version as canonical JSON plus a hash. It passes when its structural check returns no problems **and** a reviewer role different from the author role has signed it off. A reviewer can run every check without the author.

| Artifact | Done when |
| :--- | :--- |
| `model_card` | The version has a `card_ref`. The card markdown carries every heading of [`cards/_template.md`](cards/_template.md), with none empty or TODO. "Validation status" states either "not yet validated against outcomes" or where measured results are published. No guarantee language (guaranteed, certified, compliant, risk-free, safe to hold, suitable for). |
| `exclusions` | At least one exclusion. Each has a unique id, a description, and a reason code from #178 (normally `subject_excluded`). An optional `match` (below) must be well formed. |
| `source_hierarchy` | Per feature: ordered admissible source classes (`node_rpc`, `indexer`, `market_feed`, `issuer_filing`, `attestation`, `marketplace`, `curated_research`), minimum corroborating sources, a tie-break rule, a maximum age (`null` allowed until baseline), and a disagreement rule (`withhold`, `flag_and_use_higher_rank`, `flag_and_use_median`). |
| `fixtures` | At least the minimum positive cases, and at least one negative case of each kind: missing required input, stale input, conflicting sources, excluded structure, mislabelled class, adversarial look-alike. All recorded results pass. Per-class minimum counts are set in this issue's review; the defaults are 1. |
| `confidence_rules` | Uses the `model_confidence` labels from the quantity contract. Names its factors (source count, source agreement, input age, coverage, history length, counterevidence), describes the derivation, and states the minimum confidence for an overall rating. |

## Enforcement

1. **Promotion.** `transition(…, 'canary' | 'active', { gate: gateFor(db) })` is refused while `gateMissing` lists anything. The error names each missing or failing artifact. Without a gate evaluation, promotion of a gated family is refused outright (#176).
2. **Passing.** A `passed` gate event can be recorded only for a version whose artifacts all pass.
3. **Publication.** `classReadiness(db, class)` is ready only when the class has an active gated version, the latest gate event is `passed` for that same version, and its artifacts still pass. Otherwise publication emits `class_model_not_ready` and no overall rating.
4. **Suspension.** Recording `suspended` withdraws the gate. The next publication withholds overall ratings for the class. Earlier snapshots are not edited or deleted (#179). A promotion or a rollback does not end a suspension; only a new recorded gate decision does ([change-control.md](change-control.md)).
5. **Legacy models** (wallet, legacy protocol score) are registered outside the gate and are not presented as class ratings.

## Exclusions matched from the artifact

An exclusion item may carry a declarative `match` over subject facts: `{ field, equals }`, `{ field, in: [...] }`, `{ all: [...] }` or `{ any: [...] }`. An item that states two of these at once is refused. `exclusionFor(db, version_id, facts)` reads the version's latest stored exclusions artifact and returns `{ excluded_by, exclusion_reason, undetermined, missing_facts }`, or null when nothing applies. `matchExclusion(facts, artifact)` does the same on an artifact in hand.

- `excluded_by` (the exclusion id) and `exclusion_reason` (the item's reason code) go on `decide()`'s `subject`. The item's own code is used when it is a hard reason (`subject_excluded`, `subject_model_mismatch`, …); any other code is reported as `subject_excluded`. Excluded subjects show no dimension.
- **Fails closed.** If a fact an exclusion needs is absent, the subject is treated as excluded by it, with `undetermined: true` and the missing fact names. A missing fact never lets a subject be rated.
- **Class artifacts.** Every exclusion on the class cards matches on one fact, `exclusion`: the id the class module found, or `none`. `exclusionFacts(evaluation)` makes that fact from the module's result, so the rule stays in the module and the published reason stays in the artifact. A finding the artifact does not list still excludes the subject, as `subject_excluded`. No evaluation gives no fact, which excludes. The protocol track's artifact has no `match` yet.
- An item without `match` is descriptive only. It cannot be matched automatically, and the caller's `excluded_by` still applies.
- An item with `match` must name `subject_tombstoned`, `subject_excluded` or `subject_model_mismatch`. The gate refuses any other code, because publication would replace it.
- The publication job (`runPublicationJob`) calls `exclusionFor` for the version it evaluates, with the subject facts from its context (`facts`; none means every needed fact is missing, so a matching exclusion fails closed). An `excluded_by` already named by the caller's context takes precedence. `exclusion_reason` is recorded in the item's decision inputs only when an exclusion supplies one, so items of subjects that no exclusion matches are byte-identical to before.

## Dimensions while not ready

A parameter document may declare `dimensions.standalone`, the dimensions explicitly supported for display on their own. While the overall rating is withheld with `class_model_not_ready` (a missing or failing artifact, no passed gate event, a suspended gate, or thresholds not set and in effect), only those dimensions are shown, and without a band label unless the thresholds are in effect. An empty list shows none. A version without the key shows every assessed dimension, unchanged from earlier versions. Rules: [bands-and-abstention.md](bands-and-abstention.md) §6.

## Gate states per class

`not_started` · `in_research` · `artifacts_incomplete` (lists which artifacts) · `in_review` · `passed` (version, date) · `suspended`.

Out of scope: card content per class (#187–#192), who signs off (#117), statistical validation (#118).

History: 2026-12-14, exclusion `match` and `exclusionFor` added; `dimensions.standalone` added. Existing artifacts and versions are unaffected. 2026-12-14, the publication job calls `exclusionFor`.
