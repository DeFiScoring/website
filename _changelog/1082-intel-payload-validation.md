## Unreleased — Intel payload validation and limits (#1082, INT-014)

- New, internal only: `tools/intel/lib/validate.js` checks a whole JSONL batch before anything else uses it, and fails closed on the first bad line. It checks:
  - byte, line, record-count, nesting depth, key, array and string limits, with hard ceilings;
  - strict UTF-8 and line framing;
  - a strict JSON parser that refuses duplicate and prototype keys;
  - a batch header whose `record_count` must match;
  - record schemas from a versioned registry, which refuse unknown fields and unregistered versions.
- Errors name a code, a line number and a declared field path only. Nothing from the payload is echoed.
- The contract is `tools/intel/contracts/payload-validation.v1.json`. Record schemas come from INT-007 (#1075).
- Nothing is deployed, and nothing in the production Worker uses the module.
