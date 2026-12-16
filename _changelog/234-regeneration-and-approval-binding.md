## Unreleased — Report regeneration refuses incomplete inputs; correction notices are bound to one approved version (#234, #750)

- Regenerating a stored report whose recorded inputs are incomplete now
  answers `409 inputs_incomplete` and names the missing inputs, instead of
  rendering from a partial set. A lookthrough's price snapshot counts as an
  input that must still be retained (#234).
- A corrected report's status names the input version that was challenged
  and, where recorded, its replacement, the correction case and the decision
  (#234, #752).
- A correction notice issued with its review panel is refused unless that
  panel approved exactly the version being published; an edit after approval
  leaves nothing to publish (#750).
