## Unreleased — A new loan after a repaid one alerts again (#1777, #757, #811, #124)

- When all debt is repaid, a "health factor below" rule is over. A later loan under the limit alerts again. Before, the rule stayed on its old figure and said nothing.
- A refusal from the block explorer, such as a rate limit, is a failed read. Before, it could be read as a wallet without debt.
- A protocol score is still served when the cache fails. A partial score no longer replaces a complete last-good one that may still be used.
- In the Pro alert cases, a new firing opens a recovered or retracted case again and needs a new acknowledgement. The earlier one stays in the record.
