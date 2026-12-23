## Unreleased — Analysis plans, specialist runs, claim checks and the analysis studio (#862, #863, #864, #865, #866, #860, #861)

Synthetic data only. Nothing is routed, deployed or switched on, and no model has been called.

- **Plans (#862).** A plan names one sealed portfolio view, its price book and its exact tasks. A quote is accepted for that plan only.
- **Runs (#863).** A Cloudflare Workflow resumes a run without repeating a model call. Each call is claimed once in the payer ledger before it starts.
- **Claims (#864).** Each figure is checked against a typed risk ledger, with its unit, method, denominator and date. Sources count as independent only when their origin is known.
- **Studio (#865).** `docs/design/analysis-studio/` holds the phone and desktop prototype. It now takes its colours from the shared tokens, so it follows the light theme too.
- **Held-out study (#866).** `worker/lib/heldout-study.js` registers the study in advance and scores reviews without showing the arm. The live arms are not run.
- **Usage and weekly reviews (#860, #861).** Quotes, receipts and statements show the evidence behind them. Consent for a weekly review, its budget and each run are kept together.
- **Fixed:** a weekly review canceled during a run can no longer start its next model call.
- **Fixed:** turning off hosted AI during a run now stops its next model call and next week's hold. The payer ledger checks consent, plan and organization rules again before each call, not only when the money is held.
