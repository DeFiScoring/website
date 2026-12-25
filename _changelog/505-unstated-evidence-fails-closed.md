## Unreleased — Protocol, network and admission evidence: what nobody stated is never read as good news (#505, #506, #507, #514, #747)

- An economic use is no longer admitted when an upgrade's materiality or date
  is unknown, when no next review date is recorded, or when the endpoint, the
  upgrade history or the model approval is not stated (#747).
- A redemption with a missing amount or an undated receipt is unreconciled
  (#747).
- Control observations that name no protocol are no longer accepted as
  evidence for the protocol being assessed (#505).
- One source that gives two values for the same time is conflicting. Before,
  the order of arrival picked one (#506).
- An abbreviated audited commit matches its full commit after a dated
  implementation change too (#506).
- A loss-event review with no review-by date, or dated in the future, no
  longer supports "none recorded" (#507).
- A rollup profile says that its parent has not been read, and a deployment
  on a chain with unknown sequencer operators no longer reads as having more
  than one (#514).

These modules are not connected to a public page or API. No published value
changes.
