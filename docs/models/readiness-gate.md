# Class readiness gate

Status: draft (#186). Library: [`worker/lib/class-gate.js`](../../worker/lib/class-gate.js). Schema: `model_gate_artifacts` and `class_gate_events` in [`migrations/0019_model_registry.sql`](../../migrations/0019_model_registry.sql). Tests: [`test/class-gate.mjs`](../../test/class-gate.mjs). Public table: [gate-status.md](gate-status.md).

No class receives a public overall rating until a version of its model has passed this gate. Until then every subject in the class is withheld with `class_model_not_ready` (#178). Assessed dimensions may still be shown.

## The five artifacts and their definition of done

Each artifact is stored with the version as canonical JSON plus a hash. It passes when its structural check returns no problems **and** a reviewer role different from the author role has signed it off. A reviewer can run every check without the author.

| Artifact | Done when |
| :--- | :--- |
| `model_card` | The version has a `card_ref`. The card markdown carries every heading of [`cards/_template.md`](cards/_template.md), with none empty or TODO. "Validation status" states either "not yet validated against outcomes" or where measured results are published. No guarantee language (guaranteed, certified, compliant, risk-free, safe to hold, suitable for). |
| `exclusions` | At least one exclusion. Each has a unique id, a description, and a reason code from #178 (normally `subject_excluded`). |
| `source_hierarchy` | Per feature: ordered admissible source classes (`node_rpc`, `indexer`, `market_feed`, `issuer_filing`, `attestation`, `marketplace`, `curated_research`), minimum corroborating sources, a tie-break rule, a maximum age (`null` allowed until baseline), and a disagreement rule (`withhold`, `flag_and_use_higher_rank`, `flag_and_use_median`). |
| `fixtures` | At least the minimum positive cases, and at least one negative case of each kind: missing required input, stale input, conflicting sources, excluded structure, mislabelled class, adversarial look-alike. All recorded results pass. Per-class minimum counts are set in this issue's review; the defaults are 1. |
| `confidence_rules` | Uses the `model_confidence` labels from the quantity contract. Names its factors (source count, source agreement, input age, coverage, history length, counterevidence), describes the derivation, and states the minimum confidence for an overall rating. |

## Enforcement

1. **Promotion.** `transition(…, 'canary' | 'active', { gate: gateFor(db) })` is refused while `gateMissing` lists anything. The error names each missing or failing artifact. Without a gate evaluation, promotion of a gated family is refused outright (#176).
2. **Passing.** A `passed` gate event can be recorded only for a version whose artifacts all pass.
3. **Publication.** `classReadiness(db, class)` is ready only when the class has an active gated version, the latest gate event is `passed` for that same version, and its artifacts still pass. Otherwise publication emits `class_model_not_ready` and no overall rating.
4. **Suspension.** Recording `suspended` withdraws the gate. The next publication withholds overall ratings for the class. Earlier snapshots are not edited or deleted (#179).
5. **Legacy models** (wallet, legacy protocol score) are registered outside the gate and are not presented as class ratings.

## Gate states per class

`not_started` · `in_research` · `artifacts_incomplete` (lists which artifacts) · `in_review` · `passed` (version, date) · `suspended`.

Out of scope: card content per class (#187–#192), who signs off (#117), statistical validation (#118).
