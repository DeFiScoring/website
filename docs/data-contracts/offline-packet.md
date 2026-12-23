# Offline evidence packet

The optional personal export uses `ds-offline-packet/2`. It carries the evidence and calculation inputs from one authorized book revision. The isolated reader can also open `ds-offline-packet/1` files.

| Field | Meaning |
| --- | --- |
| `book.alias`, `scope_aliases` | Display aliases for the book and accounts included in the snapshot |
| `revision`, `cutoff`, `exported_at`, `method` | Revision ID, data cutoff, export time and methodology ID and version |
| `holdings`, `published.unsupported` | Assessed and unsupported holdings, with decimal USD values or an explicit absence |
| `loan_inputs[].scope` | Protocol, account alias and account or isolated market scope. Version 1 records only protocol and account alias |
| `loan_inputs[].value_usd`, `threshold` | Decimal USD amount and collateral liquidation threshold as a ratio |
| `valuation` | Start and close balances, contributions and withdrawals, all in decimal USD |
| `return_periods` | Optional USD start and end valuations and the flow after each period. The next start must reconcile to the previous end plus that flow |
| `published` | Reference subtotal, breached loan scopes, P&L, unsupported holdings and, when exported, linked return in percent |
| `evidence_index`, `permissions`, `limitations` | Selected evidence references, allowed use and known exclusions |
| `correction_at_export` | Whether the revision had been superseded when the file was exported |
| `digest` | SHA-256 checksum of canonical packet JSON with the digest field omitted |

The reader checks the checksum and independently recomputes values before comparing them to the published snapshot. The checksum establishes file consistency. An issuer identity requires a separate verification. Copies cannot be recalled, and a disconnected reader cannot verify current revision status.

The snapshot fixture checks are in `test/offline-packet.mjs` and `test/cross-channel.mjs`. User-facing export wiring, the design evidence and channel sign-offs remain pending.
