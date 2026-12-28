## Unreleased — Internal intelligence: qualified experience consolidation (#1138)

- `tools/intel/experience/consolidate.mjs` (contract `tools/intel/contracts/experience-consolidation.v1.json`)
  builds an immutable, digest-bound experience generation from admitted lessons. Each lesson
  carries scope, provenance and dependencies; only admitted lessons with `rag` rights enter.
- Contradictions stay visible: both sides are kept, marked contested and never served as guidance.
  Revoked lessons, lessons from revoked sources and their dependents cannot enter a new generation,
  and a revocation sequence can never go backwards.
- Admissions are read in the shape INT-025 (PR #1307) returns: only state `admitted` enters, and a
  revoked record for the same lesson always wins.
- Internal tooling only; nothing is deployed or published.
- Reads the published INT-029 notice. An expired notice is refused as `notice_invalid`.
- Lessons that contradict each other are found also when one scope is a pattern such as `worker/*.js`.
- Consolidation reads the real identity, rights, admission and revocation records. Before, no admitted lesson could enter it, and a real revocation notice would have missed one.
