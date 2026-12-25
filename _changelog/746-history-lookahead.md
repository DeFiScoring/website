## Unreleased — Historical replay: no evidence from after the cutoff (#746)

- The contradiction rule now runs once per history, over what that history could
  know by its own cutoff. Before, a contradicting value that arrived later
  removed the input from the earlier decision too.
- A duplicate delivery that arrives later no longer replaces the one a history
  had already seen.
- Readings taken from one raw payload stay separate. Before, assets sharing a
  payload hash counted as one delivery and all but one were dropped.
- A copy delivered through a manifest the service did not use no longer hides
  the copy it did use.
- Replay output is `history-replay/2`: `contradiction` has one result per
  history, and `withheld_by_history` is new. Replay hashes change.
- Offline validation tool only. No public number changes.
