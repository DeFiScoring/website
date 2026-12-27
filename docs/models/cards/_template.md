# Model card: <class> · <family>@<version>

<!--
Template for a class model card (#186). Copy to docs/models/cards/<class>.md.
Every "##" heading below is required, in this order, and none may be left empty
or as TODO. test/class-gate.mjs checks a card against this list.

Describe what the model does and does not do. Do not state or imply accuracy,
eligibility, regulatory standing or suitability. Words that do so are refused
by the gate check (see BANNED_CARD_WORDS in worker/lib/class-gate.js).

An optional last section, "For maintainers", may follow "Change history". The
public page (scripts/methodology-hub.mjs) shows every other section except
"Fixture summary" to readers who cannot open this repository. File paths, issue
numbers and record ids belong in that section: the page folds it, and the
generator refuses them in the sections it shows. Link a part of the methodology
by its address on the site, such as [the bands](/methodology/#bands).
-->

## Coverage
Subject types and class labels covered, and the registry version id (`<family>@<version>`).

## Question and quantity
The one question the model answers, and the quantity it produces (from docs/data-contracts/quantities.md).

## Direction, horizon and bands
Direction (`higher_is_more_risk`), horizon (ISO-8601 or `point_in_time`), and the band table with this version's cut-offs and hysteresis.

## Dimensions and features
Each dimension, its features, windows and weights, as in the parameter document.

## Required and optional inputs
Which inputs must be present for an overall rating, and which only enrich a dimension. Name the dimensions that may be shown on their own while the class is not ready (`dimensions.standalone`), or say that none may.

## Intended use
What a reader may use the output for.

## Uses it must not be put to
What the output must not be used for (for example as a probability of loss, or as advice on holding or listing an asset).

## Exclusions
Instruments, structures and situations not covered, each with the reason code it receives. Must match the `exclusions` artifact. Where a subject fact can decide the exclusion, give the fact and value here and as the item's `match` in the artifact (docs/models/readiness-gate.md).

## Known limitations and failure modes
Where the model is known to be weak, and how that shows up.

## Fixture summary
Positive and negative fixture counts and results. Must match the `fixtures` artifact.

## Validation status
State plainly: "Not yet validated against outcomes." until #118 reports measured results, then link them.
Then state who reviewed the model, using the sentence `validationStatement()` returns for this version (#527, [validation-decision-527.md](../validation-decision-527.md)). Without a validation record that is "Not independently validated. Not validated against outcomes." A review by a second role is not a validation: two roles can be one person ([roles-and-people.md](../roles-and-people.md)). Name reviewers by role only. Where the card uses the word "validated", quote this definition:

> Validated means that a person other than the author reviewed the model's conceptual soundness (what it measures, why, and its stated limitations) and checked that the implementation computes what the card says, on the published fixtures, and recorded the result with a date and a role. It includes outcome tests only where the outcome definitions allow them (#249), and says so when they do not. It is not an audit, and not a statement about any supervisory standard.

## Change history
Versions, dates and what changed.
