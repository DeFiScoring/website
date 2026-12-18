## Unreleased — One shared RWA grade and tier table; no typed wallet or protocol cut-offs (#523)

- `assets/js/rwa-grade-bands.js` is the one 300–850 grade and tier table
  (`rwa-asset-heuristic@browser-2026`). The ten RWA modules that kept a
  private copy now call it. No displayed grade, tier or colour changes for
  any score.
- The dashboard headline reads the Excellent floor from the shared wallet
  band table. Onboarding no longer says "ahead of most wallets we score",
  a claim with no measured basis.
- The wallet scanner takes each exposure's band and high-risk flag from
  `/api/exposure`.
- `test/browser-scorers.mjs` also fails on an unlisted band table.
- The scan also finds linear score-scale remaps and inline weighted
  composites. It now lists the dashboard's preliminary browser wallet number
  (`defi-onchain.js`), which maps an unregistered six- or three-factor
  composite onto 300–850. That number is pinned open pending an owner
  decision (`docs/models/inventory-reconciliation.md`). Nothing shown changes.
