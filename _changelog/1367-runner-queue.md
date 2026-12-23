## Unreleased — Tests: 103 more suites run on every change (#1367, refs #200)

- `npm test` now runs 103 suites that were on `main` but ran nowhere. Each one
  passes offline under the network guard. Together they add about a minute.
- They cover restore and revocation, cron completion, delivery order on D1,
  usage billing, portfolio membership, the read-only MCP server, report
  rendering and the internal engineering-intelligence tools.
- Suites that fail today, need a browser, a built site or full git history stay
  deferred.
- The contract index marks 12 tables as implemented. Their migrations were
  already on `main`.
