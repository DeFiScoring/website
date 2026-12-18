# R6-765: #765 cross-chain claim conservation, validation record

- Revision: branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only; no RPC, no live data, no production access.
- Module: `worker/lib/risk/bridge-ledger.js`. Contract: `docs/data-contracts/risk-bridge-ledger.md`.
- Command: `node test/risk-bridge-ledger.mjs`

## Observed (expected = each named case)

```
PASS  6,000 sent from 10,000: 4,000 source + 6,000 pending + 1,000 usable
PASS  the pending 6,000 is never credited to a bill
PASS  verified 1:1 receipt: 4,000 + 0 + 7,000
PASS  repeated receipt indexing leaves totals unchanged
PASS  total is conserved at 11,000
PASS  token receipt does not establish bank credit
PASS  bank credit is recorded only from its own observation
PASS  finalized origin with missing destination → finalized_origin_awaiting_destination, nothing credited
PASS  proof at a strict boundary → proof_at_strict_boundary, nothing credited
PASS  replaced proof → proof_replaced, nothing credited
PASS  recipient mismatch → recipient_mismatch, nothing credited
PASS  wrong token → wrong_token, nothing credited
PASS  reverted source event → source_reverted, nothing credited
PASS  unsupported destination under strict policy → unsupported_destination_unverified, nothing credited
PASS  all seven failure evidence states are distinct
PASS  receipt after deadline is late
PASS  a late receipt remains late on replay, even with an earlier-stamped re-index
PASS  actual fee (10) and conversion difference (5) are separate entries
PASS  same-nonce 5,000 and 3,000 proposals bound one branch to at most 5,000
PASS  both obligations stay open until independently reconciled
PASS  reconciling one leaves the other open
PASS  legacy routes: none supported, stated explicitly
PASS  a receipt with no send is an unresolved exception, never credited

23/23 passed
```

## Remaining exclusions and unresolved exceptions
- No legacy transfer route is supported. Proof verification itself is an input (`checks`); this ledger does not verify proofs on-chain.
- Unresolved by design: a reverted source event stays `unresolved` until an independent reconciliation record exists.
