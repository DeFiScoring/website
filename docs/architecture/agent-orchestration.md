# Agent orchestration: data, trust and money flow (#862–#866)

Session DFS-20261218-S08. This describes the code on `claude/eloquent-lamport-b2r2wt` (S15) with the
S08 security changes. Every model call in tests goes to a mock Workers AI
binding. No route, binding or price is enabled by this document.

## Run sequence

```mermaid
sequenceDiagram
  autonumber
  actor M as Member
  participant P as Plan compiler<br/>agent-plan.js (#862)
  participant L as PayerLedger DO<br/>usage-ledger.js (#858/#859)
  participant O as Coordinator<br/>agent-orchestrator.js (#863)
  participant AI as Workers AI binding<br/>ai-adapter.js (#857)
  participant V as Claim verifier<br/>claim-verify.js (#864)
  participant S as Studio view<br/>analysis-studio-view.js (#865)

  M->>P: questions, mode, specialists (included mode is the default)
  P-->>M: frozen plan: one book, one view hash, cutoff, tasks, max calls, max price
  Note over P: deterministic mode → 0 calls, nothing reserved
  M->>L: explicit authorization: quote key, permission, maximum
  L-->>O: hold reserved (caps: payer, member, book, invoice), or refusal → 0 calls
  O->>L: allocate per task, then dispatch once
  loop each specialist in plan order (check epoch, cancel, run deadline first)
    O->>O: scoped input only (measures | reconciled ledger | permitted dated claims, whitelisted fields)
    O->>AI: system: fixed instructions · user: {template, untrusted_evidence}
    AI-->>O: receipt + text (timeout = min(task timeout, time left))
    O->>O: closed schema: claims/summary only, allowed claim fields, no nested tool_calls/actions, ≤20 claims
  end
  O->>V: typed claims + ledger facts
  V-->>O: supported / contested / unsupported / outdated / withheld, disagreements, code-inserted statements
  O->>AI: editor: system + supported claims of accepted outputs only (cancellable)
  AI-->>O: narrative
  O->>V: checkEditor: normalize, no links/markup/addresses/actions/number words, scope, every number supported
  O->>L: settle once: only accepted receipts; everything else released
  O-->>S: deterministic report always · narrative only if accepted · fallback + review path if blocked
```

## Trust boundaries

| Boundary | Untrusted side | Control |
|---|---|---|
| Evidence → model | News, publisher text, retrieved claims | Sent only as `untrusted_evidence` under a fixed system message; only whitelisted fields; text truncated to 600 characters; rights checked before the call |
| Model → coordinator | All model output | Closed JSON schema; forbidden keys refused at any depth; claim fields whitelisted; size bounds; reasoning dropped before storage |
| Model claims → member | Numbers, citations, scope | Verified against the frozen ledger; fabricated, stale, unlicensed or out-of-book citations withheld; never averaged |
| Editor → member and report | Free text | Normalized (NFKC, minus signs, digit groups); refused if it carries links, markup, addresses, hidden characters, instructions or number words, mentions an unaccepted scope, or states any unsupported number |
| Coordinator → money | Spend | Only from a reserved hold; one dispatch per quote; uncertain outcomes reconciled before any repeat; only accepted, verified work is priced; a verifier exception falls back instead of stranding the hold |

## Bounds

- Calls: at most `plan.max_calls` (three specialists and one editor). No task can spawn another.
- Time: a per-call timeout, plus a run-level `deadline_ms`. No call starts after the deadline, and each call's timeout is capped by the time left.
- Tokens: each task has an input and output envelope. A receipt over its envelope is rejected and not charged.
- Cancellation: an `AbortSignal` is checked before every task and before the editor, and it is passed to every call, the editor's included.

## Not covered here

Whether the hosted route is qualified, the provider terms, and the live model behaviour. See `docs/validation/agent-security/2026-12-18.md`.
