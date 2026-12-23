# Claim verification against the risk ledger

Hosted analysis accepts a `risk-ledger/1` projection of the same book, sealed view hash and cutoff as the compiled plan. The ledger fixes the signed decimal, unit, observation time, method, denominator and evidence references for each financial fact. A health factor also fixes one account and its direction. Risk severity and legacy Protocol Safety Score preserve their own directions and horizons. They remain distinct quantities even when their numeric values match.

The Worker checks each claim against this projection and records the verifier version, the submitted basis, the expected value or state, and the evidence used for the decision. It classifies claims as supported, contested, unsupported, outdated or withheld. Repeated IDs inside one task are ambiguous. A cross-task disagreement retains both values, rules and evidence. Equivalent decimal spellings describe the same value.

The source specialist may claim consensus only when permitted observations support the same statement and represent at least two independent data origins. The origin grouping uses the same rules as the news review. The live control response supplies the citation IDs currently allowed for this run. Coverage, abstentions and critical conditions come directly from the deterministic ledger. [Source-origin grouping](../../assets/js/pro/claim-groups.js)

The editor returns an ordered list of supported task and claim IDs. The Worker renders those facts, adds the required coverage statements and records the accepted text digest. When a critical check or the typed synthesis fails, the run serves the included explanation and records a nonbillable disposition. Workflow checkpoints store parsed output with private reasoning removed.

## Reviewer access

The private `AnalysisReview` entrypoint accepts a run ID and book ID from authenticated server code. It checks the current `review` mandate before loading the packet. The packet binds the run, plan, view, ledger and verifier revisions, along with decision evidence and the accepted text digest where applicable. The context service owns access to retained source evidence and returns only the packet for the authorized book and run. The reader checks its digest before returning it. The review entrypoint does not approve a report. [Book mandates](../../worker/lib/pro/books.js) · [Review contract](../../worker/lib/claim-review.js)

## Synthetic verification

| Fixture | Expected and observed |
| --- | --- |
| Account B, health factor `0.8`, unit `ratio`, method `loan-health/1`, denominator `debt_value_usd`, evidence `loan-B-rev7` | `0.8` is supported. Changing the sign, unit, method, denominator, timestamp or direction blocks the claim. |
| Observations `0.8` and `0.95` for Account B | The ledger-supported and contested positions remain visible with `loan-B-rev7`. `0.8` and `0.80` produce no disagreement. |
| Risk severity and legacy Protocol Safety Score both read `70` | A flipped direction or substituted risk horizon blocks the summary. Both correctly labelled values verify. |
| Net P&L `17.4 USD`, internal transfer `200 USD`, specialist claims `217.4 USD` | The typed panel serves the deterministic explanation, skips the editor and releases the hold with zero customer charge. A reviewer can resolve the decision to `ledger-net-rev7`. |
| Two publishers citing the same observation, or one independently sourced observation with withdrawn usage permission | The consensus claim is withheld. Two permitted independent observations of the same typed statement verify. |
| Approved health factor and P&L selected by the editor | The Worker inserts the coverage, abstention and critical condition from the ledger and preserves the accepted prose digest. Private reasoning is absent from the report, review packet and Workflow checkpoints. |
| Reviewer grant expired, another book requested, or stored packet edited | The review packet is withheld. An active reviewer for the correct book can reopen the frozen evidence and decision. |

Standalone historical fixtures still exercise the legacy verifier. Hosted Workflows require the typed projection. The isolated test path uses mock Workers AI and synthetic facts. The deployed private context service, live provider qualification and publication approval workflow remain outside this verification. [Coordinator tests](../../test/agent-orchestrator.mjs) · [Studio tests](../../test/analysis-studio.mjs)
