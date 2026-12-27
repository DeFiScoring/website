## Unreleased — test an asset's evidence as a market read when a source is withdrawn (#1815, #222)

- `test/revoked-reads.mjs` failed on `main` once #1760 and #1791 were both in. No withdrawn figure was shown: the asset's
  supply, which its evidence now prints, equals one risk figure of the test data.
- The evidence of an asset now also carries its capitalization, price and supply, so the suite asks for it with the market
  source withdrawn too: plain, by snapshot, as JSON and as CSV.

Test only. No migration.
