# R5-764: #764 holder redemption rights, validation record

- Revision: branch `claude/gallant-clarke-365o9k-risk` on main `cabd152a`. Synthetic fixtures only; no RPC, no live data, no production access.
- Module: `worker/lib/risk/claim-dossier.js`. Contract: `docs/data-contracts/risk-claim-dossier.md`.
- Command: `node test/risk-claim-dossier.mjs`

## Observed (expected = each named case)

```
PASS  identical balance: eligible holder enters direct redemption
PASS  explicitly ineligible holder does not
PASS  unverified holder does not
PASS  secondary sale is a separate decision in all three
PASS  route limit caps the eligible redemption amount
PASS  asset-only attestation: assets observed
PASS  …cannot populate seniority, segregation, net backing
PASS  …or a recovery percentage
PASS  each unknown recorded separately with reviewer and vintage
PASS  with liability and priority evidence, recovery is supported
PASS  stale NAV suspends the claim and propagates "stale_nav" to the report
PASS  applicable freeze suspends the claim and propagates "freeze_applies" to the report
PASS  expired permission suspends the claim and propagates "permission_expired" to the report
PASS  conflicting register suspends the claim and propagates "register_conflict" to the report
PASS  unavailable private agreement suspends the claim and propagates "private_agreement_unavailable" to the report
PASS  category change at two cutoffs: earlier cutoff ineligible (change not yet recorded)
PASS  later cutoff eligible
PASS  re-evaluating the earlier cutoff does not rewrite history
PASS  asset rights are not conflated with data redistribution rights
PASS  no category recorded before the cutoff → null
PASS  stablecoin fixture: eligible redemption but settlement evidence unknown without a payment destination

21/21 passed
```

## Remaining exclusions
- No real issuer material has been reviewed. Live use needs permitted, reviewed documents, and the prerequisite issuer review is tracked upstream.
- Not a legal opinion on enforceability.
