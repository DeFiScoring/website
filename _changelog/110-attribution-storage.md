## Unreleased — Storage for operator and entity attributions (#110, #513)

- Migration `0068_registry_attributions.sql` and `worker/lib/attributions-d1.js` record who operates a validator key, pool tag, operator address or sequencer address. Every row has a method, a confidence class, a source and validity dates (#513).
- An attribution never changes. Ending, disputing, superseding or withdrawing it is appended, so a concentration figure can be repeated as it was known on a date.
- An entity can hold several network roles: staking operator, mining pool, sequencer operator.
- There is no participant kind for a customer wallet.
- The tables start empty: no attribution source is approved. No route, page or score changes.
