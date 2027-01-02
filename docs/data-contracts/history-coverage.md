# History coverage per method (#1874)

`worker/lib/chain/coverage.js` answers one question: for which blocks can this endpoint answer this kind of read? A
node can keep receipts and have deleted state, or have a gap in the middle. So each method has its own intervals:
`headers`, `bodies`, `transactions`, `receipts`, `logs`, `state` and `calls`.

## How a check works

`checkCoverage({ adapter, vectors, range, epochs, maxGap, ttlMs, now })` asks the endpoint for known answers.

- **A vector** names the block, its hash, the request, the expected answer and where that answer comes from. The
  evidence must come from another source than the endpoint. An empty expected answer (0, `[]`, no code) is refused,
  because a node without the data could give it too.
- **Two neighbouring points are joined** when both passed, they are at most `maxGap` blocks apart, and no boundary in
  `epochs` lies between them unchecked. A boundary at block `e` needs points at `e - 1` and `e`.
- **One point covers one block.** What lies before the first and after the last point is not claimed.
- **A wrong or malformed answer withdraws the whole method.** An empty list where events are known is a wrong answer.

The result has `intervals`, `holes` with a reason, and `points` with hash and evidence. It expires after `ttlMs`.

## What it is not

An interval is a **sample** (`basis: "sampled"`), not a proof that every block in it is there. How dense the sample must
be (`maxGap`) and how long it holds (`ttlMs`) are owner decisions. They have no default, and a check without them does
not start.

## Where it is used

- `coveredAdapter(adapter, { coverage, clock })` refuses a read outside the intervals. When the request names its
  blocks, nothing is sent. Blocks after the checked range are outside it too. A check of another endpoint counts as none. No production path uses this yet.
- `control.capabilityRows()` of the HTTPS adapter takes the first block of `archive` from `state`.
- Enrollment verifies a declared first block for `archive` or `logs` only with such a check. It must cover that block up
  to the end of the checked range. That end must have been at most `maxGap` blocks behind the final block when the check
  ran. Blocks that became final later do not undo it; the check holds until `ttlMs` is over.

The registry keeps one first block per capability, so it can hold the last interval only. Storing intervals and holes
needs a migration. The check's result is not stored anywhere yet.

## Tests

`test/chain-history-coverage.mjs`, offline. No real node was asked, so no network or endpoint is qualified by it.
