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
- When the scoring service does not answer, the dashboard now says the
  score is unavailable ("not a zero") instead of showing a "Preliminary"
  300–850 number. That number came from a separate, unregistered browser
  formula (`defi-onchain.js`) shown under the wallet band names; it is
  removed. The scan now also finds linear score-scale remaps and inline
  weighted composites, so such a formula cannot come back unlisted.
- The portfolio alignment labels and sentences read one table. No label or
  sentence changes for any value.
