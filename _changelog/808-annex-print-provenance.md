## Unreleased — Dated institutional annex provenance (#808)

Internal synthetic annex model only. Existing restricted-use and independent-review gates remain unchanged.

- The print model carries the same permitted sources, observation, effective and recheck dates, reviewer, and limitations as the machine-readable package.
- Parity checks cover subject headings, classification limitations, complete row contents, structured values and inventory cells. Core report creation remains independent of the optional annex.
- `core_digest` ignored nested values: a changed claim in the core report left the digest the same. It is now a SHA-256 over the whole report, whatever the key order. No page or route uses this report yet.
- Removed an unused helper with the same fault from the explanation evaluator.
