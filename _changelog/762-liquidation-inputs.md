## Unreleased — Liquidation research: impossible terms and conflicting events are refused (#762)

- A rule with terms no market can have is refused by name. Before, one could take a debt below zero.
- The same event id with a different amount is a conflict and changes nothing. Before, it passed as a repeat.
- Several requests on one debt are no longer added up to more than is owed. The figure is withheld and its bounds are given.
- A trading pool that cannot exist is refused. Before, one could make a sale look profitable.
- Research module only. No live page or API changes.
