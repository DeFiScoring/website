## Unreleased — Mandatory negative tests (#1134)

- `tools/intel/assurance/` holds 21 mandatory negative tests in five areas: specialist outputs (prompt injection, poisoned citations, secret echo, held-out leakage), evaluator isolation, execution permissions, controlled GitHub access, and revoked or unlicensed retrieval.
- A test whose component does not exist yet reports `not_run`, which is never a pass. The sealed report feeds the INT-064 L4 gate, which blocks on it.
- The suite is itself tested. Every test fails against at least one deliberately broken implementation, and rule-following reference fakes, which are not evidence, show each test can pass.
- Suite version 2 runs all 21 against real components: the six specialists and the INT-061 sandbox, which attempts each action. Where no tested sandbox backend is usable, its four tests stay `not_run`.
- The submission and qualification fixtures follow the stricter approval, verification and promotion rules.
