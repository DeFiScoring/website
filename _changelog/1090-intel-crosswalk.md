## Unreleased — Internal intelligence: identity crosswalk (#1090)

- `tools/intel/lib/crosswalk.js` maps agent refs, source references and content digests onto stable canonical ids for the internal engineering-intelligence system. An exact replay is a no-op. Same content elsewhere, similarity hints and moved agent refs become pending candidates. An ambiguous name resolves to `pending`, never to a guess.
- A candidate is decided once, by an authorized reviewer who is not the proposer. Merges join the current finals, so the merge graph has no cycles. State is a replay of an append-only event log.
- `tools/intel/contracts/crosswalk.v1.json` records the contract and proposes D1 tables for #1087. No migration is added. `docs/intel/crosswalk.md` documents the rules, interfaces and limitations. `test/intel-crosswalk.mjs` (124 checks) is listed as deferred.
- After a split (#1166), the same evidence can raise the question again instead of being ignored. A merge of two items a reviewer already declared distinct is refused as `distinct_conflict`.
- A split names the merges whose own two items it took apart (`unsupported_merges`). `distinct` is refused for two items that are already one (`already_merged`).
