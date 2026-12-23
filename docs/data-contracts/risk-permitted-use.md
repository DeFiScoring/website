# Protocol control indicators and permitted uses (Assurance X3, #823)

Rules and fixtures: `scripts/validation/permitted-use.mjs`; test `test/risk-permitted-use.mjs`.

- **Indicators.** The R21 proposal text is not in this repository. `CANDIDATE_INDICATORS` lists the twelve control facts the code already observes or needs, each with its source: four classification facets, seven control-event families and timelock delay adequacy. `reconcileIndicators` marks each `supported` (primary material checked), `inapplicable` (for the class) or `unverified`. `indicatorSummary` never yields a score or a legal determination. The owner reconciles this list against R21 itself.
- **Uses.** A gate is keyed by use, product, jurisdiction and method version, so a new one is `gate_reset_unreviewed`. `decide()`:
  - prohibits automated credit decisions;
  - leaves personal advice requests unanswered, with a plain response;
  - blocks assessments when the decision clock or expiry is missing or invalid, and at or after the expiry (naming the renewal trigger); accepts ISO calendar dates (UTC midnight) or zoned ISO timestamps with seconds;
  - blocks redistribution without explicit boolean permission and external distribution without a nonblank reviewer role, opaque reference and valid decision date no later than the evaluation clock; these are structural checks, not verification that a reviewer is qualified;
  - matches prohibited request kinds, external distribution and disallowed claims after folding text: NFKC compatibility forms (full-width letters, non-breaking spaces), invisible format characters removed, letter case ignored and whitespace collapsed. Request kinds also treat spaces, hyphens and underscores alike, so `automated credit decision` is prohibited;
  - blocks malformed input instead of permitting: claim lists that are not lists of text (`claim_policy_invalid`), and a request kind or distribution that is present but not text (`request_kind_invalid`, `distribution_invalid`);
  - blocks a request that matches two matrix rows for the same gate (`gate_ambiguous`), so row order never decides;
  - permits information-only research, with disclaimers.
- **Approval matrix.** `redactedMatrix` keeps review references opaque and is `unresolved` by default. The jurisdiction and perimeter decision is the owner's (#544), and wording for the wallet score is decided in #545.
