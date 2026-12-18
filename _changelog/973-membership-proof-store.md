## Unreleased — Portfolio membership and proof of control on D1 (#973, #844, #846)

Migration `0056_portfolio_membership.sql`, additive. Nothing is wired to a
route yet (the authenticated endpoints are #847); no flag changes.

- Membership changes for a portfolio are stored as an append-only event log.
  Each change names the version it was made against; SQL lets exactly one of
  two stale editors write, and the other gets `409 stale_version`.
- A watched or imported address never records control. A client cannot
  claim proof: control is recorded only from a stored, unexpired, unused
  proof for the same book, account, purpose and membership generation.
- Proof challenges are one-use and expiring. Of racing completions exactly
  one gets an outcome. A removal or relink spends every pending challenge for
  that account in that book only. Contract and delegated accounts stay
  unverified without an admitted exact-chain state read; no network is ever
  defaulted.
- Every removal is also written to a log that is not keyed to the portfolio
  row, so a book restored from a backup is reconciled and a revoked link
  does not come back. Deleting the user deletes the log.
- A request that carries a private key, seed phrase or mnemonic is refused
  before anything is read or stored. No signature is stored.
