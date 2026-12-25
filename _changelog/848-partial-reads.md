## Unreleased — A partial read raises no alert (#848, #760)

- When a shared read of a wallet was incomplete, private alert rules still ran
  on it as if it were complete, so an asset that was not read could look gone.
  A partial read now reaches no rule and starts no paid run. The read stays
  due, and the watchdog still reports a gap.
- An owner's list of observations says which ones were partial.
