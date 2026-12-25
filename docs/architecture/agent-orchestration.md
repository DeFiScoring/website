# Agent orchestration: data, trust and money flow (#862–#866)

The coordinator uses one compiled analysis plan, one quote acceptance and one
dedicated Workers AI binding. The Queue and Workflow entrypoint is isolated from
the site Worker. All verification uses mock inference and synthetic prices.

## Queue and workflow

A queue message contains one field, `quote_ref`, a 64-character reference
derived by `analysisQuoteRef` from the quote digest, payer and accepting member.
The consumer starts `analysis-<quote_ref>` once and acknowledges a repeated
delivery when that instance already exists. The message carries no wallet,
portfolio, prompt, permission or quote amount.

`ANALYSIS_CONTEXT` is a private service binding with three methods. The Workflow
chooses the dedicated `ANALYSIS_AI` binding and the existing `PAYER_LEDGER`
Durable Object.

| Method | Worker input |
| --- | --- |
| `load(quote_ref)` | The frozen run packet with payer, epoch, accepted scope, compiled plan and authorized view. The packet also carries the deterministic report, precomputed specialist inputs, typed risk ledger, reviewed news, governed field decisions and any immutable price-book revisions. |
| `control(quote_ref)` | Current permission, epoch, cancellation, projected view, field decisions, reviewed news and current permitted citation IDs. The coordinator checks these before dispatch and again before delivery. |
| `receipt(quote_ref, request_id)` | A completion for that exact attempt, an authoritative `not_completed` result, or a pending result. A completed attempt must carry the expected request ID, attempt number, model and rate revision. |
| `saveReview(quote_ref, packet)` and `loadReview(book_id, run_id)` | Record a review packet idempotently by its digest and read it after the caller has passed the book review mandate. [Claim verification](../data-contracts/claim-verification.md) |

The Workflow checkpoints reservation, allocation, dispatch and each model result.
The payer ledger persists which workflow dispatched the quote and which tasks
already claimed an attempt. A lost model checkpoint keeps the hold uncertain.
The workflow checks for authoritative receipts after 15 seconds and again after
60 seconds without calling the model again. An unresolved hold remains open for
ledger reconciliation. Settlement uses a stable callback ID, so a
repeated callback returns the original result.

## Run sequence

```mermaid
sequenceDiagram
  autonumber
  actor M as Member
  participant P as Plan compiler<br/>agent-plan.js (#862)
  participant L as PayerLedger DO<br/>usage-ledger.js (#858/#859)
  participant O as Queue and Workflow<br/>agent-orchestrator.js (#863)
  participant AI as Workers AI binding<br/>ai-adapter.js (#857)
  participant V as Claim verifier<br/>claim-verify.js (#864)
  participant S as Studio view<br/>analysis-studio-view.js (#865)

  M->>P: questions, mode, specialists (included mode is the default)
  P-->>M: frozen plan: one book, one view hash, cutoff, tasks, max calls, max price
  Note over P: deterministic mode → 0 calls, nothing reserved
  M->>O: accept the displayed quote
  O->>L: reserve the accepted quote
  L-->>O: hold reserved (caps: payer, member, book, invoice), or refusal → 0 calls
  O->>L: allocate per task, then dispatch once
  loop each specialist in plan order (check epoch, cancel, run deadline first)
    O->>O: scoped input only (measures | reconciled ledger | permitted dated claims, whitelisted fields)
    O->>L: claim the reserved task once
    O->>AI: system: fixed instructions · user: {template, untrusted_evidence}
    AI-->>O: receipt + text (timeout = min(task timeout, time left))
    O->>O: closed schema: claims/summary only, allowed claim fields, no nested tool_calls/actions, ≤20 claims
  end
  O->>V: typed claims + ledger facts
  V-->>O: supported / contested / unsupported / outdated / withheld, disagreements, code-inserted statements
  O->>AI: editor: system + supported claims of accepted outputs only (cancellable)
  AI-->>O: narrative
  O->>V: validate selected claim IDs and render their verified values
  O->>L: settle once: only accepted receipts; everything else released
  O-->>S: deterministic report always · narrative only if accepted · fallback + review path if blocked
```

## Trust boundaries

| Boundary | Untrusted side | Control |
|---|---|---|
| Evidence → model | News, publisher text, retrieved claims | Sent only as `untrusted_evidence` under a fixed system message; only whitelisted fields; text truncated to 600 characters; rights checked before the call |
| Model → coordinator | All model output | Closed JSON schema; forbidden keys refused at any depth; claim fields whitelisted; size bounds; reasoning dropped before storage |
| Model claims → member | Numbers, citations, scope | Verified against the frozen ledger; fabricated, stale, unlicensed or out-of-book citations withheld; never averaged |
| Editor → member and report | Selected claim IDs | The Worker renders supported claims and appends the ledger's coverage and critical statements. A critical validation flag blocks synthesis. |
| Coordinator → money | Spend | Only from a reserved hold; one dispatch per quote; uncertain outcomes reconciled before any repeat; only accepted, verified work is priced; a verifier exception falls back instead of stranding the hold |

## Bounds

- Calls: at most `plan.max_calls` (three specialists and one editor). No task can spawn another.
- Time: a per-call timeout, plus a run-level `deadline_ms`. No call starts after the deadline, and each call's timeout is capped by the time left.
- Tokens: each task has an input and output envelope. The coordinator checks the conservative input-token bound before sending a prompt, caps completion tokens, and rejects over-limit receipts from specialists and the editor.
- Cancellation: the coordinator checks for cancellation before every task, before synthesis and before delivery. The local adapter aborts its wait on timeout. A provider call already sent by the Workflow may still finish and needs receipt reconciliation.

## Synthetic verification

| Fixture | Expected and observed result |
| --- | --- |
| One selected portfolio specialist or a portfolio, flow and source panel with editor | One or four model calls. The editor sees only supported claims from accepted specialists. The output record includes the run, source IDs, model ID and revision, prompt digest, output schema, receipt and result digest. |
| Concurrent claims for one task and a payer-object restart | One claim succeeds. A restarted SQLite object remembers the claim. A different workflow cannot resume the same quote. |
| One portfolio call with 2,000 input and 350 output tokens, a lost model checkpoint, and a recovered receipt | One model call. The uncertain hold is 7,200,000 USD nano. The recovered receipt settles once for 2,525,000 USD nano at the synthetic tariff ×5. |
| Resumption after the run deadline with the same outstanding attempt | The provider receipt is recorded before the full hold is released. Zero customer charge and no extra model call. |
| Two deliveries of the same reference in local workerd, with a SQLite payer object and a mock AI service | One Workflow and one model call. The accepted output settles for 505,000 USD nano at fixture tariff ×1. |
| Superseded epoch, missing source rights, unavailable model, cancellation, empty result and exhausted budget | Later tasks stop or the affected task is withheld as appropriate. The deterministic report remains available. The hold is released, settled or retained for receipt reconciliation. |

[Coordinator and workflow tests](../../test/agent-orchestrator.mjs) · [SQLite tests](../../test/payer-ledger-do.mjs) · [Isolated Wrangler configuration](../../wrangler.analysis-workflow.jsonc)

The production site has no queue consumer or workflow binding for this path. A
deployed private context and receipt service, live model qualification and
cross-region recovery remain outside this verification.
