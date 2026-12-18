## Unreleased — Usage and AI costs screen behind pro_shell (#860, #856, #861)

Simulated data only. The page makes no request and reserves, charges or collects nothing. It is off by default (`pro_shell`).

- `dashboard/usage.html` with `assets/js/pro/usage-app.js` and `usage-view.js`: plan rights apart from AI charges, a quote with an estimate and a hard maximum, explicit acceptance (tick box, no double submission), a receipt, a monthly statement with CSV, a personal ceiling, and the weekly review with its own ceiling, pause, reconfirm and cancel.
- `scripts/usage-sample.mjs` generates `assets/js/pro/usage-sample.js` from the real contracts; `--check` fails when they differ.
- An unknown amount shows "Unavailable", never zero. A report viewer sees no financial detail.
- `_data/nav.yml`: one Pro sidebar entry. `test/site-build.mjs` and `test/pages-router.mjs`: 30 dashboard pages.
- Tests: `test/pro-usage.mjs` (43 checks) and `test/pro-usage.cjs` (42 browser checks), both deferred in `test/manifest.json` until the runner lists them.
- Design evidence: `docs/design/usage-856-861/`.
