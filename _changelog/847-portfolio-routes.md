## Unreleased — Private portfolio routes and stored snapshots (#847, #1024)

- New signed-in routes manage portfolios: members, file imports, snapshots and the plan's wallet limits. All are off until `PORTFOLIO_API_ENABLED` is `"true"`.
- Migration 0069 stores snapshot requests and sealed snapshots. Neither can be edited; a correction is a new version. Account export and deletion include them.
- A snapshot is complete only when every wallet, price, token and exchange-rate source was read by its cutoff. No source is connected yet, so requests stay pending with no figures.
- A plan change, an unlink or an unwatch now stops monitoring wallets that no longer fit, in every portfolio. Nothing is deleted.
- Fixed: a sign-in wallet left out of a portfolio's totals could be removed without the recovery step.
- Fixed: an imported account could be monitored outside the plan's wallet limit.
- File imports now match a contract to a known asset on the chain the file names.
- Fixed: changing a portfolio's wallets could start monitoring wallets that the plan was holding back, and moved that portfolio's reads out of the alert lane.
- Fixed: when two changes to one portfolio overlapped, a wallet that had just been removed, or that the plan no longer allowed, could start being monitored again.
- A portfolio with an active alert rule is monitored in the alert lane. Creating, pausing or deleting the rule moves it at once, and it returns to that lane after a plan hold ends.
- A wallet that was unlinked or no longer watched, and is then added back, is monitored again in the portfolios that kept it.
