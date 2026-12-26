## Unreleased — NFT floors say they are listed asks (#1577, #194, #1123)

- `/api/nfts` adds `floor_sub_kind: "listed_ask"` to a collection with a known
  floor, so an asking price cannot be read as a sale.
- The repository comprehension suite now runs in CI. It reads the last commit,
  so it says so when `tools/intel` has uncommitted changes.
