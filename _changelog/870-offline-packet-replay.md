## Unreleased — Replay portfolio results from an offline snapshot (#870, #872)

- Version 2 includes full loan scopes and optional valuation periods. The offline reader reproduces linked return and compares the complete set of breached scopes.
- The reader accepts version 1 packets using their original account scope names. The version 2 export selects permitted fields from valuation and methodology records.
- The seven-channel fixture rehearsal measures the REST stress response through its HTTP adapter and compares the offline linked return with the first-party and mock MCP projections.
- The Reports page offers an offline packet next to the JSON export, under the same permission. A tool without a network can recompute the report's asset total and each health factor from it (`ds-offline-packet/3`). Notes, wallet addresses and scenarios are left out.
- **Check an offline packet** on the same page opens a file on the device. It shows no figures when the file was changed or does not add up.
- Fixed: the offline reader showed a health factor of 1.0000 for a loan just below its liquidation line. It now shows 0.9999, and rounds like the Pro report.
