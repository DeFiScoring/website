## Unreleased — Portfolio intelligence: cross-feature seam checks and acceptance matrix (#843, #715)

Fixtures only. No route, flag, binding, price, model call or charge changes.

- New `test/integration-pi-s36.mjs` checks the seams between features that
  were built separately. Its 43 checks cover membership, the sealed view,
  loan health, model comparison, plan rights, Pro capabilities, the pricing
  table, the analysis plan, quote, acceptance, reservation, settlement, news
  rights and the assistant projection. 31 pass. 12 reproduce integration
  defects, each named by its issue (#1018–#1021, #1023–#1024). It is deferred
  in the test manifest until it is added to the runner.
- `docs/verification/2026-12-18-s36-integration.md` records the dependency
  map, a per-capability acceptance matrix, the features that are implemented
  but not independently verified, and the remaining release gates.
