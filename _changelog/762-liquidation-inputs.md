## Unreleased — Liquidation research: impossible terms and conflicting events are refused (#762)

- A rule with terms no market can have is refused by name. Before, one could take a debt below zero.
- The same event id with a different amount is a conflict and changes nothing. Before, it passed as a repeat.
- Research module only. No live page or API changes.
