## Unreleased — Deploys run every browser check (#1415)

- A deploy now runs all the browser checks a pull request runs, on the exact commit it publishes, and builds nothing until their evidence is verified. Before, it ran one of them. (#571)
- The evidence check refuses an empty digest instead of skipping the comparison. (#571)
