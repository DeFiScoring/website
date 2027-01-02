<!-- Generated from commercial-history-rights.json by scripts/commercial-history-rights.mjs. Do not edit by hand. -->
# Rights for the paid Chain History API (#1872)

Status: **proposed**. 21 of 21 rows are unset. An unset row refuses every use.

Record: [commercial-history-rights.json](commercial-history-rights.json), revision `2027-01-02.1`. Rules: [contract](../data-contracts/commercial-history-rights.md). Contracts, prices and letters stay outside this repository.

## Sources

- `cloudflare_ethereum_gateway`: Cloudflare Ethereum Gateway. Its strict use in scoring (#712, #785, #786) is a separate record and is not changed here.
- `licensed_upstream`: A contracted node provider. None is selected or named. Each provider gets its own source id once there is a contract.
- `owner_archive_node`: An archive client run by the designated owner. It still needs the licence of the client software and of the snapshot it starts from.
- `token_metadata_source`: Names, labels or prices added to chain data. None is selected. An answer without them does not need it.

## Decision matrix

| Source | Part | Chain | Answer a paying customer | Company, internal use | Customer passes it on | Cache | Keep raw history | Build indexes | Files | After the end | Expires |
|---|---|---|---|---|---|---|---|---|---|---|---|
| cloudflare_ethereum_gateway | service | ethereum | unset | unset | unset | unset | unset | unset | unset | unset | – |
| licensed_upstream | service | ethereum | unset | unset | unset | unset | unset | unset | unset | unset | – |
| licensed_upstream | service | optimism | unset | unset | unset | unset | unset | unset | unset | unset | – |
| licensed_upstream | service | base | unset | unset | unset | unset | unset | unset | unset | unset | – |
| licensed_upstream | service | arbitrum | unset | unset | unset | unset | unset | unset | unset | unset | – |
| licensed_upstream | service | polygon | unset | unset | unset | unset | unset | unset | unset | unset | – |
| owner_archive_node | client | ethereum | unset | unset | unset | unset | unset | unset | unset | unset | – |
| owner_archive_node | snapshot | ethereum | unset | unset | unset | unset | unset | unset | unset | unset | – |
| owner_archive_node | client | optimism | unset | unset | unset | unset | unset | unset | unset | unset | – |
| owner_archive_node | snapshot | optimism | unset | unset | unset | unset | unset | unset | unset | unset | – |
| owner_archive_node | client | base | unset | unset | unset | unset | unset | unset | unset | unset | – |
| owner_archive_node | snapshot | base | unset | unset | unset | unset | unset | unset | unset | unset | – |
| owner_archive_node | client | arbitrum | unset | unset | unset | unset | unset | unset | unset | unset | – |
| owner_archive_node | snapshot | arbitrum | unset | unset | unset | unset | unset | unset | unset | unset | – |
| owner_archive_node | client | polygon | unset | unset | unset | unset | unset | unset | unset | unset | – |
| owner_archive_node | snapshot | polygon | unset | unset | unset | unset | unset | unset | unset | unset | – |
| token_metadata_source | service | ethereum | unset | unset | unset | unset | unset | unset | unset | unset | – |
| token_metadata_source | service | optimism | unset | unset | unset | unset | unset | unset | unset | unset | – |
| token_metadata_source | service | base | unset | unset | unset | unset | unset | unset | unset | unset | – |
| token_metadata_source | service | arbitrum | unset | unset | unset | unset | unset | unset | unset | unset | – |
| token_metadata_source | service | polygon | unset | unset | unset | unset | unset | unset | unset | unset | – |

## Before a production release

Each item needs a reviewer role, a date, an expiry and a link to the decision.

| Item | State |
|---|---|
| Service terms | unset |
| Privacy | unset |
| Refunds | unset |
| Incidents | unset |
| Support | unset |
| Counsel review | unset |

## Checklist for the owner and counsel

1. **Owner:** Which source comes first for Ethereum: the Cloudflare gateway, a contracted provider or an own archive node? Answer: none yet.
2. **Owner:** Which customers may buy at first: individuals, companies for internal use, or companies that pass the data on? Answer: none yet.
3. **Owner:** In which countries may the service be sold? Answer: none yet.
4. **Counsel:** Which terms replace the personal, non-commercial licence of the public terms (section 3) for a paying customer? Answer: none yet.
5. **Counsel:** Do the gateway's or provider's terms allow answering paying customers, caching, keeping raw history, building indexes and giving out files? Each needs its own written answer, with a section number. Answer: none yet.
6. **Counsel:** What must be deleted when a source contract ends, how soon, and may indexes made from the data stay? Answer: none yet.
7. **Counsel:** Which licence does each archive client carry, and does running it behind a paid service meet it? Check every client and version that is planned, for each chain. Answer: none yet.
8. **Counsel:** Where does each node snapshot come from, and may data synchronised from it be sold? A node synchronised from the first block needs a recorded answer too. Answer: none yet.
9. **Owner:** Are names, labels or prices part of the product? If so, from which source and under which licence? Answer: none yet.
10. **Counsel:** Does chain data in the service contain personal data, and which notice, retention and deletion duties follow? Answer: none yet.
11. **Owner:** What are the refund rule, the support hours, the incident contact and the compensation for an outage? Answer: none yet.
12. **Owner:** Who reviews each right, and how often is a right reviewed again? A right without an expiry date is refused. Answer: none yet.
