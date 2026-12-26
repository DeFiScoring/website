## Unreleased — One set of data-rights, quota and revocation rules on every channel (#872, #797, #798, #799, #800, #1025)

- **Data rights.** MCP, evidence, stress and batch retrieval now apply the same withholding rules as the REST rating. Before, an MCP host could receive a licensed value that REST withheld. If the rights policy fails, nothing is served.
- **Access.** A caller without the scope can no longer tell another tenant's subject from one that doesn't exist. A misspelled query parameter is refused instead of returning the current rating.
- **Developer keys.** Rotating a key keeps its daily quota, and an expired key can't be renewed by rotation. Restoring a key backup keeps revocations.
- **MCP grants.** Owners see attempts made with revoked or expired grants. A grant store serves one MCP resource only.
- **Batches and embeds.** A sandbox caller can't cancel a production batch. Batch rows say whether a newer revision replaced them. Rating cards stay blank after a withdrawal until a correction arrives.
- **Outages.** Batch results and MCP portfolio answers say stale once the source has not been confirmed for 15 minutes. Embeds count from the last source check, and a check dated in the future does not count.
- **Lost access.** An MCP connection ends when its owner leaves the account, and loses a book when they leave the book.
- **Recovered work.** The offline export and connection changes from PRs #1328, #1330, #1333 and #1339 were merged into other branches and never reached main. They are included here with their original commits.
- **Contract.** `docs/contract-index.json` names one owner and one file list for each distribution contract, and `test/api-v2-canonical.mjs` checks it.
- Nothing here is routed or deployed. Health-factor rounding still differs between two modules and needs a methodology decision (`docs/api/v2/README.md`).
