## Unreleased — Portfolio exposure can be computed from a sealed snapshot (#1609, #843, #230, #847, #233)

- A sealed portfolio snapshot can now be stored as an exposure run. Each figure leads back to the exact wallets, balances and prices it came from, and a corrected snapshot never changes an earlier run. One snapshot version has one run, and a withdrawn version never becomes the newest figures.
- Wallets that were not read, prices that are missing and holdings that may be counted twice are marked. They are never shown as zero or added in.
- Fixed: a portfolio whose wallets had not been read yet was shown as empty. It now says the figures are unavailable.
- The two portfolio alert measures (unpriced share, largest exposure) can now be read from the stored runs. No portfolio alert is offered or sent yet.
- Nothing reads chains for this yet, and the routes stay off until `PORTFOLIO_RISK_API_ENABLED` is `"true"`.
