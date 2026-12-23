## Unreleased — Historical replay: no evidence from after the cutoff (#746)

- The contradiction rule now runs once per history, over what that history could
  know by its own cutoff. Before, a contradicting value that arrived later
  removed the input from the earlier decision too.
- A duplicate delivery that arrives later no longer replaces the one a history
  had already seen.
- Replay output is `history-replay/2`: `contradiction` has one result per
  history, and `withheld_by_history` is new. Replay hashes change.
- Offline validation tool only. No public number changes.
