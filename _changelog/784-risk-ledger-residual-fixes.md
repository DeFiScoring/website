## Unreleased — Risk ledgers: residual fixes for completeness, cash cover and attribution (#784, #760, #783)

The S15 residual checks found 34 gaps in the risk modules. The modules were merged without the fixes; these are now in.

- **Wallet scans:** an unscored scan is no longer reported as `complete`. Unread position slots can also exclude a scan; the live handler does not pass them yet.
- **Cash cover:** a source listed twice is counted once, a source listed with conflicting terms is refused, and routes that share one withdrawal queue draw on it once. Treasury rows carry the obligation's own due date.
- **Performance:** a benchmark can receive the same cash flows at the same times. The return bridge states the investment result, and is flagged when its flows do not match the ledger. Unmatched internal transfers and mixed signs block a comparison.
- **LP receivables:** a second removal adds to what is owed, and collecting more than is owed is refused.
- **Liquidations, waterfalls, scenario inputs, bridges, staking and synthetic leverage:** sale proceeds and fees reconcile, a loss order must name every tranche once, mixed units are refused, and a bridge receipt needs finality, delivery, recipient and token before it counts.

No score, model version, route or migration changes. The sample reports, their print baselines and the prototype pages are regenerated; the printed samples change only in their hashes.
