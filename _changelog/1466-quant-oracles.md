## Unreleased — Portfolio calculations checked against exact fractions (#1466, #849, #850, #851)

- A loan just below its liquidation threshold no longer shows a health factor of 1.0000 or a deficit of 0.00.
- A small fee taken by a token during a transfer keeps every digit. Before, 0.004 was recorded as 0.00.
- A deposit or swap in such a token now counts what arrived, not what was sent.
- Returns over a period held in another currency need the exchange rate at both ends, so the currency's own move is included. An unreadable cash flow is refused, not read as zero.
- When two measures rank wallets differently, every pair they disagree on is listed, not only a different leader. A wallet with no value is left unranked.
- In a stress run, market depth that was not read leaves the shortfall unknown, not a number.
