# Protocol control indicators and permitted uses (Assurance X3, #823)

Rules and fixtures: `scripts/validation/permitted-use.mjs`; test `test/risk-permitted-use.mjs`.

- **Indicators.** The R21 proposal text is not in this repository. `CANDIDATE_INDICATORS` lists the twelve control facts the code already observes or needs, each with its source: four classification facets, seven control-event families and timelock delay adequacy. `reconcileIndicators` marks each `supported` (primary material checked), `inapplicable` (for the class) or `unverified`. `indicatorSummary` never yields a score or a legal determination. The owner reconciles this list against R21 itself.
- **Uses.** A gate is keyed by use, product, jurisdiction and method version, so a new one is `gate_reset_unreviewed`. `decide()`:
  - prohibits automated credit decisions;
  - leaves personal advice requests unanswered, with a plain response;
  - blocks expired assessments (naming the renewal trigger), redistribution without rights, external distribution without a qualified dated review, and disallowed claims (for example "compliant", "certified", "credit score");
  - permits information-only research, with disclaimers.
- **Approval matrix.** `redactedMatrix` keeps review references opaque and is `unresolved` by default. The jurisdiction and perimeter decision is the owner's (#544), and wording for the wallet score is decided in #545.
