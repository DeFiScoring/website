## Unreleased — Prepaid credits for the planned chain history service (#1882)

- A ledger for one paying organization holds the price before a source is asked and charges once, only for a checked answer. Refusals, gaps, timeouts and failures cost nothing.
- Repeated requests and payment events count once. Refunds, chargebacks and changed prices are covered. Any difference in the books stops new charges.
- A failed repeat of a paid request says that it was paid, and shows the receipt. If nobody can confirm it, it says so.
- **Nothing is sold or switched on:** no tariff, payment provider, configuration or migration is included.
