# Offline evidence packet

The optional personal JSON format uses `ds-offline-packet/2`. It carries approved evidence and calculation inputs from one frozen book revision. The isolated reader can also open `ds-offline-packet/1` files.

`prepareOfflineJSON` uses the personal `export_json` capability with current owner and book permissions. At download time it evaluates the approved replay fields against #744's JSON rules for the source revision, purpose, audience, and territory. The caller supplies the frozen inputs, current export time and policy, and the full set of contributing fields in the source manifest. Unknown source rights, denied tenant policy, a mismatched book or revision, and a packet that cannot reproduce its published results all prevent a download. Personal Pro export requires no review seat, MCP grant, issuer signature or inference budget. [Export adapter](../../worker/lib/pro/offline-export.js) · [Field evaluator](../../worker/lib/field-permissions.js)

| Field | Meaning |
| --- | --- |
| `schema` | Packet version. Version 2 preserves the account or isolated market in scope IDs and supports linked return periods. |
| `book.alias`, `scope_aliases` | Approved book display alias and the accounts represented in loan inputs. Holding rows also carry their own aliases. |
| `revision`, `cutoff`, `exported_at`, `method` | Revision ID, data cutoff, export time and methodology ID and version |
| `holdings[].{id,alias,asset,value_usd,supported,reason?}` | Each holding's reference, alias and asset. `value_usd` is an exact decimal string or null. Unsupported rows are excluded from the subtotal, with a limited reason when available. |
| `loan_inputs[].scope` | Protocol, account alias and account or isolated market scope. Version 1 records only protocol and account alias |
| `loan_inputs[].{side,asset,value_usd,threshold?}` | Collateral or debt input, with asset, decimal USD amount and optional collateral liquidation threshold as a ratio. |
| `valuation` | Start and close balances, contributions and withdrawals, all in decimal USD |
| `return_periods` | Optional USD start and end valuations and the flow after each period. The next start must reconcile to the previous end plus that flow |
| `published` | Reference subtotal, breached loan scopes, P&L, unsupported holdings and, when exported, linked return in percent |
| `units` | USD with two display decimals, health factors and percentage returns with four, and thresholds as ratios. Computation uses decimal strings. |
| `evidence_index`, `permissions`, `limitations`, `excluded` | Approved evidence references, each with the evidence record's `sha256:` digest when it has one (the same digest REST and MCP return) and mandatory attribution when required, personal-use permission, known limits and categories withheld. Authentication material is never part of a personal packet. |
| `correction_at_export` | Whether the revision was current or superseded when the file was exported. `unconfirmed_at_export` means the latest revision had not been checked in the last 15 minutes, for example during a source outage |
| `digest` | SHA-256 checksum of canonical packet JSON with the digest field omitted |

The reader checks the checksum and independently recomputes values before comparing them to the published snapshot. Checksum success establishes file consistency. Issuer identity requires separate verification of a detached signature against a trusted issuer. Personal packets are unsigned. Copies cannot be recalled, and disconnected readers cannot know whether a newer revision exists.

| Reader state | Meaning |
|---|---|
| `unreadable` | The file could not be opened or parsed, or exceeds 4 MiB. |
| `invalid_digest` | The checksum is missing or differs. Portfolio values are withheld. |
| `unknown_version` | The checksum passed and the schema is unfamiliar. Portfolio values are withheld. |
| `invalid_packet` | Required metadata or calculation inputs are invalid. Portfolio values are withheld. |
| `checksum_ok` | File consistency was verified. Compare `matches_published` before using the values. The personal file's issuer is `unverified`. |
| `historical` or `expired` | The evidence is always dated. After 30 days from its cutoff the reader labels it expired, even after a fresh export. |

Run `node scripts/offline-reader.mjs path/to/packet.json` on Node 22. The reader uses local modules and native file and checksum operations. It exits `0` when the checksum and recomputation agree and `2` otherwise. [CLI reader](../../scripts/offline-reader.mjs)

The desktop-agent prototype uses this authorized export path and a local browser verifier. The verification notes name the phone and desktop frames and unresolved deployment checks for #833. [Prototype and fixture evidence](../design/issue-713/connections/own-agent/offline-export/README.md)
