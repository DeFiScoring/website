## Unreleased — Financial mathematics and risk specialist (#1124)

- Run qualified exact ECL and historical VaR and ES methods on cited inputs from verified releases. Unsupported methods and missing evidence refuse.
- Check model-validation reports against a trusted adapter and both pinned hashes before returning review eligibility.
- Cover numerical boundaries, evidence filtering and validation refusals with synthetic offline fixtures.
- Inputs that repeat a JSON key are refused, because a reader and the parser could take different values.
- A cited number that a double cannot hold is refused instead of being rounded without notice.
- The scored cases have inputs of their own, so their answers are not stated in the rest of the suite.
- The review operation is tested with the real qualification gate.
