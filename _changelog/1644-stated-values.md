## Unreleased — An observation is evidence only when it states a value (#1644, #505, #514)

- **Fixed:** in the protocol and network research drafts, an empty, unknown or non-numeric reading counted as evidence. It now leaves its factor `insufficient`, with the reason.
- **Fixed:** an audit count can no longer stand in for an audit, and a record made after the evaluation date no longer changes the result.
- Neither draft rates anything, so no published value changes.
