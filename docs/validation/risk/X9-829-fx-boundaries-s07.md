# X9 #829: dated FX and settlement boundaries (S07)

Artificial inputs only, on `main` at `266da9dd`. No market rates, payments or trades.

```bash
node --no-warnings --import ./test/lib/net-guard.mjs test/risk-fx-treasury.mjs
```

```bash
python3 -I scripts/oracle/fx_treasury_oracle.py
```

## Observed

- Suite: 50/50 (23 before this change).
- Oracle: 120/120 cases equal, in both input orders. It is a separate Python program written from the contract.
- `fx-treasury/2` on the same 120 cases: 74 obligation views and 50 shared balances differ. Some of these differ only because version 3 adds a rule, such as refusing a crossed rate, so this counts changed answers, not errors.

## Reproduced on version 2

| Input | Version 2 | Version 3 |
| --- | --- | --- |
| Two quotes on one date, 1.10 and 1.00, for 10 EUR | 11 or 10, by list order | Refused |
| Fee of 22 on proceeds of 11 | −11 | Refused |
| Credit dated two days after the valuation time | Settled | Conditional |
| One 50 receipt listed twice | 100 spendable | 50 |
| Route of at least 3 and at most 1 business days | Guaranteed | Unknown |

## Not covered

- No real rate source, holiday calendar or route is admitted. An age limit for rates is an owner decision and stays unset.
- Design frames, screen-reader review and server routes are unchanged and still open on #829.
