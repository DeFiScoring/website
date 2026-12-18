## Unreleased — A Pro report can no longer silently leave out a wallet (#1018)

Fixtures only. No route, flag, binding, price, model call or charge changes.

- A portfolio snapshot now records the membership version it was taken
  from, inside its hash. A sealed view that claims another version, or a
  snapshot without one, is refused.
- The Pro report bridge rebuilds the snapshot from the book and refuses one
  that does not match, so a snapshot taken before a wallet was added cannot
  produce a complete-looking report.
