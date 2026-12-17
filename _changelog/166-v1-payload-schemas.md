## Unreleased — S07 read API v1 payload schemas (#166)

Schemas and tests only; no runtime, migration, `test/run.mjs` or
`worker/index.js` change.

- **Closed `$defs` for the cap and ranking reads:**
  `docs/data-contracts/schemas/read-api-v1.schema.json` adds `rankingRow`,
  `capitalizationDetail`, `historyPoint` and `correctionEntry`, built from
  `decimalString`, `capValue`, `rankStatus` and `observationSummary`.
  The nft cohort uses `indicative_value` instead of `circulating_market_cap`
  on the row, the capitalization detail and each history point (#172).
  Exactly one of those keys is accepted.
- **Validation:** `test/v1-payloads.mjs` checks every pinned rankings,
  capitalization, history and corrections payload against those definitions.
  It requires 10 mutated copies to be refused and the schema enums to equal
  `ROW_STATUS`, `CAP_STATUS` and the corrections constants. The validator is
  `test/lib/schema-lite.mjs` (`allOf`, `oneOf` and `not` included).
