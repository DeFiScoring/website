## Unreleased — Registry corrections can be applied and undone (#1779, #149, #154, #157, #158)

- Requests about a class, a supply figure, a relationship or a provider mapping
  can now be accepted. Before, a steward could only reject the first two.
- A delisted asset can be listed again, and a provisional contract can be made
  final. Both were dead ends.
- A provider mapping closed by a steward opens again when a newer listing shows
  it. Before, the acceptance answered "nothing to do" and the mapping stayed shut.
- One missed listing no longer reports a new mapping as delisted because the
  mapping before it had been missing.
- Reconciliation reports further contracts of a known asset, and no longer calls a
  retired contract a new one.
- Accepting a mapping conflict no longer lifts its ranking block. A change that
  settles it does.
- `resolve` says that an asset was merged, and into what, for every kind of lookup.
