## Unreleased — Intelligence search over signed records and real rights (#1835, #1104, #1099, #1100, #1102, #1103)

- Internal tooling only. Nothing a customer sees changes.
- Repository search now asks the real rights ledger. A file with no recorded right is not returned.
- Search can also read the records of a signed, admitted release. A record is used only while its passage stands at the same lines in the commit asked about, and a revoked record is removed together with what depends on it.
- A search at an older commit and release gives the same bytes later, except for records revoked since then.
- The code index uses the real parsers by default, and covers SQL objects and page layouts. Mapping an older commit no longer makes that commit the current one.
