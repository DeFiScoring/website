## Unreleased — four risk ledgers checked against an independent reference, with corrections (#765, #768, #769, #770)

- **Bridge claims:** when a source event is reverted after its receipt was credited, the credit is taken back. Before, the same funds counted as both usable and unresolved. A send above the source balance, or repeated with another amount, is an exception and moves nothing.
- **Staking withdrawals:** a penalty whose date, kind or cutoff cannot be read leaves the exposure unresolved. Before, it was left out and the recovery was too high.
- **Vaults:** a redemption never pays more than the vault still has after a loss; the rest is `unpaid`. A role that is not stated is unknown, not disabled.
- **Liquidity positions:** a position read twice, or not listed, blocks the total. Before, it was added again.
- `scripts/oracle/ledger_oracle.py` recomputes 450 artificial cases in another language from the written contracts.

These ledgers use fixtures only and serve no page or API, so no published value changes.
