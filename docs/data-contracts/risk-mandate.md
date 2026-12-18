# Investment mandate editor and limit review (Assurance X7, #827)

Module `worker/lib/risk/mandate.js` (`mandate/1`); test `test/risk-mandate.mjs`; prototype `prototype/risk-pro/mandate.html`.

- `validatePolicy` defines a typed policy: id, version, effective dates, owner, `scope.group_by` (issuer, custodian, oracle, bridge, market or asset), `denominator` (`portfolio_value` or `assessed_value`), `threshold {percent, op: gt|ge}`, severity, override expiry and required review.
- `importSession(csv, ctx)` reuses `portfolio-import.js` (#229). Bad units are row errors and duplicates are flagged. It supports edit, undo, cancel (nothing committed) and accept. Unknown identifiers and ticker-only rows come back as `unassessed` and are never dropped.
- `evaluatePolicy` compares the exact rational share against the threshold, so exactly 80% is clear under `>80%` and 80.04% breaches.
  - A missing valuation under `portfolio_value` gives `indeterminate` (`missing_valuation`), never clear. The `assessed_value` denominator changes the result explicitly.
  - Each decision carries its policy version.
- `dryRun(current, proposed, frozen)` shows the changes before acceptance (`accepted:false`).
- `withExceptions`: only an approved, unexpired exception for the same policy version marks a breach `excepted`, and the state stays `breach`. Rejected, expired or other-version exceptions never hide it. Assignment, expiry and trace are kept.
- `exportDecisionPair(original, revised, evidence)` exports both decisions with reasons and evidence; `trade_execution: "none"`.
