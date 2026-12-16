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
