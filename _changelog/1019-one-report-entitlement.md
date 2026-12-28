## Unreleased — One switch decides personal report rights (#1019)

- Capabilities, plan rights and the pricing table now read one switch, `pro_reports`. It is off, so `GET /api/v2/reports/capabilities` matches the published table: PDF export for Plus and Enterprise, nothing new for Pro. Before, the server told a Pro account it could export while the pricing page said it could not.
- With the switch off, the unlisted reports page starts nothing new. Reports a member already previewed can still be reopened and exported after a lapse, a downgrade or a rollback of the switch.
- `enterprise` and `organization` are now one plan everywhere, through one shared conversion. Wallet limits use it too.
- `docs/data-contracts/entitlements.md` is the contract for plans, personal reports, client books, wallet limits and paid AI. No price, subscription or payment setting changed.
- `POST /api/v1/report-sections` reads the same switch. It gave a paid plan JSON and CSV whatever the switch said; while the switch is off it now answers `feature_disabled`. The route itself is still off.
