## Unreleased — Performance results: an unknown flow is never read as zero (#767)

- A return is withheld when a flow is not known, or when money moved between two periods without a record. Before, an unrecorded 100 on a balance of 110 came out as a gain of 110%.
- The hold benchmark is withheld when a withdrawal would sell more of an asset than it holds. Before, it went short without saying so.
- Research module only. No live page or API changes.
