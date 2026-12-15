# X6-826: #826 information-at-the-time replay, validation record

- Branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only.
- Command: `node test/risk-as-known-replay.mjs`

## Observed
```
PASS  as-known packet holds only records known by the decision time
PASS  an unavailable record leaves an unresolved interval
PASS  the restated packet is distinct and applies the later correction
PASS  chain facts, dependencies, claims and off-chain statements stay separately attributed
PASS  overlap is quantified once per dependency and position (700, not 1,100)
PASS  policy response: watch → review as known at day 3
PASS  the restated facts reverse the day-3 conclusion (review → restrict) and this is reported
PASS  quiet control: no response change and no reversal
PASS  reserve news: an off-chain statement alone never restricts
PASS  a source that cannot be admitted is blocked from inference
PASS  paired manifest verifies against the store
PASS  independent recreation from the manifest alone gives the same dated decision
PASS  a changed input fails digest verification
PASS  a changed policy parameter fails too
PASS  recreation refuses on mismatch

15/15 passed
```

## Blocked
- Replaying real historical cases needs admitted (licensed) source material. Until then, historical inference stays blocked and the synthetic analogues stand in. An independent human reviewer recreating each decision is an owner-arranged step; the code-level recreation (`recreate`) passes.
