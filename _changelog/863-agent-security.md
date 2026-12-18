## Unreleased — Agent security pass: injection, exfiltration and fabricated citations (#863, #864)

Fixtures and a mock Workers AI binding only. Nothing enables hosted AI, a route or billing.

- Specialists get fixed instructions as a system message. Evidence is sent as
  `untrusted_evidence`, with whitelisted fields and bounded text.
- Model output has a closed schema. `tool_calls` and `actions` are refused at
  any depth, claim fields are whitelisted and sizes are bounded.
- The editor narrative is normalized before its numbers are checked (Unicode
  minus, full-width digits, digit groups). It is refused if it carries links,
  markup, addresses, hidden characters, instructions, number words or an
  unaccepted scope.
- Claim ids are looked up per task. An output with no supported or contested
  claim is not charged. Cancellation reaches the editor call, and a run-level
  deadline caps every call.
- Model output can no longer crash the coordinator after dispatch and leave
  the payer hold open.
- `test/agent-security.mjs` has 84 checks. On the S15 base it gives 36/84. The
  record is in `docs/validation/agent-security/2026-12-18.md`, and the diagram
  in `docs/architecture/agent-orchestration.md`.
